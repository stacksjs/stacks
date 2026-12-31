/**
 * The outbound webhook tables (stacksjs/stacks#3573).
 *
 * `@stacksjs/notifications/webhooks` keeps endpoints and every delivery
 * attempt in `outbound_webhook_endpoints` and `outbound_webhook_deliveries`. Their schema lives
 * here, once: `buddy migrate` creates them beside the notification tables,
 * and the webhook store calls the same function before its first query, so an
 * app that dispatches before it has migrated still works.
 *
 * The `OutboundWebhookEndpoint` and `OutboundWebhookDelivery` models map these tables to read
 * them. Like the auth tables, they are runtime-owned (see
 * {@link RUNTIME_OWNED_TABLES} in `migrations.ts`): the migration generator
 * never emits DDL for them, because a CREATE built from a model's attributes
 * alone would race this one and could win with the wrong columns.
 *
 * The names say `outbound_` because apps already own `webhook_endpoints`
 * and `webhook_deliveries` tables of their own (commshq's inbound provider
 * endpoints, hq.training's, reviewos.org's), and a runtime-owned table is
 * one the generator stops migrating and this file adds indexes to.
 *
 * Times are unix milliseconds in BIGINT columns, as the store writes them,
 * so ordering and retention compare plain numbers on every dialect.
 */

import { log } from '@stacksjs/logging'
import { indexSqlForDialect, isDuplicateIndexError, resolvedDatabaseDriver } from './dialect'
import { db } from './utils'

/** Every table {@link migrateWebhookTables} creates. */
export const WEBHOOK_TABLES: readonly string[] = ['outbound_webhook_endpoints', 'outbound_webhook_deliveries']

/** `CREATE TABLE IF NOT EXISTS outbound_webhook_endpoints`. Secrets are stored encrypted with the app key. */
export function webhookEndpointsTableSql(): string {
  return `CREATE TABLE IF NOT EXISTS outbound_webhook_endpoints (
    id VARCHAR(36) PRIMARY KEY,
    owner_type VARCHAR(64) NOT NULL,
    owner_id VARCHAR(64) NOT NULL,
    url TEXT NOT NULL,
    events TEXT NOT NULL,
    secret TEXT NOT NULL,
    previous_secret TEXT,
    previous_secret_expires_at BIGINT,
    status VARCHAR(16) NOT NULL,
    failure_count INTEGER NOT NULL,
    disabled_at BIGINT,
    disabled_reason TEXT,
    created_at BIGINT NOT NULL
  )`
}

/** `CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries`: one row per attempt. */
export function webhookDeliveriesTableSql(): string {
  return `CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
    id VARCHAR(36) PRIMARY KEY,
    endpoint_id VARCHAR(36) NOT NULL,
    event VARCHAR(128) NOT NULL,
    message_id VARCHAR(128) NOT NULL,
    payload TEXT NOT NULL,
    payload_hash VARCHAR(64) NOT NULL,
    attempt INTEGER NOT NULL,
    status VARCHAR(16) NOT NULL,
    status_code INTEGER,
    duration_ms INTEGER,
    response_excerpt TEXT,
    scheduled_at BIGINT NOT NULL,
    completed_at BIGINT,
    created_at BIGINT NOT NULL
  )`
}

/** The indexes the store's queries use: endpoints by owner, attempts by endpoint and by message, and the prune. */
export const webhookIndexes: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS outbound_webhook_endpoints_owner ON outbound_webhook_endpoints (owner_type, owner_id)',
  'CREATE INDEX IF NOT EXISTS outbound_webhook_deliveries_endpoint ON outbound_webhook_deliveries (endpoint_id, created_at)',
  'CREATE INDEX IF NOT EXISTS outbound_webhook_deliveries_message ON outbound_webhook_deliveries (message_id)',
  'CREATE INDEX IF NOT EXISTS outbound_webhook_deliveries_completed ON outbound_webhook_deliveries (completed_at)',
]

export interface WebhookTablesResult {
  success: boolean
  error?: string
}

/**
 * Create the webhook tables and their indexes. Idempotent: safe on every
 * `buddy migrate` and before the store's first query.
 */
export async function migrateWebhookTables(): Promise<WebhookTablesResult> {
  const driver = resolvedDatabaseDriver()

  try {
    await db.unsafe(webhookEndpointsTableSql()).execute()
    await db.unsafe(webhookDeliveriesTableSql()).execute()

    for (const statement of webhookIndexes) {
      try {
        await db.unsafe(indexSqlForDialect(statement, driver)).execute()
      }
      catch (error) {
        if (!isDuplicateIndexError(error))
          throw error
      }
    }

    return { success: true }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error(`Failed to prepare the webhook tables: ${message}`)
    return { success: false, error: message }
  }
}
