import { db as _db, sql, sqlDateTime } from '@stacksjs/database/runtime'
import { slugCandidates } from './slug'


/**
 * Validate the parent record id passed to a trait method. Negative or
 * non-finite IDs used to silently return empty arrays / 0 counts and
 * masked legitimate "I'm passing the wrong variable" bugs upstream.
 */
function assertId(id: unknown, method: string): asserts id is number {
  if (typeof id !== 'number' || !Number.isFinite(id) || id <= 0) {
    throw new Error(`[orm/taggable] ${method} requires a positive numeric id (received ${String(id)})`)
  }
}

export function createTaggableMethods(tableName: string) {
  const db = _db
  return {
    async tags(id: number): Promise<Record<string, unknown>[]> {
      assertId(id, 'tags')
      return await db
        .selectFrom('taggables')
        .where('taggable_id', '=', id)
        .where('taggable_type', '=', tableName)
        .selectAll()
        .execute()
    },

    async tagCount(id: number): Promise<number> {
      assertId(id, 'tagCount')
      const result = await db
        .selectFrom('taggables')
        .select(sql`count(*) as count`)
        .where('taggable_id', '=', id)
        .where('taggable_type', '=', tableName)
        .executeTakeFirst()

      return Number((result)?.count) || 0
    },

    /** Add a tag to a record. Adding one it already has returns that tag. */
    async addTag(id: number, tag: { name: string, description?: string }): Promise<Record<string, unknown>> {
      assertId(id, 'addTag')

      if (!tag || typeof tag.name !== 'string' || tag.name.trim().length === 0) {
        throw new Error('[orm/taggable] addTag requires a non-empty tag.name')
      }

      const findTag = () => db
        .selectFrom('taggables')
        .where('taggable_id', '=', id)
        .where('taggable_type', '=', tableName)
        .where('name', '=', tag.name)
        .selectAll()
        .executeTakeFirst()

      const existing = await findTag()
      if (existing) return existing

      for (const slug of slugCandidates(tag.name, `${id}:${tag.name}`)) {
        // A tag another request adds in between makes this insert a no-op. An
        // error would abort the caller's transaction on Postgres.
        await db.insertOrIgnore('taggables', {
          ...tag,
          taggable_id: id,
          taggable_type: tableName,
          slug,
          is_active: true,
          created_at: sqlDateTime(),
          updated_at: sqlDateTime(),
        })
        // Read back what is there: this row, or the one that got in first. With
        // neither, a different tag has the slug.
        const added = await findTag()
        if (added) return added
      }

      throw new Error(`[orm/taggable] Could not add the tag "${tag.name}" to ${tableName} ${id}`)
    },

    async activeTags(id: number): Promise<Record<string, unknown>[]> {
      return await db
        .selectFrom('taggables')
        .where('taggable_id', '=', id)
        .where('taggable_type', '=', tableName)
        .where('is_active', '=', true)
        .selectAll()
        .execute()
    },

    async inactiveTags(id: number): Promise<Record<string, unknown>[]> {
      return await db
        .selectFrom('taggables')
        .where('taggable_id', '=', id)
        .where('taggable_type', '=', tableName)
        .where('is_active', '=', false)
        .selectAll()
        .execute()
    },

    async removeTag(id: number, tagId: number): Promise<void> {
      await db
        .deleteFrom('taggables')
        .where('taggable_id', '=', id)
        .where('taggable_type', '=', tableName)
        .where('id', '=', tagId)
        .execute()
    },
  }
}
