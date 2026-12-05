import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSlowQueryListeners, getCurrentQueryDurationMs, recordQueryExecution, whenQueryingForLongerThan } from '@stacksjs/database/slow-query'
import { Pulse } from '@stacksjs/debugbar'
import { createHealthRegistry } from '@stacksjs/health'
import { signedImageUrl } from '@stacksjs/image'
import { projectPath } from '@stacksjs/path'
import {
  clearMiddlewareCache,
  createStacksRouter,
  downloadResponse,
  fileResponse,
  NPlusOneQueryError,
  provideMiddleware,
  runWithQueryTracking,
  trackQuery,
} from '../src'

const tempDirs: string[] = []
const createdViewFiles: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  while (createdViewFiles.length > 0) {
    rmSync(createdViewFiles.pop()!, { force: true })
  }
  clearSlowQueryListeners()
  clearMiddlewareCache()
  Pulse.reset()
  Pulse.configure({ enabled: true, slowRequestMs: 1000 })
})

describe('Task 1: Default multipart body cap vs explicit .maxBodySize() and JSON cap', () => {
  it('allows a 10 MiB + 1 byte multipart/form-data upload through to route validation while enforcing explicit .maxBodySize() and >10 MiB JSON cap', async () => {
    const router = createStacksRouter({ csrf: false })

    router.post('/upload', (req) => {
      const files = req.files as Record<string, File> | undefined
      const file = files?.avatar
      return Response.json({ received: Boolean(file), size: file?.size ?? 0 }, { status: 200 })
    })

    router.post('/tiny-upload', () => ({ ok: true })).maxBodySize(512)
    router.post('/json-endpoint', req => ({ ok: true, body: req.all() }))

    // 10 MiB + 1 byte multipart upload passes the router's default multipart headroom (50 MiB)
    const form = new FormData()
    form.append('avatar', new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'huge.png', { type: 'image/png' }))
    const largeMultipartRes = await router.handleRequest(new Request('http://localhost/upload', {
      method: 'POST',
      body: form,
    }))
    expect(largeMultipartRes.status).toBe(200)
    const largePayload = await largeMultipartRes.json() as { received: boolean, size: number }
    expect(largePayload.received).toBe(true)
    expect(largePayload.size).toBe(10 * 1024 * 1024 + 1)

    // Explicit .maxBodySize(512) still returns 413 for an oversized multipart upload
    const smallForm = new FormData()
    smallForm.append('avatar', new File([new Uint8Array(2048)], 'medium.png', { type: 'image/png' }))
    const cappedMultipartRes = await router.handleRequest(new Request('http://localhost/tiny-upload', {
      method: 'POST',
      body: smallForm,
    }))
    expect(cappedMultipartRes.status).toBe(413)

    // Oversized JSON (> 10 MiB) still returns 413
    const oversizedJsonRes = await router.handleRequest(new Request('http://localhost/json-endpoint', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(10 * 1024 * 1024 + 100),
      },
      body: '{}',
    }))
    expect(oversizedJsonRes.status).toBe(413)

    // Oversized multipart (> 50 MiB) returns 413
    const oversizedMultipartRes = await router.handleRequest(new Request('http://localhost/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=----abc',
        'Content-Length': String(50 * 1024 * 1024 + 100),
      },
      body: '',
    }))
    expect(oversizedMultipartRes.status).toBe(413)
  })
})

describe('Task 2: route.view() XSS escaping and prototype traversal protection', () => {
  it('HTML-escapes {{ expr }} values, supports {{{ raw }}} without double-interpolation, and blocks prototype traversal', async () => {
    const viewName = `__round4_xss_test_${Date.now()}`
    const viewsDir = projectPath('resources/views')
    mkdirSync(viewsDir, { recursive: true })
    const templateFile = join(viewsDir, `${viewName}.html`)
    createdViewFiles.push(templateFile)

    writeFileSync(
      templateFile,
      [
        '<p id="escaped">{{ name }}</p>',
        '<p id="nested">{{ user.bio }}</p>',
        '<p id="raw">{{{ badge }}}</p>',
        '<p id="proto">{{ __proto__ }}</p>',
        '<p id="ctor">{{ constructor.name }}</p>',
        '<p id="inherited">{{ toString }}</p>',
        '<p id="nested-ctor">{{ user.constructor.name }}</p>',
      ].join('\n'),
    )

    const router = createStacksRouter({ csrf: false })
    router.view('/greet/{name}', viewName, {
      user: { bio: '"quoted" & \'single\' <tag>' },
      badge: '<strong>{{ name }}</strong>',
    })

    const res = await router.handleRequest(
      new Request('http://localhost/greet/%3Cscript%3Ealert(1)%3C%2Fscript%3E'),
    )
    expect(res.status).toBe(200)
    const html = await res.text()

    // Escaped route param (no raw <script>)
    expect(html).toContain('<p id="escaped">&lt;script&gt;alert(1)&lt;/script&gt;</p>')
    expect(html).not.toContain('<script>')

    // Escaped nested data (&, ", ', <, >)
    expect(html).toContain('<p id="nested">&quot;quoted&quot; &amp; &#39;single&#39; &lt;tag&gt;</p>')

    // Explicit raw {{{ }}} preserves markup without re-interpolating {{ name }} inside it
    expect(html).toContain('<p id="raw"><strong>{{ name }}</strong></p>')

    // Prototype / inherited properties are blocked
    expect(html).toContain('<p id="proto"></p>')
    expect(html).toContain('<p id="ctor"></p>')
    expect(html).toContain('<p id="inherited"></p>')
    expect(html).toContain('<p id="nested-ctor"></p>')
  })
})

describe('Task 3: ReDoS fixes in query-tracking.ts and wildcardMatch()', () => {
  it('strips leading SQL comments and whitespace in linear O(n) time without ReDoS', () => {
    const evilUnclosed = `${' '.repeat(50_000)}/* unclosed comment ${' '.repeat(50_000)}`
    const start = performance.now()
    runWithQueryTracking(() => {
      trackQuery(evilUnclosed)
    }, { threshold: 1, mode: 'throw' })
    const elapsedMs = performance.now() - start
    expect(elapsedMs).toBeLessThan(100)

    // Still detects read queries preceded by block + line comments
    expect(() => {
      runWithQueryTracking(() => {
        trackQuery('  /* trace:1 */ -- leading comment\r\n   SELECT * FROM users WHERE id = 1')
        trackQuery('  /* trace:2 */ -- leading comment\r\n   SELECT * FROM users WHERE id = 2')
      }, { threshold: 1, mode: 'throw' })
    }).toThrow(NPlusOneQueryError)

    // Still ignores write queries preceded by comments
    expect(() => {
      runWithQueryTracking(() => {
        trackQuery('/* batch */ INSERT INTO logs (msg) VALUES (\'a\')')
        trackQuery('/* batch */ INSERT INTO logs (msg) VALUES (\'b\')')
      }, { threshold: 1, mode: 'throw' })
    }).not.toThrow()
  })

  it('evaluates wildcardMatch() in linear time on multi-star ReDoS patterns while preserving glob semantics', async () => {
    const router = createStacksRouter({ csrf: false })
    router.get('/a/b/c', (req) => {
      const evilPattern = 'a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b'
      const evilValue = 'a'.repeat(500)
      const t0 = performance.now()
      const matchedEvil = req.is(evilPattern)
      const matchedRoute = req.routeIs(evilPattern)
      const elapsed = performance.now() - t0
      return {
        matchedEvil,
        matchedRoute,
        elapsed,
        wildStar: req.is('a/*'),
        wildMid: req.is('a/*/c'),
        wildDouble: req.is('a**c'),
        wildMiss: req.is('a/*/d'),
        routeWild: req.routeIs('alpha.*'),
        // Also test via long path
        evilValueLen: evilValue.length,
      }
    }).name('alpha.beta.gamma')

    const res = await router.handleRequest(new Request('http://localhost/a/b/c'))
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.matchedEvil).toBe(false)
    expect(body.matchedRoute).toBe(false)
    expect(body.elapsed as number).toBeLessThan(50)
    expect(body.wildStar).toBe(true)
    expect(body.wildMid).toBe(true)
    expect(body.wildDouble).toBe(true)
    expect(body.wildMiss).toBe(false)
    expect(body.routeWild).toBe(true)

    // Worst-case long input against multi-star pattern via route name
    const router2 = createStacksRouter({ csrf: false })
    router2.get('/redos', (req) => {
      const t0 = performance.now()
      const hit = req.routeIs('a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b')
      return { hit, elapsed: performance.now() - t0 }
    }).name('a'.repeat(400))

    const res2 = await router2.handleRequest(new Request('http://localhost/redos'))
    const body2 = await res2.json() as { hit: boolean, elapsed: number }
    expect(body2.hit).toBe(false)
    expect(body2.elapsed).toBeLessThan(50)
  })
})

describe('Task 4: fileResponse / downloadResponse rootDir confinement and null-byte rejection', () => {
  it('enforces rootDir confinement, symlink realpath checks, and null-byte rejection', async () => {
    const base = mkdtempSync(join(tmpdir(), 'stacks-file-confine-'))
    tempDirs.push(base)

    const rootDir = join(base, 'public')
    const subDir = join(rootDir, 'docs')
    mkdirSync(subDir, { recursive: true })

    const allowedFile = join(subDir, 'hello.txt')
    writeFileSync(allowedFile, 'safe content')

    const secretFile = join(base, 'secret.txt')
    writeFileSync(secretFile, 'top-secret')

    const escapeLink = join(rootDir, 'escape-link.txt')
    symlinkSync(secretFile, escapeLink)

    // Valid relative path inside rootDir -> 200
    const okRel = await fileResponse('docs/hello.txt', { rootDir })
    expect(okRel.status).toBe(200)
    expect(await okRel.text()).toBe('safe content')

    // Valid absolute path inside rootDir -> 200
    const okAbs = await downloadResponse(allowedFile, 'hello.txt', { rootDir })
    expect(okAbs.status).toBe(200)
    expect(okAbs.headers.get('content-disposition')).toContain('attachment;')
    expect(await okAbs.text()).toBe('safe content')

    // Missing file inside rootDir -> 404
    const missing = await fileResponse('docs/does-not-exist.txt', { rootDir })
    expect(missing.status).toBe(404)

    // Relative ../ traversal to existing file outside rootDir -> 403
    const traversalExisting = await fileResponse('../secret.txt', { rootDir })
    expect(traversalExisting.status).toBe(403)

    // Relative ../ traversal to non-existent file outside rootDir -> 403
    const traversalMissing = await fileResponse('../../etc/nonexistent-secret', { rootDir })
    expect(traversalMissing.status).toBe(403)

    // Symlink inside rootDir pointing outside rootDir -> 403
    const symlinkEscape = await fileResponse(escapeLink, { rootDir })
    expect(symlinkEscape.status).toBe(403)

    // Null byte in filePath -> 403
    const nullBytePath = await fileResponse(`${allowedFile}\0.png`, { rootDir })
    expect(nullBytePath.status).toBe(403)

    // Null byte in rootDir -> 403
    const nullByteRoot = await fileResponse('docs/hello.txt', { rootDir: `${rootDir}\0` })
    expect(nullByteRoot.status).toBe(403)
  })
})

describe('Task 5: Router hot-path performance (middleware chain cache & Pulse disabled guard)', () => {
  it('caches sorted middleware chains, preserves per-request params, and invalidates on provideMiddleware/clearMiddlewareCache', async () => {
    const order: string[] = []
    let version = 1

    provideMiddleware({
      LateMw: async () => ({
        default: {
          priority: 20,
          handle(req: any) {
            order.push(`late:v${version}:${req._middlewareParams?.LateMw ?? ''}`)
          },
        },
      }),
      EarlyMw: async () => ({
        default: {
          priority: 5,
          handle() {
            order.push(`early:v${version}`)
          },
        },
      }),
    })

    const router = createStacksRouter({ csrf: false })
    router.get('/chained', () => ({ ok: true })).middleware(['LateMw:first', 'EarlyMw'])

    // First request populates chain cache & sorts by priority (EarlyMw 5 before LateMw 20)
    const r1 = await router.handleRequest(new Request('http://localhost/chained'))
    expect(r1.status).toBe(200)
    expect(order).toEqual(['early:v1', 'late:v1:first'])

    // Second request hits cached sorted chain and still populates _middlewareParams
    order.length = 0
    const r2 = await router.handleRequest(new Request('http://localhost/chained'))
    expect(r2.status).toBe(200)
    expect(order).toEqual(['early:v1', 'late:v1:first'])

    // Re-providing middleware invalidates cached chain
    version = 2
    provideMiddleware({
      EarlyMw: async () => ({
        default: {
          priority: 30, // Now runs AFTER LateMw (priority 20)
          handle() {
            order.push(`early:v${version}`)
          },
        },
      }),
    })

    order.length = 0
    const r3 = await router.handleRequest(new Request('http://localhost/chained'))
    expect(r3.status).toBe(200)
    expect(order).toEqual(['late:v2:first', 'early:v2'])
  })

  it('skips Pulse recording and URL parsing when Pulse is disabled, and resumes when re-enabled', async () => {
    Pulse.reset()
    Pulse.configure({ enabled: false, slowRequestMs: 0 })

    const router = createStacksRouter({ csrf: false })
    router.get('/fast-ping', () => ({ ok: true }))

    const res1 = await router.handleRequest(new Request('http://localhost/fast-ping'))
    expect(res1.status).toBe(200)
    expect(Pulse.snapshot().totals.requests).toBe(0)

    Pulse.configure({ enabled: true, slowRequestMs: 0 })
    const res2 = await router.handleRequest(new Request('http://localhost/fast-ping'))
    expect(res2.status).toBe(200)
    expect(Pulse.snapshot().totals.requests).toBe(1)
  })
})

describe('Task 6: Last-mile wiring (/up, rotated remember cookie, query duration budget, opt-in route helpers)', () => {
  it('mounts /up liveness probe in health() without clobbering user-defined /up routes (before or after)', async () => {
    // Default /up from health()
    const r1 = createStacksRouter({ csrf: false }).health()
    const upRes = await r1.handleRequest(new Request('http://localhost/up'))
    expect(upRes.status).toBe(200)
    const upBody = await upRes.json() as { ok: boolean, status: string, uptimeSeconds: number }
    expect(upBody.ok).toBe(true)
    expect(upBody.status).toBe('up')
    expect(typeof upBody.uptimeSeconds).toBe('number')

    // User /up defined BEFORE health() wins
    const r2 = createStacksRouter({ csrf: false })
    r2.get('/up', () => ({ custom: 'before' }))
    r2.health()
    const beforeRes = await r2.handleRequest(new Request('http://localhost/up'))
    expect(beforeRes.status).toBe(200)
    expect(await beforeRes.json()).toEqual({ custom: 'before' })

    // User /up defined AFTER health() also wins
    const r3 = createStacksRouter({ csrf: false }).health()
    r3.get('/up', () => ({ custom: 'after' }))
    const afterRes = await r3.handleRequest(new Request('http://localhost/up'))
    expect(afterRes.status).toBe(200)
    expect(await afterRes.json()).toEqual({ custom: 'after' })
  })

  it('emits rotated remember-me Set-Cookie from request auth/guard state and clears it per request', async () => {
    const AUTH_STATE_KEY = Symbol.for('stacks.requestAuthState')
    const GUARD_STATE_KEY = Symbol.for('stacks.authGuardStates')
    const router = createStacksRouter({ csrf: false })

    router.get('/remember-async', async (req) => {
      ;(req as unknown as Record<symbol, unknown>)[AUTH_STATE_KEY] = {
        rotatedRememberCookie: 'stacks_remember=42|rotated-token-abc; Path=/; HttpOnly; SameSite=Lax',
      }
      return Response.json({ ok: true })
    })

    router.get('/remember-sync', (req) => {
      const guards = new Map<string, { rotatedRememberCookie?: string }>()
      guards.set('web', {
        rotatedRememberCookie: 'stacks_remember=99|guard-token-xyz; Path=/; HttpOnly; SameSite=Lax',
      })
      ;(req as unknown as Record<symbol, unknown>)[GUARD_STATE_KEY] = guards
      return new Response('ok', { status: 200 })
    })

    router.get('/plain', () => ({ ok: true }))

    const resAsync = await router.handleRequest(new Request('http://localhost/remember-async'))
    expect(resAsync.status).toBe(200)
    expect(resAsync.headers.getSetCookie()).toContain('stacks_remember=42|rotated-token-abc; Path=/; HttpOnly; SameSite=Lax')

    const resSync = await router.handleRequest(new Request('http://localhost/remember-sync'))
    expect(resSync.status).toBe(200)
    expect(resSync.headers.getSetCookie()).toContain('stacks_remember=99|guard-token-xyz; Path=/; HttpOnly; SameSite=Lax')

    // Subsequent unrelated request receives no leaked remember cookie
    const resPlain = await router.handleRequest(new Request('http://localhost/plain'))
    expect(resPlain.status).toBe(200)
    expect(resPlain.headers.getSetCookie().some(c => c.startsWith('stacks_remember='))).toBe(false)
  })

  it('wraps request execution in runWithQueryDurationBudget() when slow-query listeners are active', async () => {
    const events: Array<{ cumulativeDurationMs: number, scope: string }> = []
    whenQueryingForLongerThan(50, (ev) => {
      events.push({ cumulativeDurationMs: ev.cumulativeDurationMs, scope: ev.scope })
    }, { mode: 'cumulative' })

    const router = createStacksRouter({ csrf: false })
    router.get('/db-work', () => {
      recordQueryExecution({ sql: 'SELECT 1', durationMs: 30, connection: 'sqlite' })
      recordQueryExecution({ sql: 'SELECT 2', durationMs: 35, connection: 'sqlite' })
      return { totalMs: getCurrentQueryDurationMs() }
    })

    const r1 = await router.handleRequest(new Request('http://localhost/db-work'))
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ totalMs: 65 })
    expect(events).toHaveLength(1)
    expect(events[0]!.scope).toBe('cumulative')
    expect(events[0]!.cumulativeDurationMs).toBe(65)

    // Second request starts with a fresh 0ms budget
    const r2 = await router.handleRequest(new Request('http://localhost/db-work'))
    expect(await r2.json()).toEqual({ totalMs: 65 })
    expect(events).toHaveLength(2)
  })

  it('wires route.imageTransform(), route.tus(), and route.ohDearHealth() opt-in helpers', async () => {
    const secret = 'round4-image-transform-secret-key-12345'
    const fakePng = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

    const registry = createHealthRegistry()
    registry.register({
      name: 'db',
      label: 'Database',
      run: () => ({ status: 'ok', shortSummary: 'Connected' }),
    })

    const router = createStacksRouter({ csrf: false })
      .imageTransform('/_img', {
        secret,
        resolveSource: async path => (path === 'avatars/hero.png' ? fakePng : null),
        transform: async source => ({
          bytes: source,
          mimeType: 'image/png',
          width: 100,
          height: 100,
        }),
      })
      .tus('/tus')
      .ohDearHealth('/__ohdear', {
        registry,
        secret: 'ohdear-secret-token',
      })

    // 1. imageTransform: valid signed URL -> 200; unsigned -> 403
    const signedUrl = signedImageUrl('avatars/hero.png', { w: 100, format: 'png' }, {
      baseUrl: 'http://localhost',
      prefix: '/_img',
      secret,
      expiresInSeconds: 300,
    })
    const imgOk = await router.handleRequest(new Request(signedUrl))
    expect(imgOk.status).toBe(200)
    expect(imgOk.headers.get('content-type')).toBe('image/png')
    expect(imgOk.headers.get('etag')).toBeTruthy()

    const imgForbidden = await router.handleRequest(new Request('http://localhost/_img/avatars/hero.png?w=100'))
    expect(imgForbidden.status).toBe(403)

    // 2. tus: OPTIONS -> POST -> HEAD -> PATCH -> DELETE
    const tusOpt = await router.handleRequest(new Request('http://localhost/tus', { method: 'OPTIONS' }))
    expect(tusOpt.status).toBe(204)
    expect(tusOpt.headers.get('tus-resumable')).toBe('1.0.0')

    const tusCreate = await router.handleRequest(new Request('http://localhost/tus', {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': '5',
      },
    }))
    expect(tusCreate.status).toBe(201)
    const uploadUrl = tusCreate.headers.get('location')!
    expect(uploadUrl).toMatch(/^http:\/\/localhost\/tus\/[A-Za-z0-9_-]+$/)

    const tusHead = await router.handleRequest(new Request(uploadUrl, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': '1.0.0' },
    }))
    expect(tusHead.status).toBe(200)
    expect(tusHead.headers.get('upload-offset')).toBe('0')

    const tusPatch = await router.handleRequest(new Request(uploadUrl, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '0',
      },
      body: new TextEncoder().encode('hello'),
    }))
    expect(tusPatch.status).toBe(204)
    expect(tusPatch.headers.get('upload-offset')).toBe('5')

    const tusDel = await router.handleRequest(new Request(uploadUrl, {
      method: 'DELETE',
      headers: { 'Tus-Resumable': '1.0.0' },
    }))
    expect(tusDel.status).toBe(204)

    // 3. ohDearHealth: missing secret -> 401; valid secret -> 200 with Oh Dear schema
    const ohDearUnauth = await router.handleRequest(new Request('http://localhost/__ohdear'))
    expect(ohDearUnauth.status).toBe(401)

    const ohDearOk = await router.handleRequest(new Request('http://localhost/__ohdear', {
      headers: { 'oh-dear-health-check-secret': 'ohdear-secret-token' },
    }))
    expect(ohDearOk.status).toBe(200)
    const ohDearBody = await ohDearOk.json() as { finishedAt: number, checkResults: Array<{ name: string, status: string }> }
    expect(typeof ohDearBody.finishedAt).toBe('number')
    expect(ohDearBody.checkResults).toHaveLength(1)
    expect(ohDearBody.checkResults[0]).toMatchObject({ name: 'db', status: 'ok' })
  })
})
