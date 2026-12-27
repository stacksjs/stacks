import { getDb } from '../database'
import { formatDate } from '../dates'
import { cmsTableRef } from '../tables'

function isMissingColumnOrTableError(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? '').toLowerCase()
  return msg.includes('no such column')
    || msg.includes('no such table')
    || msg.includes('unknown column')
    || (msg.includes('column') && msg.includes('does not exist'))
    || (msg.includes('relation') && msg.includes('does not exist'))
}

/**
 * Flip due `scheduled` pages to `published`. `published_at` is stamped at
 * flip time (not the scheduled time) so the row records when the page
 * actually went live. Run every minute by the default
 * `PublishScheduledPages` job; returns how many pages went live.
 */
export async function publishDuePages(now: Date = new Date()): Promise<number> {
  const db = await getDb()
  const cutoff = formatDate(now)

  const due = await db
    .selectFrom(cmsTableRef('pages'))
    .where('status', '=', 'scheduled')
    .where('scheduled_at', 'is not', null)
    .where('scheduled_at', '<=', cutoff)
    .select(['id'])
    .execute() as { id: number }[]

  if (due.length === 0)
    return 0

  await db
    .updateTable(cmsTableRef('pages'))
    .set({
      status: 'published',
      published_at: cutoff,
      updated_at: cutoff,
    })
    .where('id', 'in', due.map(row => row.id))
    .execute()

  return due.length
}

/**
 * Flip due `scheduled` posts to `published`. Checks `scheduled_at <= cutoff`
 * when the column exists, falling back cleanly to `published_at <= cutoff` on
 * schemas where posts schedule via `published_at`. Returns how many posts went
 * live.
 */
export async function publishDuePosts(now: Date = new Date()): Promise<number> {
  const db = await getDb()
  const cutoff = formatDate(now)

  let due: { id: number }[] = []

  try {
    const byScheduledAt = await db
      .selectFrom(cmsTableRef('posts'))
      .where('status', '=', 'scheduled' as never)
      .where('scheduled_at' as never, 'is not', null)
      .where('scheduled_at' as never, '<=', cutoff)
      .select(['id'])
      .execute() as { id: number }[]

    const byPublishedAt = await db
      .selectFrom(cmsTableRef('posts'))
      .where('status', '=', 'scheduled' as never)
      .where('scheduled_at' as never, 'is', null)
      .where('published_at', 'is not', null)
      .where('published_at', '<=', cutoff)
      .select(['id'])
      .execute() as { id: number }[]

    const ids = new Set<number>()
    for (const row of [...byScheduledAt, ...byPublishedAt])
      ids.add(Number(row.id))
    due = [...ids].map(id => ({ id }))
  }
  catch (err) {
    if (!isMissingColumnOrTableError(err))
      throw err

    // Fallback: posts table without `scheduled_at` uses `published_at` as the schedule timestamp.
    try {
      due = await db
        .selectFrom(cmsTableRef('posts'))
        .where('status', '=', 'scheduled' as never)
        .where('published_at', 'is not', null)
        .where('published_at', '<=', cutoff)
        .select(['id'])
        .execute() as { id: number }[]
    }
    catch (fallbackErr) {
      if (isMissingColumnOrTableError(fallbackErr))
        return 0

      throw fallbackErr
    }
  }

  if (due.length === 0)
    return 0

  await db
    .updateTable(cmsTableRef('posts'))
    .set({
      status: 'published',
      published_at: cutoff,
      updated_at: cutoff,
    })
    .where('id', 'in', due.map(row => row.id))
    .execute()

  return due.length
}

export interface PublishDueContentResult {
  pages: number
  posts: number
  total: number
}

/**
 * Publish all due scheduled CMS content (both pages and posts).
 */
export async function publishDueContent(now: Date = new Date()): Promise<PublishDueContentResult> {
  const [pages, posts] = await Promise.all([
    publishDuePages(now),
    publishDuePosts(now),
  ])

  return {
    pages,
    posts,
    total: pages + posts,
  }
}
