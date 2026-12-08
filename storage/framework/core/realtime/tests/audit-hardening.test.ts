import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { log } from '@stacksjs/logging'
import {
  clearBroadcastFileCache,
} from '../src/broadcast'
import {
  createBroadcastHub,
  isAllowedWsOrigin,
  resolveTrustedClientIp,
  setClusterFanout,
  setServer,
} from '../src/server-instance'

const originalEnv = {
  APP_ENV: process.env.APP_ENV,
  NODE_ENV: process.env.NODE_ENV,
  APP_URL: process.env.APP_URL,
}

afterEach(() => {
  if (originalEnv.APP_ENV === undefined) delete process.env.APP_ENV
  else process.env.APP_ENV = originalEnv.APP_ENV
  if (originalEnv.NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalEnv.NODE_ENV
  if (originalEnv.APP_URL === undefined) delete process.env.APP_URL
  else process.env.APP_URL = originalEnv.APP_URL
  setClusterFanout(null)
  setServer(null)
  clearBroadcastFileCache()
})

describe('realtime security & perf hardening', () => {
  it('resolves client IP behind trusted proxies right-to-left and rejects spoofing from untrusted peers', () => {
    const spoofed = new Request('http://127.0.0.1:6001/ws', {
      headers: {
        'x-forwarded-for': '1.2.3.4, 203.0.113.50, 10.0.0.2',
        'x-real-ip': '9.9.9.9',
      },
    })

    // Direct untrusted peer cannot spoof XFF or X-Real-IP
    expect(resolveTrustedClientIp(spoofed, '198.51.100.7')).toBe('198.51.100.7')

    // Trusted proxy (loopback) walks right-to-left skipping 10.0.0.2 (trusted) and stops at 203.0.113.50
    expect(resolveTrustedClientIp(spoofed, '127.0.0.1')).toBe('203.0.113.50')

    // IPv6 trusted proxy (::1 and custom CIDR)
    expect(resolveTrustedClientIp(spoofed, '::1')).toBe('203.0.113.50')
    expect(resolveTrustedClientIp(spoofed, '2001:db8::1', ['2001:db8::/32'])).toBe('10.0.0.2')

    // X-Real-IP honored only when direct peer is trusted and XFF is absent
    const realIpOnly = new Request('http://127.0.0.1:6001/ws', {
      headers: { 'x-real-ip': '203.0.113.99' },
    })
    expect(resolveTrustedClientIp(realIpOnly, '127.0.0.1')).toBe('203.0.113.99')
    expect(resolveTrustedClientIp(realIpOnly, '198.51.100.7')).toBe('198.51.100.7')

    // Missing socket peer does NOT trust spoofable headers unless '*' is explicitly configured
    expect(resolveTrustedClientIp(spoofed, null)).toBe('unknown')
    expect(resolveTrustedClientIp(spoofed, undefined, ['127.0.0.1'])).toBe('unknown')
    expect(resolveTrustedClientIp(spoofed, undefined, ['*'])).toBe('10.0.0.2')
  })

  it('gates cross-port loopback-to-loopback WebSocket origins on non-production', () => {
    const req = new Request('http://127.0.0.1:6001/app', {
      headers: { Origin: 'http://localhost:3000' },
    })

    process.env.APP_ENV = 'development'
    expect(isAllowedWsOrigin(req, {})).toBe(true)

    process.env.APP_ENV = 'production'
    expect(isAllowedWsOrigin(req, {})).toBe(false)

    process.env.APP_ENV = 'prod'
    expect(isAllowedWsOrigin(req, {})).toBe(false)

    // Explicit allowedOrigins still permits it in production
    expect(isAllowedWsOrigin(req, { allowedOrigins: ['http://localhost:3000'] } as any)).toBe(true)
  })

  it('logs Redis cluster fan-out failures instead of swallowing them silently', async () => {
    const errSpy = spyOn(log, 'error').mockImplementation(() => {})
    try {
      const hub = createBroadcastHub()
      setClusterFanout({
        emit: async () => {
          throw new Error('redis cluster down')
        },
        onRemoteMessage: () => () => {},
      } as any)

      hub.broadcast('orders', 'created', { id: 1 })
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(errSpy).toHaveBeenCalled()
      const args = errSpy.mock.calls.flat().map(String).join(' ')
      expect(args).toContain('Redis cluster fan-out failed')
    }
    finally {
      errSpy.mockRestore()
    }
  })
})
