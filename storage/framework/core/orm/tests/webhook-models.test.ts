import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROTECTED_MODELS } from '../../database/src/seeder'
import { WEBHOOK_TABLES, webhookDeliveriesTableSql, webhookEndpointsTableSql } from '../../database/src/webhook-tables'

/**
 * The webhook models map the tables `@stacksjs/notifications/webhooks`
 * writes (stacksjs/stacks#3573): rows registered or logged by the module and
 * rows read through the models are the same rows, and the migration
 * generator, which skips runtime-owned tables, never creates a second copy.
 */
const models = join(import.meta.dir, '..', '..', '..', 'defaults', 'app', 'Models')
const endpoint = (await import('../../../defaults/app/Models/OutboundWebhookEndpoint')).default as any
const delivery = (await import('../../../defaults/app/Models/OutboundWebhookDelivery')).default as any
const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
const columnsOf = (ddl: string) => [...ddl.matchAll(/^\s+([a-z_]+) (?:VARCHAR|TEXT|BIGINT|INTEGER)/gm)].map(match => match[1]!)

describe('the webhook models', () => {
  it('map the runtime-owned tables', () => {
    expect(endpoint.table).toBe('outbound_webhook_endpoints')
    expect(delivery.table).toBe('outbound_webhook_deliveries')
    expect(WEBHOOK_TABLES).toEqual(['outbound_webhook_endpoints', 'outbound_webhook_deliveries'])
  })

  it('use the module\'s string ids and unix-millisecond times, not ORM timestamps', () => {
    for (const model of [endpoint, delivery]) {
      expect(model.primaryKey).toBe('id')
      expect(model.autoIncrement).toBe(false)
      expect(model.traits.useTimestamps).toBe(false)
      expect(model.attributes.createdAt.type).toBe('bigint')
    }
  })

  it('declare every column the table has', () => {
    for (const [model, ddl] of [[endpoint, webhookEndpointsTableSql()], [delivery, webhookDeliveriesTableSql()]] as const) {
      const columns = columnsOf(ddl)
      expect(columns.length).toBeGreaterThan(10)
      expect(Object.keys(model.attributes).sort()).toEqual(columns.map(camel).sort())
    }
  })

  it('never serialise the signing secrets', () => {
    expect(endpoint.attributes.secret.hidden).toBe(true)
    expect(endpoint.attributes.previousSecret.hidden).toBe(true)
  })

  it('leave every write to the webhooks module', () => {
    for (const model of [endpoint, delivery]) {
      for (const [name, attribute] of Object.entries(model.attributes))
        expect([name, (attribute as { guarded?: boolean }).guarded]).toEqual([name, true])
    }
    for (const file of ['OutboundWebhookEndpoint.ts', 'OutboundWebhookDelivery.ts'])
      expect(readFileSync(join(models, file), 'utf8')).not.toMatch(/useApi\s*:/)
  })

  it('are registered with the ORM', () => {
    const index = readFileSync(join(import.meta.dir, '..', 'src', 'index.ts'), 'utf8')
    for (const name of ['OutboundWebhookEndpoint', 'OutboundWebhookDelivery']) {
      expect(index).toContain(`['${name}', [''], 'dashboard']`)
      expect(index).toMatch(new RegExp(`export const ${name}(?::[^=]+)? = lazyModel`))
    }
  })

  it('do not reseed endpoints under receivers that hold their secrets', () => {
    expect(PROTECTED_MODELS).toContain('OutboundWebhookEndpoint')
  })
})
