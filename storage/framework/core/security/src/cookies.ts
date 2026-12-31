import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '@stacksjs/config/core-runtime'
import { getPreviousAppKeys } from './crypt'

const COOKIE_SIG_PREFIX = 's1.'
const COOKIE_ENC_PREFIX = 'e1.'
const COOKIE_SIG_DOMAIN = 'stacks-cookie-sig:v1'
const COOKIE_ENC_HKDF_INFO = 'stacks-cookie-enc:v1'
const SALT_BYTES = 16
const IV_BYTES = 12
const GCM_TAG_BYTES = 16
const KEY_BYTES = 32

export interface CookieCryptoOptions {
  key?: string
  previousKeys?: readonly string[]
}

export interface EncryptCookiesMiddlewareOptions extends CookieCryptoOptions {
  /** Cookie names to skip encrypting/signing and decrypting/verifying. */
  except?: readonly string[]
  /** Protection mode: 'encrypt' (AES-256-GCM, default) or 'sign' (HMAC-SHA256). */
  mode?: 'encrypt' | 'sign'
}

export type CookieMiddleware = (
  request: Request,
  next: (request: Request) => Promise<Response> | Response,
) => Promise<Response>

function resolvePrimaryKey(customKey?: string): string {
  const key = customKey || process.env.APP_KEY || config.app.key
  if (!key) {
    throw new Error('APP_KEY is not defined')
  }

  return key
}

function resolveCandidateKeys(options?: CookieCryptoOptions): string[] {
  const primary = resolvePrimaryKey(options?.key)
  const previous = options?.previousKeys !== undefined
    ? getPreviousAppKeys(options.previousKeys)
    : options?.key !== undefined
      ? []
      : getPreviousAppKeys()

  const keys = [primary]

  for (const prev of previous) {
    if (!keys.includes(prev)) {
      keys.push(prev)
    }
  }

  return keys
}

function toBase64Url(data: Uint8Array | Buffer): string {
  return Buffer.from(data).toString('base64url')
}

function fromBase64Url(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    return null
  }

  try {
    return Buffer.from(value, 'base64url')
  }
  catch {
    return null
  }
}

async function extractKeyMaterial(passphrase: string): Promise<Uint8Array> {
  if (passphrase.startsWith('base64:')) {
    const raw = Buffer.from(passphrase.slice('base64:'.length), 'base64')
    if (raw.length >= KEY_BYTES) {
      return new Uint8Array(raw)
    }
  }

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(passphrase))
  return new Uint8Array(digest)
}

function computeCookieHmac(keyMaterial: Uint8Array, name: string, value: string): Buffer {
  // Derive a signing-specific subkey so signing and encryption keys stay isolated.
  const subkey = createHmac('sha256', keyMaterial).update(COOKIE_SIG_DOMAIN).digest()
  const payload = `${COOKIE_SIG_DOMAIN}:${name.length}:${name}:${value}`
  return createHmac('sha256', subkey).update(payload).digest()
}

async function deriveCookieEncryptionKey(keyMaterial: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', new Uint8Array(keyMaterial), 'HKDF', false, ['deriveKey'])
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(salt),
      info: new TextEncoder().encode(COOKIE_ENC_HKDF_INFO),
    },
    baseKey,
    { name: 'AES-GCM', length: KEY_BYTES * 8 },
    false,
    ['encrypt', 'decrypt'],
  )
}

function cookieAad(name: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${COOKIE_ENC_HKDF_INFO}:${name}`) as Uint8Array<ArrayBuffer>
}

/**
 * Sign a cookie value using HMAC-SHA256 bound to the cookie name.
 * Format: `s1.<base64url(value)>.<base64url(hmac)>`
 */
export async function signCookie(
  name: string,
  value: string,
  options?: CookieCryptoOptions,
): Promise<string> {
  if (!name) {
    throw new Error('signCookie() requires a non-empty cookie name')
  }

  const primary = resolvePrimaryKey(options?.key)
  const keyMaterial = await extractKeyMaterial(primary)
  const mac = computeCookieHmac(keyMaterial, name, value)
  const encodedValue = toBase64Url(new TextEncoder().encode(value))
  return `${COOKIE_SIG_PREFIX}${encodedValue}.${toBase64Url(mac)}`
}

/**
 * Verify a signed cookie value bound to `name`.
 * Uses constant-time HMAC comparison and falls back through `APP_PREVIOUS_KEYS`.
 * Returns the original string value if valid, or `null` otherwise.
 */
export async function verifySignedCookie(
  name: string,
  signedValue: string,
  options?: CookieCryptoOptions,
): Promise<string | null> {
  if (!name || !signedValue || !signedValue.startsWith(COOKIE_SIG_PREFIX)) {
    return null
  }

  const body = signedValue.slice(COOKIE_SIG_PREFIX.length)
  const dotIdx = body.indexOf('.')
  if (dotIdx === -1 || body.indexOf('.', dotIdx + 1) !== -1) {
    return null
  }

  const encodedValue = body.slice(0, dotIdx)
  const encodedMac = body.slice(dotIdx + 1)
  if (!encodedMac) {
    return null
  }

  const rawValue = fromBase64Url(encodedValue)
  const providedMac = fromBase64Url(encodedMac)
  if (!rawValue || !providedMac || providedMac.length !== 32) {
    return null
  }
  // Enforce canonical base64url encoding so flipped trailing padding bits
  // (e.g. 'A' -> 'B' in the 43rd char of a 32-byte MAC) are rejected.
  if (toBase64Url(providedMac) !== encodedMac || toBase64Url(rawValue) !== encodedValue) {
    return null
  }

  const value = rawValue.toString('utf8')
  const candidateKeys = resolveCandidateKeys(options)

  for (const candidate of candidateKeys) {
    const keyMaterial = await extractKeyMaterial(candidate)
    const expectedMac = computeCookieHmac(keyMaterial, name, value)
    if (expectedMac.length === providedMac.length && timingSafeEqual(expectedMac, providedMac)) {
      return value
    }
  }

  return null
}

/**
 * Encrypt a cookie value using AES-256-GCM authenticated with the cookie name
 * as AAD to prevent cross-cookie swap attacks.
 * Format: `e1.<base64url(salt || iv || ciphertext || tag)>`
 */
export async function encryptCookie(
  name: string,
  value: string,
  options?: CookieCryptoOptions,
): Promise<string> {
  if (!name) {
    throw new Error('encryptCookie() requires a non-empty cookie name')
  }

  const primary = resolvePrimaryKey(options?.key)
  const keyMaterial = await extractKeyMaterial(primary)
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const key = await deriveCookieEncryptionKey(keyMaterial, salt)

  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: cookieAad(name) },
      key,
      new TextEncoder().encode(value),
    ),
  )

  const out = new Uint8Array(SALT_BYTES + IV_BYTES + cipher.byteLength)
  out.set(salt, 0)
  out.set(iv, SALT_BYTES)
  out.set(cipher, SALT_BYTES + IV_BYTES)

  return `${COOKIE_ENC_PREFIX}${toBase64Url(out)}`
}

/**
 * Decrypt a cookie value encrypted by {@link encryptCookie}, verifying its binding
 * to `name` via AES-GCM AAD. Falls back through `APP_PREVIOUS_KEYS`.
 * Returns the plaintext value if valid, or `null` otherwise.
 */
export async function decryptCookie(
  name: string,
  encryptedValue: string,
  options?: CookieCryptoOptions,
): Promise<string | null> {
  if (!name || !encryptedValue || !encryptedValue.startsWith(COOKIE_ENC_PREFIX)) {
    return null
  }

  const encodedPayload = encryptedValue.slice(COOKIE_ENC_PREFIX.length)
  const payload = fromBase64Url(encodedPayload)
  if (!payload || payload.length < SALT_BYTES + IV_BYTES + GCM_TAG_BYTES) {
    return null
  }

  if (toBase64Url(payload) !== encodedPayload) {
    return null
  }

  const salt = new Uint8Array(payload.subarray(0, SALT_BYTES))
  const iv = new Uint8Array(payload.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES))
  const cipher = new Uint8Array(payload.subarray(SALT_BYTES + IV_BYTES))
  const aad = cookieAad(name)

  const candidateKeys = resolveCandidateKeys(options)

  for (const candidate of candidateKeys) {
    try {
      const keyMaterial = await extractKeyMaterial(candidate)
      const key = await deriveCookieEncryptionKey(keyMaterial, salt)
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad },
        key,
        cipher,
      )
      return new TextDecoder().decode(plain)
    }
    catch {
      // Try next key in rotation chain.
    }
  }

  return null
}

function parseCookieHeader(header: string): Array<{ name: string, value: string }> {
  const result: Array<{ name: string, value: string }> = []

  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue

    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue

    const name = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()

    if (name) {
      result.push({ name, value })
    }
  }

  return result
}

function isCookieDeletion(value: string, attrs: string): boolean {
  if (value !== '') return false

  return /(?:^|;\s*)(?:max-age\s*=\s*(?:0|-\d+)|expires\s*=\s*thu,\s*01\s+jan\s+1970)/i.test(attrs)
}

function splitSetCookie(header: string): { name: string, value: string, attributes: string } | null {
  const semiIdx = header.indexOf(';')
  const pair = semiIdx === -1 ? header : header.slice(0, semiIdx)
  const attributes = semiIdx === -1 ? '' : header.slice(semiIdx)
  const eqIdx = pair.indexOf('=')
  if (eqIdx <= 0) return null

  const name = pair.slice(0, eqIdx).trim()
  const value = pair.slice(eqIdx + 1).trim()
  if (!name) return null

  return { name, value, attributes }
}

// eslint-disable-next-line no-control-regex
const UNSAFE_COOKIE_HEADER_VALUE_RE = /[;\r\n\x00-\x1f\x7f]/
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/

function isSafeCookieHeaderValue(value: string): boolean {
  return !UNSAFE_COOKIE_HEADER_VALUE_RE.test(value)
}

/**
 * Create HTTP middleware that transparently decrypts/verifies incoming `Cookie`
 * headers and encrypts/signs outgoing `Set-Cookie` headers while skipping any
 * cookie names listed in `except`.
 */
export function createEncryptCookiesMiddleware(
  options: EncryptCookiesMiddlewareOptions = {},
): CookieMiddleware {
  const exceptSet = new Set(options.except ?? [])
  const mode = options.mode ?? 'encrypt'
  const cryptoOpts: CookieCryptoOptions = {
    key: options.key,
    previousKeys: options.previousKeys,
  }

  return async (request, next) => {
    let incomingRequest = request
    const cookieHeader = request.headers.get('cookie')

    if (cookieHeader) {
      const pairs = parseCookieHeader(cookieHeader)
      const decryptedPairs: string[] = []

      for (const { name, value } of pairs) {
        if (exceptSet.has(name)) {
          if (isSafeCookieHeaderValue(value)) {
            decryptedPairs.push(`${name}=${value}`)
          }
          continue
        }

        const plain = mode === 'sign'
          ? await verifySignedCookie(name, value, cryptoOpts)
          : await decryptCookie(name, value, cryptoOpts)

        // Reject ';', CR, LF, and control characters so a decrypted/verified
        // cookie can never inject extra cookies into the downstream Cookie header.
        if (plain !== null && isSafeCookieHeaderValue(plain)) {
          decryptedPairs.push(`${name}=${plain}`)
        }
      }

      const headers = new Headers(request.headers)

      if (decryptedPairs.length > 0) {
        headers.set('cookie', decryptedPairs.join('; '))
      }
      else {
        headers.delete('cookie')
      }

      incomingRequest = new Request(request, { headers })
    }

    const response = await next(incomingRequest)
    const setCookies = response.headers.getSetCookie()

    if (setCookies.length === 0) {
      return response
    }

    const newHeaders = new Headers(response.headers)
    newHeaders.delete('set-cookie')

    for (const rawSetCookie of setCookies) {
      const parsed = splitSetCookie(rawSetCookie)

      if (!parsed) {
        newHeaders.append('set-cookie', rawSetCookie)
        continue
      }

      const { name, value, attributes } = parsed

      if (exceptSet.has(name) || isCookieDeletion(value, attributes)) {
        newHeaders.append('set-cookie', rawSetCookie)
        continue
      }

      if (UNSAFE_CONTROL_CHAR_RE.test(value) || value.includes(';')) {
        throw new RangeError(`Cookie "${name}" value contains illegal header characters`)
      }

      const protectedValue = mode === 'sign'
        ? await signCookie(name, value, cryptoOpts)
        : await encryptCookie(name, value, cryptoOpts)

      newHeaders.append('set-cookie', `${name}=${protectedValue}${attributes}`)
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    })
  }
}
