import { describe, expect, it } from 'bun:test'
import {
  analyzeQueries,
  Collection,
  createRecordId,
  currentCollection,
  debugbarScriptTag,
  extractCspScriptNonce,
  injectDebugbar,
  isInjectableDocument,
  isLocalHostname,
  isLoopbackAddress,
  isRecordId,
  isSameOriginRequest,
  isSensitiveName,
  normalizeSql,
  redact,
  redactHeaders,
  redactUrl,
  REDACTED,
  resolveDebugbarConfig,
  runWithCollection,
  sanitizePulsePath,
  sanitizePulseSql,
  withoutCollection,
} from '../src/index'

describe('debugbar security, redaction, SQL analysis & injection deep edge cases', () => {
  it('enforces local/loopback and same-origin guards strictly', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('10.0.0.1')).toBe(false)
    expect(isLoopbackAddress('8.8.8.8')).toBe(false)

    expect(isLocalHostname('localhost')).toBe(true)
    expect(isLocalHostname('app.localhost')).toBe(true)
    expect(isLocalHostname('127.0.0.1')).toBe(true)
    expect(isLocalHostname('evil-localhost.com')).toBe(false)

    const same = new Request('http://localhost:3000/_debugbar/open', {
      headers: { Origin: 'http://localhost:3000' },
    })
    const cross = new Request('http://localhost:3000/_debugbar/open', {
      headers: { Origin: 'https://evil.example' },
    })
    expect(isSameOriginRequest(same)).toBe(true)
    expect(isSameOriginRequest(cross)).toBe(false)
  })

  it('redacts sensitive headers, query secrets, credentials in URLs, and circular objects safely', () => {
    expect(isSensitiveName('Authorization')).toBe(true)
    expect(isSensitiveName('x-api-key')).toBe(true)
    expect(isSensitiveName('password_confirmation')).toBe(true)
    expect(isSensitiveName('content-type')).toBe(false)

    const headers = redactHeaders(new Headers({
      'Authorization': 'Bearer supersecret',
      'Cookie': 'session=abc',
      'X-Request-Id': 'req-1',
    }))
    expect(headers.authorization).toBe(REDACTED)
    expect(headers.cookie).toBe(REDACTED)
    expect(headers['x-request-id']).toBe('req-1')
    expect(redactHeaders(null)).toEqual({})

    const cleanUrl = redactUrl(new URL('https://user:pass@example.com/reset?token=secret123&page=2'))
    expect(cleanUrl).not.toContain('pass')
    expect(cleanUrl).not.toContain('secret123')
    expect(cleanUrl).toContain('page=2')

    const cyclic: Record<string, unknown> = { apiKey: 'k123', ok: 'yes' }
    cyclic.self = cyclic
    const out = redact(cyclic) as Record<string, unknown>
    expect(out.apiKey).toBe(REDACTED)
    expect(out.ok).toBe('yes')
  })

  it('normalizes SQL literals, detects N+1, slow, and duplicate queries, and sanitizes Pulse paths/SQL', () => {
    const n1 = normalizeSql(`SELECT * FROM users WHERE id = 42 AND email = 'alice@example.com'`)
    const n2 = normalizeSql(`SELECT * FROM users WHERE id = 99 AND email = 'bob@example.com'`)
    expect(n1).toBe(n2)

    const report = analyzeQueries([
      { sql: 'SELECT * FROM posts WHERE user_id = 1', duration: 2 },
      { sql: 'SELECT * FROM posts WHERE user_id = 2', duration: 150 },
      { sql: 'SELECT * FROM posts WHERE user_id = 3', duration: 2 },
      { sql: 'SELECT * FROM posts WHERE user_id = 1', duration: 2 },
    ], { slowThresholdMs: 100, nPlusOneThreshold: 3 })
    expect(report.nPlusOne.length).toBe(1)
    expect(report.duplicates).toBe(1)
    expect(report.slow).toBe(1)

    expect(sanitizePulsePath('/users/12345?token=secret#frag')).toBe('/users/12345?token=[redacted]')
    expect(sanitizePulseSql(`SELECT * FROM secrets WHERE token = 'top-secret'`)).not.toContain('top-secret')
  })

  it('validates record IDs, extracts CSP nonces, injects safely before </body>, and isolates collection context', async () => {
    const id = createRecordId()
    expect(isRecordId(id)).toBe(true)
    expect(isRecordId('../etc/passwd')).toBe(false)
    expect(isRecordId('')).toBe(false)

    expect(extractCspScriptNonce(new Headers({
      'Content-Security-Policy': `default-src 'self'; script-src 'self' 'nonce-abc123=='`,
    }))).toBe('abc123==')
    expect(extractCspScriptNonce(new Headers({
      'Content-Security-Policy': `default-src 'self'`,
    }))).toBeUndefined()

    const htmlRes = new Response('<!doctype html><html><body><p>Hello</p></body></html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
    const jsonRes = new Response('{"ok":true}', {
      headers: { 'Content-Type': 'application/json' },
    })
    const fragmentRes = new Response('<div>frag</div>', {
      headers: { 'Content-Type': 'text/html', 'X-Stx-Fragment': 'true' },
    })
    expect(isInjectableDocument(htmlRes)).toBe(true)
    expect(isInjectableDocument(jsonRes)).toBe(false)
    expect(isInjectableDocument(fragmentRes)).toBe(false)

    const tag = debugbarScriptTag({ id, token: 't"1', version: 'v1', nonce: 'n123' })
    expect(tag).toContain('nonce="n123"')
    expect(tag).toContain('data-token="t&quot;1"')

    const injectedRes = injectDebugbar(htmlRes, { id, token: 'tok', version: 'v1', nonce: 'n123' })
    expect(injectedRes).toBeDefined()
    const injectedHtml = await injectedRes!.text()
    expect(injectedHtml).toContain('nonce="n123"')
    expect(injectedHtml).toContain(id)
    expect(injectedHtml.indexOf('</script>')).toBeLessThan(injectedHtml.lastIndexOf('</body>'))

    // Context isolation & suppression with withoutCollection
    const col = new Collection(new Request('http://localhost:3000/hello'), 'api', resolveDebugbarConfig({}))
    const nested = await runWithCollection(col, async () => {
      const inside = currentCollection()?.id
      const suppressed = withoutCollection(() => currentCollection())
      return { inside, suppressed }
    })
    expect(nested.inside).toBe(col.id)
    expect(nested.suppressed).toBeUndefined()
    expect(currentCollection()).toBeUndefined()
  })
})
