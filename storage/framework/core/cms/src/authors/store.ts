import type { RowOf } from '@stacksjs/database/runtime'

type AuthorJsonResponse = RowOf<'authors'>
type NewAuthor = Partial<AuthorJsonResponse>
import { randomUUIDv7 } from 'bun'
import { HttpError } from '@stacksjs/error-handling/http-error'
import { isUniqueViolation } from '@stacksjs/error-handling/unique-violation'
import { getDb } from '../database'
import { formatDate } from '../dates'
import { resolveWrittenRow } from '../results'
import { cmsTable, cmsTableRef } from '../tables'

interface AuthorData {
  name: string
  email: string
}

/**
 * Find an existing author by email, or create a new one if not found
 *
 * @param data The author data to find or create
 * @returns The found or created author record
 */
export async function findOrCreate(data: AuthorData): Promise<AuthorJsonResponse> {
  const db = await getDb()

  try {
    // By email only. Two people can share a name, and matching on it gave the
    // second one the first one's author record, and their posts with it.
    const existingAuthor = data.email
      ? await db
          .selectFrom(cmsTableRef('authors'))
          .where('email', '=', data.email)
          .selectAll()
          .executeTakeFirst()
      : undefined

    // If author exists, return it
    if (existingAuthor)
      return existingAuthor

    // Look up or create the associated user
    let user = await db
      .selectFrom('users')
      .where('email', '=', data.email)
      .selectAll()
      .executeTakeFirst()

    if (!user) {
      // Create a new user if one doesn't exist
      const result = await db
        .insertInto('users')
        .values({
          email: data.email,
          name: data.name,
          password: randomUUIDv7(),
          uuid: randomUUIDv7(),
          created_at: formatDate(new Date()),
          updated_at: formatDate(new Date()),
        })
        .returningAll()
        .executeTakeFirst()

      user = await resolveWrittenRow(db, 'users', result)

      if (!user)
        throw new Error('Failed to create user')
    }

    // Create a new author with the user_id
    const authorData = {
      user_id: (user as Record<string, unknown>).id as number,
      name: data.name,
      email: data.email,
      created_at: formatDate(new Date()),
      updated_at: formatDate(new Date()),
    }

    const result = await db
      .insertInto(cmsTableRef('authors'))
      .values(authorData)
      .returningAll()
      .executeTakeFirst()

    const author = await resolveWrittenRow<AuthorJsonResponse>(db, cmsTable('authors'), result)

    if (!author)
      throw new Error('Failed to create author')

    return author
  }
  catch (error) {
    if (error instanceof HttpError)
      throw error
    // A concurrent insert can lose the find-then-insert race on the
    // authors.email / users.email unique index (#1957).
    if (isUniqueViolation(error))
      throw new HttpError(409, 'An author with this email already exists')
    if (error instanceof Error)
      throw new TypeError(`Failed to find or create author: ${error.message}`)

    throw error
  }
}

/**
 * Find or create an author by email
 *
 * @param data The author data to find or create
 * @returns The found or created author record
 */
export async function store(data: NewAuthor): Promise<AuthorJsonResponse> {
  const db = await getDb()

  try {
    // By email only. Two people can share a name, and matching on it gave the
    // second one the first one's author record, and their posts with it.
    const existingAuthor = data.email
      ? await db
          .selectFrom(cmsTableRef('authors'))
          .where('email', '=', data.email)
          .selectAll()
          .executeTakeFirst()
      : undefined

    // If author exists, return it
    if (existingAuthor)
      return existingAuthor

    // If no existing author, create a new one
    const authorData = {
      user_id: data.user_id,
      name: data.name,
      email: data.email,
      created_at: formatDate(new Date()),
      updated_at: formatDate(new Date()),
    }

    const result = await db
      .insertInto(cmsTableRef('authors'))
      .values(authorData)
      .returningAll()
      .executeTakeFirst()

    const author = await resolveWrittenRow<AuthorJsonResponse>(db, cmsTable('authors'), result)

    if (!author)
      throw new Error('Failed to create author')

    return author
  }
  catch (error) {
    if (error instanceof HttpError)
      throw error
    if (isUniqueViolation(error))
      throw new HttpError(409, 'An author with this email already exists')
    if (error instanceof Error)
      throw new TypeError(`Failed to find or create author: ${error.message}`)

    throw error
  }
}
