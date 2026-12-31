import type { RowOf } from '@stacksjs/database/runtime'

type AuthorJsonResponse = RowOf<'authors'>
import { getDb } from '../database'
import { cmsTableRef } from '../tables'

/**
 * Delete an author by ID
 *
 * @param id The ID of the author to delete
 * @returns The deleted author record
 */
export async function destroy(id: number): Promise<AuthorJsonResponse> {
  const db = await getDb()

  try {
    const result = await db
      .deleteFrom(cmsTableRef('authors'))
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result) {
      throw new Error(`Author with ID ${id} not found`)
    }

    return result
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Author with ID ${id} not found`)

    throw error
  }
}

/**
 * Delete multiple authors by IDs
 *
 * @param ids Array of author IDs to delete
 * @returns The number of deleted authors
 */
export async function destroyMany(ids: number[]): Promise<number> {
  const db = await getDb()

  try {
    const result = await db
      .deleteFrom(cmsTableRef('authors'))
      .where('id', 'in', ids)
      .execute()

    return Number(result) || 0
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to delete authors: ${error.message}`)

    throw error
  }
}
