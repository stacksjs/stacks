import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { getBrowserConfig } from 'bun-query-builder/browser'
import { getBrowserAutoImports } from '../src/auto-init'
import { useGitHubOAuth } from '../src/composables/auth/useGithub'
import { initApi } from '../src/composables/useApi'
import { useAuth } from '../src/composables/useAuth'
import { Fetch } from '../src/utils/fetch'
import { saas } from '../src/utils/plans'
import { createSingletonPromise } from '../src/utils/promise'
import { throttle } from '../src/utils/throttle'

describe('@stacksjs/browser round 4 fixes', () => {
  const originalFetch = globalThis.fetch
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const originalStacksConfig = Object.getOwnPropertyDescriptor(globalThis, '__STACKS_CONFIG__')
  const originalStacksApiUrl = Object.getOwnPropertyDescriptor(globalThis, '__STACKS_API_URL__')

  beforeEach(() => {
    Fetch.setToken('')
    Fetch.baseURL = '/'
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalWindow)
      Object.defineProperty(globalThis, 'window', originalWindow)
    else
      Reflect.deleteProperty(globalThis, 'window')
    if (originalDocument)
      Object.defineProperty(globalThis, 'document', originalDocument)
    else
      Reflect.deleteProperty(globalThis, 'document')
    if (originalSessionStorage)
      Object.defineProperty(globalThis, 'sessionStorage', originalSessionStorage)
    else
      Reflect.deleteProperty(globalThis, 'sessionStorage')
    if (originalStacksConfig)
      Object.defineProperty(globalThis, '__STACKS_CONFIG__', originalStacksConfig)
    else
      Reflect.deleteProperty(globalThis, '__STACKS_CONFIG__')
    if (originalStacksApiUrl)
      Object.defineProperty(globalThis, '__STACKS_API_URL__', originalStacksApiUrl)
    else
      Reflect.deleteProperty(globalThis, '__STACKS_API_URL__')
  })

  describe('Fetch', () => {
    it('exposes live getters for token, loading, and baseURL', async () => {
      expect(Fetch.token).toBe('')
      Fetch.setToken('live-token-123')
      expect(Fetch.token).toBe('live-token-123')

      Fetch.baseURL = 'https://api.example.test'
      expect(Fetch.baseURL).toBe('https://api.example.test')

      let release!: () => void
      let seenUrl = ''
      let seenAuth: string | null = null
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(input)
        seenAuth = new Headers(init?.headers).get('Authorization')
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as typeof fetch

      expect(Fetch.loading).toBe(false)
      const pending = Fetch.post('/items', { name: 'widget' })
      expect(Fetch.loading).toBe(true)
      release()
      const data = await pending
      expect(Fetch.loading).toBe(false)
      expect(data).toEqual({ ok: true })
      expect(seenUrl).toBe('https://api.example.test/items')
      expect(seenAuth).toBe('Bearer live-token-123')
    })

    it('attaches CSRF headers from cookies and meta tags on mutating requests', async () => {
      const seenHeaders: Headers[] = []
      const seenUrls: string[] = []
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrls.push(String(input))
        seenHeaders.push(new Headers(init?.headers))
        return new Response(null, { status: 204 })
      }) as typeof fetch

      // 1. X-CSRF-Token cookie
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: { cookie: 'X-CSRF-Token=cookie-csrf-1' },
      })
      await Fetch.post('/submit', { a: 1 })
      expect(seenHeaders[0]?.get('X-CSRF-Token')).toBe('cookie-csrf-1')

      // 2. XSRF-TOKEN cookie
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: { cookie: 'XSRF-TOKEN=xsrf-cookie-2' },
      })
      await Fetch.patch('/submit', { a: 2 })
      expect(seenHeaders[1]?.get('X-XSRF-TOKEN')).toBe('xsrf-cookie-2')

      // 3. <meta name="csrf-token"> fallback
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          cookie: '',
          querySelector: (selector: string) =>
            selector === 'meta[name="csrf-token"]'
              ? { getAttribute: () => 'meta-csrf-3' }
              : null,
        },
      })
      await Fetch.destroy('/submit/1')
      expect(seenHeaders[2]?.get('X-CSRF-TOKEN')).toBe('meta-csrf-3')

      // 4. GET does not attach CSRF header
      await Fetch.get('/submit/1')
      expect(seenUrls).toHaveLength(4)
      expect(seenHeaders[3]?.get('X-CSRF-Token')).toBeNull()
      expect(seenHeaders[3]?.get('X-XSRF-TOKEN')).toBeNull()
    })

    it('handles 204 No Content and empty JSON bodies without throwing', async () => {
      globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch
      expect(await Fetch.destroy('/items/1')).toBeNull()

      globalThis.fetch = (async () => new Response('', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch
      expect(await Fetch.post('/items/empty', {})).toBeNull()
    })
  })

  describe('throttle', () => {
    it('resets inThrottle after cooldown and invokes trailing call with latest args', async () => {
      const seen: string[] = []
      const fn = throttle((label: string) => seen.push(label), 40)

      fn('first')
      fn('second')
      fn('third')
      expect(seen).toEqual(['first'])

      // Wait for trailing call
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(seen).toEqual(['first', 'third'])

      // Wait for post-trailing cooldown to expire so inThrottle resets
      await new Promise(resolve => setTimeout(resolve, 60))
      fn('fresh-leading')
      expect(seen).toEqual(['first', 'third', 'fresh-leading'])
      fn.cancel()
    })

    it('cancel() clears pending timers and resets throttle state', async () => {
      const seen: string[] = []
      const fn = throttle((label: string) => seen.push(label), 60)

      fn('a')
      fn('b')
      fn.cancel()

      await new Promise(resolve => setTimeout(resolve, 80))
      expect(seen).toEqual(['a'])

      // Can immediately invoke again after cancel
      fn('c')
      expect(seen).toEqual(['a', 'c'])
      fn.cancel()
    })
  })

  describe('useAuth.register()', () => {
    it('sets identity and retains the refresh token in memory on success', async () => {
      globalThis.fetch = (async () => new Response(JSON.stringify({
        token: 'reg-access-token',
        refresh_token: 'reg-refresh-token',
        user: { id: 42, name: 'Ada', email: 'ada@example.com' },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

      const auth = useAuth()
      await auth.register({ name: 'Ada', email: 'ada@example.com', password: 'secret' } as any)

      expect(auth.token.value).toBe('')
      expect(auth.refreshToken.value).toBe('reg-refresh-token')
      expect(auth.user.value).toEqual({ id: 42, name: 'Ada', email: 'ada@example.com' })
      expect(auth.isAuthenticated.value).toBe(true)
    })
  })

  describe('useApi / initApi', () => {
    it('honors configured API_URL and avoids redirect loops on /login', () => {
      const locationMock = {
        origin: 'https://app.example.test',
        pathname: '/login',
        href: 'https://app.example.test/login',
      }
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: locationMock },
      })
      Object.defineProperty(globalThis, '__STACKS_CONFIG__', {
        configurable: true,
        value: { API_URL: 'https://api.custom.test/v1/' },
      })

      initApi()
      const cfg = getBrowserConfig()
      expect(cfg.baseUrl).toBe('https://api.custom.test/v1')

      // Already on /login: should not overwrite location.href
      cfg.onUnauthorized?.()
      expect(locationMock.href).toBe('https://app.example.test/login')

      // On a protected page: redirects to /login
      locationMock.pathname = '/dashboard'
      cfg.onUnauthorized?.()
      expect(locationMock.href).toBe('/login')
    })
  })

  describe('useGitHubOAuth', () => {
    it('is safe in SSR without window/document', async () => {
      Reflect.deleteProperty(globalThis, 'window')
      Reflect.deleteProperty(globalThis, 'document')

      const oauth = useGitHubOAuth()
      expect(() => oauth.login()).not.toThrow()
      await expect(oauth.handleCallback()).resolves.toBeUndefined()
      expect(oauth.accessToken.value).toBeNull()
    })

    it('attaches CSRF header when exchanging OAuth code', async () => {
      let seenUrl = ''
      let seenHeaders: Headers | undefined
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(input)
        seenHeaders = new Headers(init?.headers)
        return new Response(JSON.stringify({ access_token: 'gho_123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as typeof fetch

      const store = new Map<string, string>([['stacks_github_oauth_state', 'state-xyz']])
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => store.set(k, v),
          removeItem: (k: string) => store.delete(k),
        },
      })
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: { cookie: 'X-CSRF-Token=gh-csrf-token' },
      })
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          location: {
            origin: 'https://app.example.test',
            search: '?code=abc&state=state-xyz',
            href: 'https://app.example.test/auth/github/callback?code=abc&state=state-xyz',
          },
          __STACKS_CONFIG__: { APP_URL: 'https://app.example.test', GITHUB_CLIENT_ID: 'cid' },
        },
      })

      const oauth = useGitHubOAuth()
      await oauth.handleCallback()

      expect(seenUrl).toBe('https://app.example.test/api/github/token')
      expect(oauth.accessToken.value).toBe('gho_123')
      expect(seenHeaders?.get('X-CSRF-Token')).toBe('gh-csrf-token')
    })
  })

  describe('createSingletonPromise', () => {
    it('clears cached promise on rejection so subsequent calls can succeed', async () => {
      let attempts = 0
      const load = createSingletonPromise(async () => {
        attempts++
        if (attempts === 1)
          throw new Error('transient network failure')
        return `ok-${attempts}`
      })

      await expect(load()).rejects.toThrow('transient network failure')
      expect(await load()).toBe('ok-2')
      // Resolved promise remains cached
      expect(await load()).toBe('ok-2')
      expect(attempts).toBe(2)
    })
  })

  describe('plans / auto-init isolation', () => {
    it('does not leak hardcoded SaaS marketing plans into global browser auto-imports', () => {
      const autoImports = getBrowserAutoImports()
      expect('saas' in autoImports).toBe(false)
      // Explicit import still provides clean exports
      expect(Array.isArray(saas.plans)).toBe(true)
    })
  })
})
