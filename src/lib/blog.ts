import { getCollection, type CollectionEntry } from 'astro:content';

export type BlogEntry = CollectionEntry<'blog'>;

export async function getBlogPosts(): Promise<BlogEntry[]> {
  const posts = await getCollection('blog');
  return posts.sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
}

export function postUrl(post: BlogEntry): string {
  return `/blog/${post.id}/`;
}

export function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
