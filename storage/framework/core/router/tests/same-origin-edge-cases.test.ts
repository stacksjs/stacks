import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import sameOriginMiddleware, { evaluateSameOriginRequest } from '../../../defaults/app/Middleware/SameOrigin'

describe('SameOrigin middleware edge cases', () => {
  test('allows safe methods regardless of origin or fetch metadata', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS'] as const) {
      const req = new Request('https://shop.example.com/api/cart', {
        method,
        headers: {
          'origin': 'https://evil.example.net',
          'sec-fetch-site': 'cross-site',
        },
      })
      expect(evaluateSameOriginRequest(req)).toEqual({ allowed: true, reason: 'safe-method' })
    }
  })

  test('allows Bearer-authenticated requests even with cross-origin headers', () => {
    const req = new Request('https://shop.example.com/api/cart/add', {
      method: 'POST',
      headers: {
        'authorization': 'Bearer tok_live_123456',
        'origin': 'https://mobile.example.net',
        'sec-fetch-site': 'cross-site',
      },
    })
    expect(evaluateSameOriginRequest(req)).toEqual({ allowed: true, reason: 'bearer-auth' })
  })

  test('blocks cross-site and same-site Sec-Fetch-Site headers on mutating requests', () => {
    for (const site of ['cross-site', 'same-site', 'CROSS-SITE'] as const) {
      const req = new Request('https://shop.example.com/api/checkout/place', {
        method: 'POST',
        headers: { 'sec-fetch-site': site },
      })
      expect(evaluateSameOriginRequest(req)).toEqual({ allowed: false, reason: 'cross-site-fetch-metadata' })
    }
  })

  test('blocks null, empty, malformed, and non-HTTP origins', () => {
    const cases: ReadonlyArray<readonly [string, 'null-origin' | 'malformed-origin']> = [
      ['null', 'null-origin'],
      ['NULL', 'null-origin'],
      ['', 'null-origin'],
      ['not a url', 'malformed-origin'],
      ['javascript:alert(1)', 'malformed-origin'],
      ['file:///etc/passwd', 'malformed-origin'],
      ['data:text/html,hi', 'malformed-origin'],
    ]

    for (const [origin, expectedReason] of cases) {
      const req = new Request('https://shop.example.com/api/cart/add', {
        method: 'POST',
        headers: { origin },
      })
      expect(evaluateSameOriginRequest(req)).toEqual({ allowed: false, reason: expectedReason })
    }
  })

  test('blocks cross-origin POSTs including lookalike prefix/suffix domains and port mismatches', () => {
    const evilOrigins = [
      'https://shop.example.com.evil.net',
      'https://evil-shop.example.com',
      'https://shop.example.com:8443',
      'http://other.example.com',
    ]

    for (const origin of evilOrigins) {
      const req = new Request('https://shop.example.com/api/checkout/place', {
        method: 'POST',
        headers: { host: 'shop.example.com', origin },
      })
      expect(evaluateSameOriginRequest(req)).toEqual({ allowed: false, reason: 'origin-mismatch' })
    }
  })

  test('allows exact same-origin POSTs including default ports and IPv6 hosts', () => {
    const httpsDefault = new Request('https://shop.example.com/api/cart/add', {
      method: 'POST',
      headers: {
        'host': 'shop.example.com:443',
        'origin': 'https://shop.example.com',
        'sec-fetch-site': 'same-origin',
      },
    })
    expect(evaluateSameOriginRequest(httpsDefault)).toEqual({ allowed: true, reason: 'same-origin' })

    const ipv6Local = new Request('http://[::1]:3000/api/cart/add', {
      method: 'POST',
      headers: {
        host: '[::1]:3000',
        origin: 'http://[::1]:3000',
      },
    })
    expect(evaluateSameOriginRequest(ipv6Local)).toEqual({ allowed: true, reason: 'same-origin' })
  })

  test('honors configured APP_URL behind a TLS-terminating proxy listening on loopback HTTP', () => {
    const prevAppUrl = process.env.APP_URL
    try {
      process.env.APP_URL = 'https://store.example.com'
      const behindProxy = new Request('http://127.0.0.1:3000/api/checkout/place', {
        method: 'POST',
        headers: {
          'host': '127.0.0.1:3000',
          'origin': 'https://store.example.com',
          'sec-fetch-site': 'same-origin',
        },
      })
      expect(evaluateSameOriginRequest(behindProxy)).toEqual({ allowed: true, reason: 'same-origin' })
    }
    finally {
      if (prevAppUrl === undefined)
        delete process.env.APP_URL
      else
        process.env.APP_URL = prevAppUrl
    }
  })

  test('accepts scheme-less *.localhost APP_URL and blocks spoofed loopback Origin in production', () => {
    const prevAppUrl = process.env.APP_URL
    const prevAppEnv = process.env.APP_ENV
    try {
      process.env.APP_URL = 'reportshq.localhost'
      process.env.APP_ENV = 'local'
      const localReq = new Request('http://127.0.0.1:3158/api/auth/login', {
        method: 'POST',
        headers: {
          'host': '127.0.0.1:3158',
          'origin': 'http://reportshq.localhost',
          'sec-fetch-site': 'same-origin',
        },
      })
      expect(evaluateSameOriginRequest(localReq)).toEqual({ allowed: true, reason: 'same-origin' })

      process.env.APP_URL = 'https://store.example.com'
      process.env.APP_ENV = 'production'
      const spoofedLoopback = new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
        },
      })
      expect(evaluateSameOriginRequest(spoofedLoopback)).toEqual({ allowed: false, reason: 'origin-mismatch' })

      // Blocks HTTP scheme downgrade behind a TLS-terminating reverse proxy.
      const downgraded = new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: {
          host: 'store.example.com',
          origin: 'http://store.example.com',
        },
      })
      expect(evaluateSameOriginRequest(downgraded)).toEqual({ allowed: false, reason: 'origin-mismatch' })

      // Blocks spoofed Host header in production when APP_URL is configured.
      const spoofedHost = new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: {
          host: 'evil.example',
          origin: 'http://evil.example',
        },
      })
      expect(evaluateSameOriginRequest(spoofedHost)).toEqual({ allowed: false, reason: 'origin-mismatch' })

      // Allows www. sibling of the configured apex HTTPS origin.
      const wwwSibling = new Request('http://127.0.0.1:3000/api/auth/login', {
        method: 'POST',
        headers: {
          'host': '127.0.0.1:3000',
          'origin': 'https://www.store.example.com',
          'sec-fetch-site': 'same-origin',
        },
      })
      expect(evaluateSameOriginRequest(wwwSibling)).toEqual({ allowed: true, reason: 'same-origin' })
    }
    finally {
      if (prevAppUrl === undefined)
        delete process.env.APP_URL
      else
        process.env.APP_URL = prevAppUrl
      if (prevAppEnv === undefined)
        delete process.env.APP_ENV
      else
        process.env.APP_ENV = prevAppEnv
    }
  })

  test('falls back to Referer check when Origin is absent and rejects cross-site Referer', () => {
    const badReferer = new Request('https://shop.example.com/api/cart/add', {
      method: 'POST',
      headers: { referer: 'https://attacker.example/form.html' },
    })
    expect(evaluateSameOriginRequest(badReferer)).toEqual({ allowed: false, reason: 'referer-mismatch' })

    const goodReferer = new Request('https://shop.example.com/api/cart/add', {
      method: 'POST',
      headers: { referer: 'https://shop.example.com/products/shirt' },
    })
    expect(evaluateSameOriginRequest(goodReferer)).toEqual({ allowed: true, reason: 'same-origin' })
  })

  test('middleware handler throws HttpError 403 on blocked cross-site POST', () => {
    const req = new Request('https://shop.example.com/api/checkout/place', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    })
    expect(() => sameOriginMiddleware.handle(req as never)).toThrow('Cross-site request blocked')
  })

  test('every mutating storefront route enforces same-origin and rateLimit', () => {
    const routeFile = readFileSync(
      resolve(import.meta.dir, '../../../defaults/routes/storefront.ts'),
      'utf-8',
    )
    const mutatingLines = routeFile
      .split('\n')
      .map(line => line.trim())
      .filter(line => /^route\.(?:post|put|patch|delete)\(/.test(line))

    expect(mutatingLines.length).toBeGreaterThanOrEqual(8)
    for (const line of mutatingLines) {
      expect(line).toContain(`.middleware('same-origin')`)
      expect(line).toContain('.rateLimit(')
    }
  })
})
