import { db } from '../utils'
import { indexSqlForDialect, isDuplicateIndexError, resolvedDatabaseDriver } from '../dialect'
import { sqlHelpers } from '../sql-helpers'
import { modelAuditsTableSql } from '../trait-tables'

/**
 * Create the `model_audits` table used by the `useAudit` ORM trait.
 *
 * `migrateTraitTables()` creates it with the other framework trait tables, on
 * `buddy migrate` and in the test database setup, so an app never has to call
 * this. Kept for code that does: it used to write a migration file into the
 * app and was called by nothing, which left every audited write failing with
 * "no such table: model_audits".
 *
 * @example
 * ```ts
 * import { createModelAuditsTable } from '@stacksjs/database'
 * await createModelAuditsTable() // idempotent
 * ```
 */
export async function createModelAuditsTable(): Promise<void> {
  const driver = resolvedDatabaseDriver()
  await db.unsafe(modelAuditsTableSql(sqlHelpers(driver))).execute()

  try {
    await db.unsafe(indexSqlForDialect('CREATE INDEX IF NOT EXISTS idx_model_audits_lookup ON model_audits (auditable_type, auditable_id, created_at)', driver)).execute()
  }
  catch (error) {
    if (!isDuplicateIndexError(error))
      throw error
  }
}
