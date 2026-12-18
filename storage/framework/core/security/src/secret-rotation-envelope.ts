import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/**
 * Dual-Key AES-256-GCM Envelope Encryption with Key-ID (`kid`) Rotation Support.
 *
 * Enables zero-downtime master-key rotation: new ciphertexts encrypt with the
 * primary key ID, decryption transparently tries the tagged `kid` in the keyring,
 * and `needsKeyRingReEncryption()` identifies legacy ciphertexts ready for re-wrap.
 */

export interface KeyRing {
  primaryKeyId: string
  keys: Record<string, string | Uint8Array>
}

export interface KeyRingEnvelope {
  v: 1
  alg: 'aes-256-gcm'
  kid: string
  iv: string
  tag: string
  ct: string
}

function deriveKey32(secret: string | Uint8Array): Buffer {
  const buf = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.from(secret)
  return buf.length === 32 ? buf : createHash('sha256').update(buf).digest()
}

export function encryptWithKeyRing(plaintext: string, ring: KeyRing, aad = ''): string {
  const rawKey = ring.keys[ring.primaryKeyId]
  if (!rawKey)
    throw new Error(`Primary key '${ring.primaryKeyId}' not found in keyring`)

  const key = deriveKey32(rawKey)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  if (aad)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()

  const env: KeyRingEnvelope = {
    v: 1,
    alg: 'aes-256-gcm',
    kid: ring.primaryKeyId,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  }
  return Buffer.from(JSON.stringify(env), 'utf8').toString('base64url')
}

export function decryptWithKeyRing(encoded: string, ring: KeyRing, aad = ''): { plaintext: string, kid: string } {
  const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as KeyRingEnvelope
  if (parsed.v !== 1 || parsed.alg !== 'aes-256-gcm' || !parsed.kid)
    throw new Error('Unsupported envelope format')

  const rawKey = ring.keys[parsed.kid]
  if (!rawKey)
    throw new Error(`Key '${parsed.kid}' not available in keyring`)

  const decipher = createDecipheriv(
    'aes-256-gcm',
    deriveKey32(rawKey),
    Buffer.from(parsed.iv, 'base64url'),
  )
  if (aad)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'))
  const pt = Buffer.concat([
    decipher.update(Buffer.from(parsed.ct, 'base64url')),
    decipher.final(),
  ]).toString('utf8')
  return { plaintext: pt, kid: parsed.kid }
}

export function needsKeyRingReEncryption(encoded: string, primaryKeyId: string): boolean {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<KeyRingEnvelope>
    return parsed.kid !== primaryKeyId
  }
  catch {
    return true
  }
}
