import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

export interface AeadTokenOptions {
  aad?: string
  ttlSeconds?: number
  nowSec?: number
}

export interface OpenAeadTokenResult<T = Record<string, unknown>> {
  valid: boolean
  claims?: T
  reason?: 'malformed_token' | 'decryption_or_aad_failed' | 'expired' | 'not_yet_valid'
}

function deriveKey32(keyMaterial: string | Uint8Array): Buffer {
  return createHash('sha256').update(keyMaterial).digest()
}

/**
 * Stateless AES-256-GCM authenticated encrypted token (`v4.local.<b64u>`) binding
 * claims to Associated Authenticated Data (AAD) and enforcing `nbf`/`exp`.
 */
export function sealAeadToken(
  claims: Record<string, unknown>,
  keyMaterial: string | Uint8Array,
  options: AeadTokenOptions = {},
): string {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000)
  const exp = nowSec + Math.max(1, options.ttlSeconds ?? 900)
  const envelope = { ...claims, iat: nowSec, nbf: nowSec, exp }
  const iv = randomBytes(12)
  const key = deriveKey32(keyMaterial)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  if (options.aad) cipher.setAAD(Buffer.from(options.aad, 'utf8'))
  const ct = Buffer.concat([cipher.update(JSON.stringify(envelope), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v4.local.${Buffer.concat([iv, tag, ct]).toString('base64url')}`
}

export function openAeadToken<T = Record<string, unknown>>(
  token: string,
  keyMaterial: string | Uint8Array,
  options: { aad?: string, nowSec?: number } = {},
): OpenAeadTokenResult<T> {
  if (!token.startsWith('v4.local.')) return { valid: false, reason: 'malformed_token' }
  const raw = Buffer.from(token.slice('v4.local.'.length), 'base64url')
  if (raw.length < 29) return { valid: false, reason: 'malformed_token' }
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ct = raw.subarray(28)

  let parsed: Record<string, unknown>
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey32(keyMaterial), iv)
    if (options.aad) decipher.setAAD(Buffer.from(options.aad, 'utf8'))
    decipher.setAuthTag(tag)
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
    parsed = JSON.parse(pt) as Record<string, unknown>
  }
  catch {
    return { valid: false, reason: 'decryption_or_aad_failed' }
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000)
  if (typeof parsed.nbf === 'number' && nowSec < parsed.nbf) {
    return { valid: false, reason: 'not_yet_valid' }
  }
  if (typeof parsed.exp === 'number' && nowSec >= parsed.exp) {
    return { valid: false, reason: 'expired' }
  }
  return { valid: true, claims: parsed as T }
}
