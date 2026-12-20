import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { extractPlainText } from '../../ai/src/documents'
import { compileSqlPlaceholders, normalizeDatabaseError } from '../../database/src/errors'
import { parseMailbox } from '../../email/src/inbound-parser'
import { createCachedSnsCertFetcher } from '../../email/src/webhook-signatures'
import { createHqLocalDiscoveryAgent } from '../../hq/src/local-discovery'
import { createHoneypot } from '../../security/src/honeypot'
import { openSealedWithContext, sealWithContext } from '../../security/src/sealed'
import { timingSafeStringEqual, verifyDiscord, verifyMeta, verifyTwilio } from '../../security/src/webhook'
import { canonicalJson, canonicalOrigin, sanitizeFilename } from '../../support/src/server'
import { createVoiceAccessToken } from '../../telephony/src/access-token'
import { dialClientStep, pauseStep, voiceResponse } from '../../telephony/src/twiml'

describe('Stacks Batch 1 & 2 upstream primitives', () => {
  test('compileSqlPlaceholders ignores string literals, comments, and JSONB operators', () => {
    const sql = `SELECT * FROM t WHERE a = '?' AND b = ? -- ? comment\n AND c = ? /* ? */ AND d ?| ? AND e ?? ?`
    const out = compileSqlPlaceholders(sql, 'postgres')
    expect(out).toBe(`SELECT * FROM t WHERE a = '?' AND b = $1 -- ? comment\n AND c = $2 /* ? */ AND d ?| $3 AND e ? $4`)
    expect(compileSqlPlaceholders(sql, 'sqlite')).toBe(sql)
  })

  test('normalizeDatabaseError classifies SQLite and Postgres codes', () => {
    expect(normalizeDatabaseError({ code: '23505', message: 'dup' }).code).toBe('UNIQUE_VIOLATION')
    expect(normalizeDatabaseError({ code: 'SQLITE_BUSY', message: 'locked' }).retryable).toBe(true)
    expect(normalizeDatabaseError({ code: '40001', message: 'serialization' }).retryable).toBe(true)
    expect(normalizeDatabaseError({ code: '23503', message: 'fk' }).code).toBe('FOREIGN_KEY_VIOLATION')
  })

  test('sealWithContext binds AAD and supports key rotation', () => {
    const key1 = `base64:${Buffer.alloc(32, 1).toString('base64')}`
    const key2 = `base64:${Buffer.alloc(32, 2).toString('base64')}`
    const sealed = sealWithContext('secret-token', 'workspace:1:channel:9', key1)
    expect(openSealedWithContext(sealed, 'workspace:1:channel:9', key1)).toBe('secret-token')
    expect(() => openSealedWithContext(sealed, 'workspace:2:channel:9', key1)).toThrow()
    expect(openSealedWithContext(sealed, 'workspace:1:channel:9', { key: key2, previousKeys: [key1] })).toBe('secret-token')
  })

  test('verifyMeta, verifyTwilio, verifyDiscord, timingSafeStringEqual, and createHoneypot', async () => {
    expect(timingSafeStringEqual('abc', 'abc')).toBe(true)
    expect(timingSafeStringEqual('abc', 'abcd')).toBe(false)

    const { createHmac } = await import('node:crypto')
    const metaSig = `sha256=${createHmac('sha256', 'meta-secret').update('{"ok":1}').digest('hex')}`
    expect(verifyMeta('meta-secret', metaSig, '{"ok":1}')).toBe(true)

    const twilioSig = createHmac('sha1', 'twilio-auth').update('https://hq.support/hookFrom+15551234567To+15559999999').digest('base64')
    expect(verifyTwilio('twilio-auth', twilioSig, 'https://hq.support/hook', { To: '+15559999999', From: '+15551234567' })).toBe(true)

    const kp = generateKeyPairSync('ed25519')
    const pubDer = kp.publicKey.export({ type: 'spki', format: 'der' })
    const pubHex = pubDer.subarray(pubDer.length - 32).toString('hex')
    const ts = String(Math.floor(Date.now() / 1000))
    const body = '{"type":1}'
    const sigHex = sign(null, Buffer.from(`${ts}${body}`), kp.privateKey).toString('hex')
    expect(verifyDiscord(pubHex, sigHex, ts, body, { toleranceSeconds: 300 })).toBe(true)

    let now = 1000
    const trap = createHoneypot(() => now)
    now = 2500
    trap.set('')
    expect(trap.fields()).toEqual({ _hp: '', _renderedMs: 1500 })
  })

  test('telephony createVoiceAccessToken and TwiML pause/dial-client', () => {
    const token = createVoiceAccessToken({
      accountSid: `AC${'a'.repeat(32)}`,
      apiKeySid: `SK${'b'.repeat(32)}`,
      apiKeySecret: 'super-secret-twilio-api-key',
      identity: 'agent-42',
      outgoingApplicationSid: `AP${'c'.repeat(32)}`,
    })
    expect(token.split('.')).toHaveLength(3)

    const xml = voiceResponse([
      pauseStep({ length: 2 }),
      dialClientStep({ identity: 'agent-42', callerId: '+14155552671', timeout: 25 }),
    ])
    expect(xml).toContain('<Pause length="2"/>')
    expect(xml).toContain('<Dial callerId="+14155552671" timeout="25"><Client>agent-42</Client></Dial>')
  })

  test('email parseMailbox and createCachedSnsCertFetcher', async () => {
    expect(parseMailbox('"Support Team" <Help@Example.COM>')).toEqual({ address: 'help@example.com', name: 'Support Team' })
    expect(parseMailbox('user@example.com')).toEqual({ address: 'user@example.com', name: '' })
    expect(parseMailbox('not-an-email')).toBeNull()

    let calls = 0
    const cached = createCachedSnsCertFetcher({
      ttlMs: 60_000,
      fetchCert: async (url) => {
        calls++
        return `PEM:${url}`
      },
    })
    const [a, b] = await Promise.all([cached('https://sns.us-east-1.amazonaws.com/a.pem'), cached('https://sns.us-east-1.amazonaws.com/a.pem')])
    expect(a).toBe('PEM:https://sns.us-east-1.amazonaws.com/a.pem')
    expect(b).toBe(a)
    expect(calls).toBe(1)
  })

  test('ai extractPlainText preserves text/markdown and decodes HTML safely', () => {
    expect(extractPlainText('Array<T> and a < b', 'text')).toBe('Array<T> and a < b')
    expect(extractPlainText('# Heading\n`Map<K, V>` [link](https://example.com)', 'markdown')).toBe('Heading\nMap<K, V> link')
    expect(extractPlainText('<p>Hello &mdash; world<script>alert(1)</script></p>', 'html')).toBe('Hello - world')
  })

  test('support helpers canonicalJson, canonicalOrigin, sanitizeFilename', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}')
    // Matches JSON.stringify: dates are distinct, unserializable members follow its rules.
    expect(canonicalJson({ at: new Date('2024-01-01T00:00:00Z') })).toBe('{"at":"2024-01-01T00:00:00.000Z"}')
    expect(canonicalJson({ at: new Date('2024-01-01') })).not.toBe(canonicalJson({ at: new Date('2030-01-01') }))
    expect(JSON.parse(canonicalJson([1, undefined, () => 1]))).toEqual([1, null, null])
    expect(canonicalJson({ f: () => 1, x: 1 })).toBe('{"x":1}')
    expect(canonicalOrigin('https://hq.support/path')).toBe('https://hq.support')
    expect(canonicalOrigin('http://localhost:3340', { allowLoopbackHttp: true })).toBe('http://localhost:3340')
    expect(canonicalOrigin('http://localhost:3340', { allowLoopbackHttp: false })).toBeNull()
    expect(sanitizeFilename('..')).toBe('file')
    expect(sanitizeFilename('a/b\\c.pdf')).toBe('a_b_c.pdf')
  })

  test('createHqLocalDiscoveryAgent rejects untrusted Origin, null Origin, cross-site fetch metadata, wrong token, and out-of-home scanRoots', async () => {
    const handler = createHqLocalDiscoveryAgent({
      service: 'hqsupport',
      defaultUrl: 'https://hq.support',
      defaultName: 'HQ.support',
      urlKeys: ['SUPPORT_URL'],
      readKeyKeys: ['SUPPORT_READ_KEY'],
      agentToken: 'secret-launch-token',
    })
    const deniedOrigin = await handler(new Request('http://127.0.0.1:47906/__desktop/local-projects', {
      headers: { host: '127.0.0.1:47906', origin: 'https://evil.example', authorization: 'Bearer secret-launch-token' },
    }))
    expect(deniedOrigin.status).toBe(403)

    const deniedNullOrigin = await handler(new Request('http://127.0.0.1:47906/__desktop/local-projects', {
      headers: { host: '127.0.0.1:47906', origin: 'null', authorization: 'Bearer secret-launch-token' },
    }))
    expect(deniedNullOrigin.status).toBe(403)

    const deniedFetchSite = await handler(new Request('http://127.0.0.1:47906/__desktop/local-projects', {
      headers: { host: '127.0.0.1:47906', 'sec-fetch-site': 'cross-site', authorization: 'Bearer secret-launch-token' },
    }))
    expect(deniedFetchSite.status).toBe(403)

    const deniedToken = await handler(new Request('http://127.0.0.1:47906/__desktop/local-projects', {
      headers: { host: '127.0.0.1:47906', authorization: 'Bearer wrong-token' },
    }))
    expect(deniedToken.status).toBe(403)

    const deniedRoots = await handler(new Request('http://127.0.0.1:47906/__desktop/settings', {
      method: 'POST',
      headers: {
        'host': '127.0.0.1:47906',
        'content-type': 'application/json',
        'authorization': 'Bearer secret-launch-token',
      },
      body: JSON.stringify({ scanRoots: ['/etc'] }),
    }))
    expect(deniedRoots.status).toBe(400)
  })
})
