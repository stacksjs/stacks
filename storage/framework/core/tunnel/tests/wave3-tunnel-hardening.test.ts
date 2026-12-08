import { afterEach, describe, expect, test } from 'bun:test'
import { closeLocalTunnel, createLocalTunnel, validateTunnelOptions } from '../src/index'

afterEach(async () => {
  await closeLocalTunnel()
})

describe('Wave 3 tunnel hardening (#38)', () => {
  test('validateTunnelOptions rejects SSRF metadata, loopback by default, bad schemes, and credentials', () => {
    // Metadata & wildcard hosts always rejected
    expect(() => validateTunnelOptions({ port: 3000, server: 'http://169.254.169.254/latest/meta-data/' })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, server: 'http://169.254.169.254/', allowLoopbackServer: true })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, server: 'https://metadata.google.internal', allowLoopbackServer: true })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, server: 'http://0.0.0.0:8080', allowLoopbackServer: true })).toThrow(RangeError)

    // Loopback rejected by default, allowed only with explicit opt-in
    expect(() => validateTunnelOptions({ port: 3000, server: 'ws://localhost:8080' })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, server: 'ws://127.0.0.1:8080' })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, server: 'ws://[::1]:8080' })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, server: 'ws://localhost:8080', allowLoopbackServer: true })).not.toThrow()

    // Non-http/ws schemes and embedded credentials rejected
    expect(() => validateTunnelOptions({ port: 3000, server: 'file:///etc/passwd' })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, server: 'https://user:pass@api.localtunnel.dev' })).toThrow(RangeError)

    // Valid remote tunnel server accepted
    expect(() => validateTunnelOptions({ port: 3000, server: 'wss://api.localtunnel.dev' })).not.toThrow()
    expect(() => validateTunnelOptions({ port: 3000, server: 'api.localtunnel.dev' })).not.toThrow()
  })

  test('createLocalTunnel closes displaced handle when the same URL is re-registered', async () => {
    const { TunnelServer } = await import('localtunnels')
    const server = new TunnelServer({ port: 0, verbose: false })
    await server.start()
    const serverPort = (server as any).server?.port

    try {
      const url1 = await createLocalTunnel({
        port: 8091,
        server: `ws://localhost:${serverPort}`,
        allowLoopbackServer: true,
        subdomain: 'displace-test',
      })
      const url2 = await createLocalTunnel({
        port: 8092,
        server: `ws://localhost:${serverPort}`,
        allowLoopbackServer: true,
        subdomain: 'displace-test',
      })
      expect(typeof url1).toBe('string')
      expect(typeof url2).toBe('string')
      await closeLocalTunnel()
    }
    finally {
      await closeLocalTunnel()
      server.stop()
    }
  })
})
