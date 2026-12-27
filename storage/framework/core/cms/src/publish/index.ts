import { getDatabaseRuntime, getDb } from '../database'
import { formatDate, parseSqlDateTime } from '../dates'
import { cmsTableRef } from '../tables'

interface ScheduledRow {
  id: number
  scheduled_at?: unknown
  published_at?: unknown
}

/**
 * Publish the rows of `table` that are due. The dates are compared here, not in
 * SQL: SQLite keeps them as text, where a time saved as ISO 8601
 * (`2026-03-04T10:00:00Z`) sorts after every `2026-03-04 ...` cutoff and would
 * go live a day late.
 */
async function publishDue(table: 'pages' | 'posts', rows: ScheduledRow[], now: Date): Promise<number> {
  const due = rows
    .filter((row) => {
      const at = parseSqlDateTime(row.scheduled_at ?? row.published_at)
      return at !== null && at.getTime() <= now.getTime()
    })
    .map(row => Number(row.id))
  if (due.length === 0)
    return 0

  const db = await getDb()
  const at = formatDate(now)
  await db
    .updateTable(cmsTableRef(table))
    .set({ status: 'published', published_at: at, updated_at: at })
    .where('id', 'in', due)
    // An editor may have taken one off the schedule since it was read.
    .where('status', '=', 'scheduled')
    .execute()

  return due.length
}

/**
 * Flip due `scheduled` pages to `published`. `published_at` is stamped at
 * flip time (not the scheduled time) so the row records when the page
 * actually went live. Run every minute by the default
 * `PublishScheduledPages` job; returns how many pages went live.
 */
export async function publishDuePages(now: Date = new Date()): Promise<number> {
  const db = await getDb()
  const rows = await db
    .selectFrom(cmsTableRef('pages'))
    .where('status', '=', 'scheduled')
    .where('scheduled_at', 'is not', null)
    .select(['id', 'scheduled_at'])
    .execute() as ScheduledRow[]

  return await publishDue('pages', rows, now)
}

/**
 * Flip due `scheduled` posts to `published`. A post goes live at its
 * `scheduled_at` when the table has that column and it is set, else at its
 * `published_at`. Returns how many posts went live.
 */
export async function publishDuePosts(now: Date = new Date()): Promise<number> {
  const db = await getDb()
  const { tableHasColumn } = await getDatabaseRuntime()
  // Asked of the catalog: a query that names a missing column is logged as an
  // error, and this runs every minute.
  const columns = await tableHasColumn(cmsTableRef('posts'), 'scheduled_at')
    ? ['id', 'scheduled_at', 'published_at']
    : ['id', 'published_at']
  const rows = await db
    .selectFrom(cmsTableRef('posts'))
    // The built-in Post model does not list `scheduled` among its statuses, so
    // only a posts table that allows it has rows to find.
    .where('status', '=', 'scheduled' as never)
    .select(columns as never)
    .execute() as ScheduledRow[]

  return await publishDue('posts', rows, now)
}

export interface PublishDueContentResult {
  pages: number
  posts: number
  total: number
  /** There was no table to look in, or the caller asked for neither. */
  skipped?: true
}

/**
 * Publish all due scheduled CMS content: pages, posts, or both. A table that is
 * not migrated, or is not one that schedules, is left alone.
 */
export async function publishDueContent(
  now: Date = new Date(),
  only: { pages?: boolean, posts?: boolean } = {},
): Promise<PublishDueContentResult> {
  const { tableHasColumn } = await getDatabaseRuntime()
  const hasPages = only.pages !== false && await tableHasColumn(cmsTableRef('pages'), 'scheduled_at')
  const hasPosts = only.posts !== false
    && await tableHasColumn(cmsTableRef('posts'), 'status')
    && await tableHasColumn(cmsTableRef('posts'), 'published_at')

  const pages = hasPages ? await publishDuePages(now) : 0
  const posts = hasPosts ? await publishDuePosts(now) : 0
  return {
    pages,
    posts,
    total: pages + posts,
    ...(!hasPages && !hasPosts ? { skipped: true as const } : {}),
  }
}
