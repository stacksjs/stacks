import { afterEach, describe, expect, test } from 'bun:test'
import { closeLocalTunnel, createLocalTunnelHandle, localTunnel, resolveTunnelPort } from '../src/index'

afterEach(async () => {
  await closeLocalTunnel()
})

describe('@stacksjs/tunnel deep edge cases', () => {
  test('resolveTunnelPort validates port range and rejects port 0, NaN, Infinity, floats, and out-of-range ports', () => {
    expect(resolveTunnelPort()).toBe(3000)
    expect(resolveTunnelPort({ port: 1 })).toBe(1)
    expect(resolveTunnelPort({ port: 65535 })).toBe(65535)
    expect(resolveTunnelPort({ port: 8080 })).toBe(8080)

    expect(() => resolveTunnelPort({ port: 0 })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: -1 })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: 65536 })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: 3000.5 })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: Number.NaN })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: Number.POSITIVE_INFINITY })).toThrow(RangeError)
    expect(() => resolveTunnelPort({ port: Number.NEGATIVE_INFINITY })).toThrow(RangeError)
  })

  test('closeLocalTunnel is idempotent for unknown URLs and empty registry', async () => {
    await expect(closeLocalTunnel('https://does-not-exist.localtunnel.dev')).resolves.toBeUndefined()
    await expect(closeLocalTunnel()).resolves.toBeUndefined()
  })

  test('handle supports AsyncDisposable and repeated close without throwing', async () => {
    const { TunnelServer } = await import('localtunnels')
    const server = new TunnelServer({ port: 0, verbose: false })
    await server.start()
    const serverPort = (server as any).server?.port

    try {
      const handle = await createLocalTunnelHandle({
        port: 3001,
        server: `ws://localhost:${serverPort}`,
        allowLoopbackServer: true,
        subdomain: 'deep-dispose',
      })
      expect(handle.subdomain).toBe('deep-dispose')
      expect(typeof handle[Symbol.asyncDispose]).toBe('function')

      await handle[Symbol.asyncDispose]!()
      await handle.close()
      await closeLocalTunnel(handle.url)
    }
    finally {
      await closeLocalTunnel()
      server.stop()
    }
  })

  test('localTunnel rejects invalid port before opening network connections', async () => {
    await expect(localTunnel({ port: -5 })).rejects.toThrow(RangeError)
    await expect(localTunnel({ port: 70000 })).rejects.toThrow(RangeError)
  })
})
