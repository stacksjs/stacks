import type { CmsDatabaseHandle } from '../database'
import { getDb } from '../database'
import { formatDate } from '../dates'
import { cmsTableRef } from '../tables'

export type RevisionEntityType = 'page' | 'post'

export interface PageDocumentSnapshot {
  title: string
  blocks: string | null
  metaDescription: string | null
}

export interface PageRevisionRow {
  id: number
  page_id: number
  author_id: number | null
  revision: number
  title: string
  blocks: string | null
  meta_description: string | null
  note: string | null
  created_at: string | null
}

export interface PostDocumentSnapshot {
  title: string
  content?: string | null
  excerpt?: string | null
  slug?: string | null
  metaDescription?: string | null
}

export interface PostRevisionRow {
  id: number
  post_id: number
  author_id: number | null
  revision: number
  title: string
  content: string | null
  excerpt: string | null
  slug: string | null
  meta_description: string | null
  note: string | null
  created_at: string | null
}

export interface StoreRevisionOptions {
  authorId?: number | null
  note?: string | null
  keep?: number
  /** Optional active transaction handle to join instead of opening a nested transaction. */
  trx?: CmsDatabaseHandle
}

export interface FieldDiff {
  field: string
  before: string | null
  after: string | null
  changed: boolean
}

export interface LineDiffEntry {
  type: 'unchanged' | 'added' | 'removed'
  line: string
}

export interface RevisionDiff {
  changed: boolean
  changedFields: string[]
  fields: Record<string, FieldDiff>
  contentLines: LineDiffEntry[]
}

const PAGE_REVISION_COLUMNS = [
  'id',
  'page_id',
  'author_id',
  'revision',
  'title',
  'blocks',
  'meta_description',
  'note',
  'created_at',
] as const

const POST_REVISION_COLUMNS = [
  'id',
  'post_id',
  'author_id',
  'revision',
  'title',
  'content',
  'excerpt',
  'slug',
  'meta_description',
  'note',
  'created_at',
] as const

// Per-entity serialization queue prevents concurrent in-process saves on the
// same page or post from racing on `MAX(revision) + 1`, while the DB
// transaction + retry loop protects across processes.
const entityQueues = new Map<string, Promise<unknown>>()

async function withEntityLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = entityQueues.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.then(() => undefined, () => undefined)
  entityQueues.set(key, settled)

  try {
    return await run
  }
  finally {
    if (entityQueues.get(key) === settled)
      entityQueues.delete(key)
  }
}

function isRetryableRevisionConflict(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = (e?.message ?? '').toLowerCase()
  return e?.code === '23505'
    || e?.code === '40001'
    || msg.includes('unique constraint')
    || msg.includes('duplicate entry')
    || msg.includes('duplicate key')
    || msg.includes('database is locked')
    || msg.includes('sqlite_busy')
}

async function runAtomicRevisionWrite<T>(lockKey: string, task: () => Promise<T>, maxAttempts = 4): Promise<T> {
  return withEntityLock(lockKey, async () => {
    let lastError: unknown

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await task()
      }
      catch (error) {
        lastError = error

        if (attempt < maxAttempts && isRetryableRevisionConflict(error)) {
          await Bun.sleep(10 * attempt)
          continue
        }

        throw error
      }
    }

    throw lastError
  })
}

/**
 * Snapshot a page's CURRENT document before an overwrite. Callers pass the
 * pre-update state; the row records what the save replaced, so "restore
 * revision N" recovers exactly what the editor saw before save N+1.
 * Runs inside a transaction with retry protection to avoid concurrent
 * revision-number races, and prunes to the newest `keep` revisions per page.
 */
export async function storeRevision(
  pageId: number,
  snapshot: PageDocumentSnapshot,
  options: StoreRevisionOptions = {},
): Promise<number> {
  const keep = Math.max(1, options.keep ?? 50)

  const writeRevision = async (trx: CmsDatabaseHandle): Promise<number> => {
    const latest = await trx
      .selectFrom(cmsTableRef('page_revisions'))
      .where('page_id', '=', pageId)
      .select(['revision'])
      .orderBy('revision', 'desc')
      .limit(1)
      .executeTakeFirst() as { revision: number } | undefined

    const revision = Number(latest?.revision ?? 0) + 1
    const now = formatDate(new Date())

    await trx
      .insertInto(cmsTableRef('page_revisions'))
      .values({
        page_id: pageId,
        author_id: options.authorId ?? null,
        revision,
        title: snapshot.title,
        blocks: snapshot.blocks,
        meta_description: snapshot.metaDescription,
        note: options.note ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute()

    const stale = await trx
      .selectFrom(cmsTableRef('page_revisions'))
      .where('page_id', '=', pageId)
      .select(['id'])
      .orderBy('revision', 'desc')
      .offset(keep)
      .limit(1000)
      .execute() as { id: number }[]

    if (stale.length > 0) {
      await trx
        .deleteFrom(cmsTableRef('page_revisions'))
        .where('id', 'in', stale.map(row => row.id))
        .execute()
    }

    return revision
  }

  if (options.trx) {
    return await writeRevision(options.trx)
  }

  const db = await getDb()
  return runAtomicRevisionWrite(`page:${pageId}`, async () => {
    return await db.transaction(writeRevision)
  })
}

export async function fetchRevisions(pageId: number, limit = 50): Promise<PageRevisionRow[]> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('page_revisions'))
    .where('page_id', '=', pageId)
    .select([...PAGE_REVISION_COLUMNS])
    .orderBy('revision', 'desc')
    .limit(limit)
    .execute() as unknown as PageRevisionRow[]
}

/**
 * Copy a revision's document back onto its page. The page's current state is
 * snapshotted first, so a restore is itself undoable.
 */
export async function restoreRevision(revisionId: number, options: { authorId?: number | null } = {}): Promise<void> {
  const db = await getDb()

  const revision = await db
    .selectFrom(cmsTableRef('page_revisions'))
    .where('id', '=', revisionId)
    .select([...PAGE_REVISION_COLUMNS])
    .executeTakeFirst() as PageRevisionRow | undefined

  if (!revision)
    throw new Error(`Page revision ${revisionId} not found`)

  const page = await db
    .selectFrom(cmsTableRef('pages'))
    .where('id', '=', revision.page_id)
    .select(['id', 'title', 'blocks', 'meta_description'])
    .executeTakeFirst() as { id: number, title: string, blocks: string | null, meta_description: string | null } | undefined

  if (!page)
    throw new Error(`Page ${revision.page_id} not found for revision ${revisionId}`)

  await storeRevision(page.id, {
    title: page.title,
    blocks: page.blocks,
    metaDescription: page.meta_description,
  }, { authorId: options.authorId, note: `before restoring revision ${revision.revision}` })

  await db
    .updateTable(cmsTableRef('pages'))
    .set({
      title: revision.title,
      blocks: revision.blocks,
      meta_description: revision.meta_description,
      updated_at: formatDate(new Date()),
    })
    .where('id', '=', page.id)
    .execute()
}

/**
 * Snapshot a post's CURRENT state before an overwrite.
 */
export async function storePostRevision(
  postId: number,
  snapshot: PostDocumentSnapshot,
  options: StoreRevisionOptions = {},
): Promise<number> {
  const db = await getDb()
  const keep = Math.max(1, options.keep ?? 50)

  return runAtomicRevisionWrite(`post:${postId}`, async () => {
    return await db.transaction(async (trx) => {
      const latest = await trx
        .selectFrom(cmsTableRef('post_revisions'))
        .where('post_id', '=', postId)
        .select(['revision'])
        .orderBy('revision', 'desc')
        .limit(1)
        .executeTakeFirst() as { revision: number } | undefined

      const revision = Number(latest?.revision ?? 0) + 1
      const now = formatDate(new Date())

      await trx
        .insertInto(cmsTableRef('post_revisions'))
        .values({
          post_id: postId,
          author_id: options.authorId ?? null,
          revision,
          title: snapshot.title,
          content: snapshot.content ?? null,
          excerpt: snapshot.excerpt ?? null,
          slug: snapshot.slug ?? null,
          meta_description: snapshot.metaDescription ?? null,
          note: options.note ?? null,
          created_at: now,
          updated_at: now,
        })
        .execute()

      const stale = await trx
        .selectFrom(cmsTableRef('post_revisions'))
        .where('post_id', '=', postId)
        .select(['id'])
        .orderBy('revision', 'desc')
        .offset(keep)
        .limit(1000)
        .execute() as { id: number }[]

      if (stale.length > 0) {
        await trx
          .deleteFrom(cmsTableRef('post_revisions'))
          .where('id', 'in', stale.map(row => row.id))
          .execute()
      }

      return revision
    })
  })
}

export async function listPostRevisions(postId: number, limit = 50): Promise<PostRevisionRow[]> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('post_revisions'))
    .where('post_id', '=', postId)
    .select([...POST_REVISION_COLUMNS])
    .orderBy('revision', 'desc')
    .limit(limit)
    .execute() as unknown as PostRevisionRow[]
}

/** Alias matching `fetchRevisions` naming for posts. */
export const fetchPostRevisions: typeof listPostRevisions = listPostRevisions

/**
 * Restore a post to a previous revision. Snapshots the current post first so
 * the restore is itself undoable.
 */
export async function restorePostRevision(revisionId: number, options: { authorId?: number | null } = {}): Promise<void> {
  const db = await getDb()

  const revision = await db
    .selectFrom(cmsTableRef('post_revisions'))
    .where('id', '=', revisionId)
    .select([...POST_REVISION_COLUMNS])
    .executeTakeFirst() as PostRevisionRow | undefined

  if (!revision)
    throw new Error(`Post revision ${revisionId} not found`)

  const post = await db
    .selectFrom(cmsTableRef('posts'))
    .where('id', '=', revision.post_id)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!post)
    throw new Error(`Post ${revision.post_id} not found for revision ${revisionId}`)

  await storePostRevision(Number(post.id), {
    title: String(post.title ?? ''),
    content: post.content != null ? String(post.content) : null,
    excerpt: post.excerpt != null ? String(post.excerpt) : null,
    slug: post.slug != null ? String(post.slug) : null,
    metaDescription: post.meta_description != null ? String(post.meta_description) : null,
  }, { authorId: options.authorId, note: `before restoring revision ${revision.revision}` })

  const updateSet: Record<string, unknown> = {
    title: revision.title,
    updated_at: formatDate(new Date()),
  }
  if ('content' in post)
    updateSet.content = revision.content
  if ('excerpt' in post)
    updateSet.excerpt = revision.excerpt
  if ('slug' in post && revision.slug !== null)
    updateSet.slug = revision.slug
  if ('meta_description' in post)
    updateSet.meta_description = revision.meta_description

  await db
    .updateTable(cmsTableRef('posts'))
    .set(updateSet)
    .where('id', '=', Number(post.id))
    .execute()
}

/**
 * Generalized entity revision store for both pages and posts.
 */
export async function storeEntityRevision(
  entityType: 'page',
  entityId: number,
  snapshot: PageDocumentSnapshot,
  options?: StoreRevisionOptions,
): Promise<number>
export async function storeEntityRevision(
  entityType: 'post',
  entityId: number,
  snapshot: PostDocumentSnapshot,
  options?: StoreRevisionOptions,
): Promise<number>
export async function storeEntityRevision(
  entityType: RevisionEntityType,
  entityId: number,
  snapshot: PageDocumentSnapshot | PostDocumentSnapshot,
  options?: StoreRevisionOptions,
): Promise<number>
export async function storeEntityRevision(
  entityType: RevisionEntityType,
  entityId: number,
  snapshot: PageDocumentSnapshot | PostDocumentSnapshot,
  options: StoreRevisionOptions = {},
): Promise<number> {
  if (entityType === 'post')
    return storePostRevision(entityId, snapshot as PostDocumentSnapshot, options)

  return storeRevision(entityId, snapshot as PageDocumentSnapshot, options)
}

export async function listEntityRevisions(
  entityType: 'page',
  entityId: number,
  limit?: number,
): Promise<PageRevisionRow[]>
export async function listEntityRevisions(
  entityType: 'post',
  entityId: number,
  limit?: number,
): Promise<PostRevisionRow[]>
export async function listEntityRevisions(
  entityType: RevisionEntityType,
  entityId: number,
  limit?: number,
): Promise<PageRevisionRow[] | PostRevisionRow[]>
export async function listEntityRevisions(
  entityType: RevisionEntityType,
  entityId: number,
  limit = 50,
): Promise<PageRevisionRow[] | PostRevisionRow[]> {
  if (entityType === 'post')
    return listPostRevisions(entityId, limit)

  return fetchRevisions(entityId, limit)
}

export async function restoreEntityRevision(
  entityType: RevisionEntityType,
  revisionId: number,
  options: { authorId?: number | null } = {},
): Promise<void> {
  if (entityType === 'post')
    return restorePostRevision(revisionId, options)

  return restoreRevision(revisionId, options)
}

function normalizeComparable(value: unknown): string | null {
  if (value === undefined || value === null)
    return null

  return String(value)
}

function formatBodyForLineDiff(rev: Record<string, unknown>): string {
  if (rev.content !== undefined && rev.content !== null)
    return String(rev.content)

  if (rev.blocks !== undefined && rev.blocks !== null) {
    const raw = String(rev.blocks)

    try {
      return JSON.stringify(JSON.parse(raw), null, 2)
    }
    catch {
      return raw
    }
  }

  return ''
}

function computeLineDiff(beforeText: string, afterText: string): LineDiffEntry[] {
  const a = beforeText === '' ? [] : beforeText.split('\n')
  const b = afterText === '' ? [] : afterText.split('\n')

  const m = a.length
  const n = b.length

  // Guard against huge quadratic DP tables; fall back to block diff on giant documents.
  if (m * n > 250_000) {
    return [
      ...a.map(line => ({ type: 'removed' as const, line })),
      ...b.map(line => ({ type: 'added' as const, line })),
    ]
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => 0))

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j])
        dp[i]![j] = dp[i + 1]![j + 1]! + 1
      else
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }

  const entries: LineDiffEntry[] = []
  let i = 0
  let j = 0

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      entries.push({ type: 'unchanged', line: a[i]! })
      i++
      j++
    }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      entries.push({ type: 'removed', line: a[i]! })
      i++
    }
    else {
      entries.push({ type: 'added', line: b[j]! })
      j++
    }
  }

  while (i < m) {
    entries.push({ type: 'removed', line: a[i]! })
    i++
  }

  while (j < n) {
    entries.push({ type: 'added', line: b[j]! })
    j++
  }

  return entries
}

/**
 * Compare two revisions (page or post) field-by-field and produce a line diff
 * of their primary body (`content` for posts, pretty-printed `blocks` for pages).
 */
export function diffRevisions(
  revA: Partial<PageRevisionRow & PostRevisionRow>,
  revB: Partial<PageRevisionRow & PostRevisionRow>,
): RevisionDiff {
  const a = revA as Record<string, unknown>
  const b = revB as Record<string, unknown>

  const candidateFields = ['title', 'slug', 'excerpt', 'meta_description', 'blocks', 'content']
  const fields: Record<string, FieldDiff> = {}
  const changedFields: string[] = []

  for (const field of candidateFields) {
    if (!(field in a) && !(field in b))
      continue

    const before = normalizeComparable(a[field])
    const after = normalizeComparable(b[field])
    const changed = before !== after
    fields[field] = { field, before, after, changed }
    if (changed)
      changedFields.push(field)
  }

  const contentLines = computeLineDiff(formatBodyForLineDiff(a), formatBodyForLineDiff(b))

  return {
    changed: changedFields.length > 0,
    changedFields,
    fields,
    contentLines,
  }
}
