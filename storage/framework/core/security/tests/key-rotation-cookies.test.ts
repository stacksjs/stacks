import { Buffer } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  createEncryptCookiesMiddleware,
  decrypt,
  decryptCookie,
  encrypt,
  encryptCookie,
  getPreviousAppKeys,
  needsReencryption,
  signCookie,
  verifySignedCookie,
} from '../src'

function makeRandomKey(): string {
  return `base64:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')}`
}

const KEY_V1 = makeRandomKey()
const KEY_V2 = makeRandomKey()
const KEY_V3 = makeRandomKey()

let savedAppKey: string | undefined
let savedPreviousKeys: string | undefined

beforeEach(() => {
  savedAppKey = process.env.APP_KEY
  savedPreviousKeys = process.env.APP_PREVIOUS_KEYS
})

afterEach(() => {
  if (savedAppKey === undefined)
    delete process.env.APP_KEY
  else
    process.env.APP_KEY = savedAppKey

  if (savedPreviousKeys === undefined)
    delete process.env.APP_PREVIOUS_KEYS
  else
    process.env.APP_PREVIOUS_KEYS = savedPreviousKeys
})

describe('APP_PREVIOUS_KEYS key rotation', () => {
  test('getPreviousAppKeys parses comma-separated env var, trimming and ignoring empty segments', () => {
    process.env.APP_PREVIOUS_KEYS = ` , ${KEY_V1} , , ${KEY_V2} , `
    expect(getPreviousAppKeys()).toEqual([KEY_V1, KEY_V2])
  })

  test('getPreviousAppKeys returns empty array when unset or blank', () => {
    process.env.APP_PREVIOUS_KEYS = '  , , '
    expect(getPreviousAppKeys()).toEqual([])
  })

  test('getPreviousAppKeys accepts explicit key array', () => {
    expect(getPreviousAppKeys([` ${KEY_V1} `, '', KEY_V2])).toEqual([KEY_V1, KEY_V2])
  })

  test('decrypt falls back to APP_PREVIOUS_KEYS in order while encrypt always uses primary APP_KEY', async () => {
    process.env.APP_KEY = KEY_V1
    delete process.env.APP_PREVIOUS_KEYS
    const ctFromV1 = await encrypt('secret-v1')

    process.env.APP_KEY = KEY_V2
    const ctFromV2 = await encrypt('secret-v2')

    // Rotate to KEY_V3 with KEY_V2 and KEY_V1 as previous keys
    process.env.APP_KEY = KEY_V3
    process.env.APP_PREVIOUS_KEYS = `${KEY_V2}, ${KEY_V1}`

    expect(await decrypt(ctFromV1)).toBe('secret-v1')
    expect(await decrypt(ctFromV2)).toBe('secret-v2')

    // New encryptions use KEY_V3 exclusively
    const ctFromV3 = await encrypt('secret-v3')
    expect(await decrypt(ctFromV3, KEY_V3)).toBe('secret-v3')
    await expect(decrypt(ctFromV3, KEY_V2)).rejects.toThrow()
  })

  test('decrypt supports explicit previousKeys option (both object and 3-arg forms)', async () => {
    const ct = await encrypt('rotated-payload', KEY_V1)

    expect(await decrypt(ct, { key: KEY_V3, previousKeys: [KEY_V2, KEY_V1] })).toBe('rotated-payload')
    expect(await decrypt(ct, KEY_V3, { previousKeys: [KEY_V2, KEY_V1] })).toBe('rotated-payload')

    await expect(decrypt(ct, { key: KEY_V3, previousKeys: [KEY_V2] })).rejects.toThrow()
  })

  test('decrypt throws if neither primary key nor any previous key can decrypt', async () => {
    const unknownKey = makeRandomKey()
    const ct = await encrypt('unreachable', unknownKey)

    process.env.APP_KEY = KEY_V3
    process.env.APP_PREVIOUS_KEYS = `${KEY_V2},${KEY_V1}`

    await expect(decrypt(ct)).rejects.toThrow()
  })

  test('needsReencryption returns true only when ciphertext decrypted via a previous key', async () => {
    process.env.APP_KEY = KEY_V1
    delete process.env.APP_PREVIOUS_KEYS
    const oldCt = await encrypt('old-data')

    process.env.APP_KEY = KEY_V2
    process.env.APP_PREVIOUS_KEYS = KEY_V1
    const freshCt = await encrypt('fresh-data')

    expect(await needsReencryption(freshCt)).toBe(false)
    expect(await needsReencryption(oldCt)).toBe(true)
    expect(await needsReencryption('not-a-valid-ciphertext')).toBe(false)

    // Seamless re-encryption pattern
    if (await needsReencryption(oldCt)) {
      const plain = await decrypt(oldCt)
      const reencrypted = await encrypt(plain)
      expect(await needsReencryption(reencrypted)).toBe(false)
      expect(await decrypt(reencrypted)).toBe('old-data')
    }
  })

  test('needsReencryption works with explicit options', async () => {
    const ct = await encrypt('data', KEY_V1)
    expect(await needsReencryption(ct, { key: KEY_V2, previousKeys: [KEY_V1] })).toBe(true)
    expect(await needsReencryption(ct, { key: KEY_V1, previousKeys: [KEY_V2] })).toBe(false)
    expect(await needsReencryption(ct, { key: KEY_V3, previousKeys: [KEY_V2] })).toBe(false)
  })
})

describe('signed cookies', () => {
  test('signCookie and verifySignedCookie round-trip arbitrary values', async () => {
    const values = ['simple', '', 'hello world; foo=bar', '{"role":"admin","id":42}', '日本語 🔐']
    for (const val of values) {
      const signed = await signCookie('prefs', val, { key: KEY_V1 })
      expect(signed).not.toContain(';')
      expect(signed).not.toContain(' ')
      expect(await verifySignedCookie('prefs', signed, { key: KEY_V1 })).toBe(val)
    }
  })

  test('verifySignedCookie rejects tampered payload or signature (including interior byte and trailing padding-bit flips)', async () => {
    const signed = await signCookie('session', 'user-1', { key: KEY_V1 })
    const lastDot = signed.lastIndexOf('.')
    const mac = signed.slice(lastDot + 1)
    // Flip an interior character of the MAC
    const mid = Math.floor(mac.length / 2)
    const flippedInterior = `${signed.slice(0, lastDot + 1)}${mac.slice(0, mid)}${mac[mid] === 'A' ? 'B' : 'A'}${mac.slice(mid + 1)}`
    expect(await verifySignedCookie('session', flippedInterior, { key: KEY_V1 })).toBeNull()

    // Flip ONLY the non-canonical trailing padding bits of the 43rd base64url char (e.g. 'A' -> 'B')
    const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const lastChar = mac[mac.length - 1]!
    const idx = b64Alphabet.indexOf(lastChar)
    const nonCanonicalChar = b64Alphabet[idx ^ 0x01]!
    const nonCanonicalSigned = `${signed.slice(0, -1)}${nonCanonicalChar}`
    expect(nonCanonicalSigned).not.toBe(signed)
    expect(await verifySignedCookie('session', nonCanonicalSigned, { key: KEY_V1 })).toBeNull()

    expect(await verifySignedCookie('session', 'not-signed', { key: KEY_V1 })).toBeNull()
    expect(await verifySignedCookie('session', 's1.onlyonepart', { key: KEY_V1 })).toBeNull()
  })

  test('verifySignedCookie prevents cross-cookie swap attacks', async () => {
    const signed = await signCookie('user_id', 'admin', { key: KEY_V1 })
    expect(await verifySignedCookie('role', signed, { key: KEY_V1 })).toBeNull()
    // Prefix/delimiter collision resistance
    const signedA = await signCookie('a', 'b:c', { key: KEY_V1 })
    expect(await verifySignedCookie('a:b', signedA, { key: KEY_V1 })).toBeNull()
  })

  test('verifySignedCookie supports APP_PREVIOUS_KEYS rotation', async () => {
    process.env.APP_KEY = KEY_V1
    delete process.env.APP_PREVIOUS_KEYS
    const signed = await signCookie('theme', 'dark')

    process.env.APP_KEY = KEY_V2
    process.env.APP_PREVIOUS_KEYS = KEY_V1
    expect(await verifySignedCookie('theme', signed)).toBe('dark')

    // Explicit previousKeys
    expect(await verifySignedCookie('theme', signed, { key: KEY_V3, previousKeys: [KEY_V2, KEY_V1] })).toBe('dark')
    expect(await verifySignedCookie('theme', signed, { key: KEY_V3, previousKeys: [KEY_V2] })).toBeNull()
  })
})

describe('encrypted cookies', () => {
  test('encryptCookie and decryptCookie round-trip with confidentiality and unique ciphertexts', async () => {
    const enc1 = await encryptCookie('session', 'secret-token-123', { key: KEY_V1 })
    const enc2 = await encryptCookie('session', 'secret-token-123', { key: KEY_V1 })
    expect(enc1).not.toBe(enc2)
    expect(enc1).not.toContain('secret-token-123')
    expect(await decryptCookie('session', enc1, { key: KEY_V1 })).toBe('secret-token-123')
    expect(await decryptCookie('session', enc2, { key: KEY_V1 })).toBe('secret-token-123')
  })

  test('decryptCookie binds ciphertext to cookie name (blocks cross-cookie swaps)', async () => {
    const encrypted = await encryptCookie('session_id', 'user-42', { key: KEY_V1 })
    expect(await decryptCookie('other_cookie', encrypted, { key: KEY_V1 })).toBeNull()
    expect(await decryptCookie('session_id', encrypted, { key: KEY_V1 })).toBe('user-42')
  })

  test('decryptCookie rejects tampered or malformed ciphertexts', async () => {
    const encrypted = await encryptCookie('session', 'hello', { key: KEY_V1 })
    const tampered = `${encrypted.slice(0, -2)}AA`
    expect(await decryptCookie('session', tampered, { key: KEY_V1 })).toBeNull()
    expect(await decryptCookie('session', 'e1.invalid', { key: KEY_V1 })).toBeNull()
    expect(await decryptCookie('session', 'plaintext', { key: KEY_V1 })).toBeNull()
  })

  test('decryptCookie supports APP_PREVIOUS_KEYS rotation', async () => {
    process.env.APP_KEY = KEY_V1
    delete process.env.APP_PREVIOUS_KEYS
    const encrypted = await encryptCookie('remember', 'token-abc')

    process.env.APP_KEY = KEY_V2
    process.env.APP_PREVIOUS_KEYS = KEY_V1
    expect(await decryptCookie('remember', encrypted)).toBe('token-abc')

    expect(await decryptCookie('remember', encrypted, { key: KEY_V3, previousKeys: [KEY_V1] })).toBe('token-abc')
    expect(await decryptCookie('remember', encrypted, { key: KEY_V3, previousKeys: [KEY_V2] })).toBeNull()
  })
})

describe('createEncryptCookiesMiddleware', () => {
  test('transparently decrypts incoming cookies and encrypts outgoing Set-Cookie headers', async () => {
    const mw = createEncryptCookiesMiddleware({
      except: ['XSRF-TOKEN'],
      key: KEY_V1,
    })

    const incomingEnc = await encryptCookie('session', 'sess-999', { key: KEY_V1 })
    const tampered = 'e1.tamperedvalue'

    const req = new Request('https://example.com/dashboard', {
      headers: {
        cookie: `session=${incomingEnc}; XSRF-TOKEN=plain-csrf; forged=${tampered}`,
      },
    })

    let seenCookieHeader: string | null = null
    const res = await mw(req, (nextReq) => {
      seenCookieHeader = nextReq.headers.get('cookie')
      const headers = new Headers()
      headers.append('set-cookie', 'session=new-sess-1000; Path=/; HttpOnly; SameSite=Lax')
      headers.append('set-cookie', 'XSRF-TOKEN=next-csrf; Path=/')
      headers.append('set-cookie', 'old_cookie=; Path=/; Max-Age=0')
      return new Response('ok', { headers })
    })

    // Incoming: session decrypted, XSRF-TOKEN preserved, forged dropped
    expect(seenCookieHeader!).toContain('session=sess-999')
    expect(seenCookieHeader!).toContain('XSRF-TOKEN=plain-csrf')
    expect(seenCookieHeader!).not.toContain('forged=')

    // Outgoing: session encrypted with attributes preserved, XSRF-TOKEN plain, deletion untouched
    const setCookies = res.headers.getSetCookie()
    expect(setCookies).toHaveLength(3)

    const sessionSetCookie = setCookies.find(c => c.startsWith('session='))!
    expect(sessionSetCookie).toContain('; Path=/; HttpOnly; SameSite=Lax')
    const encryptedOutVal = sessionSetCookie.slice('session='.length, sessionSetCookie.indexOf(';'))
    expect(encryptedOutVal).not.toBe('new-sess-1000')
    expect(await decryptCookie('session', encryptedOutVal, { key: KEY_V1 })).toBe('new-sess-1000')

    const csrfSetCookie = setCookies.find(c => c.startsWith('XSRF-TOKEN='))!
    expect(csrfSetCookie).toBe('XSRF-TOKEN=next-csrf; Path=/')

    const deletedSetCookie = setCookies.find(c => c.startsWith('old_cookie='))!
    expect(deletedSetCookie).toBe('old_cookie=; Path=/; Max-Age=0')
  })

  test('supports sign mode and key rotation seamlessly', async () => {
    const oldSigned = await signCookie('locale', 'en-GB', { key: KEY_V1 })

    const mw = createEncryptCookiesMiddleware({
      mode: 'sign',
      key: KEY_V2,
      previousKeys: [KEY_V1],
    })

    const req = new Request('https://example.com/', {
      headers: { cookie: `locale=${oldSigned}` },
    })

    let seenCookie: string | null = null
    const res = await mw(req, (nextReq) => {
      seenCookie = nextReq.headers.get('cookie')
      return new Response('ok', {
        headers: { 'set-cookie': 'locale=fr-FR; Path=/' },
      })
    })

    expect(seenCookie!).toBe('locale=en-GB')

    const outCookie = res.headers.getSetCookie()[0]!
    const outVal = outCookie.slice('locale='.length, outCookie.indexOf(';'))
    // Re-signed with primary KEY_V2
    expect(await verifySignedCookie('locale', outVal, { key: KEY_V2 })).toBe('fr-FR')
    expect(await verifySignedCookie('locale', outVal, { key: KEY_V1 })).toBeNull()
  })
})
