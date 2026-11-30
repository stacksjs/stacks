import { describe, expect, test } from 'bun:test'
import {
  isLocalHostname,
  isLocalRequest,
  isLoopbackAddress,
  isSameOriginRequest,
  isSensitiveName,
  redact,
  REDACTED,
  redactHeaders,
  redactQuery,
  redactUrl,
} from '../src'

describe('@stacksjs/debugbar security guard & redaction edge cases', () => {
  test('isLoopbackAddress and isLocalHostname reject out-of-range octets, unclosed IPv6, and public domains', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('127.999.0.1')).toBe(false)
    expect(isLoopbackAddress('127.256.0.1')).toBe(false)
    expect(isLoopbackAddress('192.168.1.1')).toBe(false)

    expect(isLocalHostname('localhost:3000')).toBe(true)
    expect(isLocalHostname('app.localhost')).toBe(true)
    expect(isLocalHostname('my-app.test')).toBe(true)
    expect(isLocalHostname('[::1]:3000')).toBe(true)
    expect(isLocalHostname('[::1')).toBe(false)
    expect(isLocalHostname('evil.com', 'https://evil.com')).toBe(false) // public appUrl never grants local access
  })

  test('isLocalRequest blocks remote proxy/CDN/RFC7239 headers and DNS rebinding hosts', () => {
    const localReq = new Request('http://localhost:3000/__debugbar/records', {
      headers: { host: 'localhost:3000' },
    })
    expect(isLocalRequest(localReq, { peer: '127.0.0.1' })).toBe(true)
    expect(isLocalRequest(localReq, { peer: null })).toBe(false)
    expect(isLocalRequest(localReq, { peer: '10.0.0.5' })).toBe(false)

    // Proxy headers naming non-loopback clients must be rejected
    for (const [header, value] of [
      ['x-forwarded-for', '203.0.113.5, 127.0.0.1'],
      ['x-real-ip', '203.0.113.5'],
      ['cf-connecting-ip', '198.51.100.7'],
      ['true-client-ip', '198.51.100.7'],
      ['forwarded', 'for=203.0.113.5;host=localhost'],
      ['x-forwarded-host', 'attacker.example.com'],
    ] as const) {
      const proxied = new Request('http://localhost:3000/__debugbar/records', {
        headers: { host: 'localhost:3000', [header]: value },
      })
      expect(isLocalRequest(proxied, { peer: '127.0.0.1' })).toBe(false)
    }
  })

  test('isSameOriginRequest blocks cross-site Sec-Fetch-Site and spoofed remote X-Forwarded-Host', () => {
    const crossSite = new Request('http://localhost:3000/__debugbar/sign-in', {
      method: 'POST',
      headers: { 'host': 'localhost:3000', 'sec-fetch-site': 'cross-site' },
    })
    expect(isSameOriginRequest(crossSite)).toBe(false)

    const spoofed = new Request('http://localhost:3000/__debugbar/sign-in', {
      method: 'POST',
      headers: {
        'host': 'localhost:3000',
        'origin': 'https://attacker.com',
        'x-forwarded-host': 'attacker.com',
      },
    })
    expect(isSameOriginRequest(spoofed)).toBe(false)
  })

  test('redact, redactHeaders, redactQuery, and redactUrl strip secrets by name and shape while bounding depth and cycles', () => {
    expect(isSensitiveName('stripeSecretKey')).toBe(true)
    expect(isSensitiveName('user_password_hash')).toBe(true)
    expect(isSensitiveName('displayName')).toBe(false)

    const headers = redactHeaders(new Headers({
      'Authorization': 'Bearer super-secret',
      'Cookie': 'sid=123',
      'X-Custom-Api-Key': 'key-123',
      'Accept': 'application/json',
    }))
    expect(headers.authorization).toBe(REDACTED)
    expect(headers.cookie).toBe(REDACTED)
    expect(headers['x-custom-api-key']).toBe(REDACTED)
    expect(headers.accept).toBe('application/json')

    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue'
    expect(redactUrl(new URL(`https://app.test/reset?token=abc&raw=${jwt}&page=2`))).toBe(
      `/reset?token=${REDACTED}&raw=${REDACTED}&page=2`,
    )
    expect(redactQuery(new URLSearchParams({ api_key: '123', q: 'ok' }))).toEqual({
      api_key: REDACTED,
      q: 'ok',
    })

    const cyclic: Record<string, unknown> = { password: 'p', safe: 1n }
    cyclic.self = cyclic
    const redacted = redact(cyclic) as Record<string, unknown>
    expect(redacted.password).toBe(REDACTED)
    expect(redacted.safe).toBe('1n')
    expect(redacted.self).toBe('[circular]')
  })
})
