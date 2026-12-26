/**
 * stacksjs/stacks#3573: the database webhook store, against a real SQLite
 * file. Its tables are created on first use, and secrets are encrypted at
 * rest (the sender needs the plaintext to sign, so they cannot be hashed).
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-3573-webhooks-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const { databaseWebhookStore } = await import('../src/webhooks')

let release: () => void
// Secrets are encrypted with the app key. A checkout's .env supplies one and CI
// has none, so the test brings its own rather than passing only where a .env
// happens to exist.
const savedKey = config.app.key
beforeAll(async () => {
  config.app.key = 'test-key-webhooks-0123456789abcdef'
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({ app: { env: 'testing' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } })
  // An app's own table under the generic name, as commshq has: the
  // framework's tables must sit beside it, not on top of it.
  await db.unsafe('CREATE TABLE webhook_endpoints (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER, provider TEXT, name TEXT)').execute()
  await db.unsafe(`INSERT INTO webhook_endpoints (team_id, provider, name) VALUES (1, 'shopify', 'Commerce events')`).execute()
})
afterAll(() => {
  config.app.key = savedKey
  release?.()
  for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
    if (existsSync(file))
      unlinkSync(file)
  }
})

test('endpoints and attempts round-trip, with the secret encrypted at rest', async () => {
  const store = databaseWebhookStore()
  const endpoint = {
    id: crypto.randomUUID(),
    ownerType: 'team',
    ownerId: '7',
    url: 'https://example.com/hook',
    events: ['batch.completed', '*'],
    secret: 'whsec_plaintext-secret',
    previousSecret: null,
    previousSecretExpiresAt: null,
    status: 'active' as const,
    failureCount: 0,
    disabledAt: null,
    disabledReason: null,
    createdAt: 1_800_000_000_000,
  }
  await store.insertEndpoint(endpoint)
  expect(await store.getEndpoint(endpoint.id)).toEqual(endpoint)
  expect(await store.endpointsOf({ type: 'team', id: 7 })).toEqual([endpoint])

  const [raw] = await db.unsafe('SELECT secret FROM outbound_webhook_endpoints WHERE id = ?', [endpoint.id]) as Array<{ secret: string }>
  expect(raw!.secret).not.toContain('plaintext-secret')

  await store.updateEndpoint(endpoint.id, { previousSecret: 'whsec_old', previousSecretExpiresAt: 1_800_000_100_000, failureCount: 2 })
  expect(await store.getEndpoint(endpoint.id)).toMatchObject({ previousSecret: 'whsec_old', previousSecretExpiresAt: 1_800_000_100_000, failureCount: 2 })

  const delivery = {
    id: crypto.randomUUID(),
    endpointId: endpoint.id,
    event: 'batch.completed',
    messageId: 'msg_1',
    payload: '{"id":"msg_1"}',
    payloadHash: 'abc',
    attempt: 1,
    status: 'pending' as const,
    statusCode: null,
    durationMs: null,
    responseExcerpt: null,
    scheduledAt: 1_800_000_000_000,
    completedAt: null,
    createdAt: 1_800_000_000_000,
  }
  await store.insertDelivery(delivery)
  expect(await store.hasMessage('msg_1')).toBe(true)
  expect(await store.messageQueuedAt!('msg_1')).toBe(delivery.createdAt)
  expect(await store.messageQueuedAt!('msg_none')).toBeNull()
  await store.updateDelivery(delivery.id, { status: 'succeeded', statusCode: 200, durationMs: 12, completedAt: 1_800_000_000_012 })
  expect(await store.deliveriesOf(endpoint.id)).toEqual([{ ...delivery, status: 'succeeded', statusCode: 200, durationMs: 12, completedAt: 1_800_000_000_012 }])
  expect(await store.pruneDeliveries(1_800_000_000_013)).toBe(1)
  expect(await store.deliveriesOf(endpoint.id)).toEqual([])

  const app = await db.unsafe('SELECT provider, name FROM webhook_endpoints').execute() as Array<{ provider: string, name: string }>
  expect(app).toEqual([{ provider: 'shopify', name: 'Commerce events' }])
})

test('a claimed delivery id is inserted once', async () => {
  const store = databaseWebhookStore()
  const endpointId = crypto.randomUUID()
  await store.insertEndpoint({ id: endpointId, ownerType: 'team', ownerId: '9', url: 'https://example.com/claim', events: ['*'], secret: 'whsec_x', previousSecret: null, previousSecretExpiresAt: null, status: 'active', failureCount: 0, disabledAt: null, disabledReason: null, createdAt: 1 })
  const delivery = { id: crypto.randomUUID(), endpointId, event: 'batch.completed', messageId: 'msg_claim', payload: '{}', payloadHash: 'h', attempt: 1, status: 'pending' as const, statusCode: null, durationMs: null, responseExcerpt: null, scheduledAt: 1, completedAt: null, createdAt: 1 }
  const claims = await Promise.all([store.claimDelivery(delivery), store.claimDelivery(delivery)])
  expect(claims.filter(Boolean)).toHaveLength(1)
  expect(await store.deliveriesOf(endpointId)).toHaveLength(1)
})

test('deleting an endpoint removes it and its delivery log', async () => {
  const store = databaseWebhookStore()
  const id = crypto.randomUUID()
  await store.insertEndpoint({ id, ownerType: 'team', ownerId: '8', url: 'https://example.com/gone', events: ['*'], secret: 'whsec_x', previousSecret: null, previousSecretExpiresAt: null, status: 'active', failureCount: 0, disabledAt: null, disabledReason: null, createdAt: 1 })
  await store.insertDelivery({ id: crypto.randomUUID(), endpointId: id, event: 'batch.completed', messageId: 'msg_gone', payload: '{}', payloadHash: 'h', attempt: 1, status: 'pending', statusCode: null, durationMs: null, responseExcerpt: null, scheduledAt: 1, completedAt: null, createdAt: 1 })
  await store.deleteEndpoint(id)
  expect(await store.getEndpoint(id)).toBeNull()
  expect(await store.deliveriesOf(id)).toEqual([])
  expect(await store.hasMessage('msg_gone')).toBe(false)
})

test('the dashboard listing and the OutboundWebhookEndpoint model read the store\'s rows, never the secrets', async () => {
  const store = databaseWebhookStore()
  const id = crypto.randomUUID()
  await store.insertEndpoint({
    id,
    ownerType: 'Team',
    ownerId: '42',
    url: 'https://example.com/listed',
    events: ['*'],
    secret: 'whsec_listed-secret',
    previousSecret: null,
    previousSecretExpiresAt: null,
    status: 'active',
    failureCount: 1,
    disabledAt: null,
    disabledReason: null,
    createdAt: 1_800_000_000_500,
  })

  const { default: Index } = await import('../../../defaults/app/Actions/Dashboard/Webhooks/WebhookEndpointIndexAction')
  const request = (input: Record<string, unknown>) => ({ get: (key: string, fallback?: unknown) => (key in input ? input[key] : fallback), getParam: () => undefined }) as any
  const res = await Index.handle(request({ owner_type: 'Team', owner_id: '42' })) as Response
  expect(res.status).toBe(200)
  const json = await res.json() as { endpoints: Array<Record<string, unknown>>, pagination: { total: number } }
  expect(json.pagination.total).toBe(1)
  expect(json.endpoints[0]).toMatchObject({ id, url: 'https://example.com/listed', events: ['*'], failure_count: 1, created_at: 1_800_000_000_500 })
  expect(JSON.stringify(json)).not.toContain('secret"')
  expect(((await Index.handle(request({ owner_type: 'Team', owner_id: 'nobody' })) as Response).json() as Promise<any>).then(body => body.endpoints)).resolves.toEqual([])

  const { ormReady, OutboundWebhookEndpoint } = await import('@stacksjs/orm')
  await ormReady
  const row = await (OutboundWebhookEndpoint as any).find(id)
  expect(row?.get('url')).toBe('https://example.com/listed')
  expect(JSON.stringify(row?.toJSON())).not.toContain('whsec')
})
