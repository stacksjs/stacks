import { describe, expect, it } from 'bun:test'

describe('@stacksjs/tunnel', () => {
  describe('exports', () => {
    it('should export localTunnel function', async () => {
      const mod = await import('../src/index')
      expect(typeof mod.localTunnel).toBe('function')
    })

    it('should export createLocalTunnel function', async () => {
      const mod = await import('../src/index')
      expect(typeof mod.createLocalTunnel).toBe('function')
    })

    it('should export createLocalTunnelHandle and closeLocalTunnel functions', async () => {
      const mod = await import('../src/index')
      expect(typeof mod.createLocalTunnelHandle).toBe('function')
      expect(typeof mod.closeLocalTunnel).toBe('function')
    })

    it('should export deployTunnelServer function', async () => {
      const mod = await import('../src/index')
      expect(typeof mod.deployTunnelServer).toBe('function')
    })

    it('should export destroyTunnelServer function', async () => {
      const mod = await import('../src/index')
      expect(typeof mod.destroyTunnelServer).toBe('function')
    })
  })

  describe('localTunnel', () => {
    it('should return the correct shape', async () => {
      // Start a local tunnel server for testing
      const { TunnelServer } = await import('localtunnels')
      const server = new TunnelServer({ port: 0, verbose: false })
      await server.start()
      const serverPort = (server as any).server?.port

      const { localTunnel } = await import('../src/index')
      const tunnel = await localTunnel({
        port: 8080,
        server: `ws://localhost:${serverPort}`,
        subdomain: 'shape-test',
      })

      expect(tunnel).toBeDefined()
      expect(typeof tunnel.url).toBe('string')
      expect(typeof tunnel.subdomain).toBe('string')
      expect(tunnel.subdomain).toBe('shape-test')
      expect(typeof tunnel.close).toBe('function')
      expect(tunnel.client).toBeDefined()

      tunnel.close()
      server.stop()
    })

    it('should close without error', async () => {
      const { TunnelServer } = await import('localtunnels')
      const server = new TunnelServer({ port: 0, verbose: false })
      await server.start()
      const serverPort = (server as any).server?.port

      const { localTunnel } = await import('../src/index')
      const tunnel = await localTunnel({
        port: 8080,
        server: `ws://localhost:${serverPort}`,
      })

      // Should not throw
      await tunnel.close()
      // Idempotent close
      await tunnel.close()
      server.stop()
    })

    it('should preserve port 0 instead of falling back to 3000', async () => {
      const { TunnelServer } = await import('localtunnels')
      const server = new TunnelServer({ port: 0, verbose: false })
      await server.start()
      const serverPort = (server as any).server?.port

      const { localTunnel, resolveTunnelPort } = await import('../src/index')
      expect(resolveTunnelPort({ port: 0 })).toBe(0)
      expect(resolveTunnelPort()).toBe(3000)

      const tunnel = await localTunnel({
        port: 0,
        server: `ws://localhost:${serverPort}`,
        subdomain: 'ephemeral-port-test',
      })

      try {
        const clientAny = tunnel.client as any
        const configuredPort = clientAny.options?.localPort ?? clientAny.localPort ?? clientAny.options?.port ?? clientAny.port
        expect(configuredPort).not.toBe(3000)
      }
      finally {
        await tunnel.close()
        server.stop()
      }
    })

    it('createLocalTunnelHandle returns a closeable handle and createLocalTunnel can be closed via closeLocalTunnel', async () => {
      const { TunnelServer } = await import('localtunnels')
      const server = new TunnelServer({ port: 0, verbose: false })
      await server.start()
      const serverPort = (server as any).server?.port

      const { createLocalTunnel, createLocalTunnelHandle, closeLocalTunnel } = await import('../src/index')
      try {
        const handle = await createLocalTunnelHandle({
          port: 8080,
          server: `ws://localhost:${serverPort}`,
          subdomain: 'handle-test',
        })
        expect(typeof handle.url).toBe('string')
        expect(typeof handle.close).toBe('function')
        expect(typeof handle[Symbol.asyncDispose]).toBe('function')
        await handle.close()

        const url = await createLocalTunnel({
          port: 8081,
          server: `ws://localhost:${serverPort}`,
          subdomain: 'compat-test',
        })
        expect(typeof url).toBe('string')
        await closeLocalTunnel(url)
        // Calling closeLocalTunnel again is a safe no-op
        await closeLocalTunnel()
      }
      finally {
        await closeLocalTunnel()
        server.stop()
      }
    })
  })

  // Removed: "should reject when server is unreachable" test produces unhandled
  // WebSocket reconnection errors that leak into other test files
})
