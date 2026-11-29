import { afterEach, describe, expect, it } from 'bun:test'
import { capturedSocketPeer, captureSocketPeers, peerAwareServer } from '../src/peer'
import { createViewsDebugbar } from '../src/views'
import { LOCAL, teardown, temporaryDirectory } from './helpers'

afterEach(teardown)

describe('the captured socket peer', () => {
  it('reaches a handler that was given a copy of the request, then lets go of Bun.serve', async () => {
    const original = Bun.serve
    captureSocketPeers()
    expect(Bun.serve).not.toBe(original)

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request, running) {
        // What stx does to a request once it has resolved a locale.
        const copy = new Request(request, { headers: new Headers(request.headers) })
        await new Promise(resolve => setTimeout(resolve, 1))
        return Response.json({
          direct: running.requestIP(copy)?.address ?? null,
          captured: capturedSocketPeer()?.address ?? null,
          aware: peerAwareServer(running).requestIP(copy)?.address ?? null,
        })
      },
    })
    try {
      expect(Bun.serve).toBe(original)
      const seen = await (await fetch(`http://127.0.0.1:${server.port}/`)).json() as Record<string, string | null>
      expect(seen.direct).toBeNull()
      expect(seen.captured).toMatch(/127\.0\.0\.1$/)
      expect(seen.aware).toMatch(/127\.0\.0\.1$/)
    }
    finally {
      server.stop(true)
    }
  })

  it('is unknown outside a captured request', () => {
    expect(capturedSocketPeer()).toBeNull()
    expect(peerAwareServer(undefined).requestIP(new Request('http://localhost/'))).toBeNull()
  })

  it('prefers what the server itself can say', () => {
    const server = { requestIP: () => ({ address: '10.1.2.3', port: 1 }) }
    expect(peerAwareServer(server).requestIP(new Request('http://localhost/'))?.address).toBe('10.1.2.3')
    expect(peerAwareServer(server)).toBe(peerAwareServer(server))
  })

  it('lets the debugbar tell a local client through a copied request', async () => {
    const debugbar = createViewsDebugbar({ ...LOCAL, config: { storage: { path: temporaryDirectory() } } })!
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request, running) {
        const copy = new Request(request, { headers: new Headers(request.headers) })
        return await debugbar.onRequest(copy, running) ?? new Response('page')
      },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/__debugbar/requests`)
      expect(response.status).toBe(200)
    }
    finally {
      server.stop(true)
    }
  })
})
