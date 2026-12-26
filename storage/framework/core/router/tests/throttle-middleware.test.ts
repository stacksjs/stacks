import { expect, spyOn, test } from 'bun:test'
import Throttle from '../../../defaults/app/Middleware/Throttle'
import { Middleware } from '../src/middleware'
import { createStacksRouter } from '../src/stacks-router'

for (const nativeRoutes of [false, true]) {
  test(`default throttle preserves its rejection body and headers (nativeRoutes=${nativeRoutes})`, async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    const path = `/default-throttle-${nativeRoutes}`
    let calls = 0
    router.get(path, () => ({ calls: ++calls })).middleware(`throttle:1,${nativeRoutes ? 72 : 71}`)
    const server = await router.serve({ port: 0, hostname: '127.0.0.1', nativeRoutes })

    try {
      const url = `http://127.0.0.1:${server.port}${path}`
      const first = await fetch(url)
      expect(first.status).toBe(200)
      expect(await first.json()).toEqual({ calls: 1 })

      for (let attempt = 0; attempt < 3; attempt++) {
        const denied = await fetch(url)
        const retryAfter = denied.headers.get('retry-after')
        expect(denied.status).toBe(429)
        expect(Number(retryAfter)).toBeGreaterThan(0)
        expect(denied.headers.get('x-ratelimit-limit')).toBe('1')
        expect(denied.headers.get('x-ratelimit-remaining')).toBe('0')
        expect(denied.headers.get('x-ratelimit-reset')).toMatch(/^\d+$/)
        expect(await denied.json()).toEqual({
          success: false,
          message: `Too many requests. Please try again in ${retryAfter} seconds.`,
          retryAfter: Number(retryAfter),
        })
      }
      expect(calls).toBe(1)
    }
    finally {
      await server.stop(true)
    }
  })
}

/*
 * Whose budget a request spends (the per-user/per-client keying). Before this,
 * bun-router's default key read `request.user.id` - the async `user()`
 * accessor on a Stacks request, so never a user - and then the FIRST
 * X-Forwarded-For entry, which a client writes itself.
 */
for (const nativeRoutes of [false, true]) {
  test(`throttle keys signed-in requests on the user and reports the budget on success (nativeRoutes=${nativeRoutes})`, async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false })
    // Stands in for the Auth middleware, which stamps `_authenticatedUser`.
    router.use(new Middleware({
      name: 'test-user',
      priority: 1,
      handle(request) {
        const id = request.headers.get('x-test-user')
        if (id)
          request._authenticatedUser = { id: Number(id) }
      },
    }))
    const path = `/user-throttle-${nativeRoutes}`
    router.get(path, () => ({ ok: true })).middleware(`throttle:2,${nativeRoutes ? 74 : 73}`)
    const server = await router.serve({ port: 0, hostname: '127.0.0.1', nativeRoutes })

    try {
      const url = `http://127.0.0.1:${server.port}${path}`
      const as = (user: number) => fetch(url, { headers: { 'x-test-user': String(user) } })

      const first = await as(1)
      expect(first.status).toBe(200)
      expect(first.headers.get('x-ratelimit-limit')).toBe('2')
      expect(first.headers.get('x-ratelimit-remaining')).toBe('1')
      expect(first.headers.get('x-ratelimit-reset')).toMatch(/^\d+$/)
      expect((await as(1)).headers.get('x-ratelimit-remaining')).toBe('0')
      expect((await as(1)).status).toBe(429)

      // Same address, different user: a budget of its own.
      const other = await as(2)
      expect(other.status).toBe(200)
      expect(other.headers.get('x-ratelimit-remaining')).toBe('1')
    }
    finally {
      await server.stop(true)
    }
  })
}

test('throttle runs after auth, so the user is known when it keys', () => {
  expect(Throttle.priority).toBeGreaterThan(1)
})

test('an anonymous client cannot reset its budget by writing X-Forwarded-For', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  const path = '/anonymous-throttle'
  router.get(path, () => ({ ok: true })).middleware('throttle:2,75')
  const server = await router.serve({ port: 0, hostname: '127.0.0.1' })

  try {
    const url = `http://127.0.0.1:${server.port}${path}`
    const statuses: number[] = []
    for (let i = 0; i < 3; i++) {
      // A loopback peer is a trusted proxy, so its nearest hop is the client;
      // what the client prepended to the chain is not.
      const res = await fetch(url, { headers: { 'x-forwarded-for': `198.18.0.${i}, 203.0.113.9` } })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([200, 200, 429])

    // A different client behind the same proxy is unaffected.
    expect((await fetch(url, { headers: { 'x-forwarded-for': '203.0.113.10' } })).status).toBe(200)
  }
  finally {
    await server.stop(true)
  }
})

/*
 * stacksjs/stacks#3556: API keys spend their own budgets, and a named limiter
 * (`throttle:<name>` from `config.security.rateLimiters`) resolves its key and
 * its limit per request.
 */
test('two API keys behind one address are limited independently', async () => {
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  // Stands in for the api middleware, which stamps `_apiKey`.
  router.use(new Middleware({
    name: 'test-api-key',
    priority: 1,
    handle(request) {
      const id = request.headers.get('x-test-key')
      if (id)
        request._apiKey = { id: Number(id), ownerType: 'Team', ownerId: '1', name: 'k', kind: 'secret', scopes: [] }
    },
  }))
  router.get('/keyed-throttle', () => ({ ok: true })).middleware('throttle:1,75')
  const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${server.port}/keyed-throttle`
    const as = (key: number) => fetch(url, { headers: { 'x-test-key': String(key) } })
    expect((await as(1)).status).toBe(200)
    expect((await as(1)).status).toBe(429)
    expect((await as(2)).status).toBe(200)
  }
  finally {
    await server.stop(true)
  }
})

test('a named limiter gives each plan its own limit, and emits the standard headers', async () => {
  const { config } = await import('@stacksjs/config')
  const { clearThrottleLimitCache } = await import('../../../defaults/app/Middleware/Throttle')
  const security = config.security as Record<string, unknown>
  const before = security.rateLimiters
  const plans: Record<string, number> = { free: 1, pro: 3 }
  security.rateLimiters = {
    plans: {
      key: (request: any) => `plan-test:${request.headers.get('x-test-key')}`,
      limit: async (request: any) => ({ max: plans[request.headers.get('x-test-plan')] ?? 1, per: 'hour' }),
    },
  }
  clearThrottleLimitCache()
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.get('/plan-throttle', () => ({ ok: true })).middleware('throttle:plans')
  const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${server.port}/plan-throttle`
    const as = (key: string, plan: string) => fetch(url, { headers: { 'x-test-key': key, 'x-test-plan': plan } })

    const first = await as('a', 'free')
    expect(first.status).toBe(200)
    expect(first.headers.get('ratelimit-limit')).toBe('1')
    expect(first.headers.get('ratelimit-remaining')).toBe('0')
    expect(Number(first.headers.get('ratelimit-reset'))).toBeGreaterThan(0)
    const denied = await as('a', 'free')
    expect(denied.status).toBe(429)
    expect(Number(denied.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(denied.headers.get('ratelimit-remaining')).toBe('0')

    // The same route, a key on the bigger plan: three requests, no code change.
    for (let i = 0; i < 3; i++)
      expect((await as('b', 'pro')).status).toBe(200)
    expect((await as('b', 'pro')).status).toBe(429)
  }
  finally {
    await server.stop(true)
    security.rateLimiters = before
    clearThrottleLimitCache()
  }
})

test('a named limiter can render its own refusal, which keeps the rate-limit headers', async () => {
  const { config } = await import('@stacksjs/config')
  const { clearThrottleLimitCache } = await import('../../../defaults/app/Middleware/Throttle')
  const security = config.security as Record<string, unknown>
  const before = security.rateLimiters
  security.rateLimiters = {
    problem: {
      key: () => 'refusal-test',
      limit: { max: 1, per: 'hour' },
      refusal: ({ retryAfter, limit }: { retryAfter: number, limit: number }) => new Response(JSON.stringify({ code: 'rate_limited', status: 429, detail: `${limit} per hour; retry in ${retryAfter} s` }), { status: 429, headers: { 'Content-Type': 'application/problem+json' } }),
    },
  }
  clearThrottleLimitCache()
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.get('/problem-throttle', () => ({ ok: true })).middleware('throttle:problem')
  const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${server.port}/problem-throttle`
    expect((await fetch(url)).status).toBe(200)
    const denied = await fetch(url)
    expect(denied.status).toBe(429)
    expect(denied.headers.get('content-type')).toBe('application/problem+json')
    expect(await denied.json()).toMatchObject({ code: 'rate_limited', status: 429 })
    expect(Number(denied.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(denied.headers.get('ratelimit-limit')).toBe('1')
    expect(denied.headers.get('x-ratelimit-remaining')).toBe('0')
  }
  finally {
    await server.stop(true)
    security.rateLimiters = before
    clearThrottleLimitCache()
  }
})

test('resetThrottle forgets the counts behind every budget, so a reused key starts afresh', async () => {
  const { config } = await import('@stacksjs/config')
  const { resetThrottle } = await import('../../../defaults/app/Middleware/Throttle')
  const security = config.security as Record<string, unknown>
  const before = security.rateLimiters
  security.rateLimiters = { reused: { key: () => 'reused-key', limit: { max: 1, per: 'hour' } } }
  resetThrottle()
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.get('/reused-throttle', () => ({ ok: true })).middleware('throttle:reused')
  const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${server.port}/reused-throttle`
    expect((await fetch(url)).status).toBe(200)
    expect((await fetch(url)).status).toBe(429)
    resetThrottle()
    expect((await fetch(url)).status).toBe(200)
  }
  finally {
    await server.stop(true)
    security.rateLimiters = before
    resetThrottle()
  }
})

test('a bearer token is counted on its user without marking the request signed in', async () => {
  const { Auth } = await import('@stacksjs/auth')
  const resolve = spyOn(Auth, 'getUserFromToken').mockImplementation(async token => ({ id: token === 'one' ? 1 : 2 }) as never)
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.get('/bearer-throttle', (req: any) => ({ signedIn: req._authenticatedUser ?? null })).middleware('throttle:1,75')
  const as = (token: string) => router.handleRequest(new Request('http://localhost/bearer-throttle', { headers: { authorization: `Bearer ${token}` } }))
  try {
    const first = await as('one')
    expect(await first.json()).toEqual({ signedIn: null })
    expect((await as('one')).status).toBe(429)
    expect((await as('two')).status).toBe(200)
  }
  finally {
    resolve.mockRestore()
  }
})
