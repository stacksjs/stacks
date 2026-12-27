import type { RowOf } from '@stacksjs/database/runtime'

type PageJsonResponse = RowOf<'pages'>
import { getDb } from '../database'
import { cmsTableRef } from '../tables'
import { pageOfRows } from '../page'

/**
 * Fetch a page by ID
 */
export async function fetchById(id: number): Promise<PageJsonResponse | undefined> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('pages'))
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()
}

/**
 * Fetch all pages
 */
export async function fetchAll(limit?: number, offset?: number, filter: { siteId?: number } = {}): Promise<PageJsonResponse[]> {
  const db = await getDb()
  let query = db.selectFrom(cmsTableRef('pages')).selectAll()
  if (filter.siteId !== undefined)
    query = query.where('site_id', '=', filter.siteId)
  return await pageOfRows(query, limit, offset).execute()
}

/**
 * Fetch pages by template
 */
export async function fetchByTemplate(template: string): Promise<PageJsonResponse[]> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('pages'))
    .where('template', '=', template)
    .selectAll()
    .execute()
}

/**
 * Fetch pages by author
 */
export async function fetchByAuthor(authorId: number): Promise<PageJsonResponse[]> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('pages'))
    .where('author_id', '=', authorId)
    .selectAll()
    .execute()
}

/**
 * Fetch pages with minimum views
 */
export async function fetchByMinViews(minViews: number): Promise<PageJsonResponse[]> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('pages'))
    .where('views', '>=', minViews)
    .selectAll()
    .execute()
}

/**
 * Fetch pages with minimum conversions
 */
export async function fetchByMinConversions(minConversions: number): Promise<PageJsonResponse[]> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('pages'))
    .where('conversions', '>=', minConversions)
    .selectAll()
    .execute()
}

/**
 * Fetch pages published after a specific date
 */
export async function fetchPublishedAfter(timestamp: number): Promise<PageJsonResponse[]> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('pages'))
    .where('published_at', '>', timestamp as never)
    .selectAll()
    .execute()
}
