import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { verifySignedWebhook } from '@stacksjs/security'
import {
  configureWebhooks,
  createWebhookEndpoint,
  databaseWebhookStore,
  deliverWebhook,
  dispatchWebhook,
  findWebhookEndpoint,
  memoryWebhookStore,
  onWebhookEndpointDisabled,
  resetWebhooks,
  rotateWebhookSecret,
  webhookDeliveries,
} from '../src/webhooks'
import {
  notificationUnsubscribeToken,
  parseNotificationUnsubscribeToken,
} from '../src/unsubscribe'

let largeHits = 0
let failHits = 0

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/large-200') {
      largeHits++
      // 128 KiB legitimate 200 OK body (previously threw `too-large` at 64 KiB!)
      return new Response('A'.repeat(128 * 1024), { status: 200 })
    }
    if (path === '/always-500') {
      failHits++
      await Bun.sleep(10)
      return new Response('server error', { status: 500 })
    }
    return new Response('ok', { status: 200 })
  },
})

const base = `http://127.0.0.1:${server.port}`
const team = { type: 'team', id: 77 }
const queued: Array<{ id: string, delay: number }> = []
let clock = 1_850_000_000_000

const savedEnv = {
  APP_KEY: process.env.APP_KEY,
  APP_PREVIOUS_KEYS: process.env.APP_PREVIOUS_KEYS,
  APP_ENV: process.env.APP_ENV,
  NODE_ENV: process.env.NODE_ENV,
  configKey: config.app.key,
}

beforeEach(() => {
  largeHits = 0
  failHits = 0
  queued.length = 0
  clock = 1_850_000_000_000
  configureWebhooks({
    store: memoryWebhookStore(),
    enqueue: async (id, delay) => { queued.push({ id, delay }) },
    outbound: { allowPrivate: true, allowHttp: true },
    maxAttempts: 4,
    disableAfterFailures: 2,
    responseExcerptBytes: 128,
    now: () => clock,
  })
})

afterEach(() => {
  for (const key of ['APP_KEY', 'APP_PREVIOUS_KEYS', 'APP_ENV', 'NODE_ENV'] as const) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  config.app.key = savedEnv.configKey
})

afterAll(() => {
  server.stop(true)
  resetWebhooks()
})

describe('Round 7 — Outbound webhook hardening', () => {
  test('accepts large 2xx responses by streaming only responseExcerptBytes without retrying or disabling', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/large-200`, events: ['*'] })
    const [delivery] = await dispatchWebhook(team, 'order.paid', { id: 1 })
    const outcome = await deliverWebhook(delivery!.id)

    expect(outcome).toEqual({ outcome: 'succeeded', statusCode: 200 })
    expect(largeHits).toBe(1)
    expect(queued).toHaveLength(1) // only initial delivery, zero retries!
    const stored = (await webhookDeliveries(endpoint.id))[0]!
    expect(stored.status).toBe('succeeded')
    expect(stored.responseExcerpt).toBe(`${'A'.repeat(128)}…`)
    expect((await findWebhookEndpoint(endpoint.id))!.status).toBe('active')
  })

  test('scopes idempotency messageId by endpointId so same key delivers to distinct targeted endpoints', async () => {
    const { endpoint: ep1 } = await createWebhookEndpoint(team, { url: `${base}/ep1`, events: ['*'] })
    const { endpoint: ep2 } = await createWebhookEndpoint(team, { url: `${base}/ep2`, events: ['*'] })

    const d1 = await dispatchWebhook(team, 'order.paid', { id: 1 }, { idempotencyKey: 'same-key', endpointId: ep1.id })
    const d2 = await dispatchWebhook(team, 'order.paid', { id: 1 }, { idempotencyKey: 'same-key', endpointId: ep2.id })
    const d1Dup = await dispatchWebhook(team, 'order.paid', { id: 1 }, { idempotencyKey: 'same-key', endpointId: ep1.id })

    expect(d1).toHaveLength(1)
    expect(d2).toHaveLength(1)
    expect(d1[0]!.messageId).not.toBe(d2[0]!.messageId)
    expect(d1Dup).toEqual([])
  })

  test('signs deliveries with deterministic started timestamp from now()', async () => {
    const { endpoint, secret } = await createWebhookEndpoint(team, { url: `${base}/ok`, events: ['*'] })
    const [delivery] = await dispatchWebhook(team, 'order.paid', { id: 9 })

    let capturedSig = ''
    let capturedBody = ''
    const checkServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        capturedSig = req.headers.get('x-signature') ?? ''
        capturedBody = await req.text()
        return new Response('ok')
      },
    })
    try {
      const { endpoint: ep, secret: sec } = await createWebhookEndpoint(team, { url: `http://127.0.0.1:${checkServer.port}/sig`, events: ['*'] })
      const [del] = await dispatchWebhook(team, 'order.paid', { id: 10 }, { endpointId: ep.id })
      await deliverWebhook(del!.id)
      expect(capturedSig).toContain(`t=${Math.floor(clock / 1000)},`)
      expect(verifySignedWebhook(sec, capturedSig, capturedBody, { now: clock })).toBe(true)
      // Silence unused lint on outer endpoint/secret/delivery
      expect(endpoint.id).toBeTruthy()
      expect(secret).toBeTruthy()
      expect(delivery!.id).toBeTruthy()
    }
    finally {
      checkServer.stop(true)
    }
  })

  test('validates overlapSeconds and clears previousSecret immediately when overlapSeconds === 0', async () => {
    const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/rot`, events: ['*'] })

    await expect(rotateWebhookSecret(endpoint.id, { overlapSeconds: -1 })).rejects.toMatchObject({ code: 'invalid' })
    await expect(rotateWebhookSecret(endpoint.id, { overlapSeconds: Number.NaN })).rejects.toMatchObject({ code: 'invalid' })
    await expect(rotateWebhookSecret(endpoint.id, { overlapSeconds: Number.POSITIVE_INFINITY })).rejects.toMatchObject({ code: 'invalid' })

    // First rotate with overlap to populate previousSecret
    await rotateWebhookSecret(endpoint.id, { overlapSeconds: 3600 })
    expect((await findWebhookEndpoint(endpoint.id))!.previousSecret).not.toBeNull()

    // Rotate with overlapSeconds: 0 clears previousSecret immediately
    await rotateWebhookSecret(endpoint.id, { overlapSeconds: 0 })
    const updated = await findWebhookEndpoint(endpoint.id)
    expect(updated!.previousSecret).toBeNull()
    expect(updated!.previousSecretExpiresAt).toBeNull()
  })

  test('atomically increments failureCount and announces disable only once under concurrent failures (memory + SQLite)', async () => {
    const disabledCalls: string[] = []
    const detach = onWebhookEndpointDisabled(ep => { disabledCalls.push(ep.id) })
    try {
      const { endpoint } = await createWebhookEndpoint(team, { url: `${base}/always-500`, events: ['*'] })
      const [d1] = await dispatchWebhook(team, 'order.paid', { n: 1 })
      const [d2] = await dispatchWebhook(team, 'order.paid', { n: 2 })
      await Promise.all([deliverWebhook(d1!.id), deliverWebhook(d2!.id)])

      const final = await findWebhookEndpoint(endpoint.id)
      expect(final!.failureCount).toBe(2)
      expect(final!.status).toBe('disabled')
      expect(disabledCalls).toEqual([endpoint.id])
      expect(failHits).toBe(2)
    }
    finally {
      detach()
    }

    // Verify SQLite atomic recordEndpointFailure + pruneDeliveries mutationCount
    const dbPath = join(tmpdir(), `stacks-r7-webhooks-${process.pid}-${Date.now()}.sqlite`)
    process.env.DB_CONNECTION = 'sqlite'
    process.env.DB_DATABASE_PATH = dbPath
    const { acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
    config.app.key = 'test-key-r7-webhooks-0123456789abcdef'
    const release = await acquireDbConfigLock()
    try {
      await ensureDatabaseConfigLoaded()
      initializeDbConfig({ app: { env: 'testing' }, database: { default: 'sqlite', connections: { sqlite: { database: dbPath, prefix: '' } } } })
      const store = databaseWebhookStore()
      const epId = crypto.randomUUID()
      await store.insertEndpoint({
        id: epId,
        ownerType: 'team',
        ownerId: '5',
        url: `${base}/db`,
        events: ['*'],
        secret: 'whsec_db_secret',
        previousSecret: null,
        previousSecretExpiresAt: null,
        status: 'active',
        failureCount: 0,
        disabledAt: null,
        disabledReason: null,
        createdAt: 1000,
      })

      const [r1, r2] = await Promise.all([
        store.recordEndpointFailure!(epId, 2, 2000),
        store.recordEndpointFailure!(epId, 2, 2000),
      ])
      expect([r1?.disabled, r2?.disabled].filter(Boolean)).toHaveLength(1)
      const after = await store.getEndpoint(epId)
      expect(after!.failureCount).toBe(2)
      expect(after!.status).toBe('disabled')

      await store.resetEndpointFailures!(epId)
      expect((await store.getEndpoint(epId))!.failureCount).toBe(0)

      await store.insertDelivery({
        id: crypto.randomUUID(),
        endpointId: epId,
        event: 'order.paid',
        messageId: 'msg_prune_r7',
        payload: '{}',
        payloadHash: 'h',
        attempt: 1,
        status: 'succeeded',
        statusCode: 200,
        durationMs: 5,
        responseExcerpt: 'ok',
        scheduledAt: 1000,
        completedAt: 1500,
        createdAt: 1000,
      })
      expect(await store.pruneDeliveries(2000)).toBe(1)
    }
    finally {
      release()
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (existsSync(file)) unlinkSync(file)
      }
    }
  })
})

describe('Round 7 — Unsubscribe key fallback, APP_PREVIOUS_KEYS rotation & fail-closed', () => {
  test('uses config.app.key fallback and verifies tokens signed with APP_PREVIOUS_KEYS', () => {
    delete process.env.APP_KEY
    delete process.env.APP_PREVIOUS_KEYS
    config.app.key = 'old-config-key-0123456789abcdef'

    const oldToken = notificationUnsubscribeToken(99, 'email', 'marketing')
    expect(parseNotificationUnsubscribeToken(oldToken)).toEqual({
      userId: 99,
      channel: 'email',
      category: 'marketing',
    })

    // Rotate primary key and place old key in APP_PREVIOUS_KEYS
    process.env.APP_KEY = 'new-primary-key-0123456789abcdef'
    process.env.APP_PREVIOUS_KEYS = 'unrelated-key-0000000000000000, old-config-key-0123456789abcdef'

    expect(parseNotificationUnsubscribeToken(oldToken)).toEqual({
      userId: 99,
      channel: 'email',
      category: 'marketing',
    })
    const newToken = notificationUnsubscribeToken(99, 'email', 'marketing')
    expect(newToken).not.toBe(oldToken)
    expect(parseNotificationUnsubscribeToken(newToken)).toEqual({
      userId: 99,
      channel: 'email',
      category: 'marketing',
    })
  })

  test('fails closed when APP_ENV and NODE_ENV are unset and no APP_KEY is configured', () => {
    delete process.env.APP_KEY
    delete process.env.APP_ENV
    delete process.env.NODE_ENV
    config.app.key = ''

    expect(() => notificationUnsubscribeToken(42, 'email')).toThrow('APP_KEY')
  })
})
