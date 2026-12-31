import type { PageBlock } from '../blocks/types'
import { slugify } from 'ts-slug'
import { parseStoredBlocks, validateBlocks } from '../blocks/registry'
import type { CmsDatabaseHandle } from '../database'
import { getDb } from '../database'
import { formatDate, parseSqlDateTime, sqlDateTime } from '../dates'
import { recordSlugChangeRedirects } from '../redirects'
import { storeRevision } from '../revisions'
import { cmsTableRef } from '../tables'

export interface SavePageDocumentInput {
  title: string
  /** Requested slug; empty derives from the title. Root pages may use '/'. */
  slug?: string
  parentId?: number | null
  template?: string
  blocks?: unknown
  metaDescription?: string | null
  status?: 'draft' | 'published' | 'scheduled' | 'archived'
  scheduledAt?: string | null
  authorId?: number | null
  note?: string | null
}

export interface SavedPageDocument {
  id: number
  path: string
  blocks: PageBlock[]
}

interface PageRow {
  id: number
  site_id: number
  parent_id: number | null
  title: string
  slug: string | null
  path: string | null
  blocks: string | null
  meta_description: string | null
}

class PageDocumentError extends Error {
  readonly status = 422
  constructor(message: string, readonly details?: unknown) {
    super(message)
    this.name = 'PageDocumentError'
  }
}

async function parentPath(db: CmsDatabaseHandle, siteId: number, parentId: number | null | undefined): Promise<string> {
  if (!parentId)
    return ''

  const parent = await db
    .selectFrom(cmsTableRef('pages'))
    .where('id', '=', parentId)
    .where('site_id', '=', siteId)
    .select(['path'])
    .executeTakeFirst() as { path: string | null } | undefined

  if (!parent?.path)
    throw new PageDocumentError(`Parent page ${parentId} not found on this site`)

  return parent.path === '/' ? '' : parent.path
}

async function uniquePathFor(
  db: CmsDatabaseHandle,
  siteId: number,
  basePath: string,
  requestedSlug: string,
  excludePageId?: number,
): Promise<{ slug: string, path: string }> {
  const cleaned = slugify(requestedSlug)
  if (!cleaned)
    throw new PageDocumentError('Slug resolves to an empty string')

  let candidate = cleaned
  for (let attempt = 2; attempt < 100; attempt++) {
    const path = `${basePath}/${candidate}`
    let query = db
      .selectFrom(cmsTableRef('pages'))
      .where('site_id', '=', siteId)
      .where('path', '=', path)
      .select(['id'])
    if (excludePageId)
      query = query.where('id', '!=', excludePageId)

    const clash = await query.executeTakeFirst() as { id: number } | undefined
    if (!clash)
      return { slug: candidate, path }

    candidate = `${cleaned}-${attempt}`
  }

  throw new PageDocumentError(`Could not find a free path for "${cleaned}"`)
}

/**
 * Create a page as a validated block document. `siteId` is a REQUIRED first
 * argument - the route boundary resolves it once (`requireSite()` for public
 * surfaces, the site switcher for the dashboard); nothing in this layer
 * defaults it from ambient context.
 */
async function assertUniqueRootPath(
  db: CmsDatabaseHandle,
  siteId: number,
  excludePageId?: number,
): Promise<void> {
  let query = db
    .selectFrom(cmsTableRef('pages'))
    .where('site_id', '=', siteId)
    .where('path', '=', '/')
    .select(['id'])
  if (excludePageId !== undefined)
    query = query.where('id', '!=', excludePageId)

  const clash = await query.executeTakeFirst() as { id: number } | undefined
  if (clash)
    throw new PageDocumentError('A root page ("/") already exists on this site')
}

async function collectTreeDescendants(
  db: CmsDatabaseHandle,
  siteId: number,
  rootPageId: number,
): Promise<Array<{ id: number, path: string }>> {
  const allSitePages = await db
    .selectFrom(cmsTableRef('pages'))
    .where('site_id', '=', siteId)
    .select(['id', 'parent_id', 'path'])
    .execute() as Array<{ id: number, parent_id: number | null, path: string | null }>

  const childrenByParent = new Map<number, Array<{ id: number, path: string }>>()
  for (const row of allSitePages) {
    if (row.parent_id == null || !row.path)
      continue

    const pid = Number(row.parent_id)
    const list = childrenByParent.get(pid) ?? []
    list.push({ id: Number(row.id), path: row.path })
    childrenByParent.set(pid, list)
  }

  const descendants: Array<{ id: number, path: string }> = []
  const visited = new Set<number>([rootPageId])
  const queue: number[] = [rootPageId]
  while (queue.length > 0) {
    const currentId = queue.shift()!

    for (const child of childrenByParent.get(currentId) ?? []) {
      if (visited.has(child.id))
        continue

      visited.add(child.id)
      descendants.push(child)
      queue.push(child.id)
    }
  }
  return descendants
}

export async function createPageDocument(siteId: number, input: SavePageDocumentInput): Promise<SavedPageDocument> {
  const db = await getDb()

  const validated = await validateBlocks(input.blocks ?? [])
  if (!validated.ok)
    throw new PageDocumentError('Invalid page blocks', validated.errors)

  const isRoot = input.slug === '/'
  if (isRoot)
    await assertUniqueRootPath(db, siteId)

  const base = isRoot ? '' : await parentPath(db, siteId, input.parentId)
  const { slug, path } = isRoot
    ? { slug: '/', path: '/' }
    : await uniquePathFor(db, siteId, base, input.slug || input.title)

  const now = formatDate(new Date())
  const written = await db
    .insertInto(cmsTableRef('pages'))
    .values({
      site_id: siteId,
      author_id: input.authorId ?? null,
      parent_id: isRoot ? null : input.parentId ?? null,
      title: input.title,
      slug,
      path,
      template: input.template ?? 'default',
      blocks: JSON.stringify(validated.blocks),
      meta_description: input.metaDescription ?? null,
      status: input.status ?? 'draft',
      scheduled_at: input.scheduledAt ?? null,
      published_at: input.status === 'published' ? now : null,
      views: 0,
      conversions: 0,
      created_at: now,
      updated_at: now,
    })
    .returningAll()
    .executeTakeFirst() as { id?: number } | undefined

  const id = Number(written?.id)

  if (!id) {
    // SQLite ignores RETURNING on some paths; re-select by unique (site, path).
    const row = await db
      .selectFrom(cmsTableRef('pages'))
      .where('site_id', '=', siteId)
      .where('path', '=', path)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined
    if (!row)
      throw new Error('Failed to create page')

    return { id: Number(row.id), path, blocks: validated.blocks }
  }

  return { id, path, blocks: validated.blocks }
}

/**
 * Update a page as a document: validates blocks, snapshots the previous
 * state as a revision, recomputes `path` when the slug or parent moved,
 * rewrites descendant paths, and records 301s for every path that changed.
 */
export async function updatePageDocument(siteId: number, pageId: number, input: SavePageDocumentInput): Promise<SavedPageDocument> {
  const db = await getDb()

  const validated = await validateBlocks(input.blocks ?? [])
  if (!validated.ok)
    throw new PageDocumentError('Invalid page blocks', validated.errors)

  return await db.transaction(async (trx) => {
    const current = await trx
      .selectFrom(cmsTableRef('pages'))
      .where('id', '=', pageId)
      .where('site_id', '=', siteId)
      .select(['id', 'site_id', 'parent_id', 'title', 'slug', 'path', 'blocks', 'meta_description'])
      .executeTakeFirst() as PageRow | undefined

    if (!current)
      throw new PageDocumentError(`Page ${pageId} not found on this site`)

    const isRoot = (input.slug ?? current.slug) === '/'
    const nextParentId = input.parentId !== undefined ? input.parentId : current.parent_id

    if (!isRoot && nextParentId != null) {
      let cursor: number | null = nextParentId
      const visited = new Set<number>([pageId])

      while (cursor != null) {
        if (visited.has(cursor))
          throw new PageDocumentError('A page cannot be its own ancestor')

        visited.add(cursor)
        const ancestor = await trx
          .selectFrom(cmsTableRef('pages'))
          .where('id', '=', cursor)
          .where('site_id', '=', siteId)
          .select(['parent_id'])
          .executeTakeFirst() as { parent_id: number | null } | undefined
        cursor = ancestor?.parent_id ?? null
      }
    }

    if (isRoot)
      await assertUniqueRootPath(trx, siteId, pageId)

    const base = isRoot ? '' : await parentPath(trx, siteId, nextParentId)
    const requestedSlug = input.slug || current.slug || input.title
    const { slug, path } = isRoot
      ? { slug: '/', path: '/' }
      : await uniquePathFor(trx, siteId, base, requestedSlug, pageId)

    await storeRevision(pageId, {
      title: current.title,
      blocks: current.blocks,
      metaDescription: current.meta_description,
    }, { authorId: input.authorId, note: input.note ?? null, trx })

    const now = formatDate(new Date())
    await trx
      .updateTable(cmsTableRef('pages'))
      .set({
        title: input.title,
        slug,
        path,
        parent_id: isRoot ? null : nextParentId ?? null,
        ...(input.template !== undefined && { template: input.template }),
        blocks: JSON.stringify(validated.blocks),
        meta_description: input.metaDescription ?? null,
        ...(input.status !== undefined && { status: input.status }),
        ...(input.scheduledAt !== undefined && { scheduled_at: input.scheduledAt }),
        ...(input.status === 'published' && { published_at: now }),
        updated_at: now,
      })
      .where('id', '=', pageId)
      .where('site_id', '=', siteId)
      .execute()

    // The page moved: rewrite descendant paths (strictly scoped to `site_id`)
    // and leave redirects behind for every path that changed.
    // When moving away from root `/`, ONLY pages whose `parent_id` chain
    // descends from `pageId` are rewritten — unrelated top-level pages with
    // `parent_id = null` (e.g. `/about`) are left untouched!
    if (current.path && current.path !== path) {
      const moves = [{ fromPath: current.path, toPath: path }]
      const prefix = current.path === '/' ? '/' : `${current.path}/`

      let descendants: Array<{ id: number, path: string }>

      if (current.path === '/') {
        descendants = (await collectTreeDescendants(trx, siteId, pageId))
          .filter(row => row.path.startsWith('/'))
      }
      else {
        const escapedPrefix = prefix.replace(/[\\%_]/g, ch => `\\${ch}`)
        const candidates = await trx
          .selectFrom(cmsTableRef('pages'))
          .where('site_id', '=', siteId)
          .where('path', 'like', `${escapedPrefix}%`)
          .select(['id', 'path'])
          .execute() as { id: number, path: string }[]

        // Filter in JS as well so SQL LIKE dialects without default '\' escape never rewrite unrelated siblings.
        descendants = candidates.filter(row => row.id !== pageId && row.path.startsWith(prefix))
      }

      for (const descendant of descendants) {
        const suffix = descendant.path.slice(prefix.length)
        const nextPath = path === '/' ? `/${suffix}` : `${path}/${suffix}`
        await trx
          .updateTable(cmsTableRef('pages'))
          .set({ path: nextPath, updated_at: now })
          .where('id', '=', descendant.id)
          .where('site_id', '=', siteId)
          .execute()
        moves.push({ fromPath: descendant.path, toPath: nextPath })
      }

      await recordSlugChangeRedirects(siteId, moves, trx)
    }

    return { id: pageId, path, blocks: validated.blocks }
  })
}

export { PageDocumentError }

/** A page as an editor needs it: meta, parsed blocks, and where it lives. */
export interface EditablePageDocument {
  id: number
  siteId: number
  title: string
  slug: string
  path: string
  parentId: number | null
  template: string | null
  metaDescription: string | null
  status: string
  scheduledAt: string | null
  publishedAt: string | null
  updatedAt: string | null
  blocks: PageBlock[]
}

/**
 * A timestamp column as the framework stores it, whatever the driver returned.
 *
 * This is an editing payload: the editor hands these values straight back to
 * `updatePageDocument`, which writes them to the column. `String(value)` is
 * only right for the strings SQLite returns. PostgreSQL and MySQL hand these
 * columns back as `Date` objects, and `String(date)` is `Sat Sep 19 2026
 * 07:27:36 GMT-0700 (Pacific Daylight Time)` - which PostgreSQL then rejects
 * on save with `time zone "gmt-0700" not recognized`, so loading a scheduled
 * page and saving it unchanged failed there.
 */
function storedTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '')
    return null
  if (typeof value === 'string')
    return value

  const parsed = parseSqlDateTime(value)
  return parsed === null ? null : sqlDateTime(parsed)
}

/**
 * Load one page for editing, scoped to its site.
 *
 * `pages.fetchById` returns the raw row, which leaves every caller to parse
 * `blocks` themselves and - more to the point - to remember the site check. An
 * editor that looks a page up by id alone will happily open another tenant's
 * page, so `siteId` is required and the lookup is scoped by it.
 *
 * Returns null when the page does not exist ON THAT SITE, which is the same
 * answer as "not found" and deliberately indistinguishable from it.
 */
export async function fetchPageDocument(siteId: number, pageId: number): Promise<EditablePageDocument | null> {
  const db = await getDb()

  const row = await db
    .selectFrom(cmsTableRef('pages'))
    .where('id', '=', pageId)
    .where('site_id', '=', siteId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!row)
    return null

  return {
    id: Number(row.id),
    siteId: Number(row.site_id),
    title: String(row.title ?? ''),
    slug: String(row.slug ?? ''),
    path: String(row.path ?? ''),
    parentId: row.parent_id === null || row.parent_id === undefined ? null : Number(row.parent_id),
    template: row.template === null || row.template === undefined ? null : String(row.template),
    metaDescription: row.meta_description === null || row.meta_description === undefined ? null : String(row.meta_description),
    status: String(row.status ?? 'draft'),
    scheduledAt: storedTimestamp(row.scheduled_at),
    publishedAt: storedTimestamp(row.published_at),
    updatedAt: storedTimestamp(row.updated_at),
    blocks: parseStoredBlocks(row.blocks),
  }
}
