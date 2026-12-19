import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-sms-enforce-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const {
  buildWhatsAppTemplatePayload,
  configure,
  handleVonageInbound,
  isPhoneOptedOut,
  normalizePhone,
  optOutPhone,
  parseVonageInbound,
  send,
  sendBulk,
  sms,
  verifyVonageJwtWebhook,
  verifyVonageSignature,
  verifyWhatsAppWebhookChallenge,
  verifyWhatsAppWebhookSignature,
  WhatsAppCloudClient,
} = await import('../src')

async function forceConfig(): Promise<void> {
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'test' },
      database: {
        default: 'sqlite',
        connections: { sqlite: { database: DB_PATH, prefix: '' } },
      },
    })
  }
  finally {
    release()
  }
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  await forceConfig()
  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS sms_opt_outs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone VARCHAR(20) NOT NULL UNIQUE,
      reason VARCHAR(64) DEFAULT 'stop-keyword',
      opted_out_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
})

beforeEach(async () => {
  await forceConfig()
  await db.unsafe('DELETE FROM sms_opt_outs').execute()
  configure({
    provider: 'twilio',
    from: '+12065550100',
    quietHours: undefined,
    drivers: {
      twilio: {
        accountSid: `AC${'a'.repeat(32)}`,
        authToken: 'test-token',
        from: '+12065550100',
      },
    },
  })
})

afterAll(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(`${DB_PATH}${suffix}`))
        unlinkSync(`${DB_PATH}${suffix}`)
    }
    catch {}
  }
})

describe('international E.164 normalizePhone', () => {
  test('handles US, 00-prefixed, bare international, channel-prefixed, and explicit country code numbers', () => {
    expect(normalizePhone('+44 7911 123456')).toBe('+447911123456')
    expect(normalizePhone('0044 7911 123456')).toBe('+447911123456')
    expect(normalizePhone('447700900000')).toBe('+447700900000')
    expect(normalizePhone('491701234567')).toBe('+491701234567')
    expect(normalizePhone('+81 90-1234-5678')).toBe('+819012345678')
    expect(normalizePhone('+55 (11) 98765-4321')).toBe('+5511987654321')
    expect(normalizePhone('whatsapp:+49 170 1234567')).toBe('+491701234567')
    expect(normalizePhone('07911 123456', '44')).toBe('+447911123456')
    expect(normalizePhone('(310) 555-0199')).toBe('+13105550199')
    expect(normalizePhone('12345')).toBe('12345')
  })
})

describe('SMS compliance enforcement in send() & sendBulk()', () => {
  test('takes a snapshot before a builder is reused for another recipient', async () => {
    const originalFetch = globalThis.fetch
    const sent: string[][] = []
    globalThis.fetch = (async (_input, init) => {
      const form = new URLSearchParams(String(init?.body))
      sent.push([form.get('To')!, form.get('Body')!])
      return Response.json({ sid: 'SMfixture', status: 'queued' })
    }) as typeof fetch

    try {
      const builder = sms().to('+13105550110').body('First')
      const first = builder.send()
      const second = builder.to('+13105550111').body('Second').send()
      await Promise.all([first, second])
      expect(sent.sort()).toEqual([['+13105550110', 'First'], ['+13105550111', 'Second']])
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })

  test('mutable input cannot redirect a checked SMS to a stopped number', async () => {
    const originalFetch = globalThis.fetch
    const sent: string[] = []
    globalThis.fetch = (async (_input, init) => {
      sent.push(new URLSearchParams(String(init?.body)).get('To')!)
      return Response.json({ sid: 'SMfixture', status: 'queued' })
    }) as typeof fetch

    try {
      for (const dispatch of [send, (item: Parameters<typeof send>[0], options: Parameters<typeof send>[1]) => sendBulk([item], options)]) {
        const item = { to: ['+13105550110'], body: 'Hello' }
        await dispatch(item, { isOptedOut: (phone) => {
          item.to[0] = '+13105550111'
          return phone === '+13105550111'
        } })
      }
      expect(sent).toEqual(['+13105550110', '+13105550110'])
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })

  test('invalid bulk concurrency cannot silently drop pending sends', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => Response.json({ sid: 'SMfixture', status: 'queued' })) as typeof fetch
    try {
      configure({ bulk: { concurrency: Number.NaN } })
      const results = await sendBulk([{ to: '+13105550199', body: 'Hello' }])
      expect(results[0]).toMatchObject({ success: true, to: '+13105550199' })
    }
    finally {
      configure({ bulk: undefined })
      globalThis.fetch = originalFetch
    }
  })

  test('blocks opted-out recipients before contacting the provider, unless bypassCompliance is true', async () => {
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls++
      return Response.json({ sid: `SM${'1'.repeat(32)}`, status: 'queued', to: '+13105550199' }, { status: 201 })
    }) as typeof fetch

    try {
      await optOutPhone('+13105550199')

      const blocked = await send({ to: '(310) 555-0199', body: 'Promo message' })
      expect(blocked).toMatchObject({
        success: false,
        status: 'blocked',
        blocked: true,
        blockedReason: 'opted-out',
      })
      expect(fetchCalls).toBe(0)

      // Critical OTP can explicitly opt out of compliance suppression
      const otp = await send({ to: '+13105550199', body: 'Your code is 123456' }, { bypassCompliance: true })
      expect(otp.success).toBe(true)
      expect(fetchCalls).toBe(1)

      // SmsBuilder also enforces opt-out and supports bypassCompliance()
      const builderBlocked = await sms().to('+13105550199').body('Newsletter').send()
      expect(builderBlocked.blockedReason).toBe('opted-out')
      expect(fetchCalls).toBe(1)

      const builderBypass = await sms().to('+13105550199').body('2FA code').bypassCompliance().send()
      expect(builderBypass.success).toBe(true)
      expect(fetchCalls).toBe(2)
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })

  test('enforces quiet hours and preserves result ordering in sendBulk()', async () => {
    const originalFetch = globalThis.fetch
    const sentTo: string[] = []
    globalThis.fetch = (async (_url, init) => {
      const form = new URLSearchParams(String(init?.body ?? ''))
      const to = form.get('To') ?? ''
      sentTo.push(to)
      return Response.json({ sid: `SM${'2'.repeat(32)}`, status: 'queued', to }, { status: 201 })
    }) as typeof fetch

    try {
      await optOutPhone('+13105550111')

      // Quiet hours 21:00 - 08:00 UTC; 23:00 UTC is inside quiet hours
      const lateNight = new Date('2026-06-01T23:00:00Z')
      const suppressed = await send(
        { to: '+13105550222', body: 'Nightly digest' },
        { quietHours: { startHour: 21, endHour: 8, timezone: 'UTC' }, now: lateNight },
      )
      expect(suppressed).toMatchObject({
        success: false,
        status: 'blocked',
        blocked: true,
        blockedReason: 'quiet-hours',
      })
      expect(sentTo).toEqual([])

      // Daytime sendBulk: index 0 allowed, index 1 opted-out, index 2 opted-out with bypassCompliance
      const daytime = new Date('2026-06-01T14:00:00Z')
      const bulk = await sendBulk([
        { to: '+13105550222', body: 'Hello 1' },
        { to: '+13105550111', body: 'Hello 2' },
        { to: '+13105550111', body: 'OTP 999', bypassCompliance: true },
      ], { quietHours: { startHour: 21, endHour: 8, timezone: 'UTC' }, now: daytime })

      expect(bulk).toHaveLength(3)
      expect(bulk[0]?.success).toBe(true)
      expect(bulk[1]).toMatchObject({ success: false, blocked: true, blockedReason: 'opted-out' })
      expect(bulk[2]?.success).toBe(true)
      expect(sentTo).toEqual(['+13105550222', '+13105550111'])
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('Vonage inbound webhook parser & signature verifier', () => {
  const secret = 'vonage-signing-secret'

  function signVonageParams(params: Record<string, string>): string {
    const payload = Object.keys(params)
      .sort()
      .map(key => `&${key}=${params[key]!.replace(/[&=]/g, '_')}`)
      .join('')
    return createHmac('sha256', secret).update(payload).digest('hex')
  }

  test('parseVonageInbound normalizes international msisdn and classifies STOP/START keywords', () => {
    const msg = parseVonageInbound({
      'msisdn': '447700900000',
      'to': '12065550100',
      'text': 'STOP',
      'messageId': '0C000000059B953A',
      'message-timestamp': '2026-06-01 12:00:00',
    })
    expect(msg).toMatchObject({
      from: '+447700900000',
      to: '+12065550100',
      body: 'STOP',
      messageId: '0C000000059B953A',
      kind: 'stop',
      locale: 'en',
      timestamp: '2026-06-01 12:00:00',
    })
  })

  test('verifyVonageSignature validates HMAC-SHA256 parameter signatures and rejects tampering', () => {
    const base = {
      msisdn: '447700900000',
      to: '12065550100',
      text: 'a=1&b=2',
      timestamp: '1700000000',
      nonce: 'abc-123',
    }
    const sig = signVonageParams(base)
    expect(verifyVonageSignature({ ...base, sig }, secret)).toBe(true)
    expect(verifyVonageSignature({ ...base, text: 'tampered', sig }, secret)).toBe(false)
    expect(verifyVonageSignature({ ...base, sig: 'deadbeef' }, secret)).toBe(false)
  })

  test('verifyVonageJwtWebhook verifies HS256 JWT + payload_hash', () => {
    const rawBody = JSON.stringify({ msisdn: '447700900000', to: '12065550100', text: 'STOP' })
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({
      payload_hash: createHash('sha256').update(rawBody).digest('hex'),
      exp: Math.floor(Date.now() / 1000) + 300,
    })).toString('base64url')
    const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
    const auth = `Bearer ${header}.${payload}.${sig}`

    expect(verifyVonageJwtWebhook(rawBody, auth, secret)).toBe(true)
    expect(verifyVonageJwtWebhook(`${rawBody} `, auth, secret)).toBe(false)
    expect(verifyVonageJwtWebhook(rawBody, auth, 'wrong-secret')).toBe(false)
  })

  test('handleVonageInbound records STOP opt-out and invokes callbacks', async () => {
    const fields = {
      msisdn: '447700900000',
      to: '12065550100',
      text: 'STOP',
      messageId: 'von-1',
      timestamp: '1700000000',
    }
    const sig = signVonageParams(fields)
    const changes: unknown[] = []
    const req = new Request('https://app.test/webhooks/vonage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fields, sig }).toString(),
    })

    const res = await handleVonageInbound(req, {
      signatureSecret: secret,
      onConsentChange: c => changes.push(c),
    })
    expect(res.status).toBe(200)
    expect(await isPhoneOptedOut('+447700900000')).toBe(true)
    expect(changes).toEqual([{ phone: '+447700900000', kind: 'stop', locale: 'en' }])

    const badReq = new Request('https://app.test/webhooks/vonage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fields, sig: 'invalid' }).toString(),
    })
    expect((await handleVonageInbound(badReq, { signatureSecret: secret })).status).toBe(403)
  })
})

describe('WhatsApp Cloud webhook verifier & template helper', () => {
  test('verifyWhatsAppWebhookSignature verifies X-Hub-Signature-256 headers', () => {
    const appSecret = 'meta-app-secret'
    const rawBody = JSON.stringify({ object: 'whatsapp_business_account', entry: [] })
    const sig = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`

    expect(verifyWhatsAppWebhookSignature(rawBody, sig, appSecret)).toBe(true)
    expect(verifyWhatsAppWebhookSignature(rawBody, sig.toUpperCase(), appSecret)).toBe(true)
    expect(verifyWhatsAppWebhookSignature(`${rawBody}!`, sig, appSecret)).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, 'sha1=deadbeef', appSecret)).toBe(false)
    expect(verifyWhatsAppWebhookSignature(rawBody, null, appSecret)).toBe(false)
  })

  test('verifyWhatsAppWebhookChallenge validates subscribe handshake', () => {
    const ok = verifyWhatsAppWebhookChallenge(
      'https://app.test/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=my-token&hub.challenge=123456',
      'my-token',
    )
    expect(ok).toEqual({ verified: true, challenge: '123456' })
    expect(verifyWhatsAppWebhookChallenge(
      'https://app.test/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123456',
      'my-token',
    )).toEqual({ verified: false })
  })

  test('buildWhatsAppTemplatePayload and WhatsAppCloudClient.sendTemplate send structured template messages', async () => {
    const payload = buildWhatsAppTemplatePayload('+14155550199', {
      name: 'order_confirmation',
      languageCode: 'en_US',
      bodyParams: ['Chris', '#1042'],
    }, { callbackData: 'ord-1042' })

    expect(payload).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '14155550199',
      type: 'template',
      template: {
        name: 'order_confirmation',
        language: { code: 'en_US' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Chris' },
              { type: 'text', text: '#1042' },
            ],
          },
        ],
      },
      biz_opaque_callback_data: 'ord-1042',
    })

    const client = new WhatsAppCloudClient(
      { phoneNumberId: '999', accessToken: 'wa-token', apiVersion: 'v21.0' },
      {
        fetch: (async (_url, init) => {
          expect(JSON.parse(String(init?.body))).toEqual(payload)
          return Response.json({ messages: [{ id: 'wamid.tpl.1' }] })
        }) as typeof fetch,
      },
    )

    const result = await client.sendTemplate('+14155550199', {
      name: 'order_confirmation',
      languageCode: 'en_US',
      bodyParams: ['Chris', '#1042'],
    }, { callbackData: 'ord-1042' })

    expect(result).toMatchObject({ outcome: 'accepted', messageId: 'wamid.tpl.1' })
  })
})
