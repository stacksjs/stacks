import { describe, expect, it } from 'bun:test'
import { allowedAppHosts, clientIp, sameOrigin } from '../src/request'

function reqWithHeaders(headers: Record<string, string> = {}, ip?: string) {
  return { headers: new Headers(headers), ip }
}

describe('sameOrigin()', () => {
  it('allows requests with no Origin header by default and can reject them when configured', () => {
    expect(sameOrigin(reqWithHeaders(), { allowedOrigins: ['https://bughq.org'] })).toBe(true)
    expect(sameOrigin(reqWithHeaders(), { allowedOrigins: ['https://bughq.org'], allowMissingOrigin: false })).toBe(false)
  })

  it('matches configured origins and www. apex siblings while rejecting cross-site or malformed origins', () => {
    const opts = { allowedOrigins: ['https://bughq.org'] }
    expect(sameOrigin(reqWithHeaders({ origin: 'https://bughq.org' }), opts)).toBe(true)
    expect(sameOrigin(reqWithHeaders({ origin: 'https://www.bughq.org' }), opts)).toBe(true)
    expect(sameOrigin(new Headers({ origin: 'https://bughq.org' }), opts)).toBe(true)
    expect(sameOrigin(reqWithHeaders({ origin: 'https://evil.example' }), opts)).toBe(false)
    expect(sameOrigin(reqWithHeaders({ origin: 'https://bughq.org.evil.example' }), opts)).toBe(false)
    expect(sameOrigin(reqWithHeaders({ origin: 'not a url' }), opts)).toBe(false)
  })

  it('ignores reverse-proxy Host headers like localhost:3022 when Origin matches APP_URL', () => {
    const req = reqWithHeaders({ host: 'localhost:3022', origin: 'https://statushq.org' })
    expect(sameOrigin(req, { allowedOrigins: ['https://statushq.org'] })).toBe(true)
  })

  it('allows disabling www. sibling expansion', () => {
    const hosts = allowedAppHosts({ allowedOrigins: ['https://loghq.org'], allowWwwSibling: false })
    expect(hosts.has('loghq.org')).toBe(true)
    expect(hosts.has('www.loghq.org')).toBe(false)
  })
})

describe('clientIp()', () => {
  it('counts X-Forwarded-For from the right so spoofed leftmost entries cannot bypass rate limits', () => {
    const req = reqWithHeaders({ 'x-forwarded-for': '1.2.3.4, 203.0.113.50' })
    expect(clientIp(req, { trustedProxyHops: 1 })).toBe('203.0.113.50')
    expect(clientIp(req, { trustedProxyHops: 2 })).toBe('1.2.3.4')
  })

  it('ignores X-Forwarded-For when trustedProxyHops is 0', () => {
    const req = reqWithHeaders({ 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '198.51.100.7' })
    expect(clientIp(req, { trustedProxyHops: 0 })).toBe('198.51.100.7')
  })

  it('falls back to x-real-ip, request.ip, and unknown', () => {
    expect(clientIp(reqWithHeaders({ 'x-real-ip': '198.51.100.9' }))).toBe('198.51.100.9')
    expect(clientIp(reqWithHeaders({}, '192.0.2.42'))).toBe('192.0.2.42')
    expect(clientIp(reqWithHeaders())).toBe('unknown')
  })
})
