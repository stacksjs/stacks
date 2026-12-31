import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

export type AeadTokenString = `v4.local.${string}`

export type AeadTokenFailureReason =
  | 'malformed_token'
  | 'decryption_or_aad_failed'
  | 'expired'
  | 'not_yet_valid'

export interface AeadTokenOptions {
  aad?: string
  ttlSeconds?: number
  nowSec?: number
}

export interface OpenAeadTokenOptions {
  aad?: string
  nowSec?: number
}

export type OpenAeadTokenResult<T = Record<string, unknown>> =
  | { valid: true, claims: T, reason?: undefined }
  | { valid: false, reason: AeadTokenFailureReason, claims?: undefined }

function deriveKey32(keyMaterial: string | Uint8Array): Buffer {
  const buf = typeof keyMaterial === 'string' ? Buffer.from(keyMaterial, 'utf8') : Buffer.from(keyMaterial)
  if (buf.length === 0) {
    throw new RangeError('AEAD token keyMaterial must not be empty')
  }

  try {
    return createHash('sha256').update(buf).digest()
  }
  finally {
    buf.fill(0)
  }
}

/**
 * Stateless AES-256-GCM authenticated encrypted token (`v4.local.<b64u>`) binding
 * claims to Associated Authenticated Data (AAD) and enforcing `nbf`/`exp`.
 */
export function sealAeadToken(
  claims: Readonly<Record<string, unknown>>,
  keyMaterial: string | Uint8Array,
  options: AeadTokenOptions = {},
): AeadTokenString {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(nowSec)) {
    throw new RangeError('AEAD token nowSec must be finite')
  }

  const ttl = options.ttlSeconds ?? 900
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new RangeError('AEAD token ttlSeconds must be a positive finite number')
  }

  const exp = nowSec + Math.max(1, Math.floor(ttl))
  const envelope = { ...claims, iat: nowSec, nbf: nowSec, exp }
  const iv = randomBytes(12)
  const key = deriveKey32(keyMaterial)

  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
    if (options.aad) cipher.setAAD(Buffer.from(options.aad, 'utf8'))
    const ct = Buffer.concat([cipher.update(JSON.stringify(envelope), 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `v4.local.${Buffer.concat([iv, tag, ct]).toString('base64url')}`
  }
  finally {
    key.fill(0)
  }
}

export function openAeadToken<T = Record<string, unknown>>(
  token: string,
  keyMaterial: string | Uint8Array,
  options: OpenAeadTokenOptions = {},
): OpenAeadTokenResult<T> {
  if (typeof token !== 'string' || !token.startsWith('v4.local.')) return { valid: false, reason: 'malformed_token' }

  const raw = Buffer.from(token.slice('v4.local.'.length), 'base64url')
  if (raw.length < 29) return { valid: false, reason: 'malformed_token' }

  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ct = raw.subarray(28)

  let key: Buffer

  try {
    key = deriveKey32(keyMaterial)
  }
  catch {
    return { valid: false, reason: 'decryption_or_aad_failed' }
  }

  let parsed: Record<string, unknown>

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
    if (options.aad) decipher.setAAD(Buffer.from(options.aad, 'utf8'))
    decipher.setAuthTag(tag)
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
    const decoded = JSON.parse(pt) as unknown
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return { valid: false, reason: 'malformed_token' }
    }

    parsed = decoded as Record<string, unknown>
  }
  catch {
    return { valid: false, reason: 'decryption_or_aad_failed' }
  }
  finally {
    key.fill(0)
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000)
  if (!Number.isFinite(nowSec)) return { valid: false, reason: 'malformed_token' }

  if (typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp)) {
    return { valid: false, reason: 'malformed_token' }
  }

  if (typeof parsed.nbf === 'number' && Number.isFinite(parsed.nbf) && nowSec < parsed.nbf) {
    return { valid: false, reason: 'not_yet_valid' }
  }

  if (nowSec >= parsed.exp) {
    return { valid: false, reason: 'expired' }
  }

  return { valid: true, claims: parsed as T }
}
