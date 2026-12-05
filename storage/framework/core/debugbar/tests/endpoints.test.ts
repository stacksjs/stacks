import { afterEach, describe, expect, it } from 'bun:test'
import type { EndpointContext, SignInAuth } from '../src/endpoints'
import type { DebugbarRuntime } from '../src/runtime'
import { createRecordId } from '../src/context'
import { handleDebugbarRequest } from '../src/endpoints'
import { isLocalHostname, isLocalRequest, isLoopbackAddress, isSameOriginRequest, tokensMatch } from '../src/guard'
import { debugbarToken } from '../src/runtime'
import { bootLocal, teardown } from './helpers'

afterEach(teardown)

const local: EndpointContext = { peer: '127.0.0.1' }

function call(runtime: DebugbarRuntime, path: string, init: RequestInit = {}, context: EndpointContext = local, origin: string = 'http://localhost:3000'): Promise<Response> {
  return handleDebugbarRequest(new Request(`${origin}/__debugbar/${path}`, init), runtime, context)
}

describe('who counts as local', () => {
  it('knows loopback addresses', () => {
    for (const address of ['127.0.0.1', '127.8.9.10', '::1', '[::1]', '::ffff:127.0.0.1', 'localhost'])
      expect(isLoopbackAddress(address)).toBe(true)
    for (const address of ['192.168.1.20', '10.0.0.1', '8.8.8.8', '::ffff:10.0.0.1', '1127.0.0.1', '', null, undefined])
      expect(isLoopbackAddress(address)).toBe(false)
  })

  it('knows local hostnames, and a local app host', () => {
    for (const host of ['localhost', 'localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'app.localhost', 'smakelo.test:443'])
      expect(isLocalHostname(host)).toBe(true)
    for (const host of ['example.com', 'evil.com:3000', 'localhost.evil.com', '192.168.1.20:3000', ''])
      expect(isLocalHostname(host)).toBe(false)
    expect(isLocalHostname('stacks.localhost', 'https://stacks.localhost')).toBe(true)
    // A public app URL does not make its domain a local name.
    expect(isLocalHostname('example.com', 'https://example.com')).toBe(false)
  })

  it('refuses a remote peer, a forwarded remote client, and a foreign host', () => {
    const request = (headers: Record<string, string> = {}, url = 'http://localhost:3000/__debugbar/requests'): Request => new Request(url, { headers })
    expect(isLocalRequest(request(), { peer: '127.0.0.1' })).toBe(true)
    expect(isLocalRequest(request(), { peer: '192.168.1.20' })).toBe(false)
    expect(isLocalRequest(request(), { peer: null })).toBe(false)
    expect(isLocalRequest(request({ 'x-forwarded-for': '203.0.113.9' }), { peer: '127.0.0.1' })).toBe(false)
    expect(isLocalRequest(request({ 'x-forwarded-for': '127.0.0.1, 203.0.113.9' }), { peer: '127.0.0.1' })).toBe(false)
    expect(isLocalRequest(request({ 'x-forwarded-for': '127.0.0.1' }), { peer: '127.0.0.1' })).toBe(true)
    expect(isLocalRequest(request({ 'x-forwarded-host': 'tunnel.example.com' }), { peer: '127.0.0.1' })).toBe(false)
    // DNS rebinding: a loopback peer asking for a name somebody else controls.
    expect(isLocalRequest(request({ host: 'attacker.example' }), { peer: '127.0.0.1' })).toBe(false)
    expect(isLocalRequest(request({}, 'http://192.168.1.20:3000/__debugbar/requests'), { peer: '127.0.0.1' })).toBe(false)
  })

  it('fails closed when allowRemote is set without allowedIps or authorize, and allows explicitly permitted remote clients', () => {
    const remote = new Request('http://192.168.1.20:3000/__debugbar/requests', { headers: { 'x-forwarded-for': '203.0.113.9' } })
    expect(isLocalRequest(remote, { peer: '203.0.113.9' })).toBe(false)
    expect(isLocalRequest(remote, { peer: '203.0.113.9', allowRemote: true })).toBe(false)
    expect(isLocalRequest(remote, { peer: '203.0.113.9', allowRemote: true, allowedIps: ['203.0.113.9'] })).toBe(true)
    expect(isLocalRequest(remote, { peer: '203.0.113.10', allowRemote: true, allowedIps: ['203.0.113.9'] })).toBe(false)
  })

  it('judges the headers alone when the caller cannot know the peer', () => {
    expect(isLocalRequest(new Request('http://localhost/api/x'))).toBe(true)
    expect(isLocalRequest(new Request('http://localhost/api/x', { headers: { 'x-forwarded-for': '203.0.113.9' } }))).toBe(false)
  })
})

describe('same-origin checks', () => {
  const post = (headers: Record<string, string>): Request => new Request('http://localhost:3000/__debugbar/sign-in-as', { method: 'POST', headers })

  it('accepts a same-origin page and a non-browser client, honoring X-Forwarded-Host only for trusted proxies', () => {
    expect(isSameOriginRequest(post({ 'origin': 'http://localhost:3000', 'sec-fetch-site': 'same-origin' }))).toBe(true)
    expect(isSameOriginRequest(post({}))).toBe(true)
    // Untrusted X-Forwarded-Host is ignored even when it names a local host
    expect(isSameOriginRequest(post({ 'origin': 'https://app.localhost', 'x-forwarded-host': 'app.localhost' }))).toBe(false)
    // Honored when the peer is an explicitly configured trusted proxy
    expect(isSameOriginRequest(post({ 'origin': 'https://app.localhost', 'x-forwarded-host': 'app.localhost' }), {
      peer: '127.0.0.1',
      trustedProxies: ['127.0.0.1'],
    })).toBe(true)
  })

  it('refuses another site, another port, and a navigation', () => {
    expect(isSameOriginRequest(post({ origin: 'https://evil.example' }))).toBe(false)
    expect(isSameOriginRequest(post({ origin: 'http://localhost:9999' }))).toBe(false)
    expect(isSameOriginRequest(post({ 'sec-fetch-site': 'cross-site' }))).toBe(false)
    expect(isSameOriginRequest(post({ 'sec-fetch-site': 'same-site' }))).toBe(false)
    expect(isSameOriginRequest(post({ 'sec-fetch-site': 'none' }))).toBe(false)
    expect(isSameOriginRequest(post({ origin: 'null' }))).toBe(false)
  })

  it('compares tokens exactly', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true)
    expect(tokensMatch('abd', 'abc')).toBe(false)
    expect(tokensMatch('abcd', 'abc')).toBe(false)
    expect(tokensMatch('', '')).toBe(false)
    expect(tokensMatch(null, 'abc')).toBe(false)
  })
})

describe('the endpoints', () => {
  it('refuse a client that is not on this machine', async () => {
    const runtime = bootLocal('views')
    for (const context of [{ peer: '192.168.1.20' }, { peer: null }] as EndpointContext[]) {
      for (const [method, path] of [['GET', 'requests'], ['GET', 'users'], ['GET', 'assets/debugbar.js'], ['POST', 'sign-in-as']] as const)
        expect((await call(runtime, path, { method }, context)).status).toBe(403)
    }
    expect((await call(runtime, 'requests', {}, local, 'http://attacker.example')).status).toBe(403)
  })

  it('fails closed for allowRemote without authorize/allowedIps and answers when authorized', async () => {
    const unguarded = bootLocal('views', { allowRemote: true })
    expect((await call(unguarded, 'requests', {}, { peer: '192.168.1.20' }, 'http://192.168.1.5:3000')).status).toBe(403)
    teardown()

    const byIp = bootLocal('views', { allowRemote: true, allowedIps: ['192.168.1.20'] } as any)
    expect((await call(byIp, 'requests', {}, { peer: '192.168.1.20' }, 'http://192.168.1.5:3000')).status).toBe(200)
    expect((await call(byIp, 'requests', {}, { peer: '192.168.1.99' }, 'http://192.168.1.5:3000')).status).toBe(403)
    teardown()

    const byCallback = bootLocal('views', {
      allowRemote: true,
      authorize: (req: Request) => req.headers.get('x-admin-secret') === 'ok',
    } as any)
    expect((await call(byCallback, 'requests', {}, { peer: '192.168.1.20' }, 'http://192.168.1.5:3000')).status).toBe(403)
    expect((await call(byCallback, 'requests', { headers: { 'x-admin-secret': 'ok' } }, { peer: '192.168.1.20' }, 'http://192.168.1.5:3000')).status).toBe(200)
  })

  it('serve a stored record by id, and the recent list', async () => {
    const runtime = bootLocal('views')
    const id = createRecordId()
    await runtime.store.write({
      id,
      version: 1,
      startedAt: new Date().toISOString(),
      summary: { method: 'GET', url: '/cars', path: '/cars', status: 200, kind: 'page', process: 'views', duration: 3, memory: 50, queries: 2, queryDuration: 1, logs: 0, exceptions: 0 },
      collectors: { queries: { count: 2 } },
    })
    const record = await call(runtime, `requests/${id}`)
    expect(record.status).toBe(200)
    expect(record.headers.get('cache-control')).toBe('no-store')
    expect(record.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(((await record.json()) as { id: string }).id).toBe(id)

    const list = await (await call(runtime, 'requests')).json() as { requests: Array<{ id: string }> }
    expect(list.requests.map(row => row.id)).toEqual([id])
  })

  it('answer 404 for an unknown or malformed id', async () => {
    const runtime = bootLocal('views')
    expect((await call(runtime, `requests/${createRecordId()}`)).status).toBe(404)
    expect((await call(runtime, 'requests/..%2F..%2Fetc%2Fpasswd')).status).toBe(404)
    expect((await call(runtime, 'requests/short')).status).toBe(404)
    expect((await call(runtime, 'nothing-here')).status).toBe(404)
  })

  it('serve the client bundle as JavaScript', async () => {
    const runtime = bootLocal('views')
    const response = await call(runtime, 'assets/debugbar.js')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/javascript')
    const body = await response.text()
    expect(body.length).toBeGreaterThan(10000)
    // The hard rule on user-visible strings holds for the shipped bundle.
    expect(body).not.toMatch(/[—–]/)
    const etag = response.headers.get('etag')!
    expect((await call(runtime, 'assets/debugbar.js', { headers: { 'if-none-match': etag } })).status).toBe(304)
  }, 30000)

  it('require the token to clear stored records', async () => {
    const runtime = bootLocal('views')
    await runtime.store.write({ id: createRecordId(), version: 1, startedAt: '', summary: {} as never, collectors: {} })
    expect((await call(runtime, 'requests', { method: 'DELETE' })).status).toBe(403)
    expect((await runtime.store.list()).length).toBe(1)
    expect((await call(runtime, 'requests', { method: 'DELETE', headers: { 'x-debugbar-token': debugbarToken(runtime) } })).status).toBe(200)
    expect(await runtime.store.list()).toEqual([])
  })
})

describe('sign in as', () => {
  const users = [
    { id: 1, name: 'Ada Owner', email: 'ada@example.com', badge: 'owner' },
    { id: 2, name: 'Grace Courier', email: 'grace@example.com', description: 'Delivers in Ventura' },
  ]
  const calls: number[] = []
  const signInOptions: unknown[] = []
  const auth: SignInAuth = {
    Auth: {
      async loginUsingId(id: number, options?: { recordSignIn?: boolean }) {
        calls.push(id)
        signInOptions.push(options)
        return id === 404 ? null : { user: { id, name: users.find(user => user.id === id)?.name, email: 'x@example.com' }, token: `issued-token-for-${id}` }
      },
    },
    authCookie: (token, options) => `auth-token=${token}; Path=/; HttpOnly${options?.secure ? '; Secure' : ''}`,
    clearAuthCookie: () => 'auth-token=; Path=/; Max-Age=0',
  }
  const context: EndpointContext = { peer: '127.0.0.1', auth: async () => auth }

  function boot(extra: Record<string, unknown> = {}): DebugbarRuntime {
    calls.length = 0
    signInOptions.length = 0
    return bootLocal('views', { signInAs: { users: () => users, tokenStorageKey: 'app-token', ...extra } })
  }
  function signIn(runtime: DebugbarRuntime, id: unknown, headers: Record<string, string> = {}, ctx: EndpointContext = context): Promise<Response> {
    return call(runtime, 'sign-in-as', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-debugbar-token': debugbarToken(runtime), 'origin': 'http://localhost:3000', 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify({ id }),
    }, ctx)
  }

  it('lists the users the resolver returns', async () => {
    const runtime = boot()
    const listing = await (await call(runtime, 'users', {}, context)).json() as { enabled: boolean, users: unknown[], tokenStorageKey: string, current: unknown }
    expect(listing.enabled).toBe(true)
    expect(listing.users).toEqual(users)
    expect(listing.tokenStorageKey).toBe('app-token')
    expect(listing.current).toBeNull()
  })

  it('issues a token and the auth cookie for an offered user', async () => {
    const runtime = boot()
    const response = await signIn(runtime, 2)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ token: 'issued-token-for-2', user: { id: 2, name: 'Grace Courier', email: 'x@example.com' }, tokenStorageKey: 'app-token' })
    expect(response.headers.get('set-cookie')).toBe('auth-token=issued-token-for-2; Path=/; HttpOnly')
    expect(calls).toEqual([2])
    // A developer acting as the user must not count as the user's sign-in in
    // an access review (stacksjs/stacks#3606).
    expect(signInOptions).toEqual([{ recordSignIn: false }])
  })

  it('marks the cookie Secure when the page was served over HTTPS', async () => {
    const runtime = boot()
    const response = await signIn(runtime, 1, { 'x-forwarded-proto': 'https', 'origin': 'https://localhost:3000' })
    expect(response.headers.get('set-cookie')).toContain('Secure')
  })

  it('refuses without the token, and with a wrong one', async () => {
    const runtime = boot()
    for (const token of ['', 'wrong', `${debugbarToken(runtime)}x`]) {
      const response = await signIn(runtime, 1, { 'x-debugbar-token': token })
      expect(response.status).toBe(403)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
    expect(calls).toEqual([])
  })

  it('refuses a cross-site page even when it somehow has the token', async () => {
    const runtime = boot()
    expect((await signIn(runtime, 1, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await signIn(runtime, 1, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect(calls).toEqual([])
  })

  it('refuses a client that is not on this machine', async () => {
    const runtime = boot()
    expect((await signIn(runtime, 1, {}, { ...context, peer: '192.168.1.20' })).status).toBe(403)
    expect(calls).toEqual([])
  })

  it('only signs in as somebody the resolver offers', async () => {
    const runtime = boot()
    expect((await signIn(runtime, 99)).status).toBe(404)
    expect((await signIn(runtime, { $ne: null })).status).toBe(400)
    expect(calls).toEqual([])
  })

  it('refuses a GET, so no link or image can trigger it', async () => {
    const runtime = boot()
    const response = await call(runtime, 'sign-in-as?id=1', { headers: { 'x-debugbar-token': debugbarToken(runtime) } }, context)
    expect(response.status).toBe(404)
    expect(calls).toEqual([])
  })

  it('is absent when switched off', async () => {
    const runtime = boot({ enabled: false })
    expect((await signIn(runtime, 1)).status).toBe(404)
    const listing = await (await call(runtime, 'users', {}, context)).json() as { enabled: boolean, users: unknown[] }
    expect(listing).toMatchObject({ enabled: false, users: [] })
  })

  it('signs out by clearing the cookie, behind the same checks', async () => {
    const runtime = boot()
    expect((await call(runtime, 'sign-out', { method: 'POST' }, context)).status).toBe(403)
    const response = await call(runtime, 'sign-out', { method: 'POST', headers: { 'x-debugbar-token': debugbarToken(runtime) } }, context)
    expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('keeps the token across a restart and out of version control', async () => {
    const runtime = boot()
    const token = debugbarToken(runtime)
    expect(token).toMatch(/^[a-f0-9]{48}$/)
    const stored = await Bun.file(`${runtime.config.storage.path}/.token`).text()
    expect(stored).toBe(token)
    expect(await Bun.file(`${runtime.config.storage.path}/.gitignore`).text()).toContain('*')
  })
})
