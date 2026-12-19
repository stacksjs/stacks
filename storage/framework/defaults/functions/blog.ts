/**
 * Markdown blog admin client.
 *
 * Talks to `/api/dashboard/blog`, which reads and writes `content/blog/*.md` —
 * the same files BunPress renders at `/blog`. Saving here changes a file in the
 * repo, so the dashboard is an editor for git-tracked content, not a database UI.
 *
 * Deliberately dependency-free: no `@stacksjs/stx`, no `@stacksjs/browser`, no
 * signals. The stx client bundler marks those packages external and strips the
 * import when it inlines this module into a page's setup function, which leaves
 * the identifiers undefined at runtime. Reactive state therefore lives in the
 * PAGE's `<script client>` block, where the runtime injects `state`/`derived`,
 * and this module stays a plain async transport that returns data or throws.
 *
 * Server side: storage/framework/core/actions/src/blog-admin.ts
 */

export interface BlogPost {
  slug: string
  title: string
  description: string
  date: string
  author: string
  authorBio: string
  poster: string
  featured: boolean
  draft: boolean
  body: string
  wordCount: number
  readingTime: number
  updatedAt: string
}

export type BlogPostSummary = Omit<BlogPost, 'body'>
export type BlogPostDraft = Omit<BlogPost, 'wordCount' | 'readingTime' | 'updatedAt'>

import { dashboardApi } from './dashboard-api'

const api = '/api/dashboard/blog'

export interface BlogListResponse {
  posts: BlogPostSummary[]
  publishedCount: number
  draftCount: number
  featuredCount: number
}

/** Every post on disk, drafts included. Bodies are omitted from the list. */
export async function fetchBlogPosts(): Promise<BlogListResponse> {
  const body = await dashboardApi<BlogListResponse>(api)

  if (!Array.isArray(body?.posts))
    throw new TypeError('The blog API returned an unexpected shape.')

  return body
}

/** One post including its markdown body, which the list omits. */
export async function fetchBlogPost(slug: string): Promise<BlogPost> {
  return await dashboardApi<BlogPost>(`${api}/${encodeURIComponent(slug)}`)
}

/** Creates a post, or updates the one at `originalSlug`. */
export async function saveBlogPost(post: BlogPostDraft, originalSlug = ''): Promise<BlogPost> {
  const isUpdate = !!originalSlug

  return await dashboardApi<BlogPost>(isUpdate ? `${api}/${encodeURIComponent(originalSlug)}` : api, {
    method: isUpdate ? 'PATCH' : 'POST',
    body: post,
  })
}

export async function deleteBlogPost(slug: string): Promise<void> {
  await dashboardApi<{ message?: string }>(`${api}/${encodeURIComponent(slug)}`, {
    method: 'DELETE',
  })
}
