import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { checkRouterIdempotencyBeforeHandler, storeRouterIdempotencyResponse } from '../../storage/framework/core/router/src/response-hooks'
import { signWebhook } from '../../storage/framework/core/security/src/webhook'
import idempotent, { resetIdempotencyStore, setIdempotencyStore } from '../../storage/framework/defaults/app/Middleware/IdempotencyKey'
import webhook, { resetVerifyWebhookCache, setWebhookIdempotencyStore } from '../../storage/framework/defaults/app/Middleware/VerifyWebhook'

/** The answer the middleware gives in place of the route, or null when it lets the request on. */
const run = async (middleware: { handle: (request: any) => unknown }, request: any): Promise<any> => {
  try {
    await middleware.handle(request)
    return null
  }
  catch (answer) {
    return answer
  }
}

describe('webhook deliveries', () => {
  const previous = process.env.STRIPE_WEBHOOK_SECRET
  beforeEach(() => {
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_retry_test'
    resetVerifyWebhookCache()
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.STRIPE_WEBHOOK_SECRET
    else process.env.STRIPE_WEBHOOK_SECRET = previous
    resetVerifyWebhookCache()
  })

  const delivery = (): any => {
    const body = JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded' })
    const request: any = new Request('https://app.test/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': signWebhook('whsec_retry_test', body).header }, body })
    request._middlewareParams = { webhook: 'stripe' }
    return request
  }
  const respond = async (request: any, status: number) => {
    for (const callback of request._afterResponse ?? []) await callback({ status, durationMs: 1 })
  }

  for (const status of [500, 503, 429, 400]) {
    test(`a delivery the route answered with ${status} is let through again`, async () => {
      const first = delivery()
      expect(await run(webhook, first)).toBeNull()
      await respond(first, status)
      expect(await run(webhook, delivery())).toBeNull()
    })
  }

  test('a handled one is not, nor does its duplicate release it', async () => {
    const first = delivery()
    await run(webhook, first)
    await respond(first, 200)
    for (let i = 0; i < 2; i++) {
      const again = delivery()
      expect(await (await run(webhook, again)).json()).toMatchObject({ duplicate: true })
      expect(again._afterResponse).toBeUndefined()
    }
  })

  test('are recorded in, and released from, the store the application sets', async () => {
    const seen = new Set<string>()
    setWebhookIdempotencyStore({ has: id => seen.has(id), set: (id) => { seen.add(id) }, delete: (id) => { seen.delete(id) } })
    const first = delivery()
    await run(webhook, first)
    expect([...seen]).toEqual(['stripe:evt_1'])
    await respond(first, 500)
    expect(seen.size).toBe(0)
  })
})

describe('idempotent requests', () => {
  afterEach(resetIdempotencyStore)

  const upload = (content: string): any => {
    const request: any = new Request('https://app.test/imports', { method: 'POST', headers: { 'Idempotency-Key': 'k1' } })
    request.formBody = { title: 'Report' }
    request.files = { file: new File([content], 'report.csv', { type: 'text/csv' }) }
    return request
  }

  test('keep their response in the store the application sets, and replay it from there', async () => {
    const records = new Map<string, any>()
    setIdempotencyStore({ get: key => records.get(key) ?? null, set: (key, record) => { records.set(key, record) }, delete: (key) => { records.delete(key) } })

    const first = upload('a,b')
    expect(await run(idempotent, first)).toBeNull()
    expect(await checkRouterIdempotencyBeforeHandler(first)).toBeNull()
    expect([...records.values()].map(record => record.state)).toEqual(['pending'])
    await storeRouterIdempotencyResponse(first, Response.json({ id: 7 }, { status: 201 }))

    // Another process has only the shared store to go by.
    const replayed = await run(idempotent, upload('a,b'))
    expect([replayed.status, await replayed.json()]).toEqual([201, { id: 7 }])
    expect(replayed.headers.get('Idempotency-Replayed')).toBe('true')
    // The same key with another file is another request.
    expect(await run(idempotent, upload('c,d'))).toMatchObject({ status: 422 })
  })

  test('replay an empty response as an empty response', async () => {
    const records = new Map<string, any>()
    setIdempotencyStore({ get: key => records.get(key) ?? null, set: (key, record) => { records.set(key, record) }, delete: (key) => { records.delete(key) } })
    const first = upload('a')
    await run(idempotent, first)
    await checkRouterIdempotencyBeforeHandler(first)
    await storeRouterIdempotencyResponse(first, new Response(null, { status: 204 }))
    const replayed = await run(idempotent, upload('a'))
    expect([replayed.status, replayed.body]).toEqual([204, null])
  })
})
