import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { __resetSecurityHeadersCache, applySecurityHeaders, applySecurityHeadersToRecord, createJsonSecurityHeaders, createSecurityHeaders, jsonResponseCsp, secureSerializedJsonResponse } from '../src/security-headers'

// stacksjs/stacks#601 — HSTS + companion security headers on every response.

describe('applySecurityHeaders', () => {
  const originalAppEnv = process.env.APP_ENV
  const originalNodeEnv = process.env.NODE_ENV
  const originalDisable = process.env.STACKS_SECURITY_HEADERS_DISABLE
  const originalCsp = process.env.STACKS_CSP
  const originalCspReportOnly = process.env.STACKS_CSP_REPORT_ONLY

  beforeEach(() => {
    __resetSecurityHeadersCache()
    delete process.env.STACKS_SECURITY_HEADERS_DISABLE
    delete process.env.STACKS_CSP
    delete process.env.STACKS_CSP_REPORT_ONLY
  })

  afterEach(() => {
    if (originalAppEnv === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = originalAppEnv
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = originalNodeEnv
    if (originalDisable === undefined) delete process.env.STACKS_SECURITY_HEADERS_DISABLE
    else process.env.STACKS_SECURITY_HEADERS_DISABLE = originalDisable
    if (originalCsp === undefined) delete process.env.STACKS_CSP
    else process.env.STACKS_CSP = originalCsp
    if (originalCspReportOnly === undefined) delete process.env.STACKS_CSP_REPORT_ONLY
    else process.env.STACKS_CSP_REPORT_ONLY = originalCspReportOnly
    __resetSecurityHeadersCache()
  })

  test('sets the always-on triad on every response', () => {
    delete process.env.APP_ENV
    delete process.env.NODE_ENV
    __resetSecurityHeadersCache()
    const h = new Headers()
    applySecurityHeaders(h)
    expect(h.get('X-Content-Type-Options')).toBe('nosniff')
    expect(h.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(h.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin')
  })

  test('sets HSTS only when APP_ENV=production', () => {
    process.env.APP_ENV = 'production'
    __resetSecurityHeadersCache()
    const h = new Headers()
    applySecurityHeaders(h)
    expect(h.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains')
  })

  test('falls back to NODE_ENV when APP_ENV is unset', () => {
    delete process.env.APP_ENV
    process.env.NODE_ENV = 'production'
    __resetSecurityHeadersCache()
    const h = new Headers()
    applySecurityHeaders(h)
    expect(h.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains')
  })

  test('APP_ENV wins over NODE_ENV', () => {
    process.env.APP_ENV = 'staging'
    process.env.NODE_ENV = 'production'
    __resetSecurityHeadersCache()
    const h = new Headers()
    applySecurityHeaders(h)
    expect(h.get('Strict-Transport-Security')).toBeNull()
  })

  test('does not send HSTS in development', () => {
    process.env.APP_ENV = 'development'
    __resetSecurityHeadersCache()
    const h = new Headers()
    applySecurityHeaders(h)
    expect(h.get('Strict-Transport-Security')).toBeNull()
    // Triad still applied
    expect(h.get('X-Content-Type-Options')).toBe('nosniff')
  })

  test('does not overwrite headers the caller already set', () => {
    process.env.APP_ENV = 'production'
    __resetSecurityHeadersCache()
    const h = new Headers({
      'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
      'Referrer-Policy': 'no-referrer',
    })
    applySecurityHeaders(h)
    expect(h.get('X-Frame-Options')).toBe('DENY')
    expect(h.get('Strict-Transport-Security')).toBe('max-age=63072000; includeSubDomains; preload')
    expect(h.get('Referrer-Policy')).toBe('no-referrer')
    // nosniff was not set, so we still apply it
    expect(h.get('X-Content-Type-Options')).toBe('nosniff')
  })

  test('STACKS_SECURITY_HEADERS_DISABLE=true short-circuits everything', () => {
    process.env.APP_ENV = 'production'
    process.env.STACKS_SECURITY_HEADERS_DISABLE = 'true'
    __resetSecurityHeadersCache()
    const h = new Headers()
    applySecurityHeaders(h)
    expect(h.get('X-Content-Type-Options')).toBeNull()
    expect(h.get('X-Frame-Options')).toBeNull()
    expect(h.get('Referrer-Policy')).toBeNull()
    expect(h.get('Strict-Transport-Security')).toBeNull()
  })

  test('STACKS_SECURITY_HEADERS_DISABLE is ignored under a compliance profile where the app is deployed (stacksjs/stacks#3616)', () => {
    const saved = { profile: config.compliance.profile, appUrl: process.env.APP_URL }
    try {
      config.compliance.profile = 'hipaa'
      // The name decides, not the URL of the machine running the test.
      delete process.env.APP_URL
      process.env.APP_ENV = 'production'
      process.env.STACKS_SECURITY_HEADERS_DISABLE = 'true'
      __resetSecurityHeadersCache()
      const h = new Headers()
      applySecurityHeaders(h)
      expect(h.get('X-Content-Type-Options')).toBe('nosniff')
      expect(h.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains')
      const record: Record<string, string> = {}
      applySecurityHeadersToRecord(record)
      expect(record['X-Frame-Options']).toBe('SAMEORIGIN')

      // On a developer's machine it still turns them off.
      process.env.APP_ENV = 'local'
      __resetSecurityHeadersCache()
      const local = new Headers()
      applySecurityHeaders(local)
      expect(local.get('X-Content-Type-Options')).toBeNull()

      // A public APP_URL makes it a deployment, as the template's APP_ENV=development does not.
      process.env.APP_ENV = 'development'
      process.env.APP_URL = 'https://app.example.com'
      __resetSecurityHeadersCache()
      const fromTemplate = new Headers()
      applySecurityHeaders(fromTemplate)
      expect(fromTemplate.get('X-Content-Type-Options')).toBe('nosniff')
    }
    finally {
      config.compliance.profile = saved.profile
      if (saved.appUrl === undefined) delete process.env.APP_URL
      else process.env.APP_URL = saved.appUrl
    }
  })

  test('JSON responses carry a strict CSP under a compliance profile, unless the app set its own (stacksjs/stacks#3616)', () => {
    const saved = config.compliance.profile
    const strict = "default-src 'none'; frame-ancestors 'none'"
    try {
      config.compliance.profile = 'soc2'
      __resetSecurityHeadersCache()
      expect(jsonResponseCsp()).toEqual({ header: 'Content-Security-Policy', value: strict })
      expect(createJsonSecurityHeaders().get('Content-Security-Policy')).toBe(strict)
      expect(secureSerializedJsonResponse('{}', 2).headers.get('Content-Security-Policy')).toBe(strict)
      expect(secureSerializedJsonResponse('{}').headers.get('Content-Security-Policy')).toBe(strict)
      const json = new Headers({ 'Content-Type': 'application/json; charset=utf-8' })
      applySecurityHeaders(json)
      expect(json.get('Content-Security-Policy')).toBe(strict)
      const problem: Record<string, string> = { 'Content-Type': 'application/problem+json' }
      applySecurityHeadersToRecord(problem)
      expect(problem['Content-Security-Policy']).toBe(strict)

      // A page the router renders gets none: the strict policy would block its styles.
      expect(createSecurityHeaders().get('Content-Security-Policy')).toBeNull()
      const html = new Headers({ 'Content-Type': 'text/html; charset=utf-8' })
      applySecurityHeaders(html)
      expect(html.get('Content-Security-Policy')).toBeNull()

      // The app's own policy wins on every response, a report-only one included.
      process.env.STACKS_CSP = "default-src 'self'"
      __resetSecurityHeadersCache()
      expect(createJsonSecurityHeaders().get('Content-Security-Policy')).toBe("default-src 'self'")
      delete process.env.STACKS_CSP
      process.env.STACKS_CSP_REPORT_ONLY = "default-src 'self'"
      __resetSecurityHeadersCache()
      expect(createJsonSecurityHeaders().get('Content-Security-Policy')).toBeNull()
      expect(createJsonSecurityHeaders().get('Content-Security-Policy-Report-Only')).toBe("default-src 'self'")
      expect(jsonResponseCsp()).toEqual({ header: 'Content-Security-Policy-Report-Only', value: "default-src 'self'" })

      // Without a profile, none, as before.
      delete process.env.STACKS_CSP_REPORT_ONLY
      config.compliance.profile = false
      __resetSecurityHeadersCache()
      expect(createJsonSecurityHeaders().get('Content-Security-Policy')).toBeNull()
      expect(jsonResponseCsp()).toBeNull()
    }
    finally {
      config.compliance.profile = saved
    }
  })

  test('adds production defaults to a fresh response-init record', () => {
    process.env.APP_ENV = 'production'
    process.env.STACKS_CSP = "default-src 'self'"
    __resetSecurityHeadersCache()
    const headers: Record<string, string> = { Link: '</next>; rel="next"' }

    applySecurityHeadersToRecord(headers)

    expect(headers.Link).toBe('</next>; rel="next"')
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
    expect(headers['X-Frame-Options']).toBe('SAMEORIGIN')
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin')
    expect(headers['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains')
    expect(headers['Content-Security-Policy']).toBe("default-src 'self'")
  })

  test('leaves a fresh response-init record alone when disabled', () => {
    process.env.STACKS_SECURITY_HEADERS_DISABLE = 'true'
    __resetSecurityHeadersCache()
    const headers: Record<string, string> = { Link: '</next>; rel="next"' }

    applySecurityHeadersToRecord(headers)

    expect(headers).toEqual({ Link: '</next>; rel="next"' })
  })

  test('clones the resolved header template', () => {
    process.env.APP_ENV = 'production'
    __resetSecurityHeadersCache()
    const first = createSecurityHeaders()
    first.set('X-Frame-Options', 'DENY')

    const second = createSecurityHeaders()
    expect(second.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(second.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains')
  })

  test('keeps compression variance out of its cloned JSON template', () => {
    const first = createJsonSecurityHeaders()
    first.delete('Content-Type')

    expect(createJsonSecurityHeaders().get('Content-Type')).toBe('application/json;charset=utf-8')
    expect(createJsonSecurityHeaders().get('Vary')).toBeNull()
    expect(createSecurityHeaders().get('Content-Type')).toBeNull()
    expect(createSecurityHeaders().get('Vary')).toBeNull()
  })

  test('keeps cached templates isolated from response header mutations', () => {
    const serialized = secureSerializedJsonResponse('{"ok":true}', 11)
    serialized.headers.set('X-Frame-Options', 'DENY')
    serialized.headers.delete('Content-Type')
    serialized.headers.set('Content-Length', '999')

    expect(secureSerializedJsonResponse('{"ok":true}', 11).headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(secureSerializedJsonResponse('{"ok":true}', 11).headers.get('Content-Type')).toBe('application/json;charset=utf-8')
    expect(secureSerializedJsonResponse('{"ok":true}', 11).headers.get('Vary')).toBeNull()
    expect(secureSerializedJsonResponse('{"ok":true}', 11).headers.get('Content-Length')).toBe('11')
  })

  test('resets length templates with the environment-derived headers', () => {
    process.env.STACKS_CSP = "default-src 'self'"
    __resetSecurityHeadersCache()
    expect(secureSerializedJsonResponse('{}', 2).headers.get('Content-Security-Policy')).toBe("default-src 'self'")

    delete process.env.STACKS_CSP
    __resetSecurityHeadersCache()
    expect(secureSerializedJsonResponse('{}', 2).headers.get('Content-Security-Policy')).toBeNull()
  })

  test('isolates request ids stored in a shared length template', () => {
    const first = secureSerializedJsonResponse('{}', 2, 'request-one')
    const second = secureSerializedJsonResponse('{}', 2, 'request-two')
    const absent = secureSerializedJsonResponse('{}', 2)

    expect(first.headers.get('X-Request-ID')).toBe('request-one')
    expect(second.headers.get('X-Request-ID')).toBe('request-two')
    expect(absent.headers.get('X-Request-ID')).toBeNull()
  })

  test('keeps transport-derived lengths and cached metadata isolated', () => {
    const first = secureSerializedJsonResponse('{}', undefined, 'request-one', 'token=one')
    const second = secureSerializedJsonResponse('{}', undefined, 'request-two', 'token=two')
    const absent = secureSerializedJsonResponse('{}')

    expect(first.headers.get('Content-Length')).toBeNull()
    expect(first.headers.get('X-Request-ID')).toBe('request-one')
    expect(first.headers.get('Set-Cookie')).toBe('token=one')
    expect(second.headers.get('X-Request-ID')).toBe('request-two')
    expect(second.headers.get('Set-Cookie')).toBe('token=two')
    expect(absent.headers.get('X-Request-ID')).toBeNull()
    expect(absent.headers.get('Set-Cookie')).toBeNull()
  })

  test('keeps cached plain response metadata isolated', () => {
    const first = secureSerializedJsonResponse('{}')
    first.headers.set('X-Frame-Options', 'DENY')
    first.headers.delete('Content-Type')

    const second = secureSerializedJsonResponse('{}')
    expect(second.headers.get('X-Frame-Options')).toBe('SAMEORIGIN')
    expect(second.headers.get('Content-Type')).toBe('application/json;charset=utf-8')
  })

  test('isolates CSRF cookies stored in shared length templates', () => {
    const first = secureSerializedJsonResponse('{}', 2, 'request-one', 'csrf=one')
    const second = secureSerializedJsonResponse('{}', 2, 'request-two', 'csrf=two')
    const withoutId = secureSerializedJsonResponse('{}', 2, undefined, 'csrf=three')
    const absent = secureSerializedJsonResponse('{}', 2)

    expect(first.headers.get('Set-Cookie')).toBe('csrf=one')
    expect(first.headers.get('X-Request-ID')).toBe('request-one')
    expect(second.headers.get('Set-Cookie')).toBe('csrf=two')
    expect(second.headers.get('X-Request-ID')).toBe('request-two')
    expect(withoutId.headers.get('Set-Cookie')).toBe('csrf=three')
    expect(withoutId.headers.get('X-Request-ID')).toBeNull()
    expect(absent.headers.get('Set-Cookie')).toBeNull()
    expect(absent.headers.get('X-Request-ID')).toBeNull()
  })

  test('isolates response metadata across varied JSON lengths', async () => {
    process.env.APP_ENV = 'production'
    process.env.STACKS_CSP = "default-src 'self'"
    const responses = Array.from({ length: 256 }, (_, index) => {
      const body = JSON.stringify({ message: 'é😀'.repeat(index) })
      const length = Buffer.byteLength(body)
      const requestId = index % 2 === 0 ? `request-${index}` : undefined
      const cookie = index % 4 < 2 ? `csrf=${index}` : undefined
      const response = secureSerializedJsonResponse(body, length, requestId, cookie)
      return { response, body, length, requestId, cookie }
    })

    // Inspect retained responses only after all the other sizes and metadata
    // combinations have been constructed, then mutate one independently.
    responses[200]!.response.headers.set('X-Frame-Options', 'DENY')
    for (const [index, { response, body, length, requestId, cookie }] of responses.entries()) {
      expect(await response.text()).toBe(body)
      expect(response.headers.get('Content-Length')).toBe(String(length))
      expect(response.headers.get('X-Request-ID')).toBe(requestId ?? null)
      expect(response.headers.get('Set-Cookie')).toBe(cookie ?? null)
      expect(response.headers.get('Content-Type')).toBe('application/json;charset=utf-8')
      expect(response.headers.get('X-Frame-Options')).toBe(index === 200 ? 'DENY' : 'SAMEORIGIN')
      expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains')
      expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'self'")
    }

    const noLength = secureSerializedJsonResponse('{}')
    expect(noLength.headers.get('Content-Length')).toBeNull()
    expect(noLength.headers.get('X-Request-ID')).toBeNull()
    expect(noLength.headers.get('Set-Cookie')).toBeNull()

    delete process.env.STACKS_CSP
    process.env.STACKS_SECURITY_HEADERS_DISABLE = 'true'
    __resetSecurityHeadersCache()
    for (let index = 0; index < 256; index++) {
      const body = JSON.stringify('x'.repeat(index))
      const response = secureSerializedJsonResponse(body, body.length)
      expect(response.headers.get('Content-Length')).toBe(String(body.length))
      expect(response.headers.get('Content-Security-Policy')).toBeNull()
      expect(response.headers.get('X-Frame-Options')).toBeNull()
    }
  })

  test('programmatic serve() honors config/compliance.ts without eagerly importing @stacksjs/config', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'stacks-router-programmatic-compliance-'))
    try {
      mkdirSync(join(dir, 'config'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), '{"name":"fixture"}\n')
      writeFileSync(join(dir, 'config', 'app.ts'), 'export default { name: "fixture" }\n')
      writeFileSync(join(dir, 'config', 'compliance.ts'), 'export default { profile: "soc2" }\n')
      const runtimeEntry = join(import.meta.dir, '../src/runtime.ts')
      const probe = `
        import { createStacksRouter, disableViewRouting } from ${JSON.stringify(runtimeEntry)}
        const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false, requestIds: false })
        disableViewRouting(router.bunRouter)
        router.get('/ping', () => ({ ok: true }))
        const server = await router.serve({ hostname: '127.0.0.1', port: 0, nativeRoutes: true })
        try {
          const res = await fetch(\`http://127.0.0.1:\${server.port}/ping\`)
          console.log(JSON.stringify({
            status: res.status,
            xfo: res.headers.get('x-frame-options'),
            csp: res.headers.get('content-security-policy'),
          }))
        }
        finally {
          await server.stop(true)
        }
      `
      const child = Bun.spawn([process.execPath, '--no-env-file', `--config=${join(import.meta.dir, 'fixtures/cold-start.toml')}`, '-e', probe], {
        cwd: dir,
        env: { ...process.env, APP_ENV: 'production', NODE_ENV: 'production', STACKS_SECURITY_HEADERS_DISABLE: 'true' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      const parsed = JSON.parse(stdout.trim()) as { status: number, xfo: string | null, csp: string | null }
      expect(parsed.status).toBe(200)
      expect(parsed.xfo).toBe('SAMEORIGIN')
      expect(parsed.csp).toBe("default-src 'none'; frame-ancestors 'none'")
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
