import { describe, expect, it } from 'bun:test'
import { allowedAppHosts, clientIp, isSafeExternalUrl, sameOrigin, sameOriginRequest } from '../src/request'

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

  it('can ignore spoofable x-real-ip when directly exposed and supports Cloudflare CF-Connecting-IP', () => {
    const spoofed = reqWithHeaders({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4' }, '192.0.2.99')
    expect(clientIp(spoofed, { trustedProxyHops: 0, trustRealIpHeader: false })).toBe('192.0.2.99')

    const cfReq = reqWithHeaders({ 'cf-connecting-ip': '203.0.113.77', 'x-forwarded-for': '1.2.3.4, 203.0.113.50' })
    expect(clientIp(cfReq, { trustedProxyHops: 1, trustCloudflare: true })).toBe('203.0.113.77')
    expect(clientIp(cfReq, { trustedProxyHops: 0, trustCloudflare: true, trustRealIpHeader: false })).toBe('unknown')
  })
})

describe('sameOriginRequest()', () => {
  const opts = { allowedOrigins: ['https://openfarm.ing'] }

  it('enforces Fetch-Metadata, Origin, Referer, and cookie-mutation fail-closed checks', () => {
    expect(sameOriginRequest({
      method: 'POST',
      headers: new Headers({
        'origin': 'https://openfarm.ing',
        'sec-fetch-site': 'same-origin',
        'cookie': 'stacks_auth=tok',
      }),
    }, opts)).toBe(true)

    expect(sameOriginRequest({
      method: 'POST',
      headers: new Headers({
        'sec-fetch-site': 'cross-site',
        'origin': 'https://openfarm.ing',
      }),
    }, opts)).toBe(false)

    expect(sameOriginRequest({
      method: 'POST',
      headers: new Headers({ origin: 'null', cookie: 'stacks_auth=tok' }),
    }, opts)).toBe(false)

    expect(sameOriginRequest({
      method: 'POST',
      headers: new Headers({ referer: 'https://openfarm.ing/dashboard', cookie: 'stacks_auth=tok' }),
    }, opts)).toBe(true)

    expect(sameOriginRequest({
      method: 'POST',
      headers: new Headers({ referer: 'https://evil.example/form', cookie: 'stacks_auth=tok' }),
    }, opts)).toBe(false)

    // Cookie-bearing POST with no Origin/Referer and Sec-Fetch-Site: none (or absent) fails closed.
    expect(sameOriginRequest({
      method: 'POST',
      headers: new Headers({ cookie: 'stacks_auth=tok', 'sec-fetch-site': 'none' }),
    }, opts)).toBe(false)

    // Non-cookie Bearer API clients remain allowed.
    expect(sameOriginRequest({
      method: 'POST',
      headers: new Headers({ authorization: 'Bearer api-token-123' }),
    }, opts)).toBe(true)
  })
})

describe('isSafeExternalUrl()', () => {
  it('allows https URLs and rejects dangerous schemes, credentials, and control characters', () => {
    expect(isSafeExternalUrl('https://openfarm.ing/docs')).toBe(true)
    expect(isSafeExternalUrl('http://openfarm.ing/docs')).toBe(false)
    expect(isSafeExternalUrl('http://127.0.0.1:3100/dashboard')).toBe(false)
    expect(isSafeExternalUrl('http://127.0.0.1:3100/dashboard', { allowLoopbackHttp: true })).toBe(true)
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalUrl('smb://attacker.example/share')).toBe(false)
    expect(isSafeExternalUrl('https://user:pass@openfarm.ing/')).toBe(false)
    expect(isSafeExternalUrl('mailto:security@openfarm.ing')).toBe(false)
    expect(isSafeExternalUrl('mailto:security@openfarm.ing', { allowMailto: true })).toBe(true)
    expect(isSafeExternalUrl('https://openfarm.ing/\n')).toBe(false)
  })
})
