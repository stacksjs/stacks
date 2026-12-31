import { db as _db, sqlDateTime } from '@stacksjs/database/runtime'


export function createLikeableMethods(tableName: string, options?: { table?: string, foreignKey?: string }) {
  const db = _db
  const likeTable = options?.table || `${tableName}_likes`
  const foreignKey = options?.foreignKey || `${tableName.replace(/s$/, '')}_id`

  return {
    async likes(id: number): Promise<Record<string, unknown>[]> {
      return await db
        .selectFrom(likeTable)
        .where(foreignKey, '=', id)
        .selectAll()
        .execute()
    },

    async likeCount(id: number): Promise<number> {
      return await db
        .selectFrom(likeTable)
        .where(foreignKey, '=', id)
        .count()
    },

    /**
     * Record that user `userId` likes the row `id` of the parent model.
     * Idempotent — duplicate calls just return the existing row instead of
     * crashing on the unique (user_id, <fk>) constraint.
     */
    async like(id: number, userId: number): Promise<Record<string, unknown>> {
      if (typeof id !== 'number' || !Number.isFinite(id) || id <= 0) {
        throw new Error(`[orm/likeable] like requires a positive numeric id (received ${String(id)})`)
      }

      if (typeof userId !== 'number' || !Number.isFinite(userId) || userId <= 0) {
        throw new Error(`[orm/likeable] like requires a positive numeric userId (received ${String(userId)})`)
      }
      // A second like is a no-op rather than an error to catch: the error would
      // abort the caller's transaction on Postgres, and the read after it.
      const now = sqlDateTime()
      await db.insertOrIgnore(likeTable, {
        [foreignKey]: id,
        user_id: userId,
        created_at: now,
        updated_at: now,
      })
      const like = await db
        .selectFrom(likeTable)
        .where(foreignKey, '=', id)
        .where('user_id', '=', userId)
        .selectAll()
        .executeTakeFirst()
      if (!like)
        throw new Error(`[orm/likeable] Could not record the like of ${tableName} ${id} by user ${userId}`)

      return like
    },

    async unlike(id: number, userId: number): Promise<void> {
      await db
        .deleteFrom(likeTable)
        .where(foreignKey, '=', id)
        .where('user_id', '=', userId)
        .execute()
    },

    async isLiked(id: number, userId: number): Promise<boolean> {
      const result = await db
        .selectFrom(likeTable)
        .where(foreignKey, '=', id)
        .where('user_id', '=', userId)
        .selectAll()
        .executeTakeFirst()

      return !!result
    },

    /**
     * Reverse lookup — every row in the parent model that the given user has
     * liked. Returns just the parent FK values (cheap join in the action).
     */
    async likedBy(userId: number): Promise<number[]> {
      const rows = await db
        .selectFrom(likeTable)
        .select([foreignKey])
        .where('user_id', '=', userId)
        .execute()
      return rows.map((r: Record<string, unknown>) => Number(r[foreignKey])).filter(Boolean)
    },
  }
}
