import { db as _db, sqlDateTime } from '@stacksjs/database/runtime'
import { slugCandidates } from './slug'

// `db` is a Proxy whose methods are typed via bun-query-builder's generics —
// resolution to the concrete invocation here can leave methods marked
// `T | undefined` under strict null checks. Cast through `any` so the trait
// helpers can call the runtime-defined methods without a guard at every site.

export function createCategorizableMethods(tableName: string) {
  const db = _db

  async function getCategoryIds(id: number): Promise<number[]> {
    const categoryLinks = await db
      .selectFrom('categorizable_models')
      .where('categorizable_id', '=', id)
      .where('categorizable_type', '=', tableName)
      .selectAll()
      .execute()

    return (categoryLinks as Array<{ category_id: number }>).map(link => link.category_id)
  }

  return {
    async categories(id: number): Promise<Record<string, unknown>[]> {
      const categoryIds = await getCategoryIds(id)
      if (categoryIds.length === 0) return []

      return await db
        .selectFrom('categorizables')
        .where('id', 'in', categoryIds)
        .selectAll()
        .execute()
    },

    async categoryCount(id: number): Promise<number> {
      const categoryIds = await getCategoryIds(id)
      return categoryIds.length
    },

    /** Put a record in a category, creating the category when it is new. */
    async addCategory(id: number, category: { name: string, description?: string }): Promise<Record<string, unknown>> {
      if (!category || typeof category.name !== 'string' || category.name.trim().length === 0)
        throw new Error('[orm/categorizable] addCategory requires a non-empty category.name')

      // Categories are scoped by owner type, so look up (and later create)
      // within this `categorizable_type`.
      const findCategory = () => db
        .selectFrom('categorizables')
        .where('name', '=', category.name)
        .where('categorizable_type', '=', tableName)
        .selectAll()
        .executeTakeFirst()

      let categoryRecord = await findCategory()

      if (!categoryRecord) {
        for (const slug of slugCandidates(category.name, category.name)) {
          // A category another request creates in between makes this insert a
          // no-op. An error would abort the caller's transaction on Postgres.
          await db.insertOrIgnore('categorizables', {
            name: category.name,
            ...(category.description === undefined ? {} : { description: category.description }),
            slug,
            // categorizables.categorizable_type is NOT NULL: it scopes the
            // category to the owning model type, the same way the CMS module's
            // categorizables.store() sets it.
            categorizable_type: tableName,
            is_active: true,
            created_at: sqlDateTime(),
            updated_at: sqlDateTime(),
          })

          // Read back what is there: this row, or the one that got in first.
          // With neither, a different category has the slug.
          categoryRecord = await findCategory()
          if (categoryRecord) break
        }

        if (!categoryRecord)
          throw new Error(`[orm/categorizable] Could not create the category "${category.name}" for ${tableName}`)
      }

      // Linking a record to a category it is already in changes nothing.
      await db.insertOrIgnore('categorizable_models', {
        categorizable_id: id,
        categorizable_type: tableName,
        category_id: categoryRecord.id,
        created_at: sqlDateTime(),
        updated_at: sqlDateTime(),
      })

      return categoryRecord
    },

    async activeCategories(id: number): Promise<Record<string, unknown>[]> {
      const categoryIds = await getCategoryIds(id)
      if (categoryIds.length === 0) return []

      return await db
        .selectFrom('categorizables')
        .where('id', 'in', categoryIds)
        .where('is_active', '=', true)
        .selectAll()
        .execute()
    },

    async inactiveCategories(id: number): Promise<Record<string, unknown>[]> {
      const categoryIds = await getCategoryIds(id)
      if (categoryIds.length === 0) return []

      return await db
        .selectFrom('categorizables')
        .where('id', 'in', categoryIds)
        .where('is_active', '=', false)
        .selectAll()
        .execute()
    },

    async removeCategory(id: number, categoryId: number): Promise<void> {
      await db
        .deleteFrom('categorizable_models')
        .where('categorizable_id', '=', id)
        .where('categorizable_type', '=', tableName)
        .where('category_id', '=', categoryId)
        .execute()
    },
  }
}
