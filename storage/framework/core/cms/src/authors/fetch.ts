import type { RowOf } from '@stacksjs/database/runtime'

type AuthorJsonResponse = RowOf<'authors'>
import { getDb } from '../database'
import { cmsTableRef } from '../tables'

/**
 * Fetch an author by ID
 */
export async function fetchById(id: number): Promise<AuthorJsonResponse | undefined> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('authors'))
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()
}

/**
 * Fetch all authors
 */
export async function fetchAll(): Promise<AuthorJsonResponse[]> {
  const db = await getDb()
  return await db.selectFrom(cmsTableRef('authors')).selectAll().execute()
}

/**
 * Fetch authors by name
 */
export async function findByName(name: string): Promise<AuthorJsonResponse | undefined> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('authors'))
    .where('name', '=', name)
    .selectAll()
    .executeTakeFirst()
}

/**
 * Fetch authors by email
 */
export async function findByEmail(email: string): Promise<AuthorJsonResponse | undefined> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('authors'))
    .where('email', '=', email)
    .selectAll()
    .executeTakeFirst()
}

/**
 * Fetch author by UUID
 */
export async function findByUuid(uuid: string): Promise<AuthorJsonResponse | undefined> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('authors'))
    .where('uuid', '=', uuid)
    .selectAll()
    .executeTakeFirst()
}

/**
 * Fetch authors by user ID
 */
export async function findByUserId(userId: number): Promise<AuthorJsonResponse | undefined> {
  const db = await getDb()
  return await db
    .selectFrom(cmsTableRef('authors'))
    .where('user_id', '=', userId)
    .selectAll()
    .executeTakeFirst()
}
