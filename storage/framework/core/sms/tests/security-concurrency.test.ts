import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { TwilioDriver } from '../src/drivers/twilio'
import { VonageDriver } from '../src/drivers/vonage'
import { handleTwilioInbound, handleVonageInbound, verifyVonageJwtWebhook } from '../src/inbound'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function makeJwt(header: Record<string, unknown>, payload: Record<string, unknown>, secret: string): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')
  return `${h}.${p}.${sig}`
}

describe('sms security: bounded 256 KiB inbound bodies & strict Vonage JWT claims', () => {
  test('handleTwilioInbound and handleVonageInbound reject bodies > 256 KiB with 413 before signature verification', async () => {
    const oversized = `Body=${'x'.repeat(256 * 1024 + 1)}`

    const twilioRes = await handleTwilioInbound(new Request('https://app.test/sms/twilio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: oversized,
    }), { authToken: 'twilio-secret' })
    expect(twilioRes.status).toBe(413)

    const vonageRes = await handleVonageInbound(new Request('https://app.test/sms/vonage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: oversized,
    }), { signatureSecret: 'vonage-secret' })
    expect(vonageRes.status).toBe(413)
  })

  test('verifyVonageJwtWebhook requires claims.exp and requires claims.payload_hash whenever rawBody is non-empty', () => {
    const secret = 'vonage-jwt-secret'
    const rawBody = JSON.stringify({ msisdn: '447700900000', text: 'STOP' })
    const bodyHash = createHash('sha256').update(rawBody).digest('hex')
    const now = Date.parse('2026-06-01T12:00:00Z')
    const expFuture = Math.floor(now / 1000) + 120

    // Missing exp MUST be rejected even when payload_hash matches
    const noExpJwt = makeJwt({ alg: 'HS256' }, { payload_hash: bodyHash }, secret)
    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${noExpJwt}`, secret, now)).toBe(false)

    // Missing payload_hash MUST be rejected whenever rawBody is non-empty
    const noHashJwt = makeJwt({ alg: 'HS256' }, { exp: expFuture }, secret)
    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${noHashJwt}`, secret, now)).toBe(false)

    // Empty body without payload_hash MUST also be rejected (prevents GET/empty-body JWT bypass)
    expect(verifyVonageJwtWebhook('', `Bearer ${noHashJwt}`, secret, now)).toBe(false)
    const emptyHash = createHash('sha256').update('').digest('hex')
    const validEmptyJwt = makeJwt({ alg: 'HS256' }, { exp: expFuture, payload_hash: emptyHash }, secret)
    expect(verifyVonageJwtWebhook('', `Bearer ${validEmptyJwt}`, secret, now)).toBe(true)

    // Both exp and matching payload_hash succeed
    const validJwt = makeJwt({ alg: 'HS256' }, { exp: expFuture, payload_hash: bodyHash }, secret)
    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${validJwt}`, secret, now)).toBe(true)
  })
})

describe('sms security & concurrency: Vonage redirect/timeout, bounded sendBulk concurrency, Twilio body cancel', () => {
  test('VonageDriver sets redirect=error and AbortSignal.timeout on all API calls and bounds sendBulk concurrency', async () => {
    const captured: Array<{ url: string, redirect?: RequestRedirect, hasSignal: boolean }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(input),
        redirect: init?.redirect,
        hasSignal: init?.signal instanceof AbortSignal,
      })
      return Response.json({ status: 0, value: 10, request_id: 'req-1' }, { status: 200 })
    }) as typeof fetch

    const vonage = new VonageDriver({ apiKey: 'k', apiSecret: 's', from: '+14155550100' })
    await vonage.verify('+14155550199')
    await vonage.getBalance()
    await vonage.startVerification({ to: '+14155550199', channel: 'sms' })
    await vonage.checkVerification({ verificationId: 'req-1', code: '123456' })
    await vonage.cancelVerification('req-1')

    expect(captured).toHaveLength(5)
    for (const req of captured) {
      expect(req.redirect).toBe('error')
      expect(req.hasSignal).toBe(true)
    }

    // Bounded sendBulk concurrency
    let active = 0
    let maxActive = 0
    globalThis.fetch = (async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await Bun.sleep(10)
      active--
      return Response.json({ 'message-count': '1', 'messages': [{ 'status': '0', 'message-id': 'm1' }] })
    }) as typeof fetch

    const msgs = Array.from({ length: 12 }, (_, i) => ({ to: `+141555501${String(i).padStart(2, '0')}`, body: `hi-${i}` }))
    const bulkRes = await vonage.sendBulk(msgs, { concurrency: 3 })
    expect(bulkRes).toHaveLength(12)
    expect(bulkRes.every(r => r.success)).toBe(true)
    expect(maxActive).toBeLessThanOrEqual(3)
    expect(maxActive).toBeGreaterThan(1)
  })

  test('TwilioDriver bounds sendBulk concurrency and cancels response.body on 429 retry and non-2xx reads', async () => {
    let active = 0
    let maxActive = 0
    let retry429BodyCancelled = false
    let firstCall = true

    const driver = new TwilioDriver(
      { accountSid: `AC${'1'.repeat(32)}`, authToken: 'sec', from: '+14155550100' },
      undefined,
      {
        maxRetries: 1,
        fetch: (async () => {
          if (firstCall) {
            firstCall = false
            const stream = new ReadableStream<Uint8Array>({
              start(controller) { controller.enqueue(new TextEncoder().encode('rate limited')) },
              cancel() { retry429BodyCancelled = true },
            })
            return new Response(stream, { status: 429, headers: { 'retry-after': '0' } })
          }
          active++
          maxActive = Math.max(maxActive, active)
          await Bun.sleep(10)
          active--
          return Response.json({ sid: `SM${'a'.repeat(32)}`, status: 'queued' }, { status: 201 })
        }) as typeof fetch,
      },
    )

    const msgs = Array.from({ length: 10 }, (_, i) => ({ to: `+141555502${String(i).padStart(2, '0')}`, body: `msg-${i}` }))
    const results = await driver.sendBulk(msgs, { concurrency: 3 })
    expect(results).toHaveLength(10)
    expect(results.every(r => r.success)).toBe(true)
    expect(retry429BodyCancelled).toBe(true)
    expect(maxActive).toBeLessThanOrEqual(3)
    expect(maxActive).toBeGreaterThan(1)
  })
})
