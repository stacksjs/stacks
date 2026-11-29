import { describe, expect, it } from 'bun:test'
import { cookieNames, isSensitiveName, looksLikeSecret, redact, redactBindings, redactHeaders, redactQuery, REDACTED, redactUrl } from '../src/redact'

describe('redaction by name', () => {
  it('recognises secret-bearing names however they are cased', () => {
    for (const name of ['password', 'new_password', 'apiKey', 'api_key', 'STRIPE_SECRET', 'accessToken', 'csrf', 'private-key', 'sessionId', 'Authorization'])
      expect(isSensitiveName(name)).toBe(true)
    for (const name of ['name', 'email', 'keyboard', 'monkey', 'author', 'page', 'passenger'])
      expect(isSensitiveName(name)).toBe(false)
  })

  it('replaces authorization, cookie and set-cookie headers', () => {
    const headers = redactHeaders(new Headers({
      'Authorization': 'Bearer abc',
      'Cookie': 'auth-token=abc',
      'Set-Cookie': 'auth-token=abc; HttpOnly',
      'X-CSRF-Token': 'abc',
      'X-Api-Key': 'abc',
      'Accept': 'text/html',
    }))
    expect(headers.authorization).toBe(REDACTED)
    expect(headers.cookie).toBe(REDACTED)
    expect(headers['set-cookie']).toBe(REDACTED)
    expect(headers['x-csrf-token']).toBe(REDACTED)
    expect(headers['x-api-key']).toBe(REDACTED)
    expect(headers.accept).toBe('text/html')
  })

  it('lists cookie names and never values', () => {
    expect(cookieNames('auth-token=secret-value; theme=dark')).toEqual(['auth-token', 'theme'])
    expect(JSON.stringify(cookieNames('auth-token=secret-value'))).not.toContain('secret-value')
    expect(cookieNames(null)).toEqual([])
  })

  it('redacts secret query parameters and keeps the rest', () => {
    const url = new URL('http://localhost/reset?token=abc123&page=2&q=hello%20there')
    expect(redactQuery(url.searchParams)).toEqual({ token: REDACTED, page: '2', q: 'hello there' })
    expect(redactUrl(url)).toBe('/reset?token=[redacted]&page=2&q=hello%20there')
    expect(redactUrl(new URL('http://localhost/cars'))).toBe('/cars')
  })

  it('redacts nested fields and leaves their neighbours', () => {
    const copy = redact({ user: { email: 'a@b.c', password: 'hunter2', profile: { apiKey: 'k', city: 'Ventura' } }, tokens: ['a', 'b'] })
    expect(copy).toEqual({ user: { email: 'a@b.c', password: REDACTED, profile: { apiKey: REDACTED, city: 'Ventura' } }, tokens: REDACTED })
  })
})

describe('redaction by shape', () => {
  it('spots password hashes, JWTs and long tokens', () => {
    expect(looksLikeSecret('$2b$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQR')).toBe(true)
    expect(looksLikeSecret('$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$hash')).toBe(true)
    expect(looksLikeSecret('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc')).toBe(true)
    expect(looksLikeSecret('a'.repeat(40))).toBe(true)
    expect(looksLikeSecret('sk_test_abcdefghijklmnopqrstuv')).toBe(true)
    expect(looksLikeSecret('someone@example.com')).toBe(false)
    expect(looksLikeSecret('A perfectly ordinary sentence of some length.')).toBe(false)
  })

  it('keeps ordinary bindings and replaces secret-looking ones', () => {
    const when = new Date('2026-01-02T03:04:05.000Z')
    expect(redactBindings([1, 'someone@example.com', null, true, when, `$2b$10$${'x'.repeat(53)}`]))
      .toEqual([1, 'someone@example.com', null, true, '2026-01-02T03:04:05.000Z', REDACTED])
    expect(redactBindings(undefined)).toEqual([])
  })
})

describe('bounded copies', () => {
  it('survives cycles, depth, and things JSON cannot hold', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' }
    cyclic.self = cyclic
    const copy = redact({ cyclic, big: 10n, when: new Date(0), fn() {}, error: new TypeError('nope'), deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } }) as Record<string, any>
    expect(copy.cyclic.self).toBe('[circular]')
    expect(copy.big).toBe('10n')
    expect(copy.when).toBe('1970-01-01T00:00:00.000Z')
    expect(copy.fn).toBe('[function fn]')
    expect(copy.error).toEqual({ name: 'TypeError', message: 'nope' })
    expect(JSON.stringify(copy)).toContain('[object]')
    expect(() => JSON.stringify(copy)).not.toThrow()
  })

  it('truncates long strings and long lists', () => {
    const copy = redact({ text: 'x'.repeat(5000), list: Array.from({ length: 200 }, (_, index) => index) }) as { text: string, list: unknown[] }
    expect(copy.text.length).toBeLessThan(2100)
    expect(copy.list).toHaveLength(61)
    expect(copy.list.at(-1)).toBe('... 140 more')
  })

  it('uses an object\'s own JSON form and still redacts it', () => {
    const model = { toJSON: () => ({ id: 1, password: 'x' }) }
    expect(redact({ model })).toEqual({ model: { id: 1, password: REDACTED } })
  })
})
