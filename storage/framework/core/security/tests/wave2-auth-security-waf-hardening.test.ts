import { describe, expect, it } from 'bun:test'
import { createHmac } from 'node:crypto'
import { decrypt, encrypt } from '../src/crypt'
import { RateLimiterManager } from '../src/rate-limiter'
import { createInboundWebhookMiddleware } from '../src/webhook-middleware'
import type { ZigWafLibrary } from '../../waf/src/ffi'
import { Phase, Status } from '../../waf/src/ffi'
import { Waf } from '../../waf/src/index'

describe('Wave 2 Auth, Security & WAF Hardening (#46, #47, #58, #67)', () => {
  it('#46: blocks legacy PBKDF2 fallback on V1-header ciphertexts and avoids cache poisoning on invalid V1 decrypt', async () => {
    const passphrase = 'human-passphrase-not-base64'
    const validCipher = await encrypt('hello world', passphrase)
    expect(await decrypt(validCipher, passphrase)).toBe('hello world')

    // Tamper with the ciphertext while preserving the V1 header (0x01)
    const tamperedBytes = Buffer.from(validCipher, 'base64')
    tamperedBytes[tamperedBytes.length - 1] ^= 0xFF
    const tamperedV1 = tamperedBytes.toString('base64')

    // Must fail with V1-specific error instead of falling back to legacy 200k-iteration PBKDF2
    await expect(decrypt(tamperedV1, passphrase)).rejects.toThrow('Failed to decrypt V1 ciphertext')
  })

  it('#47: rejects NaN/non-positive maxBodyBytes and cancels original tee stream on 413', async () => {
    for (const bad of [Number.NaN, 0, -10, Number.POSITIVE_INFINITY]) {
      expect(() => createInboundWebhookMiddleware({
        provider: 'generic',
        secret: 'whsec_test',
        maxBodyBytes: bad,
      })).toThrow(RangeError)
    }

    const middleware = createInboundWebhookMiddleware({
      provider: 'generic',
      secret: 'whsec_test',
      maxBodyBytes: 16,
    })

    let cancelled = false
    let chunkCount = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunkCount++
        controller.enqueue(new TextEncoder().encode('0123456789abcdef'))
        if (chunkCount >= 10) controller.close()
      },
      cancel() {
        cancelled = true
      },
    })

    const req = new Request('https://example.test/webhook', {
      method: 'POST',
      headers: {
        'x-webhook-signature': createHmac('sha256', 'whsec_test').update('x').digest('hex'),
      },
      body: stream,
    })

    const res = await middleware(req as any, () => new Response('ok'))
    expect(res.status).toBe(413)
    expect(cancelled).toBe(true)
  })

  it('#58: RateLimiterManager.attempt() never resurrects cleared or expired buckets on rollback', async () => {
    let now = 10_000
    let stored: { hits: number, expiresAt: number } | undefined = { hits: 2, expiresAt: now + 5_000 }
    let setCalls = 0

    // Custom distributed-like store with increment() only (no attemptIncrement)
    // where clear() runs concurrently right after increment() overshoots.
    const racingStore = {
      async get() {
        return stored ? { ...stored } : undefined
      },
      async set(_key: string, bucket: { hits: number, expiresAt: number }) {
        setCalls++
        stored = { ...bucket }
      },
      async delete() {
        stored = undefined
      },
      async increment(_key: string, amount: number, decaySeconds: number) {
        const next = stored
          ? { hits: stored.hits + amount, expiresAt: stored.expiresAt }
          : { hits: amount, expiresAt: now + decaySeconds * 1000 }
        // Simulate concurrent clear() right after speculative increment returned!
        stored = undefined
        return next
      },
    }

    const limiter = new RateLimiterManager({ store: racingStore, now: () => now })
    const result = await limiter.attempt('login:ip', 2, () => 'allowed', 60)
    expect(result).toBe(false)
    // Bucket was cleared concurrently — rollback MUST NOT resurrect it!
    expect(setCalls).toBe(0)
    expect(stored).toBeUndefined()

    // Also verify default MemoryRateLimitStore uses atomic attemptIncrement without overshooting
    const memLimiter = new RateLimiterManager({ now: () => now })
    expect(await memLimiter.attempt('k', 2, () => 'a', 60)).toBe('a')
    expect(await memLimiter.attempt('k', 2, () => 'b', 60)).toBe('b')
    expect(await memLimiter.attempt('k', 2, () => 'c', 60)).toBe(false)
    expect(await memLimiter.attempts('k')).toBe(2)
  })

  it('#67: WAF rejects port 0 and continues Phase 2 body inspection in detection mode after Phase 1 match', () => {
    const calls: string[] = []
    let phase1Evaluated = false
    let phase2Evaluated = false

    const lib: ZigWafLibrary = {
      zig_waf_abi_version: () => 0x00010001,
      zig_waf_create_with_rules_at: () => Status.OK,
      zig_waf_destroy: () => Status.OK,
      zig_waf_transaction_create: () => Status.OK,
      zig_waf_transaction_destroy: () => {},
      zig_waf_transaction_process_connection: () => Status.OK,
      zig_waf_transaction_process_uri: () => Status.OK,
      zig_waf_transaction_add_request_header: () => Status.OK,
      zig_waf_transaction_process_request_headers: () => Status.OK,
      zig_waf_transaction_write_request_body: () => {
        calls.push('write_body')
        return Status.OK
      },
      zig_waf_transaction_process_request_body: () => {
        calls.push('process_body')
        return Status.OK
      },
      zig_waf_transaction_evaluate_phase: (_tx, phase) => {
        calls.push(`eval_${phase}`)
        if (phase === Phase.REQUEST_HEADERS) phase1Evaluated = true
        if (phase === Phase.REQUEST_BODY) phase2Evaluated = true
        return Status.OK
      },
      zig_waf_transaction_intervention: (_tx, outPtr) => {
        // Simulate a detection-mode match on Phase 1 (enforced=0, disruptive=1)
        if (phase1Evaluated && !phase2Evaluated && outPtr) {
          const view = new DataView((outPtr as unknown as ArrayBufferView).buffer ?? new ArrayBuffer(64))
          // Note: Bun FFI ptr() returns a pointer integer; handle via inspect override below if needed
          void view
        }
        return Status.NOT_FOUND
      },
    }

    const truncatedEvents: number[] = []
    const waf = new Waf({
      mode: 'detection',
      maxBodyBytes: 8,
      rules: ['/test.conf'],
      libraryImpl: lib,
      readRuleFile: () => 'SecRule ARGS "@rx x" "id:100,phase:1,deny"',
      onBodyTruncated: ev => truncatedEvents.push(ev.originalBodyBytes),
    })
    ;(waf as any).handle = 1n

    // Port 0 must be rejected with RangeError
    expect(() => waf.inspect({
      method: 'POST',
      uri: '/submit',
      headers: [],
      body: 'payload',
      clientAddress: '127.0.0.1',
      clientPort: 0,
      serverAddress: '127.0.0.1',
      serverPort: 443,
    })).toThrow(RangeError)

    expect(() => waf.inspect({
      method: 'POST',
      uri: '/submit',
      headers: [],
      body: 'payload',
      clientAddress: '127.0.0.1',
      clientPort: 50000,
      serverAddress: '127.0.0.1',
      serverPort: 0,
    })).toThrow(RangeError)

    // Stub decision() to return a Phase 1 detection match (matched: true, enforced: false)
    let decisionCall = 0
    ;(waf as any).decision = () => {
      decisionCall++
      if (decisionCall === 1)
        return { matched: true, enforced: false, status: 403, ruleId: 941100 }
      return { matched: false, enforced: false }
    }

    const decision = waf.inspect({
      method: 'POST',
      uri: '/submit',
      headers: [],
      body: '0123456789abcdef', // > maxBodyBytes (8)
      clientAddress: '127.0.0.1',
      clientPort: 50000,
      serverAddress: '127.0.0.1',
      serverPort: 443,
    })

    // Phase 2 body inspection and truncation callback MUST have executed despite Phase 1 detection match
    expect(calls).toContain(`eval_${Phase.REQUEST_HEADERS}`)
    expect(calls).toContain('write_body')
    expect(calls).toContain(`eval_${Phase.REQUEST_BODY}`)
    expect(truncatedEvents).toEqual([16])
    // Preserves Phase 1 match info alongside body truncation metadata
    expect(decision.matched).toBe(true)
    expect(decision.enforced).toBe(false)
    expect(decision.ruleId).toBe(941100)
    expect(decision.bodyTruncated).toBe(true)
  })
})
