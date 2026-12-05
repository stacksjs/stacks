import { describe, expect, it } from 'bun:test'
import {
  AudioQueue,
  clearMediaMessage,
  gatherTwiml,
  markMediaMessage,
  mediaMessage,
  MediaStreamSession,
  parseMediaEvent,
  playTwiml,
  recordTwiml,
  TelephonyError,
  voiceResponse,
} from '../src/index'
import { FakeTelephony } from '../src/testing'
import { phone, secureUrl } from '../src/validation'

const AC_SID = `AC${'1'.repeat(32)}`
const CA_SID = `CA${'2'.repeat(32)}`
const MZ_SID = `MZ${'3'.repeat(32)}`

describe('telephony TwiML, XML injection, and URL/phone validation hardening', () => {
  it('neutralizes CDATA breakouts (]]>), XML attribute breakouts, and rejects lone surrogates/FFFE/FFFF', () => {
    const out = voiceResponse([
      { type: 'say', text: ']]><Hangup/><Say>injected & "quoted" \'single\'' },
    ])
    expect(out).toContain(']]&gt;&lt;Hangup/&gt;&lt;Say&gt;injected &amp; &quot;quoted&quot; &apos;single&apos;')
    expect(out).not.toContain(']]>')

    // Rejects invalid XML code points: lone surrogate, U+FFFE, U+FFFF, vertical tab
    expect(() => voiceResponse([{ type: 'say', text: 'bad\uD800surrogate' }])).toThrow(TelephonyError)
    expect(() => voiceResponse([{ type: 'say', text: 'bad\uFFFEchar' }])).toThrow(TelephonyError)
    expect(() => voiceResponse([{ type: 'say', text: 'bad\uFFFFchar' }])).toThrow(TelephonyError)
    expect(() => voiceResponse([{ type: 'say', text: 'bad\u000Bchar' }])).toThrow(TelephonyError)
  })

  it('validates Play, Gather, Record, and Stream bounds and rejects control chars / bare ? / # in URLs', () => {
    expect(() => playTwiml({ url: 'https://cdn.example.com/a.mp3', loop: 101 })).toThrow(TelephonyError)
    expect(() => playTwiml({ url: 'https://cdn.example.com/a.mp3', loop: -1 })).toThrow(TelephonyError)
    expect(() => playTwiml({ url: 'https://cdn.example.com/a.mp3', digits: 'abc' })).toThrow(TelephonyError)

    expect(() => gatherTwiml({ input: 'voice' as 'dtmf' })).toThrow(TelephonyError)
    expect(() => gatherTwiml({ numDigits: 0 })).toThrow(TelephonyError)
    expect(() => gatherTwiml({ timeout: 301 })).toThrow(TelephonyError)
    expect(() => gatherTwiml({ finishOnKey: '12' })).toThrow(TelephonyError)
    expect(() => gatherTwiml({ speechTimeout: 0 })).toThrow(TelephonyError)
    expect(gatherTwiml({ speechTimeout: 'auto', finishOnKey: '' })).toBe('<Gather finishOnKey="" speechTimeout="auto"/>')

    expect(() => recordTwiml({ maxLength: 0 })).toThrow(TelephonyError)
    expect(() => recordTwiml({ maxLength: 14401 })).toThrow(TelephonyError)
    expect(() => recordTwiml({ finishOnKey: '1234567890123' })).toThrow(TelephonyError)
    expect(() => recordTwiml({ trim: 'bad' as 'trim-silence' })).toThrow(TelephonyError)

    // Bare trailing ? on wss stream URL rejected
    expect(() => voiceResponse([{ type: 'stream', url: 'wss://media.example.com/ws?' }])).toThrow(TelephonyError)

    // CRLF, tab, leading/trailing spaces, bare #, and metadata.goog rejected by secureUrl
    for (const bad of [
      'https://voice.example.com/hook\r\nX-Injected: 1',
      'https://voice.example.com/hook\t',
      ' https://voice.example.com/hook ',
      'https://voice.example.com/hook#',
      'https://metadata.goog/computeMetadata/v1/',
      'https://metadata.google.internal./computeMetadata/v1/',
      'https://[fe80::1]/hook',
      'https://[fc00::1]/hook',
      'https://[ff02::1]/hook',
    ]) {
      expect(() => secureUrl(bad)).toThrow(TelephonyError)
    }
  })

  it('enforces E.164 phone boundaries for NANP and international numbers', () => {
    expect(phone('+14155552671')).toBe('+14155552671')
    expect(phone('+442079460958')).toBe('+442079460958')
    expect(phone('+2012345')).toBe('+2012345') // 7 digits after +

    for (const invalidPhone of [
      '',
      '14155552671',
      '+0123456789',
      '+11155552671', // NANP area code cannot start with 1
      '+14150552671', // NANP exchange cannot start with 0
      '+1415555267', // too short for NANP
      '+141555526719', // too long for NANP
      '+441234', // too short international (<7 digits)
      '+4412345678901234', // >15 digits E.164 max
      '+44 20 7946 0958',
    ]) {
      expect(() => phone(invalidPhone)).toThrow(TelephonyError)
    }
  })
})

describe('telephony MediaStreamSession, AudioQueue, and call state transitions hardening', () => {
  it('enforces MediaStreamSession lifecycle, track authorization, audio byte caps, and canonical base64', () => {
    const session = new MediaStreamSession({ accountSid: AC_SID, callSid: CA_SID, maxTotalAudioBytes: 8 })

    // Cannot start before connected
    const startMsg = JSON.stringify({
      event: 'start',
      sequenceNumber: '1',
      streamSid: MZ_SID,
      start: {
        streamSid: MZ_SID,
        accountSid: AC_SID,
        callSid: CA_SID,
        tracks: ['inbound'],
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
        customParameters: { role: 'agent' },
      },
    })
    expect(() => session.accept(startMsg)).toThrow(TelephonyError)

    // Connect then duplicate connect fails
    const connectedMsg = JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' })
    expect(session.accept(connectedMsg).event).toBe('connected')
    expect(() => session.accept(connectedMsg)).toThrow(TelephonyError)

    // Start succeeds at seq 1
    expect(session.accept(startMsg).event).toBe('start')

    // Unauthorized outbound track rejected
    const payload4 = Buffer.from([1, 2, 3, 4]).toString('base64')
    expect(() => session.accept(JSON.stringify({
      event: 'media',
      sequenceNumber: '2',
      streamSid: MZ_SID,
      media: { track: 'outbound', chunk: '1', timestamp: '20', payload: payload4 },
    }))).toThrow(TelephonyError)

    // Valid inbound media + DTMF + Mark
    const m1 = session.accept(JSON.stringify({
      event: 'media',
      sequenceNumber: '2',
      streamSid: MZ_SID,
      media: { track: 'inbound', chunk: '1', timestamp: '20', payload: payload4 },
    }))
    expect(m1.event).toBe('media')

    const dtmf = session.accept(JSON.stringify({
      event: 'dtmf',
      sequenceNumber: '3',
      streamSid: MZ_SID,
      dtmf: { track: 'inbound_track', digit: '#' },
    }))
    expect(dtmf).toMatchObject({ event: 'dtmf', digit: '#' })

    // Audio exceeding maxTotalAudioBytes (4 already + 5 > 8) rejected
    const payload5 = Buffer.from([1, 2, 3, 4, 5]).toString('base64')
    expect(() => session.accept(JSON.stringify({
      event: 'media',
      sequenceNumber: '4',
      streamSid: MZ_SID,
      media: { track: 'inbound', chunk: '2', timestamp: '40', payload: payload5 },
    }))).toThrow(TelephonyError)

    // Stop transitions session to stopped; further events rejected
    expect(session.accept(JSON.stringify({
      event: 'stop',
      sequenceNumber: '4',
      streamSid: MZ_SID,
      stop: { accountSid: AC_SID, callSid: CA_SID },
    })).event).toBe('stop')

    expect(() => session.accept(JSON.stringify({
      event: 'mark',
      sequenceNumber: '5',
      streamSid: MZ_SID,
      mark: { name: 'after-stop' },
    }))).toThrow(TelephonyError)

    // Non-canonical base64 (non-zero padding bits) rejected by parseMediaEvent
    expect(() => parseMediaEvent(JSON.stringify({
      event: 'media',
      sequenceNumber: '1',
      streamSid: MZ_SID,
      media: { track: 'inbound', chunk: '1', timestamp: '0', payload: 'AB==' },
    }))).toThrow(TelephonyError)

    // Outbound helper builders validate inputs
    expect(JSON.parse(mediaMessage(MZ_SID, new Uint8Array([0xFF, 0x00])))).toMatchObject({ event: 'media', streamSid: MZ_SID })
    expect(JSON.parse(clearMediaMessage(MZ_SID))).toEqual({ event: 'clear', streamSid: MZ_SID })
    expect(JSON.parse(markMediaMessage(MZ_SID, 'done'))).toEqual({ event: 'mark', streamSid: MZ_SID, mark: { name: 'done' } })
    expect(() => markMediaMessage(MZ_SID, '')).toThrow(TelephonyError)
  })

  it('enforces AudioQueue byte/frame limits and isolates pushed buffer mutations', () => {
    const queue = new AudioQueue({ maxBytes: 6, maxFrames: 2 })
    const buf = new Uint8Array([10, 20, 30])
    queue.push(buf)
    buf[0] = 99 // mutate caller buffer after push

    expect(queue.length).toBe(1)
    expect(queue.byteLength).toBe(3)

    // Exceeding byte cap throws capacity error without dropping existing frames
    expect(() => queue.push(new Uint8Array([1, 2, 3, 4]))).toThrow(TelephonyError)
    expect(queue.length).toBe(1)

    queue.push(new Uint8Array([40, 50]))
    // Exceeding frame cap throws capacity error
    expect(() => queue.push(new Uint8Array([60]))).toThrow(TelephonyError)

    const first = queue.shift()
    expect(first).toEqual(new Uint8Array([10, 20, 30]))
    expect(queue.byteLength).toBe(2)

    queue.clear()
    expect(queue.length).toBe(0)
    expect(queue.byteLength).toBe(0)
  })

  it('rejects redirecting or ending terminal calls in FakeTelephony', async () => {
    const fake = new FakeTelephony()
    const num = await fake.provisionNumber({ phoneNumber: '+14155550100', voiceUrl: 'https://voice.example.com/in' }, { operationKey: 'p1' })
    const call = await fake.createCall({ from: num.phoneNumber, to: '+16135550100', url: 'https://voice.example.com/out' }, { operationKey: 'c1' })

    const redirected = await fake.redirectCall(call.sid, { twiml: voiceResponse([{ type: 'say', text: 'Hello' }]) }, { operationKey: 'r1' })
    expect(redirected.status).toBe('in-progress')

    await expect(fake.endCall(call.sid, 'busy' as 'completed', { operationKey: 'e0' })).rejects.toMatchObject({ code: 'validation' })
    const ended = await fake.endCall(call.sid, 'completed', { operationKey: 'e1' })
    expect(ended.status).toBe('completed')

    // Terminal call cannot be redirected or ended again
    await expect(fake.redirectCall(call.sid, { twiml: voiceResponse([{ type: 'hangup' }]) }, { operationKey: 'r2' }))
      .rejects.toMatchObject({ code: 'rejected' })
    await expect(fake.endCall(call.sid, 'canceled', { operationKey: 'e2' }))
      .rejects.toMatchObject({ code: 'rejected' })
  })
})
