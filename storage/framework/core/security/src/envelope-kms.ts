import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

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

const GCM_AUTH_TAG_LENGTH = 16
const GCM_IV_LENGTH = 12
const DEK_LENGTH = 32
const HKDF_SALT = Buffer.from('stacks:envelope-kms:v1:salt', 'utf8')

function deriveKek(kek: string | Buffer, kekId: string): Buffer {
  if (typeof kekId !== 'string' || kekId.trim().length === 0) {
    throw new RangeError('Key Encryption Key identifier (kekId) must be a non-empty string')
  }

  const keyMaterial = typeof kek === 'string' ? Buffer.from(kek, 'utf8') : kek
  if (!Buffer.isBuffer(keyMaterial) || keyMaterial.length === 0 || (typeof kek === 'string' && kek.trim().length === 0)) {
    throw new RangeError('Key Encryption Key (KEK) must not be empty')
  }

  return Buffer.from(hkdfSync('sha256', keyMaterial, HKDF_SALT, Buffer.from(`stacks:kek:v1:${kekId}`, 'utf8'), 32))
}

function canonicalWrapAad(kekId: string, aad?: string): Buffer {
  return Buffer.from(JSON.stringify(['stacks:kek:v1', kekId, aad ?? '']), 'utf8')
}

function parseExactHex(value: string, expectedBytes: number, fieldName: string): Buffer {
  if (typeof value !== 'string' || value.length !== expectedBytes * 2 || !/^[0-9a-f]+$/i.test(value)) {
    throw new RangeError(`${fieldName} must be exactly ${expectedBytes * 2} hexadecimal characters (${expectedBytes} bytes)`)
  }

  return Buffer.from(value, 'hex')
}

export function wrapDataKey(dek: Buffer, kek: string | Buffer, kekId: string, aad?: string): WrappedDataKey {
  if (!Buffer.isBuffer(dek) || dek.length !== DEK_LENGTH) {
    throw new RangeError('Data Encryption Key (DEK) must be exactly 32 bytes for AES-256-GCM')
  }

  const key = deriveKek(kek, kekId)
  const iv = randomBytes(GCM_IV_LENGTH)

  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_AUTH_TAG_LENGTH })
    cipher.setAAD(canonicalWrapAad(kekId, aad))
    const wrapped = Buffer.concat([cipher.update(dek), cipher.final()])
    const authTag = cipher.getAuthTag()
    return {
      kekId,
      ivHex: iv.toString('hex'),
      authTagHex: authTag.toString('hex'),
      wrappedDekHex: wrapped.toString('hex'),
    }
  }
  finally {
    key.fill(0)
  }
}

export function unwrapDataKey(wrappedKey: WrappedDataKey, kek: string | Buffer, aad?: string): Buffer {
  if (!wrappedKey || typeof wrappedKey !== 'object') {
    throw new RangeError('Wrapped data key must be an object')
  }

  const key = deriveKek(kek, wrappedKey.kekId)
  const iv = parseExactHex(wrappedKey.ivHex, GCM_IV_LENGTH, 'wrappedKey.ivHex')
  const authTag = parseExactHex(wrappedKey.authTagHex, GCM_AUTH_TAG_LENGTH, 'wrappedKey.authTagHex')
  const wrappedDek = parseExactHex(wrappedKey.wrappedDekHex, DEK_LENGTH, 'wrappedKey.wrappedDekHex')

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_AUTH_TAG_LENGTH })
    decipher.setAAD(canonicalWrapAad(wrappedKey.kekId, aad))
    decipher.setAuthTag(authTag)
    const dek = Buffer.concat([
      decipher.update(wrappedDek),
      decipher.final(),
    ])

    if (dek.length !== DEK_LENGTH) {
      dek.fill(0)
      throw new Error('Unwrapped DEK length mismatch')
    }

    return dek
  }
  finally {
    key.fill(0)
  }
}

export function encryptEnvelopePayload(
  plaintext: string | Buffer,
  kek: string | Buffer,
  kekId: string,
  aad?: string,
): EnvelopeCiphertext {
  const dek = randomBytes(DEK_LENGTH)

  try {
    const wrappedKey = wrapDataKey(dek, kek, kekId, aad)
    const iv = randomBytes(GCM_IV_LENGTH)
    const cipher = createCipheriv('aes-256-gcm', dek, iv, { authTagLength: GCM_AUTH_TAG_LENGTH })
    if (aad !== undefined && aad.length > 0) cipher.setAAD(Buffer.from(aad, 'utf8'))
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
      ...(aad !== undefined && aad.length > 0 ? { aad } : {}),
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
  if (!envelope || typeof envelope !== 'object') {
    throw new RangeError('Envelope ciphertext must be an object')
  }

  if (envelope.version !== '1.0') {
    throw new Error(`Unsupported envelope version "${String((envelope as { version?: unknown }).version)}"`)
  }

  if (envelope.alg !== 'aes-256-gcm') {
    throw new Error(`Unsupported envelope algorithm "${String((envelope as { alg?: unknown }).alg)}"`)
  }

  if (expectedAad !== undefined && envelope.aad !== undefined && expectedAad !== envelope.aad) {
    throw new Error('Envelope AAD does not match expected AAD')
  }

  if (typeof envelope.ciphertextBase64 !== 'string') {
    throw new RangeError('Envelope ciphertextBase64 must be a base64 string')
  }

  const payloadIv = parseExactHex(envelope.payloadIvHex, GCM_IV_LENGTH, 'envelope.payloadIvHex')
  const payloadAuthTag = parseExactHex(envelope.payloadAuthTagHex, GCM_AUTH_TAG_LENGTH, 'envelope.payloadAuthTagHex')

  const aad = expectedAad ?? envelope.aad
  const dek = unwrapDataKey(envelope.wrappedKey, kek, aad)

  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, payloadIv, { authTagLength: GCM_AUTH_TAG_LENGTH })
    if (aad !== undefined && aad.length > 0) decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(payloadAuthTag)
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertextBase64, 'base64')),
      decipher.final(),
    ])
  }
  finally {
    dek.fill(0)
  }
}
