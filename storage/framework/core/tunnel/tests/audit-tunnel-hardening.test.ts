import { describe, expect, it } from 'bun:test'
import { resolveTunnelPort, validateTunnelOptions } from '../src/tunnel'

describe('Tunnel hardening: port & option validation', () => {
  it('rejects port 0, out-of-range ports, invalid timeouts, and malformed subdomains', () => {
    expect(() => resolveTunnelPort({ port: 0 })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: -1 })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: 70000 })).toThrow(RangeError)
    expect(resolveTunnelPort({ port: 3000 })).toBe(3000)

    expect(() => validateTunnelOptions({ port: 3000, timeout: 0 })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, maxReconnectAttempts: -1 })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, subdomain: 'bad..sub' })).toThrow(RangeError)
    expect(() => validateTunnelOptions({ port: 3000, subdomain: 'my-app-1', timeout: 5000, maxReconnectAttempts: 3 })).not.toThrow()
  })
})
