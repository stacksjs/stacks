import { SettingsEncryptionError } from './types'

const ENVELOPE_PREFIX = 'enc:v1:'
const IV_LENGTH = 12
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export const REDACTED_VALUE = '[REDACTED]'

export function isEncryptedPayload(payload: string): boolean {
  return payload.startsWith(ENVELOPE_PREFIX)
}

async function deriveAesKey(rawKey: string | Uint8Array): Promise<CryptoKey> {
  let keyBytes: Uint8Array

  if (rawKey instanceof Uint8Array) {
    keyBytes = rawKey
  }
  else {
    const trimmed = rawKey.trim()
    if (!trimmed) {
      throw new SettingsEncryptionError('Settings encryption key must not be empty.')
    }

    if (/^base64:/i.test(trimmed)) {
      const decoded = Buffer.from(trimmed.slice(7).trim(), 'base64')
      keyBytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
    }
    else {
      keyBytes = textEncoder.encode(trimmed)
    }
  }

  if (keyBytes.byteLength === 0) {
    throw new SettingsEncryptionError('Settings encryption key decoded to 0 bytes.')
  }

  // Standard 32-byte key is imported directly; any other length is normalized via SHA-256.
  const material = keyBytes.byteLength === 32
    ? new Uint8Array(keyBytes)
    : new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(keyBytes)))

  return crypto.subtle.importKey(
    'raw',
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function encryptSettingPayload(
  plaintext: string,
  key: string | Uint8Array | undefined,
  aadContext: string,
): Promise<string> {
  if (!key) {
    throw new SettingsEncryptionError(
      `APP_KEY or a settings encryption key is required to encrypt setting "${aadContext}".`,
    )
  }

  const cryptoKey = await deriveAesKey(key)
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH))
  const aad = textEncoder.encode(aadContext)
  const data = textEncoder.encode(plaintext)

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      cryptoKey,
      data,
    ),
  )

  const combined = new Uint8Array(IV_LENGTH + encrypted.byteLength)
  combined.set(iv, 0)
  combined.set(encrypted, IV_LENGTH)

  return `${ENVELOPE_PREFIX}${Buffer.from(combined).toString('base64')}`
}

export async function decryptSettingPayload(
  envelope: string,
  key: string | Uint8Array | undefined,
  aadContext: string,
): Promise<string> {
  if (!isEncryptedPayload(envelope)) {
    throw new SettingsEncryptionError(`Setting "${aadContext}" is marked encrypted but has an unrecognized payload format.`)
  }

  if (!key) {
    throw new SettingsEncryptionError(
      `APP_KEY or a settings encryption key is required to decrypt setting "${aadContext}".`,
    )
  }

  const body = envelope.slice(ENVELOPE_PREFIX.length)
  const raw = Buffer.from(body, 'base64')
  if (raw.byteLength <= IV_LENGTH + 16) {
    throw new SettingsEncryptionError(`Encrypted payload for setting "${aadContext}" is truncated or malformed.`)
  }

  const iv = new Uint8Array(raw.buffer, raw.byteOffset, IV_LENGTH)
  const ciphertext = new Uint8Array(raw.buffer, raw.byteOffset + IV_LENGTH, raw.byteLength - IV_LENGTH)
  const aad = textEncoder.encode(aadContext)
  const cryptoKey = await deriveAesKey(key)

  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      cryptoKey,
      ciphertext,
    )
    return textDecoder.decode(decrypted)
  }
  catch {
    throw new SettingsEncryptionError(
      `Failed to decrypt setting "${aadContext}": authentication tag mismatch or wrong encryption key.`,
    )
  }
}
