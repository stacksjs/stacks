import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http2 from 'node:http2'
import * as apns from '../src/drivers/apns'
import * as fcm from '../src/drivers/fcm'

const originalFetch = globalThis.fetch

const { privateKey: EC_KEY } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const { privateKey: RSA_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  await apns.closeApnsPool()
  apns.resetConfiguration()
  apns.configureApnsPool({ idleTtlMs: 60_000 })
  fcm.resetConfiguration()
})

class FakeH2Stream extends EventEmitter {
  closed = false
  setEncoding(): void {}
  end(): void {}
  close(): void { this.closed = true }
}

class FakeH2Session extends EventEmitter {
  destroyed = false
  closed = false
  requests: Array<{ headers: Record<string, string>, stream: FakeH2Stream }> = []
  onRequest?: (headers: Record<string, string>, stream: FakeH2Stream) => void

  request(headers: Record<string, string>) {
    const stream = new FakeH2Stream()
    this.requests.push({ headers, stream })
    queueMicrotask(() => this.onRequest?.(headers, stream))
    return stream
  }

  close(cb?: () => void) {
    this.closed = true
    cb?.()
    this.emit('close')
  }

  destroy() {
    this.destroyed = true
    this.emit('close')
  }
}

describe('push concurrency & security: APNs session refcounting, JWT refresh & body cap', () => {
  test('keeps pooled session alive while streams are active and only evicts after idleTtlMs once activeStreams === 0', async () => {
    const session = new FakeH2Session()
    const connectSpy = spyOn(http2, 'connect').mockReturnValue(session as unknown as http2.ClientHttp2Session)
    try {
      apns.configureApnsPool({ idleTtlMs: 30 })

      session.onRequest = (_headers, stream) => {
        // Delay stream completion longer than idleTtlMs (30ms)
        setTimeout(() => {
          stream.emit('response', { ':status': 200, 'apns-id': 'ok-1' })
          stream.emit('end')
        }, 70)
      }

      const res = await apns.send('a'.repeat(64), { title: 'Hi', body: 'Slow stream' }, {
        teamId: 'TEAM123456',
        keyId: 'KEY1234567',
        privateKey: EC_KEY,
        topic: 'com.stacks.app',
      })

      // Session must NOT have been destroyed mid-flight by idleTimer
      expect(res.success).toBe(true)
      expect(session.destroyed).toBe(false)
      expect(apns.apnsPoolSize()).toBe(1)

      // Once stream finishes (activeStreams === 0), idleTimer fires after idleTtlMs
      await Bun.sleep(60)
      expect(session.destroyed).toBe(true)
      expect(apns.apnsPoolSize()).toBe(0)
    }
    finally {
      connectSpy.mockRestore()
    }
  })

  test('invalidates cached provider JWT and retries once on 403 ExpiredProviderToken, and caps oversized error bodies', async () => {
    const session = new FakeH2Session()
    const connectSpy = spyOn(http2, 'connect').mockReturnValue(session as unknown as http2.ClientHttp2Session)
    try {
      let attempt = 0
      session.onRequest = (_headers, stream) => {
        attempt++
        if (attempt === 1) {
          stream.emit('response', { ':status': 403 })
          stream.emit('data', JSON.stringify({ reason: 'ExpiredProviderToken' }))
          stream.emit('end')
        }
        else if (attempt === 2) {
          stream.emit('response', { ':status': 200, 'apns-id': 'retried-ok' })
          stream.emit('end')
        }
        else {
          // Oversized error body > 64 KiB must not OOM or crash
          stream.emit('response', { ':status': 400 })
          stream.emit('data', 'x'.repeat(200_000))
          stream.emit('end')
        }
      }

      const creds = {
        teamId: 'TEAM123456',
        keyId: 'KEY1234567',
        privateKey: EC_KEY,
        topic: 'com.stacks.app',
      }

      const recovered = await apns.send('b'.repeat(64), { title: 'Retry', body: 'JWT' }, creds)
      expect(recovered.success).toBe(true)
      expect(recovered.messageId).toBe('retried-ok')
      expect(attempt).toBe(2)

      const oversized = await apns.send('c'.repeat(64), { title: 'BigErr', body: 'Cap' }, creds)
      expect(oversized.success).toBe(false)
    }
    finally {
      connectSpy.mockRestore()
    }
  })
})

describe('push concurrency & security: FCM generation invalidation, 401 eviction & Map cap', () => {
  test('skips caching stale in-flight OAuth tokens across resetConfiguration() and evicts cached token on HTTP 401', async () => {
    let tokenCalls = 0
    let sendCalls = 0
    let releaseFirstToken!: () => void
    const firstTokenGate = new Promise<void>((resolve) => { releaseFirstToken = resolve })

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('oauth2.googleapis.com/token')) {
        tokenCalls++
        const seq = tokenCalls
        if (seq === 1)
          await firstTokenGate
        return new Response(JSON.stringify({ access_token: `tok-${seq}`, expires_in: 3600 }), { status: 200 })
      }
      sendCalls++
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? ''
      if (auth === 'Bearer tok-2' && sendCalls === 2) {
        return new Response('Unauthorized', { status: 401 })
      }
      return new Response(JSON.stringify({ name: `projects/p/messages/${sendCalls}` }), { status: 200 })
    }) as typeof fetch

    const creds = {
      projectId: 'proj-1',
      serviceAccount: { clientEmail: 'svc@proj-1.iam.gserviceaccount.com', privateKey: RSA_KEY },
    }
    fcm.configure(creds)

    // Start first request; token exchange #1 is in flight
    const firstReq = fcm.send({ to: 'dev-1', notification: { title: '1', body: 'a' } })
    await Bun.sleep(10)

    // Rotate / reset configuration while exchange #1 is still in flight!
    fcm.resetConfiguration()
    fcm.configure(creds)

    // Release exchange #1 — its result must NOT poison the new generation's cache
    releaseFirstToken()
    const r1 = await firstReq
    expect(r1.success).toBe(true)

    // Next send MUST fetch a fresh token (tok-2), NOT reuse stale tok-1; receives 401 -> evicts tok-2, fetches tok-3, and retries once cleanly
    const r2 = await fcm.send({ to: 'dev-2', notification: { title: '2', body: 'b' } })
    expect(r2.success).toBe(true)
    expect(tokenCalls).toBe(3)

    // Subsequent send reuses the newly cached tok-3 without another token exchange
    const r3 = await fcm.send({ to: 'dev-3', notification: { title: '3', body: 'c' } })
    expect(r3.success).toBe(true)
    expect(tokenCalls).toBe(3)
  })
})
