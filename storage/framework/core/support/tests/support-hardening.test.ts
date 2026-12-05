import { describe, expect, test } from 'bun:test'
import { mountNativeSupport, validateSupportLoaderUrl } from '../src/browser'
import {
  createAuthenticatedSupportSession,
  createSupportClient,
  signSupportWebhookPayload,
  SupportError,
  verifySupportWebhookSignature,
} from '../src/server'
import { createFakeSupportService } from '../src/testing'

describe('browser loaderUrl origin allowlist', () => {
  test('allows trusted default HTTPS origins and explicit allowlist entries, rejecting javascript:/data:/untrusted origins', () => {
    expect(validateSupportLoaderUrl('https://hq.support/support.js')).toBe('https://hq.support/support.js')
    expect(validateSupportLoaderUrl('https://cdn.hq.support/v1/loader.js')).toBe('https://cdn.hq.support/v1/loader.js')
    expect(validateSupportLoaderUrl('https://custom.support.example/widget.js', ['https://custom.support.example']))
      .toBe('https://custom.support.example/widget.js')

    for (const bad of [
      'javascript:alert(1)',
      'data:text/javascript,alert(1)',
      'blob:https://hq.support/abc',
      'https://attacker.evil/pwn.js',
      'http://hq.support/support.js',
      'https://hq.support/support.js?x=1',
      'https://hq.support/support.js#frag',
      'https://user:pass@hq.support/support.js',
      '',
    ]) {
      expect(() => validateSupportLoaderUrl(bad)).toThrow()
    }
  })

  test('mountNativeSupport refuses untrusted loaderUrl before invoking dynamic loader', async () => {
    let loaded = false
    const errors: string[] = []
    const mount = mountNativeSupport({} as HTMLElement, {
      getCsrfToken: () => 'csrf',
      onError: code => errors.push(code),
      fetch: async (input) => {
        if (input === '/api/support/config') {
          return Response.json({
            enabled: true,
            project: 'proj',
            endpoint: 'https://hq.support',
            loaderUrl: 'https://evil.example/inject.js',
            sessionEndpoint: '/api/support/session',
          })
        }
        return Response.json({ token: 'tok' })
      },
      load: async () => {
        loaded = true
        throw new Error('must never load untrusted origin')
      },
    })

    await mount.refresh()
    expect(loaded).toBe(false)
    expect(errors).toEqual(['unavailable'])
    mount.shutdown()
  })
})

describe('server hardening: user.id encoding, SSRF guard, response size cap, and timeout', () => {
  test('encodes user.id in createAuthenticatedSupportSession even without resolveTenant', async () => {
    const received: Array<{ externalId: string }> = []
    const client = {
      async createSession(identity: { externalId: string }) {
        received.push(identity)
        return { token: 't', expiresAt: '2030-01-01T00:00:00Z', contact: { id: 'c1' } }
      },
    }

    await createAuthenticatedSupportSession(client, { user: async () => ({ id: '../admin:tenant:99' }) })
    expect(received[0]).toEqual({ externalId: 'user:..%2Fadmin%3Atenant%3A99' })
  })

  test('blocks SSRF to private, link-local, loopback-non-127.0.0.1, and cloud metadata hosts', () => {
    for (const url of [
      'https://169.254.169.254',
      'https://10.0.0.1',
      'https://172.16.0.1',
      'https://192.168.1.50',
      'https://100.64.0.1',
      'https://0.0.0.0',
      'https://127.0.0.2',
      'https://[fe80::1]',
      'https://[fc00::1]',
      'https://[::ffff:169.254.169.254]',
      'https://metadata.google.internal',
      'https://internal-db.internal',
    ]) {
      expect(() => createSupportClient({ url, key: 'k', project: 'p' })).toThrow(SupportError)
    }

    // Explicit opt-in allows self-hosted VPC endpoints
    expect(() => createSupportClient({ url: 'https://10.0.0.5', key: 'k', project: 'p', allowPrivateHosts: true })).not.toThrow()
  })

  test('enforces maxResponseBytes on both Content-Length and streamed response bodies', async () => {
    const oversizedHeaderClient = createSupportClient({
      key: 'k',
      project: 'p',
      maxResponseBytes: 64,
      fetch: async () => new Response(JSON.stringify({ conversations: [], nextCursor: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Length': '5000' },
      }),
    })
    await expect(oversizedHeaderClient.conversations.list()).rejects.toMatchObject({ code: 'bad_response', source: 'upstream' })

    const bigPayload = JSON.stringify({ conversations: [], nextCursor: 'x'.repeat(200) })
    const streamedClient = createSupportClient({
      key: 'k',
      project: 'p',
      maxResponseBytes: 64,
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(bigPayload))
          controller.close()
        },
      }), { status: 200 }),
    })
    await expect(streamedClient.conversations.list()).rejects.toMatchObject({ code: 'bad_response', source: 'upstream' })
  })

  test('enforces fetch timeout across stalled headers and stalled body reads', async () => {
    const stalledHeaders = createSupportClient({
      key: 'k',
      project: 'p',
      timeoutMs: 25,
      fetch: async (input, init) => {
        void input
        return new Promise<Response>((resolve, reject) => {
          void resolve
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      },
    })
    await expect(stalledHeaders.conversations.list()).rejects.toMatchObject({ code: 'timeout', source: 'upstream' })

    const stalledBody = createSupportClient({
      key: 'k',
      project: 'p',
      timeoutMs: 25,
      fetch: async (input, init) => {
        void input
        return new Response(new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
          },
        }), { status: 200 })
      },
    })
    await expect(stalledBody.conversations.list()).rejects.toMatchObject({ code: 'timeout', source: 'upstream' })
  })
})

describe('server conversation APIs and webhook signature verification', () => {
  test('supports get conversation, sendMessage/listMessages pagination, and idempotent close', async () => {
    const fake = createFakeSupportService()
    const client = createSupportClient({
      project: fake.project,
      key: fake.key,
      readKey: fake.readKey,
      fetch: fake.fetch,
    })

    const created = await client.conversations.create({
      externalId: 'user:42',
      subject: 'Billing question',
      body: 'Initial message',
      idempotencyKey: 'conv-create-1',
    })
    const convId = created.conversation.id

    // get conversation (uses read key)
    const fetched = await client.conversations.get(convId)
    expect(fetched.conversation.id).toBe(convId)
    expect(fetched.conversation.status).toBe('open')

    // sendMessage + listMessages pagination
    const m2 = await client.conversations.sendMessage(convId, {
      body: 'Second message',
      visibility: 'public',
      idempotencyKey: 'msg-2',
    })
    const m3 = await client.conversations.sendMessage(convId, {
      body: 'Internal note',
      visibility: 'internal',
      idempotencyKey: 'msg-3',
    })
    expect(m2.message.body).toBe('Second message')
    expect(m3.message.visibility).toBe('internal')

    const page1 = await client.conversations.listMessages(convId, { limit: 2 })
    expect(page1.messages).toHaveLength(2)
    expect(page1.nextCursor).toBe(m2.message.id)

    const page2 = await client.conversations.listMessages(convId, { cursor: page1.nextCursor!, limit: 2 })
    expect(page2.messages).toHaveLength(1)
    expect(page2.messages[0]!.id).toBe(m3.message.id)
    expect(page2.nextCursor).toBeNull()

    // close conversation idempotently
    const closed = await client.conversations.close(convId, { idempotencyKey: 'close-1', reason: 'resolved' })
    expect(closed.conversation.status).toBe('closed')
    const replayedClose = await client.conversations.close(convId, { idempotencyKey: 'close-1', reason: 'resolved' })
    expect(replayedClose.conversation.status).toBe('closed')

    const afterClose = await client.conversations.get(convId)
    expect(afterClose.conversation.status).toBe('closed')
  })

  test('verifies HMAC-SHA256 webhook signatures with replay window and rejects tampering', async () => {
    const secret = 'whsec_test_secret_12345'
    const payload = JSON.stringify({ event: 'conversation.closed', id: 'conv-1' })
    const nowMs = Date.parse('2026-06-01T12:00:00Z')
    const ts = Math.floor(nowMs / 1000)

    const header = await signSupportWebhookPayload(payload, secret, ts)
    expect(header.startsWith(`t=${ts},v1=`)).toBe(true)

    // Valid signature within tolerance
    expect(await verifySupportWebhookSignature({ payload, signature: header, secret, nowMs })).toBe(true)
    expect(await verifySupportWebhookSignature({ payload: new TextEncoder().encode(payload), signature: header, secret, nowMs })).toBe(true)

    // Multiple v1 signatures (secret rotation)
    const rotatedHeader = `${header},v1=${'0'.repeat(64)}`
    expect(await verifySupportWebhookSignature({ payload, signature: rotatedHeader, secret, nowMs })).toBe(true)

    // Tampered payload
    expect(await verifySupportWebhookSignature({ payload: `${payload} `, signature: header, secret, nowMs })).toBe(false)

    // Wrong secret
    expect(await verifySupportWebhookSignature({ payload, signature: header, secret: 'wrong-secret', nowMs })).toBe(false)

    // Expired timestamp replay (> 300s old)
    expect(await verifySupportWebhookSignature({ payload, signature: header, secret, nowMs: nowMs + 301_000 })).toBe(false)

    // Future timestamp beyond skew (> 300s ahead)
    expect(await verifySupportWebhookSignature({ payload, signature: header, secret, nowMs: nowMs - 301_000 })).toBe(false)

    // Missing/malformed signature or empty secret
    expect(await verifySupportWebhookSignature({ payload, signature: 'invalid', secret, nowMs })).toBe(false)
    expect(await verifySupportWebhookSignature({ payload, signature: header, secret: '', nowMs })).toBe(false)
  })
})
