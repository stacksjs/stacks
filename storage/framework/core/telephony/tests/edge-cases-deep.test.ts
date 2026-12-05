import { describe, expect, it } from 'bun:test'
import { createHmac } from 'node:crypto'
import {
  gatherStep,
  gatherTwiml,
  MemoryOperationJournal,
  parseVoiceWebhook,
  playStep,
  playTwiml,
  recordStep,
  recordTwiml,
  TelephonyError,
  TwilioTelephony,
  verifyTwilioSignature,
  voiceResponse,
} from '../src/index'
import { FakeTelephony } from '../src/testing'

function signTwilio(url: string, fields: URLSearchParams, authToken: string): string {
  let payload = url
  for (const key of [...new Set(fields.keys())].sort()) {
    for (const value of [...new Set(fields.getAll(key))].sort()) payload += key + value
  }
  return createHmac('sha1', authToken).update(payload).digest('base64')
}

describe('telephony TwiML, webhook signature & journal deep edge cases', () => {
  it('escapes XML entities in voiceResponse and rejects control chars, query strings on wss, and limit overflows', () => {
    const xml = voiceResponse([
      { type: 'say', text: `Hi <&>"'\t\n\r` },
      { type: 'dial', number: '+15552345678' },
      { type: 'stream', url: 'wss://media.example.com/ws', parameters: { call: 'a&b' } },
      { type: 'reject', reason: 'busy' },
      { type: 'hangup' },
    ])
    expect(xml).toContain('<Say>Hi &lt;&amp;&gt;&quot;&apos;&#9;&#10;&#13;</Say>')
    expect(xml).toContain('<Dial><Number>+15552345678</Number></Dial>')
    expect(xml).toContain('<Parameter name="call" value="a&amp;b"/>')
    expect(xml).toContain('<Reject reason="busy"/>')
    expect(xml).toContain('<Hangup/>')

    // Invalid NANP exchange code (starts with 1) rejected
    expect(() => voiceResponse([{ type: 'dial', number: '+15551234567' }])).toThrow(TelephonyError)
    // Invalid XML control character (NUL)
    expect(() => voiceResponse([{ type: 'say', text: 'bad\u0000char' }])).toThrow(TelephonyError)
    // Too many instructions (>50)
    expect(() => voiceResponse(Array.from({ length: 51 }, () => ({ type: 'hangup' as const })))).toThrow(/too many instructions/)
    // Non-wss stream URL or query parameters on wss URL
    expect(() => voiceResponse([{ type: 'stream', url: 'ws://insecure.example.com/ws' }])).toThrow(TelephonyError)
    expect(() => voiceResponse([{ type: 'stream', url: 'wss://media.example.com/ws?token=secret' }])).toThrow(/query parameters/)
    // Stream parameter combined length >= 500
    expect(() => voiceResponse([{ type: 'stream', url: 'wss://media.example.com/ws', parameters: { a: 'x'.repeat(499) } }])).toThrow(/500 characters/)
    // Overall TwiML length > 4000
    expect(() => voiceResponse([{ type: 'say', text: 'a'.repeat(3960) }])).toThrow(/4000 character/)
  })

  it('verifies Twilio HMAC-SHA1 signatures strictly and rejects HTTP URLs, duplicate fields, and wrong AccountSid', () => {
    const url = 'https://app.example.com/webhooks/voice?tenant=1'
    const token = 'test-auth-token-123'
    const accountSid = 'AC' + 'a'.repeat(32)
    const callSid = 'CA' + 'b'.repeat(32)

    const fields = new URLSearchParams([
      ['AccountSid', accountSid],
      ['CallSid', callSid],
      ['From', '+15551112222'],
      ['To', '+15553334444'],
      ['CallStatus', 'ringing'],
      ['SequenceNumber', '3'],
    ])
    const sig = signTwilio(url, fields, token)

    expect(verifyTwilioSignature({ url, fields, signature: sig, authToken: token })).toBe(true)
    // Plain HTTP URL must fail
    expect(verifyTwilioSignature({ url: url.replace('https://', 'http://'), fields, signature: sig, authToken: token })).toBe(false)
    // Empty token or malformed base64 signature must fail
    expect(verifyTwilioSignature({ url, fields, signature: sig, authToken: '' })).toBe(false)
    expect(verifyTwilioSignature({ url, fields, signature: 'not-valid-sig', authToken: token })).toBe(false)

    const parsed = parseVoiceWebhook({ url, fields, signature: sig, authToken: token, accountSid })
    expect(parsed.accountSid).toBe(accountSid)
    expect(parsed.callSid).toBe(callSid)
    expect(parsed.sequenceNumber).toBe(3)

    // Mismatched AccountSid fails authentication
    expect(() => parseVoiceWebhook({ url, fields, signature: sig, authToken: token, accountSid: 'AC' + 'f'.repeat(32) })).toThrow(TelephonyError)

    // Duplicate CallStatus field rejected
    const dupFields = new URLSearchParams(fields)
    dupFields.append('CallStatus', 'completed')
    const dupSig = signTwilio(url, dupFields, token)
    expect(() => parseVoiceWebhook({ url, fields: dupFields, signature: dupSig, authToken: token, accountSid })).toThrow(/invalid/)

    // Non-numeric SequenceNumber rejected
    const badSeq = new URLSearchParams(fields)
    badSeq.set('SequenceNumber', '-1')
    const badSeqSig = signTwilio(url, badSeq, token)
    expect(() => parseVoiceWebhook({ url, fields: badSeq, signature: badSeqSig, authToken: token, accountSid })).toThrow(/sequence is invalid/)
  })

  it('tracks idempotent operation journal claims, enforces capacity, and rejects non-pending settle', async () => {
    expect(() => new MemoryOperationJournal(0)).toThrow(TelephonyError)
    const journal = new MemoryOperationJournal(1)
    const first = await journal.claim('op-1', 'fp-abc')
    expect(first.acquired).toBe(true)
    expect(first.record).toEqual({ fingerprint: 'fp-abc', state: 'pending' })

    // Re-claiming same key returns existing record instead of overwriting
    const second = await journal.claim('op-1', 'fp-different')
    expect(second.acquired).toBe(false)
    expect(second.record.fingerprint).toBe('fp-abc')

    // Capacity exceeded on new key
    await expect(journal.claim('op-2', 'fp-2')).rejects.toThrow(/capacity reached/)

    await journal.settle('op-1', { state: 'succeeded', value: { sid: 'CA123' } })
    const done = await journal.claim('op-1', 'fp-abc')
    expect(done.acquired).toBe(false)
    expect(done.record).toEqual({ fingerprint: 'fp-abc', state: 'succeeded', value: { sid: 'CA123' } })

    // Cannot settle an already settled or nonexistent key
    await expect(journal.settle('op-1', { state: 'uncertain' })).rejects.toThrow(/pending/)
    await expect(journal.settle('missing', { state: 'uncertain' })).rejects.toThrow(/pending/)
  })

  it('allows wss:// (and opt-in ws://) in verifyTwilioSignature for Media Streams', () => {
    const token = 'stream-auth-token'
    const emptyFields = new URLSearchParams()

    const wssUrl = 'wss://media.example.com/streams/call-1'
    const wssSig = signTwilio(wssUrl, emptyFields, token)
    expect(verifyTwilioSignature({ url: wssUrl, fields: emptyFields, signature: wssSig, authToken: token })).toBe(true)

    const wsUrl = 'ws://media.example.com/streams/call-1'
    const wsSig = signTwilio(wsUrl, emptyFields, token)
    expect(verifyTwilioSignature({ url: wsUrl, fields: emptyFields, signature: wsSig, authToken: token })).toBe(false)
    expect(verifyTwilioSignature({ url: wsUrl, fields: emptyFields, signature: wsSig, authToken: token, allowInsecureWs: true })).toBe(true)
  })

  it('preserves negative price, tolerates empty duration/parent_call_sid, and preserves provider code & Retry-After', async () => {
    const accountSid = `AC${'a'.repeat(32)}`
    const callSid = `CA${'b'.repeat(32)}`

    const provider = new TwilioTelephony({
      accountSid,
      authToken: 'test-only',
      journal: new MemoryOperationJournal(),
      fetch: async (url) => {
        if (url.includes(callSid)) {
          return Response.json({
            sid: callSid,
            from: '+442079460958',
            to: '+81312345678',
            status: 'completed',
            direction: 'outbound-api',
            parent_call_sid: '',
            duration: '',
            price: '-0.025000',
            price_unit: 'usd',
          })
        }
        return new Response(JSON.stringify({ code: 20429, message: 'sensitive internal details' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '12' },
        })
      },
    })

    const call = await provider.getCall(callSid)
    expect(call.priceMicros).toBe(-25000)
    expect(call.durationSeconds).toBeNull()
    expect(call.parentSid).toBeNull()

    const err = await provider.getCall(`CA${'c'.repeat(32)}`).catch(e => e)
    expect(err).toBeInstanceOf(TelephonyError)
    expect(err.code).toBe('rate_limited')
    expect(err.details.status).toBe(429)
    expect(err.details.providerCode).toBe(20429)
    expect(err.details.retryAfter).toBe('12')
    expect(err.details.retryAfterSeconds).toBe(12)
    expect(String(err)).not.toContain('sensitive')
  })

  it('blocks SSRF callback URLs (private/loopback/metadata IPs) and accepts international E.164 phone numbers', async () => {
    const accountSid = `AC${'a'.repeat(32)}`
    const provider = new TwilioTelephony({
      accountSid,
      authToken: 'test-only',
      journal: new MemoryOperationJournal(),
      fetch: async () => Response.json({ sid: `CA${'d'.repeat(32)}`, from: '+442079460958', to: '+4930123456', status: 'queued', direction: 'outbound-api' }, { status: 201 }),
    })

    // International E.164 numbers work (UK -> Germany)
    const intl = await provider.createCall(
      { from: '+442079460958', to: '+4930123456', url: 'https://voice.example.com/twiml' },
      { operationKey: 'intl-call' },
    )
    expect(intl.from).toBe('+442079460958')
    expect(intl.to).toBe('+4930123456')

    // Private/loopback/metadata callback URLs are blocked
    for (const badUrl of [
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/internal',
      'https://192.168.1.50/hook',
      'https://172.16.0.10/hook',
      'https://100.64.0.1/cgnat',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://localhost/hook',
    ]) {
      await expect(provider.createCall(
        { from: '+442079460958', to: '+4930123456', url: badUrl },
        { operationKey: `ssrf-${badUrl.length}` },
      )).rejects.toMatchObject({ code: 'validation' })
    }
  })

  it('evicts oldest settled entries in MemoryOperationJournal when hitting capacity without deadlocking', async () => {
    const journal = new MemoryOperationJournal(2)
    await journal.claim('op-1', 'fp-1')
    await journal.settle('op-1', { state: 'succeeded', value: 1 })
    await journal.claim('op-2', 'fp-2')
    await journal.settle('op-2', { state: 'rejected', code: 'rejected', status: 400 })

    // Third entry evicts op-1 (oldest settled) cleanly
    const third = await journal.claim('op-3', 'fp-3')
    expect(third.acquired).toBe(true)

    // op-2 is still retained; op-1 was evicted
    const replay2 = await journal.claim('op-2', 'fp-2')
    expect(replay2.acquired).toBe(false)
    const reacquire1 = await journal.claim('op-1', 'fp-1-new')
    expect(reacquire1.acquired).toBe(true)
  })

  it('preserves parent_call_sid on child/dialed calls in FakeTelephony', async () => {
    const fake = new FakeTelephony()
    const num = await fake.provisionNumber({ phoneNumber: '+14155550100', voiceUrl: 'https://voice.example.com/in' }, { operationKey: 'prov-1' })
    const inbound = fake.receiveCall({ from: '+16135550100', to: num.phoneNumber })

    // Dialing via TwiML spawns a child call with parent_call_sid preserved
    await fake.redirectCall(inbound.sid, { twiml: voiceResponse([{ type: 'dial', number: '+442079460958' }]) }, { operationKey: 'dial-1' })
    const children = await fake.listCalls({ parentSid: inbound.sid })
    expect(children).toHaveLength(1)
    expect(children[0]?.parentSid).toBe(inbound.sid)
    expect(children[0]?.to).toBe('+442079460958')
    expect(children[0]?.direction).toBe('outbound-dial')
    expect((await fake.getCall(children[0]!.sid)).parentSid).toBe(inbound.sid)

    // Explicit helper also preserves parent_call_sid
    const directChild = fake.createChildCall(inbound.sid, '+16135550199')
    expect((await fake.getCall(directChild.sid)).parentSid).toBe(inbound.sid)
  })

  it('renders <Gather>, <Record>, and <Play> TwiML builders with proper XML escaping and validation', () => {
    expect(playTwiml({ url: 'https://cdn.example.com/tone.mp3?a=1&b=2', loop: 2, digits: '12#w' }))
      .toBe('<Play loop="2" digits="12#w">https://cdn.example.com/tone.mp3?a=1&amp;b=2</Play>')

    expect(gatherTwiml({
      input: ['dtmf', 'speech'],
      action: 'https://voice.example.com/gather?step=1&mode="menu"',
      method: 'POST',
      numDigits: 4,
      timeout: 5,
      finishOnKey: '#',
      hints: 'sales & support, "billing"',
      say: 'Press 1 for <Sales> & Support',
    })).toBe('<Gather input="dtmf speech" action="https://voice.example.com/gather?step=1&amp;mode=&quot;menu&quot;" method="POST" numDigits="4" timeout="5" finishOnKey="#" hints="sales &amp; support, &quot;billing&quot;"><Say>Press 1 for &lt;Sales&gt; &amp; Support</Say></Gather>')

    expect(recordTwiml({
      action: 'https://voice.example.com/recorded?id=1&v=2',
      method: 'POST',
      maxLength: 120,
      playBeep: true,
      trim: 'trim-silence',
      transcribe: true,
      transcribeCallback: 'https://voice.example.com/transcribe',
    })).toBe('<Record action="https://voice.example.com/recorded?id=1&amp;v=2" method="POST" maxLength="120" playBeep="true" trim="trim-silence" transcribe="true" transcribeCallback="https://voice.example.com/transcribe"/>')

    const full = voiceResponse([
      gatherStep({ input: 'dtmf', numDigits: 1, steps: [{ type: 'say', text: 'Menu' }, playStep({ url: 'https://cdn.example.com/beep.mp3' })] }),
      recordStep({ maxLength: 60, playBeep: false }),
      playStep({ url: 'https://cdn.example.com/bye.mp3' }),
    ])
    expect(full).toContain('<Gather input="dtmf" numDigits="1"><Say>Menu</Say><Play>https://cdn.example.com/beep.mp3</Play></Gather>')
    expect(full).toContain('<Record maxLength="60" playBeep="false"/>')
    expect(full).toContain('<Play>https://cdn.example.com/bye.mp3</Play>')

    // SSRF guard applies to Play/Gather/Record URLs too
    expect(() => playTwiml({ url: 'https://127.0.0.1/secret.mp3' })).toThrow(TelephonyError)
    expect(() => gatherTwiml({ action: 'https://169.254.169.254/meta' })).toThrow(TelephonyError)
    expect(() => recordTwiml({ action: 'http://insecure.example.com/rec' })).toThrow(TelephonyError)
  })
})
