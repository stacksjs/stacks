import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  classifySmsIntent,
  estimateSmsSegments,
  isWithinSmsQuietHours,
  verifyTwilioWebhook,
} from '../src/compliance'
import { configure, formatE164, isValidPhoneNumber, sms } from '../src/sms'
import {
  buildWhatsAppTemplatePayload,
  verifyWhatsAppWebhookChallenge,
  verifyWhatsAppWebhookSignature,
  WhatsAppCloudClient,
} from '../src/whatsapp-cloud'

afterEach(() => {
  configure({ defaultCountryCode: '1', quietHours: undefined })
})

describe('@stacksjs/sms deep edge cases — E.164 normalization & validation', () => {
  test('formatE164 & isValidPhoneNumber handle international prefixes, 00-prefix, length boundaries, and invalid codes', () => {
    // International formatting with spaces/parens/hyphens
    expect(formatE164('+1 (415) 555-2671')).toBe('+14155552671')
    expect(formatE164('+44 20 7946 0958')).toBe('+442079460958')
    expect(formatE164('0044 20 7946 0958')).toBe('+442079460958')
    expect(formatE164('0081-3-1234-5678')).toBe('+81312345678')
    expect(formatE164('(415) 555-2671', '+1')).toBe('+14155552671')
    expect(formatE164('7946 0958', '44')).toBe('+4479460958')

    // Invalid defaultCountryCode rejected
    expect(() => formatE164('5551234', '0')).toThrow('numeric dialing prefix')
    expect(() => formatE164('5551234', '+01')).toThrow('numeric dialing prefix')
    expect(() => formatE164('5551234', 'US')).toThrow('numeric dialing prefix')
    expect(() => formatE164('5551234', '12345')).toThrow('numeric dialing prefix')

    // E.164 length boundaries: 7..15 digits after '+' (first digit 1-9)
    expect(isValidPhoneNumber('+1234567')).toBe(true) // 7 digits min
    expect(isValidPhoneNumber('+123456')).toBe(false) // 6 digits too short
    expect(isValidPhoneNumber('+123456789012345')).toBe(true) // 15 digits max
    expect(isValidPhoneNumber('+1234567890123456')).toBe(false) // 16 digits too long
    expect(isValidPhoneNumber('+0123456789')).toBe(false) // leading zero country code
    expect(isValidPhoneNumber('+1-415-ABC-1234')).toBe(false) // letters
    expect(isValidPhoneNumber('')).toBe(false)
  })
})

describe('@stacksjs/sms deep edge cases — GSM-7 extended & UCS-2 emoji segmentation', () => {
  test('estimateSmsSegments handles exact GSM-7 basic, GSM-7 extended (2 septets), and UCS-2 / emoji surrogate boundaries', () => {
    // Empty body still occupies 1 GSM-7 segment
    expect(estimateSmsSegments('')).toEqual({ encoding: 'gsm-7', characters: 0, segments: 1, perSegment: 160 })

    // GSM-7 basic exact boundaries: 160 -> 1, 161 -> 2, 306 -> 2, 307 -> 3
    expect(estimateSmsSegments('a'.repeat(160))).toEqual({ encoding: 'gsm-7', characters: 160, segments: 1, perSegment: 160 })
    expect(estimateSmsSegments('a'.repeat(161))).toEqual({ encoding: 'gsm-7', characters: 161, segments: 2, perSegment: 153 })
    expect(estimateSmsSegments('a'.repeat(306))).toEqual({ encoding: 'gsm-7', characters: 306, segments: 2, perSegment: 153 })
    expect(estimateSmsSegments('a'.repeat(307))).toEqual({ encoding: 'gsm-7', characters: 307, segments: 3, perSegment: 153 })

    // GSM-7 extended table (^{}\[~]|€) costs 2 septets per character
    expect(estimateSmsSegments('€'.repeat(80))).toEqual({ encoding: 'gsm-7', characters: 80, segments: 1, perSegment: 160 })
    expect(estimateSmsSegments('€'.repeat(81))).toEqual({ encoding: 'gsm-7', characters: 81, segments: 2, perSegment: 153 })
    expect(estimateSmsSegments(`${'a'.repeat(158)}€`)).toEqual({ encoding: 'gsm-7', characters: 159, segments: 1, perSegment: 160 })
    expect(estimateSmsSegments(`${'a'.repeat(159)}€`)).toEqual({ encoding: 'gsm-7', characters: 160, segments: 2, perSegment: 153 })
    expect(estimateSmsSegments('^{}\\[~]|€').encoding).toBe('gsm-7')

    // Single non-GSM-7 char (smart quote, CJK, emoji) forces UCS-2 (70 / 67 UTF-16 code units)
    expect(estimateSmsSegments('中'.repeat(70))).toEqual({ encoding: 'ucs-2', characters: 70, segments: 1, perSegment: 70 })
    expect(estimateSmsSegments('中'.repeat(71))).toEqual({ encoding: 'ucs-2', characters: 71, segments: 2, perSegment: 67 })
    expect(estimateSmsSegments('中'.repeat(134))).toEqual({ encoding: 'ucs-2', characters: 134, segments: 2, perSegment: 67 })
    expect(estimateSmsSegments('中'.repeat(135))).toEqual({ encoding: 'ucs-2', characters: 135, segments: 3, perSegment: 67 })

    // Surrogate-pair emoji ('😀'.length === 2 UTF-16 code units)
    expect(estimateSmsSegments('😀'.repeat(35))).toEqual({ encoding: 'ucs-2', characters: 70, segments: 1, perSegment: 70 })
    expect(estimateSmsSegments('😀'.repeat(36))).toEqual({ encoding: 'ucs-2', characters: 72, segments: 2, perSegment: 67 })
    expect(estimateSmsSegments(`${'a'.repeat(68)}😀`)).toEqual({ encoding: 'ucs-2', characters: 70, segments: 1, perSegment: 70 })
    expect(estimateSmsSegments(`${'a'.repeat(69)}😀`)).toEqual({ encoding: 'ucs-2', characters: 71, segments: 2, perSegment: 67 })
  })
})

describe('@stacksjs/sms deep edge cases — quiet hours, compliance, & WhatsApp webhooks', () => {
  test('isWithinSmsQuietHours handles overnight windows, midnight, daytime windows, equal bounds, and IANA timezones', () => {
    const overnight = { startHour: 21, endHour: 8, timezone: 'UTC' }
    expect(isWithinSmsQuietHours(new Date('2026-06-01T20:59:59Z'), overnight)).toBe(false)
    expect(isWithinSmsQuietHours(new Date('2026-06-01T21:00:00Z'), overnight)).toBe(true)
    expect(isWithinSmsQuietHours(new Date('2026-06-02T00:00:00Z'), overnight)).toBe(true) // midnight
    expect(isWithinSmsQuietHours(new Date('2026-06-02T07:59:59Z'), overnight)).toBe(true)
    expect(isWithinSmsQuietHours(new Date('2026-06-02T08:00:00Z'), overnight)).toBe(false)

    // Daytime window (start < end)
    const daytime = { startHour: 12, endHour: 14, timezone: 'UTC' }
    expect(isWithinSmsQuietHours(new Date('2026-06-01T11:59:00Z'), daytime)).toBe(false)
    expect(isWithinSmsQuietHours(new Date('2026-06-01T12:00:00Z'), daytime)).toBe(true)
    expect(isWithinSmsQuietHours(new Date('2026-06-01T14:00:00Z'), daytime)).toBe(false)

    // Equal start/end means all 24 hours quiet
    expect(isWithinSmsQuietHours(new Date('2026-06-01T15:00:00Z'), { startHour: 9, endHour: 9, timezone: 'UTC' })).toBe(true)

    // Timezone conversion: 2026-06-01T02:00:00Z is 22:00 EDT in America/New_York (quiet) and 11:00 JST in Asia/Tokyo (not quiet)
    const instant = new Date('2026-06-01T02:00:00Z')
    expect(isWithinSmsQuietHours(instant, { startHour: 21, endHour: 8, timezone: 'America/New_York' })).toBe(true)
    expect(isWithinSmsQuietHours(instant, { startHour: 21, endHour: 8, timezone: 'Asia/Tokyo' })).toBe(false)

    // SmsBuilder suppresses during quiet hours and on opted-out recipient without touching any network driver
    expect(classifySmsIntent('  stop  ')).toEqual({ intent: 'opt-out', keyword: 'STOP' })
    expect(classifySmsIntent('   ')).toEqual({ intent: 'message' })
  })

  test('SmsBuilder validates missing recipient/body and enforces quiet-hours/opt-out blocking', async () => {
    expect(await sms().body('hi').send()).toMatchObject({ success: false, error: 'Recipient is required' })
    expect(await sms().to('+14155551234').send()).toMatchObject({ success: false, error: 'Message body is required' })

    const quietBlocked = await sms()
      .to('+14155551234')
      .body('Promo')
      .send({
        quietHours: { startHour: 21, endHour: 8, timezone: 'UTC' },
        now: new Date('2026-06-01T23:00:00Z'),
      })
    expect(quietBlocked).toMatchObject({ success: false, blocked: true, blockedReason: 'quiet-hours' })

    const optOutBlocked = await sms()
      .to('+14155551234')
      .body('Promo')
      .send({
        quietHours: false,
        isOptedOut: () => true,
      })
    expect(optOutBlocked).toMatchObject({ success: false, blocked: true, blockedReason: 'opted-out' })
  })

  test('WhatsApp webhook signature, challenge verification, Twilio signature, and WhatsAppCloudClient edge cases', async () => {
    const appSecret = 'meta-app-secret-32bytes-test!'
    const rawBody = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '123', emoji: '🚀' }] })
    const validHex = createHmac('sha256', appSecret).update(rawBody).digest('hex')

    // Valid (lowercase, uppercase prefix/hex, whitespace, Uint8Array body)
    expect(verifyWhatsAppWebhookSignature(rawBody, `sha256=${validHex}`, appSecret)).toBe(true)
    expect(verifyWhatsAppWebhookSignature(rawBody, `  SHA256=${validHex.toUpperCase()}  `, appSecret)).toBe(true)
    expect(verifyWhatsAppWebhookSignature(new TextEncoder().encode(rawBody), `sha256=${validHex}`, appSecret)).toBe(true)

    // Tampered body, single-char flipped sig, wrong length, non-hex, missing prefix, wrong secret, null/empty
    expect(verifyWhatsAppWebhookSignature(`${rawBody} `, `sha256=${validHex}`, appSecret)).toBe(false)
    const flipped = `${validHex.slice(0, -1)}${validHex.endsWith('0') ? '1' : '0'}`
    expect(verifyWhatsAppWebhookSignature(rawBody, `sha256=${flipped}`, appSecret)).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, `sha256=${validHex.slice(0, 62)}`, appSecret)).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, `sha256=${'g'.repeat(64)}`, appSecret)).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, validHex, appSecret)).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, `sha256=${validHex}`, 'wrong-secret')).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, null, appSecret)).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, `sha256=${validHex}`, '')).toBe(false)

    // Challenge verification
    expect(verifyWhatsAppWebhookChallenge(
      'https://example.com/hook?hub.mode=subscribe&hub.verify_token=my-tok&hub.challenge=chal-99',
      'my-tok',
    )).toEqual({ verified: true, challenge: 'chal-99' })
    expect(verifyWhatsAppWebhookChallenge(
      'https://example.com/hook?hub.mode=unsubscribe&hub.verify_token=my-tok&hub.challenge=chal-99',
      'my-tok',
    )).toEqual({ verified: false })
    expect(verifyWhatsAppWebhookChallenge(
      'https://example.com/hook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=chal-99',
      'my-tok',
    )).toEqual({ verified: false })
    expect(verifyWhatsAppWebhookChallenge(
      'https://example.com/hook?hub.mode=subscribe&hub.verify_token=my-tok',
      'my-tok',
    )).toEqual({ verified: false })

    // Twilio webhook verification rejects tampered field or empty token
    const twilioUrl = 'https://example.com/sms/inbound'
    const twilioFields = { From: '+14155551234', Body: 'STOP' }
    const twilioPayload = `${twilioUrl}BodySTOPFrom+14155551234`
    const twilioSig = createHmac('sha1', 'auth-tok').update(twilioPayload).digest('base64')
    expect(verifyTwilioWebhook(twilioUrl, twilioFields, twilioSig, 'auth-tok')).toBe(true)
    expect(verifyTwilioWebhook(twilioUrl, { ...twilioFields, Body: 'START' }, twilioSig, 'auth-tok')).toBe(false)
    expect(verifyTwilioWebhook('', twilioFields, twilioSig, 'auth-tok')).toBe(false)

    // WhatsAppCloudClient validation & transport outcomes (mocked fetch, zero network)
    expect(() => new WhatsAppCloudClient({ apiVersion: '21.0', phoneNumberId: '123', accessToken: 't' })).toThrow()
    expect(() => new WhatsAppCloudClient({ apiVersion: 'v21.0', phoneNumberId: 'abc', accessToken: 't' })).toThrow()

    const payload = buildWhatsAppTemplatePayload('+14155551234', { name: 'otp', languageCode: 'en_US', bodyParams: ['123456'] }, { callbackData: 'cb-1' })
    expect(payload).toMatchObject({ to: '14155551234', biz_opaque_callback_data: 'cb-1' })

    let mockResponse: (() => Promise<Response>) = async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 })
    const client = new WhatsAppCloudClient(
      { apiVersion: 'v21.0', phoneNumberId: '123456789', accessToken: 'tok' },
      { fetch: (async () => mockResponse()) as unknown as typeof fetch },
    )

    expect(await client.sendText('invalid', 'hello')).toMatchObject({ outcome: 'rejected' })
    expect(await client.sendText('+14155551234', '')).toMatchObject({ outcome: 'rejected' })
    expect(await client.sendText('+14155551234', 'a'.repeat(4097))).toMatchObject({ outcome: 'rejected' })
    expect(await client.sendText('+14155551234', 'ok', { callbackData: 'x'.repeat(513) })).toMatchObject({ outcome: 'rejected' })
    expect(await client.sendText('+14155551234', 'hello')).toEqual({ outcome: 'accepted', messageId: 'wamid.1', httpStatus: 200 })

    mockResponse = async () => new Response('Server Error', { status: 502 })
    expect(await client.sendText('+14155551234', 'hello')).toMatchObject({ outcome: 'unknown', httpStatus: 502 })

    mockResponse = async () => new Response('Bad Request', { status: 400 })
    expect(await client.sendText('+14155551234', 'hello')).toMatchObject({ outcome: 'rejected', httpStatus: 400 })
  })
})
