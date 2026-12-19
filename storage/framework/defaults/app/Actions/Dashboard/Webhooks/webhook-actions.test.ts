/**
 * The dashboard's webhook actions (stacksjs/stacks#3573) translate HTTP to
 * `@stacksjs/notifications/webhooks` and back: secrets leave only when they
 * are issued, module errors become the status they mean.
 */

import type { RequestInstance } from '@stacksjs/types'
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { configureWebhooks, createWebhookEndpoint, memoryWebhookStore, resetWebhooks, WebhookError } from '@stacksjs/notifications/webhooks'
import DeliveryIndex from './WebhookDeliveryIndexAction'
import Redeliver from './WebhookDeliveryRedeliverAction'
import EventIndex from './WebhookEventIndexAction'
import Rotate from './WebhookEndpointRotateAction'
import Store from './WebhookEndpointStoreAction'
import Test from './WebhookEndpointTestAction'
import Update from './WebhookEndpointUpdateAction'
import { eventList, serializeWebhookEndpointRow, webhookErrorResponse, webhookId } from './webhook-records'

function request(input: Record<string, unknown> = {}, params: Record<string, string> = {}): RequestInstance {
  return {
    get: (key: string, fallback?: unknown) => (key in input ? input[key] : fallback),
    getParam: (key: string) => params[key],
  } as unknown as RequestInstance
}

async function body(result: unknown): Promise<{ status: number, json: any }> {
  const res = result as Response
  return { status: res.status, json: await res.json() }
}

const queued: string[] = []
beforeEach(() => {
  queued.length = 0
  configureWebhooks({
    store: memoryWebhookStore(),
    enqueue: async (id) => { queued.push(id) },
    outbound: { allowPrivate: true, allowHttp: true },
    events: { 'batch.completed': { description: 'A batch finished.' } },
    now: () => 1_800_000_000_000,
  })
})
afterAll(() => resetWebhooks())

describe('the webhook dashboard actions', () => {
  it('lists the catalogue', async () => {
    const { json } = await body(await EventIndex.handle(request()))
    expect(json).toEqual({ events: [{ name: 'batch.completed', description: 'A batch finished.' }], restricted: true })
  })

  it('creates an endpoint and hands its secret back once', async () => {
    const { status, json } = await body(await Store.handle(request({ owner_type: 'Team', owner_id: '7', url: 'http://127.0.0.1:9/hook', events: 'batch.completed' })))
    expect(status).toBe(201)
    expect(json.secret).toMatch(/\S{20,}/)
    expect(json.endpoint).toMatchObject({ owner_type: 'Team', owner_id: '7', events: ['batch.completed'], status: 'active' })
    expect(json.endpoint).not.toHaveProperty('secret')
    expect(json.endpoint).not.toHaveProperty('previous_secret')
  })

  it('refuses an event outside the catalogue, and a missing owner', async () => {
    expect((await body(await Store.handle(request({ owner_type: 'Team', owner_id: '7', url: 'http://127.0.0.1:9/hook', events: ['nope'] })))).status).toBe(422)
    expect((await body(await Store.handle(request({ url: 'http://127.0.0.1:9/hook', events: ['*'] })))).status).toBe(422)
  })

  it('refuses a private URL with production checks', async () => {
    configureWebhooks({ outbound: {} })
    const { status, json } = await body(await Store.handle(request({ owner_type: 'Team', owner_id: '7', url: 'https://127.0.0.1/hook', events: ['*'] })))
    expect(status).toBe(422)
    expect(json.message).toContain('cannot receive webhooks')
  })

  it('updates, disables and re-enables an endpoint without exposing its secret', async () => {
    const { endpoint } = await createWebhookEndpoint({ type: 'Team', id: 7 }, { url: 'http://127.0.0.1:9/hook', events: ['*'] })
    const moved = await body(await Update.handle(request({ url: 'http://127.0.0.1:9/moved' }, { id: endpoint.id })))
    expect(moved.json.endpoint.url).toBe('http://127.0.0.1:9/moved')
    expect(moved.json.endpoint).not.toHaveProperty('secret')
    const off = await body(await Update.handle(request({ status: 'disabled', reason: 'Paused' }, { id: endpoint.id })))
    expect(off.json.endpoint).toMatchObject({ status: 'disabled', disabled_reason: 'Paused' })
    const on = await body(await Update.handle(request({ status: 'active' }, { id: endpoint.id })))
    expect(on.json.endpoint).toMatchObject({ status: 'active', failure_count: 0, disabled_reason: null })
    expect((await body(await Update.handle(request({}, { id: endpoint.id })))).status).toBe(422)
    expect((await body(await Update.handle(request({ status: 'active' }, { id: '00000000-0000-0000-0000-000000000000' })))).status).toBe(404)
    expect((await body(await Update.handle(request({ status: 'active' }, { id: 'not-an-id' })))).status).toBe(400)
  })

  it('rotates the secret with an overlap window', async () => {
    const { endpoint, secret } = await createWebhookEndpoint({ type: 'Team', id: 7 }, { url: 'http://127.0.0.1:9/hook', events: ['*'] })
    const { json } = await body(await Rotate.handle(request({ overlap_seconds: '60' }, { id: endpoint.id })))
    expect(json.secret).not.toBe(secret)
    expect(json.previous_secret_expires_at).toBe(1_800_000_000_000 + 60_000)
    expect((await body(await Rotate.handle(request({ overlap_seconds: '-5' }, { id: endpoint.id })))).status).toBe(422)
  })

  it('queues a test event, reads the log and redelivers', async () => {
    const { endpoint } = await createWebhookEndpoint({ type: 'Team', id: 7 }, { url: 'http://127.0.0.1:9/hook', events: ['batch.completed'] })
    const tested = await body(await Test.handle(request({}, { id: endpoint.id })))
    expect(tested.status).toBe(202)
    expect(tested.json.delivery).toMatchObject({ endpoint_id: endpoint.id, event: 'webhook.test', attempt: 1, status: 'pending' })
    const log = await body(await DeliveryIndex.handle(request({}, { id: endpoint.id })))
    expect(log.json.deliveries).toHaveLength(1)
    const again = await body(await Redeliver.handle(request({}, { id: tested.json.delivery.id })))
    expect(again.status).toBe(202)
    expect(again.json.delivery.message_id).toBe(tested.json.delivery.message_id)
    expect(queued).toHaveLength(2)
    expect((await body(await Redeliver.handle(request({}, { id: '00000000-0000-0000-0000-000000000000' })))).status).toBe(404)
  })
})

describe('webhook records', () => {
  it('serialises a listing row without secrets', () => {
    const row = serializeWebhookEndpointRow({ id: 'a', owner_type: 'Team', owner_id: '7', url: 'https://x.test/h', events: '["*"]', status: 'active', failure_count: '2', disabled_at: null, disabled_reason: null, previous_secret_expires_at: null, created_at: '1800000000000', secret: 'enc' })
    expect(row).toMatchObject({ events: ['*'], failure_count: 2, created_at: 1_800_000_000_000 })
    expect(row).not.toHaveProperty('secret')
  })

  it('reads event lists from arrays or comma-separated strings', () => {
    expect(eventList('a.b, c.d')).toEqual(['a.b', 'c.d'])
    expect(eventList(['a.b'])).toEqual(['a.b'])
    expect(eventList('')).toBeUndefined()
  })

  it('maps module errors to their statuses', async () => {
    expect(webhookErrorResponse(new WebhookError('x', 'not-found'), 'm', 'a').status).toBe(404)
    expect(webhookErrorResponse(new WebhookError('x', 'too-large'), 'm', 'a').status).toBe(413)
    expect(webhookErrorResponse(new WebhookError('x', 'invalid'), 'm', 'a').status).toBe(422)
  })
})

it('rejects an incomplete webhook edit before applying any status or event changes', async () => {
  const id = '00000000-0000-0000-0000-000000000000'
  for (const edit of [
    { status: 'disabled', events: '' },
    { status: 'disabled', url: '  ' },
    { status: ' ', events: '*' },
    { status: 'disabled', events: [null] },
  ]) {
    expect((await body(await Update.handle(request(edit, { id })))).status).toBe(422)
  }
})

it('preserves the original disable reason when an edit repeats the current status', async () => {
  const { endpoint } = await createWebhookEndpoint({ type: 'Team', id: 7 }, { url: 'http://127.0.0.1:9/hook', events: ['*'] })
  const params = { id: endpoint.id }
  await Update.handle(request({ status: 'disabled', reason: 'Maintenance' }, params))
  const result = await body(await Update.handle(request({ status: 'disabled', events: ['batch.completed'] }, params)))
  expect(result.json.endpoint).toMatchObject({ disabled_reason: 'Maintenance', events: ['batch.completed'] })
})

it('requires a complete UUID when selecting a webhook endpoint or delivery', () => {
  expect(webhookId(request({}, { id: '-'.repeat(36) }))).toBeNull()
  expect(webhookId(request({}, { id: 'a'.repeat(36) }))).toBeNull()
  const id = '00000000-0000-0000-0000-000000000000'
  expect(webhookId(request({}, { id }))).toBe(id)
})
