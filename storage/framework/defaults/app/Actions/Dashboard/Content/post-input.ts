import type { DatabaseExecutor } from '@stacksjs/database/runtime'
import type { RequestInstance } from '@stacksjs/types'
import { InputValidationError, parseBooleanInput, positiveIdOrNull } from '@stacksjs/validation/input'
import { db } from '@stacksjs/database/runtime'
import { insertedId, str, timestamp } from './content-input'

export { insertedId, timestamp }

export type PostInputStatus = 'published' | 'draft' | 'archived'

export interface PostPayload {
  title: string
  excerpt: string
  content: string
  poster: string
  status: PostInputStatus
  authorId: number | null
  featured: boolean
  categoryIds?: number[]
  tagIds?: number[]
}

/**
 * The `posts` table has a CHECK constraint on ('published', 'draft', 'archived'),
 * so anything else — including a capitalized 'Draft' — fails the insert. Fold
 * casing and fall back to 'draft' rather than letting a bad value reach SQL.
 */
export function normalizeStatus(value: unknown): PostInputStatus {
  const status = str(value).trim().toLowerCase()

  return status === 'published' || status === 'archived' ? status : 'draft'
}

/**
 * A post only carries a `published_at` while it is published.
 *
 * An already-published post keeps its original timestamp so re-saving doesn't
 * silently republish it, and unpublishing clears the date instead of leaving a
 * stale one behind.
 */
export function publishedAtFor(status: string, existing: string | null, now: string): string | null {
  if (status !== 'published')
    return null

  return existing || now
}

/** Reads a post row back after a write — see `findRow` for why writes re-select. */
export async function findPost(id: number, database: DatabaseExecutor = db): Promise<unknown> {
  return await database.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirst()
}

function ids(value: unknown, field: string): number[] | undefined | { message: string } {
  if (value === undefined)
    return undefined

  const values = Array.isArray(value) ? value : [value]
  const unique = new Set<number>()

  for (const entry of values) {
    const id = positiveIdOrNull(entry)
    if (!id)
      return { message: `Invalid ${field} id.` }

    unique.add(id)
    if (unique.size > 50)
      return { message: `Select at most 50 distinct ${field} IDs.` }
  }

  return [...unique].slice(0, 50)
}

export function invalidPostContent(payload: PostPayload): string | null {
  if (payload.title.length < 3 || payload.title.length > 255)
    return 'Title must be between 3 and 255 characters.'
  if (payload.content.trim().length < 10 || payload.content.length > 100000)
    return 'Content must be between 10 and 100000 characters.'
  if (payload.excerpt && (payload.excerpt.trim().length < 10 || payload.excerpt.length > 500))
    return 'Excerpt must be between 10 and 500 characters when provided.'

  if (payload.poster) {
    try {
      const url = new URL(payload.poster)
      if (url.protocol !== 'http:' && url.protocol !== 'https:')
        return 'Poster must use an http or https URL.'
    }
    catch {
      return 'Poster must be a valid URL.'
    }
  }

  return null
}

export async function invalidPostReference(payload: PostPayload, database: DatabaseExecutor = db): Promise<string | null> {
  const [author, categoryRows, tagRows] = await Promise.all([
    payload.authorId
      ? database.selectFrom('authors').select(['id']).where('id', '=', payload.authorId).executeTakeFirst()
      : Promise.resolve(undefined),
    payload.categoryIds?.length
      ? database.selectFrom('categorizables').where('categorizable_type', '=', 'posts').whereIn('id', payload.categoryIds).select(['id']).execute()
      : Promise.resolve([]),
    payload.tagIds?.length
      ? database.selectFrom('tags').whereIn('id', payload.tagIds).select(['id']).execute()
      : Promise.resolve([]),
  ])

  if (payload.authorId && !author)
    return 'The selected author does not exist.'
  if (payload.categoryIds && categoryRows.length !== payload.categoryIds.length)
    return 'One or more selected categories do not exist.'
  if (payload.tagIds && tagRows.length !== payload.tagIds.length)
    return 'One or more selected tags do not exist.'

  return null
}

async function replacePostPivot(
  database: DatabaseExecutor,
  table: 'categorizable_models' | 'taggable_models',
  foreignKey: 'category_id' | 'tag_id',
  ownerKey: 'categorizable_id' | 'taggable_id',
  typeKey: 'categorizable_type' | 'taggable_type',
  postId: number,
  relatedIds: number[],
  now: string,
): Promise<void> {
  await database
    .deleteFrom(table)
    .where(ownerKey, '=', postId)
    .where(typeKey, '=', 'posts')
    .execute()

  if (relatedIds.length === 0)
    return

  await database
    .insertInto(table)
    .values(relatedIds.map(relatedId => ({
      [foreignKey]: relatedId,
      [ownerKey]: postId,
      [typeKey]: 'posts',
      created_at: now,
      updated_at: now,
    })))
    .execute()
}

/** Replaces only supplied post pivot sets on the caller's database or transaction. */
export async function syncPostRelations(database: DatabaseExecutor, postId: number, payload: Pick<PostPayload, 'categoryIds' | 'tagIds'>): Promise<void> {
  const now = timestamp()
  if (payload.categoryIds)
    await replacePostPivot(database, 'categorizable_models', 'category_id', 'categorizable_id', 'categorizable_type', postId, payload.categoryIds, now)
  if (payload.tagIds)
    await replacePostPivot(database, 'taggable_models', 'tag_id', 'taggable_id', 'taggable_type', postId, payload.tagIds, now)
}

/** Removes both post pivot sets on the caller's database or transaction. */
export async function detachPostRelations(database: DatabaseExecutor, postId: number): Promise<void> {
  await database
    .deleteFrom('categorizable_models')
    .where('categorizable_id', '=', postId)
    .where('categorizable_type', '=', 'posts')
    .execute()
  await database
    .deleteFrom('taggable_models')
    .where('taggable_id', '=', postId)
    .where('taggable_type', '=', 'posts')
    .execute()
}

/** Maps a dashboard request body onto the writable post columns. */
export function postPayload(request: RequestInstance): PostPayload | { message: string } {
  for (const field of ['title', 'content', 'body', 'excerpt', 'poster']) {
    const value = request.get(field)
    if (value != null && typeof value !== 'string')
      return { message: `${field} must be text.` }
  }

  const status = request.get('status')
  if (status !== undefined && (typeof status !== 'string' || !['draft', 'published', 'archived'].includes(status.trim().toLowerCase())))
    return { message: 'Status must be draft, published or archived.' }

  let featured: boolean

  try {
    const value = request.get('featured')
    featured = parseBooleanInput(value === undefined ? request.get('is_featured') : value, 'Featured') ?? false
  }
  catch (error) {
    if (error instanceof InputValidationError)
      return { message: error.message }

    throw error
  }

  const author = request.get('authorId') ?? request.get('author_id')
  const authorId = positiveIdOrNull(author)
  if (author != null && author !== '' && !authorId)
    return { message: 'Invalid author id.' }

  const categoryIds = ids(request.get('categoryIds') ?? request.get('category_ids'), 'category')
  if (categoryIds && 'message' in categoryIds)
    return categoryIds

  const tagIds = ids(request.get('tagIds') ?? request.get('tag_ids'), 'tag')
  if (tagIds && 'message' in tagIds)
    return tagIds

  return {
    title: str(request.get('title')).trim(),
    excerpt: str(request.get('excerpt')),
    content: str(request.get('content') || request.get('body')),
    poster: str(request.get('poster')),
    status: normalizeStatus(status),
    authorId,
    featured,
    categoryIds,
    tagIds,
  }
}
