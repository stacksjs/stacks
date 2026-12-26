/**
 * stacksjs/stacks#3573: outbound customer webhooks. Two loopback receivers
 * stand in for customers (loopback is allowed for this test only, through
 * `outbound.allowPrivate`); the SSRF test runs with the production defaults.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { InvalidWebhookSignature, verifySignedWebhook } from '@stacksjs/security'
import {
  configureWebhooks,
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  deliverWebhook,
  disableWebhookEndpoint,
  dispatchWebhook,
  findWebhookDelivery,
  findWebhookEndpoint,
  memoryWebhookStore,
  onWebhookEndpointDisabled,
  pruneWebhookDeliveries,
  redeliverWebhook,
  resetWebhooks,
  rotateWebhookSecret,
  sendTestWebhook,
  webhookDeliveries,
} from '../src/webhooks'

interface Received { path: string, body: string, headers: Headers }
const received: Received[] = []
let failing = new Set<string>()

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    received.push({ path, body: await req.text(), headers: req.headers })
    if (path === '/redirect')
      return new Response(null, { status: 302, headers: { location: 'https://example.com/' } })
    return failing.has(path) ? new Response('down for maintenance', { status: 503 }) : new Response('ok')
  },
})
afterAll(() => {
  server.stop(true)
  resetWebhooks()
})

const base = `http://127.0.0.1:${server.port}`
const team = { type: 'team', id: 7 }
let clock = 1_800_000_000_000
const queued: Array<{ id: string, delay: number }> = []

beforeEach(() => {
  received.length = 0
  queued.length = 0
  failing = new Set()
  clock = 1_800_000_000_000
  configureWebhooks({
    store: memoryWebhookStore(),
    enqueue: async (id, delay) => { queued.push({ id, delay }) },
    outbound: { allowPrivate: true, allowHttp: true },
    maxAttempts: 4,
    disableAfterFailures: 3,
    now: () => clock,
  })
})

/** Run every queued attempt, as the worker would. */
async function drain(): Promise<void> {
  while (queued.length > 0)
    await deliverWebhook(queued.shift()!.id)
}

describe('fan-out', () => {
  test('one event, two subscribed endpoints: two signed deliveries', async () => {
    const a = await createWebhookEndpoint(team, { url: `${base}/a`, events: ['batch.completed'] })
    const b = await createWebhookEndpoint(team, { url: `${base}/b`, events: ['*'] })
    await createWebhookEndpoint(team, { url: `${base}/c`, events: ['usage.threshold'] })
    await createWebhookEndpoint({ type: 'team', id: 8 }, { url: `${base}/d`, events: ['*'] })

    const deliveries = await dispatchWebhook(team, 'batch.completed', { batchId: 42 }, { idempotencyKey: 'batch:42' })
    expect(deliveries).toHaveLength(2)
    await drain()

    expect(received.map(r => r.path).sort()).toEqual(['/a', '/b'])
    for (const request of received) {
      const secret = request.path === '/a' ? a.secret : b.secret
      expect(verifySignedWebhook(secret, request.headers.get('x-signature')!, request.body, { now: clock })).toBe(true)
      expect(JSON.parse(request.body)).toMatchObject({ type: 'batch.completed', data: { batchId: 42 } })
      expect(request.headers.get('x-webhook-id')).toBe(deliveries[0]!.messageId)
    }
    // A tampered body fails verification.
    expect(() => verifySignedWebhook(a.secret, received[0]!.headers.get('x-signature')!, received[0]!.body.replace('42', '43'), { now: clock })).toThrow(InvalidWebhookSignature)

    // The same idempotency key fans out once.
    expect(await dispatchWebhook(team, 'batch.completed', { batchId: 42 }, { idempotencyKey: 'batch:42' })).toEqual([])
  })

  test('two dispatches racing with the same idempotency key fan out once', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/race`, events: ['*'] })
    const [first, second] = await Promise.all([
      dispatchWebhook(team, 'batch.completed', { batchId: 7 }, { idempotencyKey: 'batch:7' }),
      dispatchWebhook(team, 'batch.completed', { batchId: 7 }, { idempotencyKey: 'batch:7' }),
    ])
    expect(first!.length + second!.length).toBe(1)
    expect(queued).toHaveLength(1)
    expect(await webhookDeliveries(endpoint.id)).toHaveLength(1)
  })
})

describe('retries and disabling', () => {
  test('a failing endpoint is retried with backoff, every attempt logged, then given up on', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/flaky`, events: ['*'] })
    failing.add('/flaky')
    configureWebhooks({ disableAfterFailures: 100 })

    await dispatchWebhook(team, 'batch.completed', { n: 1 })
    const delays: number[] = []
    while (queued.length > 0) {
      const next = queued.shift()!
      delays.push(next.delay)
      await deliverWebhook(next.id)
    }
    expect(delays).toEqual([0, 30, 120, 480])
    const log = await webhookDeliveries(endpoint.id)
    expect(log.map(d => [d.attempt, d.status, d.statusCode])).toEqual([[4, 'failed', 503], [3, 'failed', 503], [2, 'failed', 503], [1, 'failed', 503]])
    expect(log[0]!.responseExcerpt).toBe('down for maintenance')

    // It recovers: the next event succeeds and the failure count resets.
    failing.clear()
    clock += 60_000
    await dispatchWebhook(team, 'batch.completed', { n: 2 })
    await drain()
    expect((await webhookDeliveries(endpoint.id, 1))[0]!.status).toBe('succeeded')
  })

  test('an endpoint failing again and again is switched off', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/dead`, events: ['*'] })
    failing.add('/dead')
    await dispatchWebhook(team, 'batch.completed', {})
    await drain()
    const log = await webhookDeliveries(endpoint.id)
    expect(log).toHaveLength(3)
    expect(await dispatchWebhook(team, 'batch.completed', {})).toEqual([])
    await expect(sendTestWebhook(endpoint.id)).rejects.toThrow('disabled')
  })

  test('tells the app once when it switches an endpoint off, and a failing handler changes nothing', async () => {
    const told: Array<{ id: string, status: string, reason: string | null }> = []
    const offA = onWebhookEndpointDisabled(() => { throw new Error('mailer down') })
    const handed: Array<{ secret: string, previousSecret: string | null }> = []
    const offB = onWebhookEndpointDisabled((endpoint) => {
      handed.push(endpoint)
      told.push({ id: endpoint.id, status: endpoint.status, reason: endpoint.disabledReason })
    })
    try {
      const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/gone`, events: ['*'] })
      failing.add('/gone')
      await dispatchWebhook(team, 'batch.completed', {})
      await drain()
      expect(told).toEqual([{ id: endpoint.id, status: 'disabled', reason: 'Disabled after 3 failed deliveries in a row.' }])
      expect(handed.every(e => e.secret === '' && e.previousSecret === null)).toBe(true)
      expect((await findWebhookEndpoint(endpoint.id))!.status).toBe('disabled')

      // An owner switching their own endpoint off is not announced.
      const { endpoint: mine } = await createWebhookEndpoint(team, { url: `${base}/mine`, events: ['*'] })
      await disableWebhookEndpoint(mine.id)
      expect(told).toHaveLength(1)
    }
    finally {
      offA()
      offB()
    }
  })
})

describe('finding a delivery', () => {
  test('answers an attempt by id, and null for one that does not exist', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/found`, events: ['*'] })
    const [delivery] = await dispatchWebhook(team, 'batch.completed', { id: 1 })
    expect(await findWebhookDelivery(delivery!.id)).toMatchObject({ id: delivery!.id, endpointId: endpoint.id, event: 'batch.completed' })
    expect(await findWebhookDelivery('nope')).toBeNull()
  })
})

describe('deleting an endpoint', () => {
  test('removes it and its log, and an attempt already queued stops', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/deleted`, events: ['*'] })
    await dispatchWebhook(team, 'batch.completed', {})
    await deleteWebhookEndpoint(endpoint.id)
    expect(await findWebhookEndpoint(endpoint.id)).toBeNull()
    expect(await webhookDeliveries(endpoint.id)).toEqual([])
    expect((await deliverWebhook(queued.shift()!.id)).outcome).toBe('skipped')
    expect(received).toHaveLength(0)
    await expect(deleteWebhookEndpoint(endpoint.id)).rejects.toThrow()
  })
})

describe('telling the owner from config', () => {
  test('runs notification.webhooks.onEndpointDisabled, which the queue worker loads', async () => {
    const notification = ((config as any).notification ??= {})
    const before = notification.webhooks
    const told: string[] = []
    notification.webhooks = { ...before, onEndpointDisabled: (endpoint: { url: string }) => { told.push(endpoint.url) } }
    try {
      const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/configured`, events: ['*'] })
      failing.add('/configured')
      await dispatchWebhook(team, 'batch.completed', {})
      await drain()
      expect(told).toEqual([endpoint.url])
    }
    finally {
      notification.webhooks = before
    }
  })
})

describe('secrets, tests and redelivery', () => {
  test('during a rotation both secrets verify; after the overlap only the new one', async () => {
    const { endpoint, secret: oldSecret } = await createWebhookEndpoint(team, { url: `${base}/r`, events: ['*'] })
    const { secret: newSecret } = await rotateWebhookSecret(endpoint.id, { overlapSeconds: 3600 })

    await sendTestWebhook(endpoint.id)
    await drain()
    const during = received.at(-1)!
    expect(verifySignedWebhook(oldSecret, during.headers.get('x-signature')!, during.body, { now: clock })).toBe(true)
    expect(verifySignedWebhook(newSecret, during.headers.get('x-signature')!, during.body, { now: clock })).toBe(true)

    clock += 3601_000
    await sendTestWebhook(endpoint.id)
    await drain()
    const after = received.at(-1)!
    expect(verifySignedWebhook(newSecret, after.headers.get('x-signature')!, after.body, { now: clock })).toBe(true)
    expect(() => verifySignedWebhook(oldSecret, after.headers.get('x-signature')!, after.body, { now: clock })).toThrow(InvalidWebhookSignature)
    expect(JSON.parse(after.body).type).toBe('webhook.test')
  })

  test('a redelivery sends the same body under the same message id', async () => {
    await createWebhookEndpoint(team, { url: `${base}/again`, events: ['*'] })
    const [first] = await dispatchWebhook(team, 'batch.completed', { n: 1 })
    await drain()
    await redeliverWebhook(first!.id)
    await drain()
    expect(received).toHaveLength(2)
    expect(received[1]!.body).toBe(received[0]!.body)
    expect(received[1]!.headers.get('x-webhook-id')).toBe(received[0]!.headers.get('x-webhook-id'))
  })

  test('finished attempts are pruned after the retention window', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/old`, events: ['*'] })
    await dispatchWebhook(team, 'batch.completed', {})
    await drain()
    clock += 31 * 86_400_000
    expect(await pruneWebhookDeliveries(30)).toBe(1)
    expect(await webhookDeliveries(endpoint.id)).toEqual([])
  })
})

describe('SSRF', () => {
  test('private and loopback addresses are refused, at registration and at delivery', async () => {
    configureWebhooks({ outbound: {} })
    // Refused as invalid input, so a route can answer 422 rather than 500.
    for (const url of ['https://127.0.0.1/hook', 'https://10.0.0.5/hook', 'http://example.com/hook'])
      await expect(createWebhookEndpoint(team, { url, events: ['*'] })).rejects.toMatchObject({ name: 'WebhookError', code: 'invalid' })

    // Registered while allowed, refused once the guard is back on.
    configureWebhooks({ outbound: { allowPrivate: true, allowHttp: true } })
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/internal`, events: ['*'] })
    // http stays allowed (the receiver is plain http), so the address is what is refused.
    configureWebhooks({ outbound: { allowHttp: true } })
    await dispatchWebhook(team, 'batch.completed', {})
    await deliverWebhook(queued.shift()!.id)
    expect(received).toEqual([])
    const first = (await webhookDeliveries(endpoint.id)).find(d => d.attempt === 1)!
    expect(first.status).toBe('failed')
    expect(first.responseExcerpt).toMatch(/private|loopback|not allowed|refus/i)
  })

  test('redirects are not followed', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/redirect`, events: ['*'] })
    await dispatchWebhook(team, 'batch.completed', {})
    await deliverWebhook(queued.shift()!.id)
    const attempt = (await webhookDeliveries(endpoint.id)).find(d => d.attempt === 1)
    expect(attempt!.status).toBe('failed')
    expect(attempt!.responseExcerpt).toContain('redirect')
  })
})

describe('when the queue is away', () => {
  /** Refuse to queue while `away` says so, as a queue that lost its database would. */
  function flakyQueue(): { away: (id: string) => boolean } {
    const queue = { away: (_id: string) => true }
    configureWebhooks({
      disableAfterFailures: 100,
      enqueue: async (id, delay) => {
        if (queue.away(id))
          throw new Error('queue is away')
        queued.push({ id, delay })
      },
    })
    return queue
  }

  test('dispatching again queues only the deliveries that are missing', async () => {
    const queue = flakyQueue()
    for (const path of ['/a', '/b', '/c'])
      await createWebhookEndpoint(team, { url: `${base}${path}`, events: ['*'] })
    let calls = 0
    queue.away = () => ++calls === 2
    const dispatch = () => dispatchWebhook(team, 'batch.completed', { batchId: 1 }, { idempotencyKey: 'batch:1' })

    await expect(dispatch()).rejects.toThrow('1 of 3 batch.completed webhook deliveries could not be queued: queue is away')
    expect(queued).toHaveLength(2)

    queue.away = () => false
    // Registered after the event: not one of its receivers.
    clock += 1000
    await createWebhookEndpoint(team, { url: `${base}/late`, events: ['*'] })
    expect(await dispatch()).toHaveLength(1)
    expect(await dispatch()).toEqual([])
    await drain()
    expect(received.map(r => r.path).sort()).toEqual(['/a', '/b', '/c'])
  })

  test('running the job again queues the retry that was lost, and sends nothing twice', async () => {
    const queue = flakyQueue()
    queue.away = () => false
    failing.add('/flaky')
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/flaky`, events: ['*'] })
    const [first] = await dispatchWebhook(team, 'batch.completed', { n: 1 })
    queued.length = 0

    queue.away = () => true
    await expect(deliverWebhook(first!.id)).rejects.toThrow('queue is away')
    expect(received).toHaveLength(1)

    queue.away = () => false
    const resumed = await deliverWebhook(first!.id)
    expect(resumed).toMatchObject({ outcome: 'retrying', statusCode: 503, retryInSeconds: 30 })
    expect(received).toHaveLength(1)
    expect(queued).toEqual([{ id: (resumed as { nextDeliveryId: string }).nextDeliveryId, delay: 30 }])
    expect((await webhookDeliveries(endpoint.id)).map(d => [d.attempt, d.status])).toEqual([[2, 'pending'], [1, 'failed']])

    // Once the next attempt has run, there is nothing left to resume.
    failing.clear()
    await drain()
    expect(received).toHaveLength(2)
    expect((await deliverWebhook(first!.id)).outcome).toBe('skipped')
    expect(received).toHaveLength(2)
  })
})
