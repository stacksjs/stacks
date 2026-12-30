import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  handleCommsHqWebhook,
  handlePostShibaInboundWebhook,
  handlePostShibaWebhook,
  verifyPostShibaSignature,
} from '../src'

function sign(secret: string, ts: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`, 'utf8').digest('hex')}`
}

describe('PostShiba & CommsHQ webhooks', () => {
  const secret = 'whsec_postshiba_test_secret'

  it('verifies valid HMAC-SHA256 {timestamp}.{body} signatures and rejects tampered/expired ones', () => {
    const ts = String(Math.floor(Date.now() / 1000))
    const body = JSON.stringify([{ event: 'delivered', email: 'ada@example.com' }])
    const sig = sign(secret, ts, body)

    expect(verifyPostShibaSignature({ body, timestamp: ts, signature: sig, signingSecret: secret })).toEqual({ ok: true })
    expect(verifyPostShibaSignature({ body: `${body} `, timestamp: ts, signature: sig, signingSecret: secret })).toEqual({ ok: false, reason: 'bad-signature' })
    expect(verifyPostShibaSignature({ body, timestamp: String(Number(ts) - 600), signature: sig, signingSecret: secret })).toEqual({ ok: false, reason: 'expired' })
    expect(verifyPostShibaSignature({ body, timestamp: ts, signature: null, signingSecret: secret })).toEqual({ ok: false, reason: 'missing-signature' })
  })

  it('processes signed PostShiba and CommsHQ delivery webhook batches', async () => {
    const ts = String(Math.floor(Date.now() / 1000))
    const body = JSON.stringify([
      {
        event: 'bounce',
        type: 'bounce',
        email: 'dead@example.com',
        sg_event_id: `capsule-${Date.now()}-1`,
        reason: '550 5.1.1 User unknown',
      },
    ])
    const sig = sign(secret, ts, body)

    const psRes = await handlePostShibaWebhook(body, sig, ts, { signingSecret: secret })
    expect(psRes.status).toBe(200)
    expect(psRes.body.ok).toBe(true)

    const chqRes = await handleCommsHqWebhook(body, sig, ts, { signingSecret: secret })
    expect(chqRes.status).toBe(200)
    expect(chqRes.body.ok).toBe(true)
  })

  it('verifies signed inbound webhooks in both JSON and sendgrid_parse formats', () => {
    const ts = String(Math.floor(Date.now() / 1000))
    const jsonBody = JSON.stringify({ id: 'inb_1', from: 'alice@example.com', subject: 'Hello', thread_id: 'thr_1' })
    const jsonRes = handlePostShibaInboundWebhook(jsonBody, 'application/json', sign(secret, ts, jsonBody), ts, { signingSecret: secret })
    expect(jsonRes.ok).toBe(true)
    expect(jsonRes.format).toBe('json')
    expect(jsonRes.message?.thread_id).toBe('thr_1')

    const formBody = 'from=alice%40example.com&to=support%40example.com&subject=Help'
    const formRes = handlePostShibaInboundWebhook(formBody, 'application/x-www-form-urlencoded', sign(secret, ts, formBody), ts, { signingSecret: secret })
    expect(formRes.ok).toBe(true)
    expect(formRes.format).toBe('sendgrid_parse')
    expect(formRes.message?.from).toBe('alice@example.com')
  })
})
