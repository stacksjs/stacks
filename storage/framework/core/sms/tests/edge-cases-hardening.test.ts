import { createHash, createHmac } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  classifySmsIntent,
  estimateSmsSegments,
  isWithinSmsQuietHours,
  parseTwilioInbound,
  smsComplianceReply,
} from '../src/compliance'
import { TwilioDriver, twilioPriceMicros } from '../src/drivers/twilio'
import { VonageDriver } from '../src/drivers/vonage'
import {
  inboundSmsKind,
  parseVonageInbound,
  verifyVonageJwtWebhook,
  verifyVonageSignature,
} from '../src/inbound'
import { inboundSmsReply, matchSmsKeyword } from '../src/keywords'
import { normalizePhone } from '../src/opt-out'

function makeJwt(header: Record<string, unknown>, payload: Record<string, unknown>, secret: string): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url')
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')
  return `${h}.${p}.${sig}`
}

describe('@stacksjs/sms Round 2 hardening', () => {
  it('normalizes phone numbers across URI schemes, 00-prefixes, trunk zeros, and bare international msisdns', () => {
    expect(normalizePhone('whatsapp:+1 (415) 555-0100')).toBe('+14155550100')
    expect(normalizePhone('TEL:0044 7911 123456')).toBe('+447911123456')
    expect(normalizePhone('sms:415-555-0100')).toBe('+14155550100')
    expect(normalizePhone('14155550100')).toBe('+14155550100')
    expect(normalizePhone('07911 123456', '+44')).toBe('+447911123456')
    expect(normalizePhone('491701234567')).toBe('+491701234567')
    expect(normalizePhone('')).toBe('')
    expect(normalizePhone('whatsapp:   ---  ')).toBe('')
  })

  it('classifies multilingual STOP/START/HELP keywords, Twilio OptOutType overrides, and localized replies', () => {
    expect(matchSmsKeyword('  STOPP bitte ')).toEqual({ kind: 'stop', locale: 'de', keyword: 'stopp' })
    expect(matchSmsKeyword('ABMELDEN')).toEqual({ kind: 'stop', locale: 'de', keyword: 'abmelden' })
    expect(matchSmsKeyword('Starten')).toEqual({ kind: 'start', locale: 'de', keyword: 'starten' })
    // Punctuation around a keyword does not hide it: "Stop." is a request to stop.
    expect(matchSmsKeyword('Hilfe!')).toEqual({ kind: 'help', locale: 'de', keyword: 'hilfe' })
    for (const body of ['Stop.', '"STOP"', 'stop!!!', '...stop', 'Revoke', 'OPTOUT'])
      expect(matchSmsKeyword(body).kind).toBe('stop')
    for (const body of ['', '!?', 'nonstop', 'please stop by', 'End-to-end?'])
      expect(matchSmsKeyword(body).kind).toBe('message')
    expect(matchSmsKeyword('Hilfe')).toEqual({ kind: 'help', locale: 'de', keyword: 'hilfe' })
    expect(matchSmsKeyword('UNSUBSCRIBE now')).toEqual({ kind: 'stop', locale: 'en', keyword: 'unsubscribe' })

    expect(inboundSmsReply('stop', { appName: 'Acme', locale: 'de-DE' })).toContain('abgemeldet')
    expect(inboundSmsReply('help', { appName: 'Acme', helpContact: 'help@acme.test', locale: 'en-US' })).toContain('help@acme.test')
    expect(inboundSmsReply('message')).toBeUndefined()

    // Twilio Advanced Opt-Out marks custom keyword as providerHandled
    expect(inboundSmsKind({ Body: 'STOPP', OptOutType: 'STOP' })).toMatchObject({ kind: 'stop', providerHandled: true })
    expect(inboundSmsKind({ Body: 'STOPP' })).toMatchObject({ kind: 'stop', locale: 'de', providerHandled: false })
    expect(inboundSmsKind({ Body: 'STOP' })).toMatchObject({ kind: 'stop', locale: 'en', providerHandled: true })

    // Custom keyword lists in classifySmsIntent & parseTwilioInbound
    expect(classifySmsIntent('HALT', { optOut: ['halt'] })).toEqual({ intent: 'opt-out', keyword: 'HALT' })
    expect(parseTwilioInbound({ From: '+14155550100', To: '+14155550199', Body: 'INFO', SmsSid: 'SM123' }))
      .toMatchObject({ from: '+14155550100', messageId: 'SM123', intent: 'help', keyword: 'INFO' })

    expect(smsComplianceReply('opt-out', { appName: '  ' })).toContain('This service:')
    expect(smsComplianceReply('message')).toBeNull()
  })

  it('verifies Vonage parameter HMAC signatures, JWT webhooks with payload_hash, and rejects malformed claims', () => {
    const secret = 'vonage-signing-secret-xyz'
    const params: Record<string, string> = {
      msisdn: '447700900000',
      to: '14155550100',
      text: 'a=b&c=d',
      messageId: 'msg-99',
    }
    // Signature replaces & and = in values with _
    const payload = '&messageId=msg-99&msisdn=447700900000&text=a_b_c_d&to=14155550100'
    const sig256 = createHmac('sha256', secret).update(payload).digest('hex')
    const sig512 = createHmac('sha512', secret).update(payload).digest('hex')

    expect(verifyVonageSignature({ ...params, sig: sig256 }, secret)).toBe(true)
    expect(verifyVonageSignature({ ...params, sig: sig256.toUpperCase() }, secret)).toBe(true)
    expect(verifyVonageSignature({ ...params, sig: sig512 }, secret, { method: 'sha512' })).toBe(true)
    expect(verifyVonageSignature({ ...params, text: 'tampered', sig: sig256 }, secret)).toBe(false)
    expect(verifyVonageSignature({ ...params, sig: '' }, secret)).toBe(false)

    const parsedVonage = parseVonageInbound({ ...params, text: 'STOPP', 'message-timestamp': '2026-06-01 12:00:00' })
    expect(parsedVonage).toMatchObject({ from: '+447700900000', to: '+14155550100', kind: 'stop', locale: 'de' })

    // Vonage JWT webhook verification
    const rawBody = JSON.stringify({ from: '447700900000', text: 'STOP' })
    const bodyHash = createHash('sha256').update(rawBody).digest('hex')
    const now = Date.parse('2026-06-01T12:00:00Z')
    const expFuture = Math.floor(now / 1000) + 60
    const expPast = Math.floor(now / 1000) - 1

    const validJwt = makeJwt({ alg: 'HS256', typ: 'JWT' }, { exp: expFuture, payload_hash: bodyHash }, secret)
    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${validJwt}`, secret, now)).toBe(true)
    expect(verifyVonageJwtWebhook(`${rawBody} `, `Bearer ${validJwt}`, secret, now)).toBe(false)

    // Expired, alg:none, non-string payload_hash, and non-numeric exp must all return false (never throw)
    const expiredJwt = makeJwt({ alg: 'HS256' }, { exp: expPast, payload_hash: bodyHash }, secret)
    const algNoneJwt = makeJwt({ alg: 'none' }, { exp: expFuture }, secret)
    const badHashTypeJwt = makeJwt({ alg: 'HS256' }, { exp: expFuture, payload_hash: { evil: true } }, secret)
    const badExpTypeJwt = makeJwt({ alg: 'HS256' }, { exp: 'not-a-number' }, secret)

    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${expiredJwt}`, secret, now)).toBe(false)
    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${algNoneJwt}`, secret, now)).toBe(false)
    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${badHashTypeJwt}`, secret, now)).toBe(false)
    expect(verifyVonageJwtWebhook(rawBody, `Bearer ${badExpTypeJwt}`, secret, now)).toBe(false)
  })

  it('validates TwilioDriver content templates, priceMicros, partial multi-recipient failures, and VonageDriver E.164 bounds', async () => {
    expect(twilioPriceMicros('-0.007900')).toBe(7900)
    expect(twilioPriceMicros('1.25')).toBe(1_250_000)
    expect(twilioPriceMicros('0.0000001')).toBeUndefined() // > 6 decimals rejected
    expect(twilioPriceMicros('not-a-price')).toBeUndefined()

    let callCount = 0
    const driver = new TwilioDriver(
      { accountSid: `AC${'1'.repeat(32)}`, authToken: 'secret', from: '+14155550100' },
      undefined,
      {
        maxRetries: 0,
        fetch: (async (_url: any, init: any) => {
          callCount++
          const body = String(init?.body ?? '')
          if (body.includes('4155550002'))
            return Response.json({ code: 21211, message: 'Invalid To' }, { status: 400 })
          return Response.json({ sid: `SM${'a'.repeat(32)}`, status: 'queued', num_segments: '1', price: '-0.007500', price_unit: 'USD' }, { status: 201 })
        }) as typeof fetch,
      },
    )

    // Invalid Content SID / conflicting MediaUrl / non-numeric ContentVariables rejected before HTTP
    expect(await driver.send({ to: '+14155550001', body: '', options: { contentSid: 'BAD' } })).toMatchObject({ success: false, outcome: 'rejected' })
    expect(await driver.send({ to: '+14155550001', body: '', mediaUrls: ['https://example.com/a.jpg'], options: { contentSid: `HX${'a'.repeat(32)}` } })).toMatchObject({ success: false, outcome: 'rejected' })
    expect(await driver.send({ to: '+14155550001', body: '', options: { contentSid: `HX${'a'.repeat(32)}`, contentVariables: { name: 'Alice' } } })).toMatchObject({ success: false, outcome: 'rejected' })
    expect(callCount).toBe(0)

    // Multi-recipient send reports failure when any recipient fails
    const multi = await driver.send({ to: ['+14155550001', '+14155550002'], body: 'Hello' })
    expect(multi.success).toBe(false)
    expect(multi.error).toContain('Invalid To')
    expect(callCount).toBe(2)

    // VonageDriver rejects short (<7 digits) and malformed E.164 numbers before network
    const vonage = new VonageDriver({ apiKey: 'k', apiSecret: 's', from: '+14155550100' })
    expect(await vonage.send({ to: '+12', body: 'hi' })).toMatchObject({ success: false, provider: 'vonage' })
    expect(await vonage.send({ to: '+123456', body: 'hi' })).toMatchObject({ success: false, provider: 'vonage' })
    expect(await vonage.send({ to: '+0123456789', body: 'hi' })).toMatchObject({ success: false, provider: 'vonage' })
  })

  it('handles quiet hours clamping and GSM-7 extended character mix at 153-septet boundary', () => {
    // Out-of-range hours are clamped to 0..23
    expect(isWithinSmsQuietHours(new Date('2026-06-01T23:30:00Z'), { startHour: 22, endHour: 30, timezone: 'UTC' })).toBe(false)
    expect(isWithinSmsQuietHours(new Date('2026-06-01T00:30:00Z'), { startHour: -5, endHour: 6, timezone: 'UTC' })).toBe(true)

    // Exact 306 septets using extended chars (153 * 2 = 306 -> 2 segments; 154 * 2 = 308 -> 3 segments)
    expect(estimateSmsSegments('€'.repeat(153))).toEqual({ encoding: 'gsm-7', characters: 153, segments: 2, perSegment: 153 })
    expect(estimateSmsSegments('€'.repeat(154))).toEqual({ encoding: 'gsm-7', characters: 154, segments: 3, perSegment: 153 })
  })
})
