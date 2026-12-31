import type { CategorizableTable } from '@stacksjs/orm'
import { getDb } from '../database'
import { sqlDateTime } from '../dates'
import { pageOfRows } from '../page'
import { resolveWrittenRow } from '../results'

/**
 * Fetch a category by ID
 */
export async function fetchById(id: number): Promise<CategorizableTable | undefined> {
  const db = await getDb()
  return await db
    .selectFrom('categorizables')
    .where('id', '=', id)
    .where('is_active', '=', true)
    .selectAll()
    .executeTakeFirst() as unknown as CategorizableTable | undefined
}

/**
 * Fetch all categories
 */
export async function fetchAll(limit?: number, offset?: number): Promise<CategorizableTable[]> {
  const db = await getDb()
  return await pageOfRows(db.selectFrom('categorizables').selectAll(), limit, offset).execute() as unknown as CategorizableTable[]
}

/**
 * Fetch categories by name
 */
export async function fetchByName(name: string): Promise<CategorizableTable[]> {
  const db = await getDb()
  return await db
    .selectFrom('categorizables')
    .where('name', '=', name)
    .where('is_active', '=', true)
    .selectAll()
    .execute() as unknown as CategorizableTable[]
}

/**
 * Fetch category by slug
 */
export async function fetchBySlug(slug: string): Promise<CategorizableTable | undefined> {
  const db = await getDb()
  return await db
    .selectFrom('categorizables')
    .where('slug', '=', slug)
    .where('is_active', '=', true)
    .selectAll()
    .executeTakeFirst() as unknown as CategorizableTable | undefined
}

/**
 * Fetch categories with posts
 */
export async function fetchWithPosts(id: number): Promise<CategorizableTable | undefined> {
  const db = await getDb()
  return await db
    .selectFrom('categorizables')
    .where('id', '=', id)
    .where('is_active', '=', true)
    .selectAll()
    .executeTakeFirst() as unknown as CategorizableTable | undefined
}

/**
 * Find a category by name or create it if it doesn't exist
 *
 * @param name The name of the category to find or create
 * @param categorizableType Type of the categorizable entity
 * @param description Optional description for the category
 * @returns The existing or newly created category
 */
export async function firstOrCreate(
  name: string,
  categorizableType: string,
  description?: string,
): Promise<CategorizableTable> {
  const db = await getDb()

  try {
    // First try to find the category by name
    const existingCategory = await db
      .selectFrom('categorizables')
      .selectAll()
      .where('name', '=', name)
      .executeTakeFirst()

    if (existingCategory) {
      return existingCategory as unknown as CategorizableTable
    }

    // If category doesn't exist, create it
    const { slugCandidates } = await import('@stacksjs/orm')
    const categoryData = {
      name,
      slug: slugCandidates(name, name)[0]!,
      description,
      is_active: true,
      created_at: sqlDateTime(),
      categorizable_type: categorizableType,
    }

    const written = await db
      .insertInto('categorizables')
      .values(categoryData)
      .returningAll()
      .executeTakeFirst()

    const result = await resolveWrittenRow<CategorizableTable>(db, 'categorizables', written)

    if (!result) {
      throw new Error('Failed to create category')
    }

    return result
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to find or create category: ${error.message}`)
    }

    throw error
  }
}
