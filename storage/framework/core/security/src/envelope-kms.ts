import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/**
 * AES-256-GCM Envelope Encryption (KEK / DEK Separation).
 *
 * Generates a fresh 256-bit Data Encryption Key (DEK) per record, encrypts the
 * payload under the DEK with AES-256-GCM, and wraps the DEK under a Key
 * Encryption Key (KEK) identified by `kekId` so master keys can rotate cleanly
 * without re-encrypting bulk ciphertext blobs.
 */

export interface WrappedDataKey {
  kekId: string
  ivHex: string
  authTagHex: string
  wrappedDekHex: string
}

export interface EnvelopeCiphertext {
  version: '1.0'
  alg: 'aes-256-gcm'
  wrappedKey: WrappedDataKey
  payloadIvHex: string
  payloadAuthTagHex: string
  ciphertextBase64: string
  aad?: string
}

function normalizeKek(kek: string | Buffer): Buffer {
  if (Buffer.isBuffer(kek) && kek.length === 32) return kek
  return createHash('sha256').update(kek).digest()
}

export function wrapDataKey(dek: Buffer, kek: string | Buffer, kekId: string, aad?: string): WrappedDataKey {
  if (dek.length !== 32) {
    throw new RangeError('Data Encryption Key (DEK) must be exactly 32 bytes for AES-256-GCM')
  }
  const key = normalizeKek(kek)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(`stacks:kek:${kekId}:${aad ?? ''}`, 'utf8'))
  const wrapped = Buffer.concat([cipher.update(dek), cipher.final()])
  const authTag = cipher.getAuthTag()
  return {
    kekId,
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    wrappedDekHex: wrapped.toString('hex'),
  }
}

export function unwrapDataKey(wrappedKey: WrappedDataKey, kek: string | Buffer, aad?: string): Buffer {
  const key = normalizeKek(kek)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(wrappedKey.ivHex, 'hex'))
  decipher.setAAD(Buffer.from(`stacks:kek:${wrappedKey.kekId}:${aad ?? ''}`, 'utf8'))
  decipher.setAuthTag(Buffer.from(wrappedKey.authTagHex, 'hex'))
  return Buffer.concat([
    decipher.update(Buffer.from(wrappedKey.wrappedDekHex, 'hex')),
    decipher.final(),
  ])
}

export function encryptEnvelopePayload(
  plaintext: string | Buffer,
  kek: string | Buffer,
  kekId: string,
  aad?: string,
): EnvelopeCiphertext {
  const dek = randomBytes(32)
  try {
    const wrappedKey = wrapDataKey(dek, kek, kekId, aad)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', dek, iv)
    if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'))
    const input = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
    const ciphertext = Buffer.concat([cipher.update(input), cipher.final()])
    const authTag = cipher.getAuthTag()

    return {
      version: '1.0',
      alg: 'aes-256-gcm',
      wrappedKey,
      payloadIvHex: iv.toString('hex'),
      payloadAuthTagHex: authTag.toString('hex'),
      ciphertextBase64: ciphertext.toString('base64'),
      ...(aad ? { aad } : {}),
    }
  }
  finally {
    dek.fill(0)
  }
}

export function decryptEnvelopePayload(
  envelope: EnvelopeCiphertext,
  kek: string | Buffer,
  expectedAad?: string,
): Buffer {
  const aad = expectedAad ?? envelope.aad
  const dek = unwrapDataKey(envelope.wrappedKey, kek, aad)
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(envelope.payloadIvHex, 'hex'))
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(Buffer.from(envelope.payloadAuthTagHex, 'hex'))
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertextBase64, 'base64')),
      decipher.final(),
    ])
  }
  finally {
    dek.fill(0)
  }
}
