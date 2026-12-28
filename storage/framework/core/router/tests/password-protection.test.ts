import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { config } from '@stacksjs/config/runtime'
import { ACCESS_COOKIE, ACCESS_HEADER, accessHeaders, createAccessToken, matchesAccessPath, passwordProtection, resetPasswordProtection, withPasswordProtection } from '../src/password-protection'
import { createStacksRouter } from '../src/stacks-router'

const KEYS = ['APP_ENV', 'APP_KEY', 'APP_URL', 'APP_NAME', 'APP_ACCESS_PASSWORD', 'APP_ACCESS_USERNAME', 'APP_ACCESS_ALLOW', 'APP_ACCESS_ALLOW_IPS', 'APP_ACCESS_COOKIE_DOMAIN', '__STACKS_ENV_SKIPPED_KEYS__'] as const
const saved = new Map<string, string | undefined>()
const settings = config as unknown as { security: object }
const savedSecurity = settings.security

function configure(env: Partial<Record<typeof KEYS[number], string>>, passwordProtection?: Record<string, unknown>): void {
  for (const key of KEYS) {
    if (env[key] === undefined)
      delete process.env[key]
    else
      process.env[key] = env[key]
  }
  settings.security = { ...savedSecurity, passwordProtection }
  resetPasswordProtection()
}

const page = (path: string, init: RequestInit = {}): Request => new Request(`https://staging.example.com${path}`, {
  ...init,
  headers: { accept: 'text/html', ...init.headers as Record<string, string> },
})

const unlock = (password: string, path = '/', headers: Record<string, string> = {}): Request => {
  const body = new URLSearchParams({ password }).toString()
  return page(`${path}${path.includes('?') ? '&' : '?'}_access=unlock`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(body.length), ...headers },
  })
}

const ask = async (request: Request): Promise<Response | undefined> => await passwordProtection()?.onRequest(request)
const cookieFrom = (response: Response | undefined): string => response?.headers.get('set-cookie')?.split(';')[0] ?? ''

beforeEach(() => {
  for (const key of KEYS)
    saved.set(key, process.env[key])
  configure({ APP_ENV: 'staging', APP_KEY: 'base64:test-key', APP_ACCESS_PASSWORD: 'correct horse' })
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined)
      delete process.env[key]
    else
      process.env[key] = value
  }
  settings.security = savedSecurity
  resetPasswordProtection()
})

describe('which environments are protected', () => {
  it('leaves an environment without a password alone', () => {
    configure({ APP_ENV: 'staging' })
    expect(passwordProtection()).toBeUndefined()
  })

  it.each(['production', 'prod', 'staging', 'stage', 'development', 'dev', 'preview', 'qa', 'local'])('protects %s once it has a password', async (name) => {
    configure({ APP_ENV: name, APP_ACCESS_PASSWORD: 'secret' })
    expect((await ask(page('/')))?.status).toBe(401)
  })

  it('refuses to serve a required environment that has no password', async () => {
    configure({ APP_ENV: 'stage' }, { required: ['staging'] })
    expect((await ask(page('/')))?.status).toBe(503)
    expect((await ask(page('/up')))?.status).toBeUndefined()

    configure({ APP_ENV: 'production' }, { required: ['staging'] })
    expect(passwordProtection()).toBeUndefined()
  })

  it('refuses everyone when the password could not be decrypted', async () => {
    configure({ APP_ENV: 'staging', APP_ACCESS_PASSWORD: 'encrypted:v2:abc' })
    expect((await ask(page('/')))?.status).toBe(503)
    expect((await ask(unlock('encrypted:v2:abc')))?.status).toBe(503)

    // The env layer drops a value it has no key for and records its name.
    configure({ APP_ENV: 'staging', __STACKS_ENV_SKIPPED_KEYS__: 'DB_PASSWORD,APP_ACCESS_PASSWORD' })
    expect((await ask(page('/')))?.status).toBe(503)
    configure({ APP_ENV: 'staging', __STACKS_ENV_SKIPPED_KEYS__: 'DB_PASSWORD' })
    expect(passwordProtection()).toBeUndefined()
  })
})

describe('the password page', () => {
  it('is shown to a browser, and is never cached or indexed', async () => {
    const response = await ask(page('/pricing?plan=pro'))
    const html = await response!.text()
    expect(response!.status).toBe(401)
    expect(html).toContain('type="password"')
    expect(html).toContain('action="?plan=pro&amp;_access=unlock"')
    expect(response!.headers.get('cache-control')).toBe('private, no-store')
    expect(response!.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    // A browser would put its own sign-in box over the page.
    expect(response!.headers.get('www-authenticate')).toBeNull()
  })

  it('escapes the query it puts back in the form', async () => {
    const html = await (await ask(new Request('https://staging.example.com/?a="><script>x</script>', { headers: { accept: 'text/html' } })))!.text()
    expect(html).not.toContain('<script>')
  })

  it('unlocks with the password and returns to the page', async () => {
    const response = await ask(unlock('correct horse', '/pricing?plan=pro', { referer: 'https://staging.example.com/de/pricing?plan=pro' }))
    expect(response?.status).toBe(303)
    expect(response?.headers.get('location')).toBe('/de/pricing?plan=pro')
    const cookie = response!.headers.get('set-cookie')!
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('Secure')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).not.toContain('correct')
    expect(await ask(page('/pricing', { headers: { cookie: cookieFrom(response) } }))).toBeUndefined()
  })

  it('never redirects to another site', async () => {
    const response = await ask(unlock('correct horse', '/', { referer: 'https://evil.example//evil.example/x' }))
    expect(response?.headers.get('location')).toBe('/evil.example/x')
  })

  it('refuses a wrong password, an oversized form and another content type', async () => {
    expect((await ask(unlock('wrong')))?.status).toBe(401)
    expect((await ask(unlock('correct horse', '/', { 'content-length': '999999' })))?.status).toBe(401)
    expect((await ask(unlock('correct horse', '/', { 'content-type': 'application/json' })))?.status).toBe(401)
  })
})

describe('sessions', () => {
  it('end when the password or APP_KEY changes, or time runs out', async () => {
    const cookie = cookieFrom(await ask(unlock('correct horse')))
    configure({ APP_ENV: 'staging', APP_KEY: 'base64:test-key', APP_ACCESS_PASSWORD: 'another' })
    expect((await ask(page('/', { headers: { cookie } })))?.status).toBe(401)
    configure({ APP_ENV: 'staging', APP_KEY: 'base64:other-key', APP_ACCESS_PASSWORD: 'correct horse' })
    expect((await ask(page('/', { headers: { cookie } })))?.status).toBe(401)

    const [, signature] = cookie.split('=')[1]!.split('.')
    configure({ APP_ENV: 'staging', APP_KEY: 'base64:test-key', APP_ACCESS_PASSWORD: 'correct horse' })
    expect((await ask(page('/', { headers: { cookie: `${ACCESS_COOKIE}=99999999999.${signature}` } })))?.status).toBe(401)
  })
})

describe('clients that are not a browser', () => {
  const api = (headers: Record<string, string> = {}): Request => new Request('https://staging.example.com/api/posts', { headers })

  it('are told what to do in JSON', async () => {
    const response = await ask(api())
    expect(response?.status).toBe(401)
    expect(response?.headers.get('www-authenticate')).toContain('Basic')
    expect(await response!.json()).toMatchObject({ error: 'Unauthorized', status: 401 })
  })

  it('get in with Basic, and only with the configured username', async () => {
    const basic = (pair: string): Record<string, string> => ({ authorization: `Basic ${btoa(pair)}` })
    expect(await ask(api(basic('anyone:correct horse')))).toBeUndefined()
    expect((await ask(api(basic('anyone:nope'))))?.status).toBe(401)
    configure({ APP_ENV: 'staging', APP_ACCESS_PASSWORD: 'correct horse', APP_ACCESS_USERNAME: 'team' })
    expect((await ask(api(basic('anyone:correct horse'))))?.status).toBe(401)
    expect(await ask(api(basic('team:correct horse')))).toBeUndefined()
  })

  it('get in with the header, leaving Authorization to the app', async () => {
    expect(await ask(api({ [ACCESS_HEADER]: 'correct horse', authorization: 'Bearer user-token' }))).toBeUndefined()
    expect(await ask(api({ [ACCESS_HEADER]: createAccessToken({ expiresIn: 60 }) }))).toBeUndefined()
    expect(await ask(api(accessHeaders()))).toBeUndefined()
    expect((await ask(api({ authorization: 'Bearer user-token' })))?.status).toBe(401)
  })
})

describe('shared links', () => {
  it('unlock for no longer than the link lasts, and leave the address bar', async () => {
    const response = await ask(page(`/pricing?a=1&_access=${createAccessToken({ expiresIn: 120 })}&b=2`))
    expect(response?.status).toBe(303)
    expect(response?.headers.get('location')).toBe('/pricing?a=1&b=2')
    expect(Number(/Max-Age=(\d+)/.exec(response!.headers.get('set-cookie')!)![1])).toBeLessThanOrEqual(120)
    expect(await ask(page('/', { headers: { cookie: cookieFrom(response) } }))).toBeUndefined()
  })

  it('do not work when expired, altered or used as a session cookie', async () => {
    const token = createAccessToken({ expiresIn: 120 })
    expect((await ask(page(`/?_access=1.${token.split('.')[1]}`)))?.status).toBe(401)
    expect((await ask(page(`/?_access=${token}x`)))?.status).toBe(401)
    expect((await ask(page('/', { headers: { cookie: `${ACCESS_COOKIE}=${token}` } })))?.status).toBe(401)
  })
})

describe('guessing', () => {
  it('is stopped, even by the right password, until the wait is over', async () => {
    const guess = (password: string): Request => new Request('https://staging.example.com/api', { headers: { [ACCESS_HEADER]: password } })
    for (let i = 0; i < 10; i++)
      expect((await ask(guess(`wrong-${i}`)))?.status).toBe(401)
    const refused = await ask(guess('correct horse'))
    expect(refused?.status).toBe(429)
    expect(Number(refused?.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await ask(unlock('correct horse')))?.status).toBe(429)
  })

  it('is stopped when the guesses arrive all at once', async () => {
    const statuses = await Promise.all(Array.from({ length: 30 }, async (_, i) => (await ask(unlock(`wrong-${i}`)))?.status))
    expect(statuses.filter(status => status === 401)).toHaveLength(10)
  })
})

describe('what stays reachable', () => {
  it.each(['/up', '/webhooks/payments', '/webhooks/email/ses', '/api/email/unsubscribe', '/.well-known/acme-challenge/x'])('%s', async (path) => {
    expect(await ask(page(path))).toBeUndefined()
  })

  it('is not widened by a disguised path', async () => {
    for (const path of ['/webhooks/email/..%2f..%2fadmin', '/webhooks/email/%5c..%5cadmin', '/webhooks/payments/x', '/upx'])
      expect((await ask(page(path)))?.status).toBe(401)
    expect(matchesAccessPath('/share/a', ['/share/*'])).toBe(true)
    expect(matchesAccessPath('/shared', ['/share/*'])).toBe(false)
  })

  it('includes configured paths and addresses', async () => {
    configure({ APP_ENV: 'staging', APP_ACCESS_PASSWORD: 'x', APP_ACCESS_ALLOW: '/healthz, /hooks/*' }, { allow: ['/status'], allowIps: ['203.0.113.0/24'] })
    for (const path of ['/healthz', '/hooks/a', '/status'])
      expect(await ask(page(path))).toBeUndefined()
    expect(await ask(page('/', { headers: { 'x-forwarded-for': '203.0.113.9' } }))).toBeUndefined()
    expect((await ask(page('/', { headers: { 'x-forwarded-for': '198.51.100.9' } })))?.status).toBe(401)
  })

  it('answers a CORS preflight and tells crawlers to stay out', async () => {
    expect(await ask(new Request('https://x.test/api', { method: 'OPTIONS', headers: { 'origin': 'https://y.test', 'access-control-request-method': 'POST' } }))).toBeUndefined()
    expect((await ask(new Request('https://x.test/api', { method: 'OPTIONS' })))?.status).toBe(401)
    const robots = await ask(new Request('https://x.test/robots.txt'))
    expect(robots?.status).toBe(200)
    expect(await robots!.text()).toBe('User-agent: *\nDisallow: /\n')
  })
})

describe('responses', () => {
  it('a page server answered before its request hook are refused', async () => {
    let ran = false
    const hook = withPasswordProtection(async () => {
      ran = true
      return undefined
    })
    const response = await hook(page('/_stx/images/a.webp'), new Response('image bytes'))
    expect((response as Response).status).toBe(401)
    expect(ran).toBe(false)
  })

  it('stay out of shared caches, whatever the app declared', async () => {
    const protection = passwordProtection()!
    const request = page('/', { headers: { [ACCESS_HEADER]: 'correct horse' } })
    expect(protection.onRequest(request)).toBeUndefined()
    const response = await protection.onResponse(request, new Response('page'), () => new Response('page', { headers: { 'cache-control': 'public, max-age=60, s-maxage=600, immutable', 'cdn-cache-control': 'max-age=600' } }))
    expect(response.headers.get('cache-control')).toBe('private, max-age=60, immutable')
    expect(response.headers.get('cdn-cache-control')).toBeNull()
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })

  it('are the hook\'s own when nothing is protected', async () => {
    configure({ APP_ENV: 'production' })
    const original = new Response('page', { headers: { 'cache-control': 'public' } })
    expect(await withPasswordProtection(async () => undefined)(page('/'), original)).toBeUndefined()
    expect(original.headers.get('cache-control')).toBe('public')
  })
})

describe('the API', () => {
  it('refuses before a route or a middleware runs, and answers once unlocked', async () => {
    const router = createStacksRouter()
    let ran = 0
    router.get('/api/secret', () => {
      ran++
      return Response.json({ secret: true })
    })
    expect((await router.handleRequest(new Request('https://x.test/api/secret'))).status).toBe(401)
    expect((await router.handleRequest(new Request('https://x.test/api/missing'))).status).toBe(401)
    expect(ran).toBe(0)

    const response = await router.handleRequest(new Request('https://x.test/api/secret', { headers: { [ACCESS_HEADER]: 'correct horse' } }))
    expect(await response.json()).toEqual({ secret: true })
    expect(response.headers.get('cache-control')).toContain('private')
  })

  it('refuses over a socket in production, where routes are otherwise native', async () => {
    configure({ APP_ENV: 'production', APP_KEY: 'k', APP_ACCESS_PASSWORD: 'correct horse' })
    const router = createStacksRouter()
    router.get('/api/secret', () => Response.json({ secret: true }))
    const server = await router.serve({ port: 0 })
    try {
      const url = `http://127.0.0.1:${server.port}/api/secret`
      expect((await fetch(url)).status).toBe(401)
      expect((await fetch(url, { headers: { [ACCESS_HEADER]: 'correct horse' } })).status).toBe(200)
    }
    finally {
      server.stop(true)
    }
  })
})

describe('matchesAccessPath', () => {
  it('knows a file by its own name once production has fingerprinted it', () => {
    expect(matchesAccessPath('/favicon.stx-c22f82ebd32b5bd0.svg', ['/favicon.svg'])).toBe(true)
    expect(matchesAccessPath('/favicon.svg', ['/favicon.svg'])).toBe(true)
    for (const path of ['/other.stx-c22f82ebd32b5bd0.svg', '/favicon.stx-c22f82ebd32b5bd0.png', '/favicon.stx-nothash.svg', '/favicon.stx-c22f82ebd32b5bd0.svg/x'])
      expect(matchesAccessPath(path, ['/favicon.svg'])).toBe(false)
  })
})

describe('a page of the app\'s own', () => {
  const visit = async (request: Request): Promise<Response | undefined> => await passwordProtection()?.onRequest(request, { views: true })
  const goingTo = (response: Response | undefined): string | null => response?.headers.get('location') ?? null

  beforeEach(() => configure({ APP_ENV: 'production', APP_KEY: 'base64:test-key', APP_ACCESS_PASSWORD: 'correct horse' }, { page: '/coming-soon' }))

  it('is where a visitor without the password is sent, from every address', async () => {
    const response = await visit(page('/'))
    expect(response?.status).toBe(302)
    expect(goingTo(response)).toBe('/coming-soon')
    expect(response?.headers.get('cache-control')).toBe('private, no-store')
    expect(goingTo(await visit(page('/pricing?plan=pro')))).toBe('/coming-soon?_access_to=%2Fpricing%3Fplan%3Dpro')
  })

  it('is open itself, and opens nothing else', async () => {
    expect(await visit(page('/coming-soon'))).toBeUndefined()
    expect(await visit(page('/coming-soon?_access=wrong'))).toBeUndefined()
    for (const path of ['/coming-soon/draft', '/coming-soon.html', '/Coming-Soon', '/images/logo.svg'])
      expect((await visit(page(path)))?.status).toBe(302)
    // A form of the app's own on the page does not reach the app.
    expect((await visit(page('/coming-soon', { method: 'POST' })))?.status).toBe(303)
  })

  it('takes the password and goes on to the page they asked for', async () => {
    const response = await visit(unlock('correct horse', '/coming-soon?_access_to=%2Fpricing%3Fplan%3Dpro', { referer: 'https://staging.example.com/coming-soon' }))
    expect(response?.status).toBe(303)
    expect(goingTo(response)).toBe('/pricing?plan=pro')
    expect(await visit(page('/pricing', { headers: { cookie: cookieFrom(response) } }))).toBeUndefined()
    expect(goingTo(await visit(unlock('correct horse', '/coming-soon')))).toBe('/')
  })

  it('goes to no other site, whatever the address says', async () => {
    for (const to of ['https://evil.example', '//evil.example', '/\\\\evil.example', '/\t/evil.example', '/.//evil.example', 'javascript:alert(1)', '/coming-soon']) {
      const location = goingTo(await visit(unlock('correct horse', `/coming-soon?_access_to=${encodeURIComponent(to)}`)))!
      expect(new URL(location, 'https://staging.example.com').origin).toBe('https://staging.example.com')
      expect(location).not.toMatch(/^\/[/\\]/)
      expect(location).not.toStartWith('/coming-soon')
    }
  })

  it('is told what went wrong, and keeps where they were going', async () => {
    const wrong = await visit(unlock('nope', '/coming-soon?_access_to=%2Fpricing'))
    expect(wrong?.status).toBe(303)
    expect(goingTo(wrong)).toBe('/coming-soon?_access=wrong&_access_to=%2Fpricing')
    expect(wrong?.headers.get('set-cookie')).toBeNull()
    for (let i = 0; i < 10; i++)
      await visit(unlock('nope', '/coming-soon'))
    expect(goingTo(await visit(unlock('correct horse', '/coming-soon')))).toBe('/coming-soon?_access=wait')
    expect(goingTo(await visit(page('/pricing?_access=1.bad')))).toBe('/coming-soon?_access=expired&_access_to=%2Fpricing')
  })

  it('opens with a shared link to it', async () => {
    const response = await visit(page(`/coming-soon?_access=${createAccessToken({ expiresIn: 60 })}`))
    expect(goingTo(response)).toBe('/')
    expect(cookieFrom(response)).toStartWith(`${ACCESS_COOKIE}=`)
  })

  it('is only shown by a server that has it, to a browser, and with a password that works', async () => {
    expect((await ask(page('/pricing')))?.status).toBe(401)
    expect((await visit(new Request('https://staging.example.com/pricing')))?.status).toBe(401)
    configure({ APP_ENV: 'production', APP_ACCESS_PASSWORD: 'encrypted:v2:abc' }, { page: '/coming-soon' })
    expect((await visit(page('/coming-soon')))?.status).toBe(503)
  })
})
