import type { CategorizableModelsTable, CategorizableTable } from '@stacksjs/orm'
import { getDb } from '../database'
import { resolveWrittenRow } from '../results'

interface CategoryData {
  name: string
  description?: string
  categorizable_type: string
  is_active?: boolean
}

interface CategorizableModelData {
  category_id: number
  categorizable_type: string
}

/**
 * Create a new category and its pivot table entry
 *
 * @param data The category data to create
 * @returns The created category record
 */
export async function store(data: CategoryData): Promise<CategorizableTable> {
  const db = await getDb()
  try {
    if (!data.name || data.name.trim() === '') {
      throw new Error('Category name is required')
    }

    if (!data.categorizable_type || data.categorizable_type.trim() === '') {
      throw new Error('Category categorizable_type is required')
    }

    const { slugCandidates } = await import('@stacksjs/orm')
    const categoryData = {
      name: data.name,
      slug: slugCandidates(data.name, data.name)[0]!,
      description: data.description,
      categorizable_type: data.categorizable_type,
      is_active: data.is_active ?? true,
    }

    const written = await db
      .insertInto('categorizables')
      .values(categoryData)
      .returningAll()
      .executeTakeFirst()

    // On SQLite, insert returns only { changes, lastInsertRowid }, not the row.
    // resolveWrittenRow returns the RETURNING row when a driver provides one and
    // re-selects by inserted id otherwise, so this works on every driver.
    const category = await resolveWrittenRow<CategorizableTable>(db, 'categorizables', written)

    if (!category)
      throw new Error('Failed to create category')

    return category
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to create category: ${error.message}`)

    throw error
  }
}

/**
 * Create a new categorizable model relationship
 *
 * @param data The categorizable model data to create
 * @returns The created categorizable model record
 */
export async function storeCategorizableModel(data: CategorizableModelData): Promise<CategorizableModelsTable> {
  const db = await getDb()
  try {
    const modelData = {
      category_id: data.category_id,
      categorizable_type: data.categorizable_type,
    }

    const written = await db
      .insertInto('categorizable_models')
      .values(modelData)
      .returningAll()
      .executeTakeFirst()

    const result = await resolveWrittenRow<CategorizableModelsTable>(db, 'categorizable_models', written)

    if (!result)
      throw new Error('Failed to create categorizable model relationship')

    return result
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to create categorizable model relationship: ${error.message}`)

    throw error
  }
}

/**
 * Create multiple categories and their pivot table entries in a single transaction
 *
 * @param data Array of category data to create
 * @returns Array of created category records
 */
export async function bulkStore(data: CategoryData[]): Promise<CategorizableTable[]> {
  const db = await getDb()
  try {
    const { slugCandidates } = await import('@stacksjs/orm')
    // Start a transaction to ensure all inserts succeed or fail together
    const results = await db.transaction(async (trx: any) => {
      const categories: CategorizableTable[] = []

      for (const item of data) {
        const categoryData = {
          name: item.name,
          slug: slugCandidates(item.name, item.name)[0]!,
          description: item.description,
          categorizable_type: item.categorizable_type,
          is_active: item.is_active ?? true,
        }

        // Insert into categorizable table
        const written = await trx
          .insertInto('categorizables')
          .values(categoryData)
          .returningAll()
          .executeTakeFirst()

        const category = await resolveWrittenRow<CategorizableTable>(trx, 'categorizables', written)

        if (!category)
          throw new Error(`Failed to create category: ${item.name}`)

        categories.push(category)
      }

      return categories
    })

    return results
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to create categories: ${error.message}`)

    throw error
  }
}
