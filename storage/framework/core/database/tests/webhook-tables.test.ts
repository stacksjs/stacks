/**
 * stacksjs/stacks#3573: the outbound webhook tables have one schema, in
 * `webhook-tables.ts`, and the migration generator never emits DDL for them,
 * even though the `OutboundWebhookEndpoint` and `OutboundWebhookDelivery` models map them.
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUNTIME_OWNED_TABLES, withoutRuntimeOwnedTableSql } from '../src/migrations'
import { AUTH_TABLES } from '../src/auth-tables'
import { WEBHOOK_TABLES, webhookDeliveriesTableSql, webhookEndpointsTableSql, webhookIndexes } from '../src/webhook-tables'

describe('WEBHOOK_TABLES', () => {
  it('names exactly the tables migrateWebhookTables creates', () => {
    const created = [webhookEndpointsTableSql(), webhookDeliveriesTableSql()].map(sql => /CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql)?.[1])
    expect([...WEBHOOK_TABLES].sort()).toEqual(created.sort() as string[])
  })

  it('indexes only those tables', () => {
    for (const statement of webhookIndexes)
      expect(WEBHOOK_TABLES).toContain(/ ON (\w+) /.exec(statement)?.[1])
  })

  it('is runtime-owned beside the auth tables', () => {
    expect(RUNTIME_OWNED_TABLES).toEqual([...AUTH_TABLES, ...WEBHOOK_TABLES])
  })

  it('is the only schema: the webhook store no longer declares its own', () => {
    const store = readFileSync(join(import.meta.dir, '../../notifications/src/webhooks.ts'), 'utf8')
    expect(store).not.toMatch(/CREATE TABLE/)
    expect(store).toContain('migrateWebhookTables')
  })

  it('is created by buddy migrate', () => {
    const source = readFileSync(join(import.meta.dir, '../src/migrations.ts'), 'utf8')
    expect(source).toMatch(/await migrateWebhookTables\(\)/)
  })
})

describe('withoutRuntimeOwnedTableSql', () => {
  it('drops generated statements for the webhook tables by default', () => {
    const statements = [
      'CREATE TABLE IF NOT EXISTS "outbound_webhook_endpoints" ("id" TEXT PRIMARY KEY, "url" TEXT)',
      'CREATE INDEX IF NOT EXISTS "outbound_webhook_deliveries_status_idx" ON "outbound_webhook_deliveries" ("status")',
      'ALTER TABLE "outbound_webhook_deliveries" ADD COLUMN "next_retry_at" BIGINT',
      'CREATE TABLE IF NOT EXISTS "referrals" ("id" INTEGER PRIMARY KEY AUTOINCREMENT)',
    ]
    const { statements: kept, removed } = withoutRuntimeOwnedTableSql(statements)
    expect(kept).toEqual([statements[3]!])
    expect(removed).toHaveLength(3)
  })
  it('leaves an app\'s own webhook_endpoints and webhook_deliveries to its migrations', () => {
    // commshq, hq.training and reviewos.org each own tables by these names.
    const statements = [
      'CREATE TABLE IF NOT EXISTS "webhook_endpoints" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "team_id" INTEGER, "provider" TEXT, "name" TEXT)',
      'ALTER TABLE "webhook_deliveries" ADD COLUMN "attempts" INTEGER',
    ]
    expect(withoutRuntimeOwnedTableSql(statements)).toEqual({ statements, removed: [] })
  })
})
