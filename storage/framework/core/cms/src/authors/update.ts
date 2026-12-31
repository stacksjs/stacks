import type { RowOf } from '@stacksjs/database/runtime'

type AuthorJsonResponse = RowOf<'authors'>
type NewAuthor = Partial<AuthorJsonResponse>
import { HttpError } from '@stacksjs/error-handling/http-error'
import { isUniqueViolation } from '@stacksjs/error-handling/unique-violation'
import { getDb } from '../database'
import { formatDate } from '../dates'
import { isRow } from '../results'
import { cmsTableRef } from '../tables'
import { fetchById } from './fetch'

/**
 * Update an existing author
 *
 * @param id The ID of the author to update
 * @param data The author data to update
 * @returns The updated author record
 */
export async function update(id: number, data: Partial<NewAuthor>): Promise<AuthorJsonResponse | undefined> {
  const db = await getDb()

  try {
    const updateData = {
      ...data,
      updated_at: formatDate(new Date()),
    }

    const result = await db
      .updateTable(cmsTableRef('authors'))
      .set(updateData)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    // SQLite ignores RETURNING on UPDATE, so re-select by the known id.
    if (isRow<AuthorJsonResponse>(result))
      return result

    return await fetchById(id)
  }
  catch (error) {
    if (error instanceof HttpError)
      throw error
    // Duplicate authors.email on update (#1957).
    if (isUniqueViolation(error))
      throw new HttpError(409, 'An author with this email already exists')
    if (error instanceof Error)
      throw new TypeError(`Failed to update author: ${error.message}`)

    throw error
  }
}
