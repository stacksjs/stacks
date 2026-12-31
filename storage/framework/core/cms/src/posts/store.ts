import type { RowOf } from '@stacksjs/database/runtime'

type PostJsonResponse = RowOf<'posts'>
type NewPost = Partial<PostJsonResponse>
import { randomUUIDv7 } from 'bun'
import { getDb } from '../database'
import { formatDate } from '../dates'
import { insertedId, isRow } from '../results'
import { cmsTableRef } from '../tables'
import { fetchById } from './fetch'

// Must match the CHECK constraint on posts.status.
export const POST_STATUS_DRAFT = 'draft'
export const POST_STATUS_PUBLISHED = 'published'
export const POST_STATUS_SCHEDULED = 'scheduled'
export const POST_STATUS_ARCHIVED = 'archived'

/**
 * Create a new post
 *
 * @param data The post data to create
 * @returns The created post record
 */
export async function store(data: NewPost & { body?: string, category?: string }): Promise<PostJsonResponse & { body?: string, category?: string }> {
  const db = await getDb()

  try {
    if (!data.title || (typeof data.title === 'string' && data.title.trim() === '')) {
      throw new Error('Post title is required')
    }

    // Map body -> content if body is provided and content is not
    const content = data.content || data.body

    const d = data as Record<string, unknown>
    const status = data.status || POST_STATUS_DRAFT

    const postData: Record<string, unknown> = {
      author_id: d.author_id,
      uuid: randomUUIDv7(),
      title: data.title,
      poster: data.poster,
      content,
      excerpt: data.excerpt,
      // Yes or no. This stored the current time for a featured post, which
      // read as featured by accident and is not a boolean any database takes.
      is_featured: d.is_featured === undefined || d.is_featured === null ? undefined : Boolean(d.is_featured),
      views: data.views || 0,
      // Only published posts carry a publish date; a draft must not be stamped.
      published_at: d.published_at ?? (status === POST_STATUS_PUBLISHED ? Date.now() : undefined),
      status,
    }

    const result = await db
      .insertInto(cmsTableRef('posts'))
      .values(postData)
      .returningAll()
      .executeTakeFirst()

    if (isRow<PostJsonResponse>(result))
      return result

    // The SQLite driver ignores RETURNING, so re-select the row it wrote.
    const id = insertedId(result)
    const post = id === undefined ? undefined : await fetchById(id)

    if (!post)
      throw new Error('Failed to create post')

    return post
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to create post: ${error.message}`)

    throw error
  }
}

/**
 * Attach related records to a post through a pivot table
 *
 * @param postId The ID of the post to attach records to
 * @param tableName The name of the pivot table (e.g., 'categorizable_models', 'taggable')
 * @param ids Array of IDs to attach
 * @returns Promise<void>
 */
export async function attach(
  postId: number,
  tableName: 'categorizable_models' | 'taggable_models',
  ids: number[],
): Promise<void> {
  const db = await getDb()

  try {
    // Get the foreign key names based on the table name
    const postForeignKey = tableName === 'categorizable_models' ? 'categorizable_id' : 'taggable_id'
    const postTypeField = tableName === 'categorizable_models' ? 'categorizable_type' : 'taggable_type'
    const tablePrimary = tableName === 'categorizable_models' ? 'category_id' : 'tag_id'

    // Prepare the data for insertion
    const pivotData = [...new Set(ids)].map((id: number) => ({
      [tablePrimary]: id,
      [postForeignKey]: postId,
      [postTypeField]: 'posts',
      created_at: formatDate(new Date()),
      updated_at: formatDate(new Date()),
    }))

    for (const data of pivotData) {
      await db
        .insertInto(cmsTableRef(tableName))
        .values(data)
        .execute()
    }
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to attach records: ${error.message}`)

    throw error
  }
}

/**
 * Detach related records from a post through a pivot table
 *
 * @param postId The ID of the post to detach records from
 * @param tableName The name of the pivot table (e.g., 'categorizable_models', 'taggable')
 * @param ids Optional array of IDs to detach. If not provided, all related records will be detached
 * @returns Promise<void>
 */
export async function detach(
  postId: number,
  tableName: 'categorizable_models' | 'taggable_models',
  ids?: number[],
): Promise<void> {
  const db = await getDb()

  try {
    // Get the foreign key names based on the table name
    const postForeignKey = tableName === 'categorizable_models' ? 'categorizable_id' : 'taggable_id'
    const postTypeField = tableName === 'categorizable_models' ? 'categorizable_type' : 'taggable_type'
    const relatedForeignKey = tableName === 'categorizable_models' ? 'category_id' : 'tag_id'

    // Build the delete query
    const query = db
      .deleteFrom(cmsTableRef(tableName))
      .where(postForeignKey, '=', postId)
      .where(postTypeField, '=', 'posts')

    if (ids) {
      for (const relatedId of ids) {
        await db
          .deleteFrom(cmsTableRef(tableName))
          .where(postForeignKey, '=', postId)
          .where(postTypeField, '=', 'posts')
          .where(relatedForeignKey, '=', relatedId)
          .execute()
      }

      return
    }

    await query.execute()
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to detach records: ${error.message}`)

    throw error
  }
}

/**
 * Synchronize related records for a post through a pivot table
 * This will detach relationships not in the new set and attach only new relationships
 *
 * @param postId The ID of the post to sync records for
 * @param tableName The name of the pivot table (e.g., 'categorizable_models', 'taggable')
 * @param ids Array of IDs to sync
 * @returns Promise<void>
 */
export async function sync(
  postId: number,
  tableName: 'categorizable_models' | 'taggable_models',
  ids: number[],
): Promise<void> {
  const db = await getDb()

  try {
    // Get the foreign key names based on the table name
    const postForeignKey = tableName === 'categorizable_models' ? 'categorizable_id' : 'taggable_id'
    const postTypeField = tableName === 'categorizable_models' ? 'categorizable_type' : 'taggable_type'
    const relatedForeignKey = tableName === 'categorizable_models' ? 'category_id' : 'tag_id'

    await db.transaction(async (tx) => {
      // Get existing relationships
      const existingRelations = await tx
        .selectFrom(cmsTableRef(tableName))
        .select([relatedForeignKey])
        .where(postForeignKey, '=', postId)
        .where(postTypeField, '=', 'posts')
        .execute()

      const existingIds = new Set<number>(existingRelations.map((rel: Record<string, unknown>) => Number(rel[relatedForeignKey])))
      const requestedIds = new Set(ids)

      // Find IDs to remove (in existing but not in new set)
      const idsToRemove = [...existingIds].filter(id => !requestedIds.has(id))

      // Find IDs to add (in new set but not in existing)
      const idsToAdd = [...requestedIds].filter(id => !existingIds.has(id))

      // Remove relationships that are no longer needed
      if (idsToRemove.length > 0) {
        for (const relatedId of idsToRemove) {
          await tx
            .deleteFrom(cmsTableRef(tableName))
            .where(postForeignKey, '=', postId)
            .where(postTypeField, '=', 'posts')
            .where(relatedForeignKey, '=', relatedId)
            .execute()
        }
      }

      // Add new relationships
      if (idsToAdd.length > 0) {
        const pivotData = idsToAdd.map(id => ({
          [relatedForeignKey]: id,
          [postForeignKey]: postId,
          [postTypeField]: 'posts',
          created_at: formatDate(new Date()),
          updated_at: formatDate(new Date()),
        }))

        await tx
          .insertInto(cmsTableRef(tableName))
          .values(pivotData)
          .execute()
      }
    })
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to sync records: ${error.message}`)

    throw error
  }
}
