/**
 * Callbacks that run once the answer is known.
 *
 * The other half of what a pre-action middleware pipeline cannot do. The header
 * seam covers "put this on the response"; this covers "record that this
 * happened", which is the case metrics need - a middleware can time the start
 * of a request and has no way to learn its status or duration.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createStacksRouter, resetRouterIdempotencyStore } from '../src/stacks-router'

let server: any = null
let port = 0

const seen: Array<{ status: number, durationMs: number }> = []

beforeAll(async () => {
  const { route } = await import('../src')

  route.get('/_after_ok', (request: any) => {
    request._afterResponse = [(outcome: any) => seen.push(outcome)]

    return new Response('ok', { status: 200 })
  })

  route.get('/_after_bad', (request: any) => {
    request._afterResponse = [(outcome: any) => seen.push(outcome)]

    return new Response('no', { status: 422 })
  })

  route.get('/_after_throws', (request: any) => {
    request._afterResponse = [
      () => { throw new Error('the observer broke') },
      (outcome: any) => seen.push(outcome),
    ]

    return new Response('ok', { status: 200 })
  })

  route.get('/_after_slow', async (request: any) => {
    request._afterResponse = [(outcome: any) => seen.push(outcome)]
    await Bun.sleep(30)

    return new Response('ok', { status: 200 })
  })

  route.get('/_after_slow/{id}', async (request: any) => {
    request._afterResponse = [(outcome: any) => seen.push(outcome)]
    await Bun.sleep(30)

    return new Response('no', { status: 503 })
  })

  route.post('/_after_slow_body', async (request: any) => {
    request._afterResponse = [(outcome: any) => seen.push(outcome)]
    await Bun.sleep(30)

    return { ok: true }
  }).skipCsrf()

  server = await route.serve({ port: 0, hostname: '127.0.0.1' })
  port = Number(server?.port ?? server?.server?.port ?? 0)
})

afterAll(() => {
  server?.stop?.()
})

describe('an after-response callback', () => {
  it('is told the status', async () => {
    seen.length = 0
    await fetch(`http://127.0.0.1:${port}/_after_ok`)

    expect(seen[0]?.status).toBe(200)
  })

  it('and a status it could not have guessed', async () => {
    // The point: the pipeline runs before the action, so 422 is knowable only
    // afterwards.
    seen.length = 0
    await fetch(`http://127.0.0.1:${port}/_after_bad`)

    expect(seen[0]?.status).toBe(422)
  })

  it('and how long it took', async () => {
    seen.length = 0
    await fetch(`http://127.0.0.1:${port}/_after_ok`)

    expect(typeof seen[0]?.durationMs).toBe('number')
  })

  it('and the time is the real one, without anything stamping `_startNs`', async () => {
    // Only the dev server stamped it, so production observers were told 0 ms
    // for every request, and `typeof 0` is a number too.
    const cases: Array<[string, RequestInit | undefined, number]> = [
      ['/_after_slow', undefined, 200],
      ['/_after_slow/7', undefined, 503],
      ['/_after_slow_body', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }, 200],
    ]
    for (const [path, init, status] of cases) {
      seen.length = 0
      const answer = await fetch(`http://127.0.0.1:${port}${path}`, init)

      expect({ path, status: seen[0]?.status }).toEqual({ path, status })
      expect(seen[0]!.durationMs).toBeGreaterThanOrEqual(28)
      expect(seen[0]!.durationMs).toBeLessThan(5000)
      // Timing the callbacks must not publish a header the app did not ask for.
      expect(answer.headers.get('server-timing')).toBeNull()
    }
  })
})

describe('a callback that throws', () => {
  it('does not take the response with it', async () => {
    /*
     * An observation is worth less than the request it observes. A metrics
     * callback that throws turning a served request into a 500 would be the
     * instrument causing the outage it exists to report.
     */
    seen.length = 0
    const answer = await fetch(`http://127.0.0.1:${port}/_after_throws`)

    expect(answer.status).toBe(200)
    expect(await answer.text()).toBe('ok')
  })

  it('and the others still run', async () => {
    seen.length = 0
    await fetch(`http://127.0.0.1:${port}/_after_throws`)

    expect(seen).toHaveLength(1)
  })
})

it('reports the final conditional status to after-response observers', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
  const seen: number[] = []
  router.get('/observed', (req) => {
    req._afterResponse = [({ status }) => { seen.push(status) }]
    return new Response('current', { headers: { ETag: '"v1"' } })
  }).cache({ maxAge: 60 })
  const res = await router.handleRequest(new Request('http://localhost/observed', { headers: { 'If-None-Match': '"v1"' } }))
  expect(res.status).toBe(304)
  expect(seen).toEqual([304])
})

it('observes replays and conflicts using fresh per-request metadata', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
  const seen: number[] = []
  router.use(async (req, next) => {
    req._afterResponse = [({ status }) => { seen.push(status) }]
    req._responseHeaders = { 'X-Attempt': req.headers.get('X-Attempt')! }
    return next()
  })
  router.post('/attempts', () => Response.json({ message: 'invalid' }, { status: 422 })).middleware('idempotent')
  for (const attempt of ['first', 'second', 'conflict']) {
    const res = await router.handleRequest(new Request('http://localhost/attempts', {
      method: 'POST',
      headers: { 'X-Attempt': attempt, 'Idempotency-Key': 'attempts', 'X-Request-ID': `request-${attempt}` },
      body: attempt === 'conflict' ? 'other' : 'same',
    }))
    expect(res.headers.get('X-Attempt')).toBe(attempt)
    expect(res.headers.get('X-Request-ID')).toBe(`request-${attempt}`)
    if (attempt === 'second') {
      expect(res.headers.get('Idempotency-Replayed')).toBe('true')
      expect((await res.json() as { request_id: string }).request_id).toBe(res.headers.get('X-Request-ID')!)
    }
  }
  resetRouterIdempotencyStore()
  expect(seen).toEqual([422, 422, 422])
})

it('isolates an asynchronous observer failure without delaying later observers', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
  const seen: number[] = []
  router.get('/async-observer', (req) => {
    req._afterResponse = [
      async () => { throw new Error('metrics unavailable') },
      ({ status }) => { seen.push(status) },
    ]
    return new Response('ok')
  })
  const res = await router.handleRequest(new Request('http://localhost/async-observer'))
  await Bun.sleep(0)
  expect(await res.text()).toBe('ok')
  expect(seen).toEqual([200])
})
