import { afterEach, describe, expect, it } from 'bun:test'
import {
  createServer,
  DEFAULT_WS_IDLE_TIMEOUT,
  DEFAULT_WS_MAX_CONNECTIONS_PER_IP,
  DEFAULT_WS_MAX_PAYLOAD_LENGTH,
  DEFAULT_WS_RATE_LIMIT,
  DEFAULT_WS_SEND_PINGS,
  resolveHardenedServerConfig,
  stopServer,
} from '../src'

function openSocket(url: string): Promise<{ ws: WebSocket, firstMessage: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error('Timed out opening WebSocket'))
    }, 5_000)

    ws.onmessage = (evt) => {
      clearTimeout(timer)
      ws.onmessage = null
      resolve({ ws, firstMessage: JSON.parse(String(evt.data)) as Record<string, unknown> })
    }
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error('WebSocket failed to open'))
    }
  })
}

function closeSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve()
  return new Promise((resolve) => {
    ws.onclose = () => resolve()
    ws.close()
  })
}

describe('WebSocket hardened defaults', () => {
  afterEach(async () => {
    await stopServer()
  })

  it('applies hardened production defaults and lets callers override or disable them', () => {
    const defaults = resolveHardenedServerConfig({})
    expect(defaults.serverConfig.websocket?.maxPayloadLength).toBe(DEFAULT_WS_MAX_PAYLOAD_LENGTH)
    expect(defaults.serverConfig.websocket?.idleTimeout).toBe(DEFAULT_WS_IDLE_TIMEOUT)
    expect(defaults.serverConfig.websocket?.sendPings).toBe(DEFAULT_WS_SEND_PINGS)
    expect(defaults.serverConfig.rateLimit).toEqual(DEFAULT_WS_RATE_LIMIT)
    expect(defaults.maxConnectionsPerIp).toBe(DEFAULT_WS_MAX_CONNECTIONS_PER_IP)

    const overridden = resolveHardenedServerConfig({
      websocket: { maxPayloadLength: 4096, idleTimeout: 30, sendPings: false },
      rateLimit: { max: 10, window: 1_000 },
      maxConnectionsPerIp: 5,
    })
    expect(overridden.serverConfig.websocket?.maxPayloadLength).toBe(4096)
    expect(overridden.serverConfig.websocket?.idleTimeout).toBe(30)
    expect(overridden.serverConfig.websocket?.sendPings).toBe(false)
    expect(overridden.serverConfig.rateLimit).toEqual({ max: 10, window: 1_000 })
    expect(overridden.maxConnectionsPerIp).toBe(5)

    const disabled = resolveHardenedServerConfig({
      rateLimit: false,
      maxConnectionsPerIp: false,
    })
    expect(disabled.serverConfig.rateLimit).toBeUndefined()
    expect(disabled.maxConnectionsPerIp).toBe(0)

    const zeroDisabled = resolveHardenedServerConfig({ maxConnectionsPerIp: 0 })
    expect(zeroDisabled.maxConnectionsPerIp).toBe(0)
  })

  it('enforces per-IP concurrent connection limits and frees slots on close', async () => {
    const server = await createServer({
      host: '127.0.0.1',
      port: 0,
      maxConnectionsPerIp: 2,
      rateLimit: false,
    })

    const wsUrl = `ws://127.0.0.1:${server.port}/app`
    const s1 = await openSocket(wsUrl)
    const s2 = await openSocket(wsUrl)

    try {
      // 3rd concurrent upgrade from the same IP should be rejected with 429
      const thirdRes = await fetch(`http://127.0.0.1:${server.port}/app`, {
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      })
      expect(thirdRes.status).toBe(429)

      // Closing one connection frees a slot so a new socket can connect
      await closeSocket(s1.ws)
      await new Promise(r => setTimeout(r, 40))

      const s3 = await openSocket(wsUrl)
      expect(s3.firstMessage.event).toBe('connection_established')
      await closeSocket(s3.ws)
    }
    finally {
      await closeSocket(s1.ws)
      await closeSocket(s2.ws)
    }
  })

  it('enforces default per-connection message rate limit and allows disabling via rateLimit: false', async () => {
    const limitedServer = await createServer({
      host: '127.0.0.1',
      port: 0,
      rateLimit: { max: 2, window: 10_000 },
    })
    expect(limitedServer.rateLimit).toBeDefined()

    const { ws } = await openSocket(`ws://127.0.0.1:${limitedServer.port}/app`)
    const received: Array<Record<string, unknown>> = []
    ws.onmessage = (evt) => {
      received.push(JSON.parse(String(evt.data)) as Record<string, unknown>)
    }

    try {
      ws.send(JSON.stringify({ event: 'ping' }))
      ws.send(JSON.stringify({ event: 'ping' }))
      ws.send(JSON.stringify({ event: 'ping' }))
      await new Promise(r => setTimeout(r, 80))

      expect(received.some(m => m.event === 'error' && (m.data as { type?: string })?.type === 'RateLimitExceeded')).toBe(true)
    }
    finally {
      await closeSocket(ws)
      await stopServer()
    }

    const unlimitedServer = await createServer({
      host: '127.0.0.1',
      port: 0,
      rateLimit: false,
      maxConnectionsPerIp: 0,
    })
    expect(unlimitedServer.rateLimit).toBeUndefined()
  })
})
