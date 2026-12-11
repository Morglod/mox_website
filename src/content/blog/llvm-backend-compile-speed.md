---
title: LLVM speedup
description: Notes on how to speedup LLVM
date: 2026-12-10
---

Mox has its own x86_64 backend for fast builds and an LLVM backend for fast runtime code. LLVM is known to be slow. In the last releases (0.3.1) LLVM backend now builds a module of 200,000 functions in about 2.5 seconds.

## Observations

The test is one module with 200,000 small functions (like in benchmarks). All numbers below are from LLVM 19, on Windows, with `backend=llvm` and no optimizations.

In the first version of the test `main` called only 200 of these functions. The rest was dead code, like most of a big library in a real program. The whole compile took 1491 ms. Code generation for the 200 live functions was about 1% of the time. The rest was spent around it:

| share | where |
|-------|-------|
| 30%   | the system heap, called from LLVM's `new` and `delete` |
| 15%   | creating functions: names and attributes |
| 15%   | deleting dead functions |
| 10%   | deleting blocks that were created but not used |
| 30%   | real work |

So the slow part was not LLVM's passes itself. It was how the compiler passed code to LLVM, and how much work was done for code that is thrown away.

## A faster allocator

LLVM makes a lot of small allocations: every instruction, block and function is a separate `new`. On Windows they all went to the system heap.

The Mox compiler already used [mimalloc](https://github.com/microsoft/mimalloc) for its own memory. Sending the global `new` and `delete` to it too covers LLVM's allocations. It is one line of code.

mimalloc has a header that defines the global `new` and `delete` operators. Include it in one `.cpp` file of the program:

```cpp
// in one .cpp file only
#include <mimalloc-new-delete.h>
```

LLVM must be linked statically into the same executable. Then all its `new` and `delete` calls use these operators.

Mox compiler internals does not use new or delete operators anywhere, so I missed this thing.

Compile time went from 1491 ms to 1217 ms.

## No value names

In LLVM every instruction and block can have a name, like `%sum` or `loop.body`. The names are nice when you read the IR. In an object file they do not exist, but LLVM still stores them and keeps them unique.

LLVM has a switch for this: `LLVMContext::setDiscardValueNames(true)`. Functions and globals keep their names, local values do not. In the Mox compiler now, `setDiscardValueNames(false)` only when output is text IR.

1217 ms went down to 1146 ms.

## Build function attributes once

Every function gets the same set of default attributes: the target CPU, the list of CPU features, no unwinding and a few more. Before compiler added them one by one to each function, six calls per function. Each call hashed the long CPU features string again.

Now the list is built on the first function and the ready list is given to all the others.

Before:

```cpp
// for every function
fn->setDoesNotThrow();
fn->addFnAttr("frame-pointer", "none");
fn->addFnAttr("no-trapping-math", "true");
fn->addFnAttr("target-cpu", cpu);
fn->addFnAttr("target-features", features);
```

After:

```cpp
llvm::AttributeList default_attrs;
bool default_attrs_ready = false;

void apply_default_attrs(llvm::Function* fn) {
    if (default_attrs_ready) {
        fn->setAttributes(default_attrs);
        return;
    }
    fn->setDoesNotThrow();
    fn->addFnAttr("frame-pointer", "none");
    fn->addFnAttr("no-trapping-math", "true");
    fn->addFnAttr("target-cpu", cpu);
    fn->addFnAttr("target-features", features);
    default_attrs = fn->getAttributes();
    default_attrs_ready = true;
}
```

`setAttributes` only stores a pointer to the ready list. Attributes that differ per function, like the ones on parameters, are added after it.

1146 ms went down to about 880 ms. Together with the two changes above that is about 40% less time.

## Do not copy names

The compiler already stores function names and LLVM backend before, stored its own copy. That is one extra string allocation per function.

Now the name goes to LLVM by reference (`llvm::Twine`), LLVM joins it with the Mox symbol prefix and stores it once. The backend keeps no string of its own.

Before:

```cpp
// name is a std::string_view into memory the compiler already owns
std::string sym_name(name); // copy for the backend
auto* fn = llvm::Function::Create(type, linkage, sym_name, module); // LLVM makes its own copy
func_info.sym_name = std::move(sym_name);
```

After:

```cpp
llvm::StringRef ref(name.data(), name.size()); // no copy, only pointer and length
auto* fn = llvm::Function::Create(type, linkage, llvm::Twine("mox.") + ref, module);
```

`llvm::Twine` does not build a string. It only remembers the two pieces, and LLVM writes them straight into its own storage. When the name is needed later, `fn->getName()` returns it without a copy.

## Pass structs the way the platform does

It was the biggest. Structs were passed to functions as plain LLVM values, and it looked like the simplest thing to do.

At `-O0` LLVM uses a fast instruction selector. It can not handle struct values that cross a call. When it gives up, LLVM falls back to the slow selector for that code. In Mox the fast one failed on 55,875 of 63,875 instructions, and the slow one took 90% of the whole compile time.

The fix is to do what clang does: follow the C calling convention of the platform yourself. Small structs go as integers or floats, big ones go by pointer. After that the fast selector handles almost everything.

Take a function that gets two 8 byte structs and returns a 16 byte struct. Before, in LLVM IR:

```llvm
define [16 x i8] @make_rect([8 x i8] %pos, [8 x i8] %size)
```

After, on Windows x64:

```llvm
define void @make_rect(ptr sret([16 x i8]) %result, i64 %pos, i64 %size)
```

The 8 byte structs fit into a register, so they go as `i64`. The 16 byte result does not fit, so the caller gives a pointer to the place for it. On Linux the rules are different: there a 16 byte struct still goes in two registers.

*It also made passing structs by value to C libraries became correct*

## Remove dead code before code generation

A program imports modules and uses a small part of them. Without optimizations LLVM will happily generate machine code for every function it was given.

So at `-O0` the Mox compiler first marks everything except the entry point and C exports as internal, and runs LLVM's GlobalDCE pass. It is cheap. On one real program it removed 2115 of 2627 functions before any machine code was made.

```cpp
#include <llvm/Passes/PassBuilder.h>
#include <llvm/Transforms/IPO/GlobalDCE.h>
#include <llvm/Transforms/IPO/Internalize.h>

llvm::ModuleAnalysisManager analysis;
llvm::PassBuilder().registerModuleAnalyses(analysis);

llvm::ModulePassManager passes;
passes.addPass(llvm::InternalizePass([&](const llvm::GlobalValue& value) {
    // true means the symbol must stay visible to the linker
    return keep_external.count(value.getName()) != 0;
}));
passes.addPass(llvm::GlobalDCEPass());
passes.run(*module, analysis);
```

`keep_external` is a `llvm::StringSet` with the names of the entry point and the functions exported to C. Everything that can not be reached from them is deleted.

## Generate code on many threads

Code generation in LLVM works on one thread per module. To use more cores, the module must be split into parts, and each part compiled on its own thread. In Mox this is the `llvm_splitter` option.

Two things were wrong in the first version.

**The split was slow.** LLVM's `SplitModule` clones the whole module once per part and then deletes what the part does not own. With 12 parts that is 12 copies of 200,000 functions. It took 3.4 seconds. It was replaced with a split that moves function bodies into the parts. It takes about 0.2 seconds.

**The threads before, shared one `LLVMContext`.** LLVM does not allow that. The result was crashes on optimization passes and wrong code. Now each thread gets its part in its own context.

This is how one function moves into a part. The body is not copied. Its blocks are taken out of the old function and put into the new one:

```cpp
// part is a new empty llvm::Module, f is a function of the main module
auto* moved = llvm::Function::Create(f->getFunctionType(), f->getLinkage(), f->getName(), part);
moved->copyAttributesFrom(f);

auto moved_arg = moved->arg_begin();
for (auto& arg : f->args()) {
    arg.replaceAllUsesWith(&*moved_arg);
    ++moved_arg;
}

moved->splice(moved->end(), f); // all blocks of f now belong to moved
```

`f` stays in the main module as a declaration without a body, so calls to it from other functions are still valid. The moved body can use functions and globals of the main module. Each of them is declared in the part, and the instructions are pointed to these declarations. Local functions and globals become external with hidden visibility, so that the linker can connect the parts again.

At this point all parts still live in one `LLVMContext`. Each thread first copies its part into its own context, and only then runs code generation:

```cpp
std::vector<std::thread> workers;
for (size_t i = 0; i < parts.size(); ++i) {
    workers.emplace_back([&, i]() {
        llvm::LLVMContext worker_ctx;

        // write the part as bitcode into memory and read it back in the new context
        llvm::SmallString<0> bitcode;
        llvm::raw_svector_ostream bitcode_out(bitcode);
        llvm::WriteBitcodeToFile(*parts[i], bitcode_out);
        auto worker_mod = llvm::cantFail(llvm::parseBitcodeFile(llvm::MemoryBufferRef(bitcode, "part"), worker_ctx));

        // every thread has its own target machine too
        std::unique_ptr<llvm::TargetMachine> machine(target->createTargetMachine(triple, cpu, features, options, llvm::Reloc::PIC_));

        std::error_code error;
        llvm::raw_fd_ostream out(obj_paths[i], error, llvm::sys::fs::OF_None);

        llvm::legacy::PassManager passes;
        machine->addPassesToEmitFile(passes, out, nullptr, llvm::CodeGenFileType::ObjectFile);
        passes.run(*worker_mod);
    });
}
for (auto& worker : workers) worker.join();
```

While the threads make their copies, they only read the shared context, so it is safe. Every thread writes its own object file, and the linker gets all of them.

For this the test was changed so that all 200,000 functions are called:

|                      | time    |
|----------------------|---------|
| one thread           | 8002 ms |
| old splitter         | 5729 ms |
| new splitter         | 2428 ms |

With optimizations the gain is small. The optimizer still runs on one thread over the whole module, and only code generation is parallel. On small programs at `-O2` it was 284 ms against 255 ms, and 187 ms against 138 ms. Because of that the splitter is on by default only for `-O0`.

*PS. Do not measure threads with LLVM's pass timers turned on. The timers take a global lock on every pass, so the threads wait for each other. With timers the splitter looked slower than one thread. Without them it was three times faster.*

## Why LLVM 19 and not 22 or 23

I tried both LLVM 19 and LLVM 23 and Mox currently uses LLVM 19.

**Compile time is the same.** Before the changes above LLVM 23 was slower, about 19% in the backend. After them both versions are similar. The difference was allocation cost, and the allocator change removed it.

**The generated code is not faster.** On the bunnymark test at `-O3`, LLVM 23 was 3% slower when the data is an array of structs, and the same when it is a struct of arrays.

**Auto-vectorization got worse after LLVM 19.** After LLVM 19 (20, 21, 22 versions), a loop over an array of structs that LLVM 19 writes with packed vector stores was written element by element. That loop ran about 1.5 times slower. Others have seen the same kind of problem when Rust moved from LLVM 19 to LLVM 20:

- [rust-lang/rust#142519](https://github.com/rust-lang/rust/issues/142519) - a function no longer auto-vectorizes, about 60% slower
- [rust-lang/rust#145123](https://github.com/rust-lang/rust/issues/145123) - a vectorized loop gets extra shuffles, about 60% slower

Both are closed now, but by my benchmarks, nothing still changed.

## The end

These changes are in Mox since [0.3.1](https://github.com/Morglod/mox/releases/tag/0.3.1). 

Compile time numbers against other compilers are on the [main page](/#compilation-speed).
