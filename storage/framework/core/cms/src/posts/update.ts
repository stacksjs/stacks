import type { RowOf } from '@stacksjs/database/runtime'
import { getDb } from '../database'
import { formatDate } from '../dates'
import { normalizePath } from '../public/resolve'
import { recordSlugChangeRedirects } from '../redirects'
import { isRow } from '../results'
import { storePostRevision } from '../revisions'
import { cmsTableRef } from '../tables'
import { fetchById } from './fetch'

type PostJsonResponse = RowOf<'posts'>
type PostUpdate = Partial<PostJsonResponse>

export interface PostUpdateOptions {
  /** Author id recorded on the pre-update revision snapshot. */
  authorId?: number | null
  /** Optional revision note describing this edit. */
  note?: string | null
  /** Snapshot the previous post state before overwriting. Defaults to true. */
  recordRevision?: boolean
  /** Record a 301 redirect when the post's slug changes. Defaults to true. */
  recordRedirect?: boolean
  /** Site id used for slug-change redirects (defaults to the post's `site_id` or 1). */
  siteId?: number | null
  /** URL path prefix prepended to slugs when recording redirects. Defaults to `/posts`. */
  slugPrefix?: string
}

function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = (e?.message ?? '').toLowerCase()
  return e?.code === '42P01'
    || msg.includes('no such table')
    || msg.includes("doesn't exist")
    || /relation "[^"]*" does not exist/i.test(msg)
}

function slugToRedirectPath(slug: string, prefix: string): string {
  const trimmed = slug.trim()
  if (trimmed.startsWith('/'))
    return normalizePath(trimmed)

  const cleanPrefix = prefix ? normalizePath(prefix) : ''
  return normalizePath(`${cleanPrefix}/${trimmed}`)
}

/**
 * Update a post, automatically snapshotting a pre-update revision,
 * supporting `'scheduled'` status, and recording a 301 redirect when its
 * slug changes.
 *
 * @param id The id of the post to update
 * @param data The post data to update
 * @param options Optional revision and redirect settings
 * @returns The updated post record
 */
export async function update(
  id: number,
  data: Partial<PostUpdate> & { scheduled_at?: string | null, status?: string, slug?: string },
  options: PostUpdateOptions = {},
): Promise<PostJsonResponse> {
  const db = await getDb()

  try {
    if (data.title !== undefined && typeof data.title === 'string' && data.title.trim() === '') {
      throw new Error('Post title cannot be empty')
    }

    const validStatuses = ['published', 'draft', 'scheduled', 'archived']
    if (data.status !== undefined && typeof data.status === 'string' && !validStatuses.includes(data.status)) {
      throw new Error(`Invalid post status: ${data.status}`)
    }

    if (data.views !== undefined && typeof data.views === 'number' && data.views < 0) {
      throw new Error('Views count cannot be negative')
    }

    const existing = await fetchById(id) as (PostJsonResponse & Record<string, unknown>) | undefined
    if (!existing)
      throw new Error(`Post with ID ${id} not found`)

    if (options.recordRevision !== false) {
      try {
        await storePostRevision(id, {
          title: String(existing.title ?? ''),
          content: existing.content != null ? String(existing.content) : null,
          excerpt: existing.excerpt != null ? String(existing.excerpt) : null,
          slug: existing.slug != null ? String(existing.slug) : null,
          metaDescription: existing.meta_description != null ? String(existing.meta_description) : null,
        }, {
          authorId: options.authorId ?? (existing.author_id != null ? Number(existing.author_id) : null),
          note: options.note ?? null,
        })
      }
      catch (err) {
        if (!isMissingTableError(err))
          throw err
      }
    }

    const updatePayload: Record<string, unknown> = { ...data }

    if (data.status === 'published' && updatePayload.published_at === undefined && !existing.published_at) {
      updatePayload.published_at = formatDate(new Date())
    }

    const result = await db
      .updateTable(cmsTableRef('posts'))
      .set(updatePayload)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    // Record a slug-change redirect when the slug genuinely changed.
    const oldSlug = typeof existing.slug === 'string' ? existing.slug.trim() : ''
    const newSlug = typeof data.slug === 'string' ? data.slug.trim() : ''

    if (options.recordRedirect !== false && oldSlug && newSlug && oldSlug !== newSlug) {
      const siteId = options.siteId
        ?? (existing.site_id != null ? Number(existing.site_id) : null)
        ?? ((data as Record<string, unknown>).site_id != null ? Number((data as Record<string, unknown>).site_id) : null)
        ?? 1
      const prefix = options.slugPrefix ?? '/posts'

      try {
        await recordSlugChangeRedirects(siteId, [{
          fromPath: slugToRedirectPath(oldSlug, prefix),
          toPath: slugToRedirectPath(newSlug, prefix),
        }])
      }
      catch (err) {
        if (!isMissingTableError(err))
          throw err
      }
    }

    if (isRow<PostJsonResponse>(result))
      return result

    // The SQLite driver ignores RETURNING, so re-select the row it wrote.
    const post = await fetchById(id)

    if (!post)
      throw new Error(`Post with ID ${id} not found`)

    return post
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to update post: ${error.message}`)

    throw error
  }
}
