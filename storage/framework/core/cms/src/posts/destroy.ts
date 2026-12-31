import { getDb } from '../database'
import { affectedRows } from '../results'
import { cmsTableRef } from '../tables'
import { fetchById } from './fetch'

/**
 * Delete a post by ID
 *
 * @param id The ID of the post to delete
 * @returns True if the deletion was successful, false otherwise
 */
export async function destroy(id: number): Promise<boolean> {
  const db = await getDb()

  try {
    // First check if the post exists
    const post = await fetchById(id)

    if (!post) {
      throw new Error(`Post with ID ${id} not found`)
    }

    const result = await db
      .deleteFrom(cmsTableRef('posts'))
      .where('id', '=', id)
      .executeTakeFirst()

    return affectedRows(result, 'numDeletedRows') > 0
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to delete post: ${error.message}`)
    }

    throw error
  }
}

/**
 * Bulk delete multiple posts
 *
 * @param ids Array of post IDs to delete
 * @returns Number of posts successfully deleted
 */
export async function bulkDestroy(ids: number[]): Promise<number> {
  const db = await getDb()
  if (!ids.length)
    return 0

  try {
    // First verify which posts actually exist
    const existingPosts = await db
      .selectFrom(cmsTableRef('posts'))
      .select(['id'])
      .where('id', 'in', ids)
      .execute()

    const existingIds = existingPosts.map((post: Record<string, unknown>) => post.id as number)

    if (!existingIds.length)
      return 0

    // Deleted one at a time: the query builder's delete grammar does not
    // support an `in` predicate (it renders invalid SQL).
    let deleted = 0

    for (const existingId of existingIds) {
      const result = await db
        .deleteFrom(cmsTableRef('posts'))
        .where('id', '=', existingId)
        .executeTakeFirst()

      deleted += affectedRows(result, 'numDeletedRows')
    }

    return deleted
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to delete posts in bulk: ${error.message}`)
    }

    throw error
  }
}
