import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cacheConfig from '../../../../../config/cache'
import databaseConfig from '../../../../../config/database'
import {
  clearShownFormFlash,
  config,
  configSet,
  createRequestContext,
  FORM_FLASH_COOKIE,
  FORM_FLASH_MAX_BYTES,
  localUrl,
  openFormFlash,
  overrides,
  packageViewRoots,
  parseCookieHeader,
  readConfigCache,
  sealFormFlash,
  writeConfigCache,
} from '../src/index'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-cfg-r5-'))
  tempDirs.push(dir)
  return dir
}

const originalPorts = (overrides as Record<string, unknown>).ports
const originalApp = (overrides as Record<string, unknown>).app

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
  if (originalPorts === undefined)
    delete (overrides as Record<string, unknown>).ports
  else
    (overrides as Record<string, unknown>).ports = originalPorts
  if (originalApp === undefined)
    delete (overrides as Record<string, unknown>).app
  else
    (overrides as Record<string, unknown>).app = originalApp
})

describe('localUrl hardening', () => {
  it('strips protocol, port, and path from domain', async () => {
    expect(await localUrl({ domain: 'https://my-app.com:8443/dashboard?tab=1' })).toBe('http://my-app.localhost')
    expect(await localUrl({ domain: 'http://example.io/foo', type: 'api', https: true })).toBe('https://api.example.localhost')
  })

  it('handles api type and never returns localhost:undefined', async () => {
    ;(config as Record<string, unknown>).ports = {}
    expect(await localUrl({ type: 'api', localhost: true })).toBe('http://localhost:3008')
    expect(await localUrl({ type: 'frontend', localhost: true })).toBe('http://localhost:3000')
    expect(await localUrl({ type: 'backend', localhost: true })).toBe('http://localhost:3001')
    expect(await localUrl({ type: 'admin', localhost: true })).toBe('http://localhost:3002')
    expect(await localUrl({ type: 'library', localhost: true })).toBe('http://localhost:3003')
    expect(await localUrl({ type: 'desktop', localhost: true })).toBe('http://localhost:3004')
    expect(await localUrl({ type: 'email', localhost: true })).toBe('http://localhost:3005')
    expect(await localUrl({ type: 'docs', localhost: true })).toBe('http://localhost:3006')
    expect(await localUrl({ type: 'inspect', localhost: true })).toBe('http://localhost:3007')
  })
})

describe('request-context prototype safety & stxContext exposure', () => {
  it('blocks prototype-chain leaks on cookie(), oldValues(), parseCookieHeader(), and query()', () => {
    const parsedCookies = parseCookieHeader('session=abc; __proto__=bad; constructor=bad; prototype=bad')
    expect(Object.getPrototypeOf(parsedCookies)).toBeNull()
    expect(parsedCookies.session).toBe('abc')
    expect(parsedCookies.constructor).toBeUndefined()
    expect(parsedCookies.toString).toBeUndefined()

    const ctx = createRequestContext(() => ({
      cookies: { session: 'abc' },
      search: '?q=hi&__proto__=x&constructor=y',
    }))

    expect(ctx.cookie('session')).toBe('abc')
    expect(ctx.cookie('constructor')).toBeNull()
    expect(ctx.cookie('toString')).toBeNull()
    expect(ctx.cookie('__proto__')).toBeNull()
    expect(ctx.oldValues('toString')).toEqual([])
    expect(ctx.oldValues('constructor')).toEqual([])
    expect(ctx.error('toString')).toBe('')
    expect(ctx.old('toString', 'fallback')).toBe('fallback')

    const q = ctx.query()
    expect(Object.getPrototypeOf(q)).toBeNull()
    expect(q.q).toBe('hi')
    expect(q.constructor).toBeUndefined()
  })

  it('exposes stxContext(), auth(), csrf(), and env() from snapshot', () => {
    const stxCtx = {
      auth: { user: { id: 7, name: 'Ada' }, check: true, guest: false, id: 7 },
      csrf: 'csrf-token-123',
      errors: {},
      old: {},
      notice: 'Saved',
      formError: '',
      env: 'staging',
    }
    const ctx = createRequestContext(() => ({
      stxContext: stxCtx,
    }))

    expect(ctx.stxContext()).toEqual(stxCtx)
    expect(ctx.auth()).toEqual(stxCtx.auth)
    expect(ctx.csrf()).toBe('csrf-token-123')
    expect(ctx.env()).toBe('staging')

    const guestCtx = createRequestContext(() => ({}))
    expect(guestCtx.stxContext()).toBeNull()
    expect(guestCtx.auth()).toEqual({ user: null, check: false, guest: true, id: null })
    expect(guestCtx.csrf()).toBe('')
  })
})

describe('form-flash hardening', () => {
  const key = 'test-signing-key-32-bytes-minimum!'

  it('handles comma-separated and uppercase x-forwarded-proto', () => {
    const sealed = sealFormFlash({
      path: '/signup',
      errors: { email: ['Required'] },
      old: {},
      expires: Date.now() + 60_000,
    }, key)!

    const req = new Request('http://internal.local/signup', {
      headers: {
        'cookie': `${FORM_FLASH_COOKIE}=${sealed}`,
        'x-forwarded-proto': 'HTTPS, http',
      },
    })
    const res = new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
    const out = clearShownFormFlash(req, res, key)
    const setCookie = out.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain(`${FORM_FLASH_COOKIE}=;`)
    expect(setCookie).toContain('Secure')
  })

  it('enforces FORM_FLASH_MAX_BYTES even with very long path, notice, and formError', () => {
    const sealed = sealFormFlash({
      path: `/${'a'.repeat(2100)}`,
      errors: { email: ['x'.repeat(500)] },
      old: { bio: 'y'.repeat(1000) },
      notice: 'n'.repeat(500),
      formError: 'e'.repeat(500),
      expires: Date.now() + 60_000,
    }, key)!

    expect(sealed.length).toBeLessThanOrEqual(FORM_FLASH_MAX_BYTES)
    const opened = openFormFlash(sealed, key, `/${'a'.repeat(2100)}`)
    expect(opened).not.toBeNull()
  })
})

describe('config-cache atomic writes & discovered-resources path containment', () => {
  it('handles rapid concurrent writeConfigCache calls without temp filename collision', () => {
    const dir = makeTempDir()
    const target = join(dir, 'config.json')
    for (let i = 0; i < 10; i++) {
      writeConfigCache({ app: { iteration: i } }, target)
    }
    const read = readConfigCache(target)
    expect(read?.app).toEqual({ iteration: 9 })
  })

  it('rejects discovered package meta.root that traverses outside projectRoot', () => {
    const base = makeTempDir()
    const projectRoot = join(base, 'app')
    const outside = join(base, 'outside')
    mkdirSync(join(projectRoot, 'node_modules/safe/resources/views'), { recursive: true })
    mkdirSync(join(outside, 'resources/views'), { recursive: true })

    const manifestPath = join(projectRoot, 'discovered-packages.json')
    writeFileSync(manifestPath, JSON.stringify({
      packages: {
        safe: { root: 'node_modules/safe', views: ['resources/views'] },
        relativeEscape: { root: '../outside', views: ['resources/views'] },
        absoluteEscape: { root: outside, views: ['resources/views'] },
      },
    }))

    const roots = packageViewRoots({ manifestPath, projectRoot })
    expect(roots.map(r => r.package)).toEqual(['safe'])
  })
})

describe('runtime configSet direct mutation preservation', () => {
  it('does not silently revert direct mutations made to a cached merged section', () => {
    ;(config as Record<string, unknown>).app = { name: 'InitialApp' }
    // Read cached merged section and directly mutate a field
    const appSection = config.app as Record<string, unknown>
    appSection.name = 'DirectMutatedName'
    appSection.customFlag = 'kept'

    // Subsequent configSet on a sibling key must preserve direct mutations
    configSet('app.debug', true)

    expect((config.app as Record<string, unknown>).name).toBe('DirectMutatedName')
    expect((config.app as Record<string, unknown>).customFlag).toBe('kept')
    expect((config.app as Record<string, unknown>).debug).toBe(true)
  })
})

describe('root config/cache.ts and config/database.ts', () => {
  it('config/cache.ts exposes a resolved driver (from env.CACHE_DRIVER or memory default)', () => {
    expect(typeof cacheConfig.driver).toBe('string')
    expect(cacheConfig.driver.length).toBeGreaterThan(0)
  })

  it('config/database.ts defines pool and replicas blocks on postgres, singlestore, and vitess', () => {
    for (const key of ['postgres', 'singlestore', 'vitess'] as const) {
      const conn = databaseConfig.connections[key]
      expect(conn?.pool).toBeDefined()
      expect(typeof conn?.pool?.max).toBe('number')
      expect(typeof conn?.pool?.idleTimeoutMs).toBe('number')
      expect(typeof conn?.pool?.acquireTimeoutMs).toBe('number')
      expect(Array.isArray(conn?.replicas)).toBe(true)
    }
  })
})
