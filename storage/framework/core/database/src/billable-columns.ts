/**
 * Billable Column Guarantee
 *
 * `billable: true` gives a model Stripe methods (`createOrGetStripeUser`,
 * `checkout`, ...) that read and write a `stripe_id` column, but no
 * attribute declares it and migration codegen never creates it. `users` has
 * long had it from `ensureUsersAuthColumns` (auth-tables.ts); any other
 * billable model - a `Team` that is its own Stripe customer, so its billing
 * details and invoices are not a member's - had none, and its first
 * checkout failed on `no such column: stripe_id`.
 *
 * Same shape as `ensureUuidColumns`: walk every model, and guarantee-ALTER
 * the column onto each billable model's table. `frameworkManagedColumns`
 * protects it from the model-first differ, which would otherwise propose
 * dropping it on every run.
 */

import { log } from '@stacksjs/logging'
import { getTableName } from '@stacksjs/model-meta'
import { path } from '@stacksjs/path'
import { loadModelsFrom } from './model-files'
import { db } from './utils'

/** Every table backing a model with `billable: true`, userland and framework defaults alike. */
export async function findBillableTables(dirs: string[] = [path.userModelsPath(), path.frameworkPath('defaults/app/Models')]): Promise<string[]> {
  const tables = new Set<string>()

  for (const dir of dirs) {
    for (const { filePath, model } of await loadModelsFrom(dir)) {
      if (!model.traits?.billable)
        continue

      tables.add(getTableName(model, filePath) as unknown as string)
    }
  }

  return [...tables]
}

/** Pure builder, the same column `usersStripeIdSql` adds to `users`. */
export function billableColumnSql(table: string): string {
  return `ALTER TABLE ${table} ADD COLUMN stripe_id VARCHAR(255)`
}

/**
 * Guarantee-ALTER `stripe_id` onto every billable model's table. Each table
 * is tried on its own: one that already has the column, or does not exist
 * yet, never skips the rest. Returns the guarantee shape `buddy migrate` and
 * the test database setup report.
 */
export async function ensureBillableColumns(options: { verbose?: boolean } = {}): Promise<{ success: boolean, error?: string }> {
  let tables: string[]

  try {
    tables = await findBillableTables()
  }
  catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }

  for (const table of tables) {
    try {
      await db.unsafe(billableColumnSql(table)).execute()
      if (options.verbose)
        log.debug(`[billable-columns] Added stripe_id to ${table}`)
    }
    catch {
      if (options.verbose)
        log.debug(`[billable-columns] Skipped (already applied or ${table} missing): stripe_id`)
    }
  }

  return { success: true }
}
