import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { config } from '@stacksjs/config/core-runtime'
import { decrypt, encrypt, getPreviousAppKeys } from './crypt'

/**
 * Values encrypted at rest with the app key, and marked as such.
 *
 * A column that held plaintext cannot be encrypted in one step on a live
 * system: rows written before the change are still plaintext until something
 * rewrites them. The marker lets one column hold both while that happens, so a
 * reader decrypts what is sealed and passes through what is not, and a
 * migration can find the rows that are left (stacksjs/stacks#3598).
 */
export const SEALED_PREFIX = 'sealed:v1:'
export const SEALED_CONTEXT_PREFIX = 'sealed:v2:'

/** Whether a stored value was written by {@link seal} or {@link sealWithContext}. */
export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith(SEALED_PREFIX) || value.startsWith(SEALED_CONTEXT_PREFIX))
}

/** Encrypt `plaintext` with the app key (or `key`) and mark it. Throws when there is no key. */
export async function seal(plaintext: string, key?: string): Promise<string> {
  return SEALED_PREFIX + await encrypt(plaintext, key)
}

/**
 * The plaintext behind a stored value. A sealed value is decrypted, and one
 * that does not decrypt (a wrong or missing key, a damaged value) throws
 * rather than reading as empty. A value without the marker was stored before
 * sealing and comes back as it is.
 */
export async function openSealed(stored: string, key?: string): Promise<string> {
  if (stored.startsWith(SEALED_CONTEXT_PREFIX)) {
    throw new Error('Context-sealed v2 ciphertext must be decrypted with openSealedWithContext()')
  }

  return stored.startsWith(SEALED_PREFIX) ? await decrypt(stored.slice(SEALED_PREFIX.length), key) : stored
}

function resolveSealedKeyMaterial(key?: string): Buffer {
  const raw = key || process.env.APP_KEY || config.app.key
  if (!raw)
    throw new Error('APP_KEY is not defined')

  if (raw.startsWith('base64:')) {
    const decoded = Buffer.from(raw.slice('base64:'.length), 'base64')
    if (decoded.length >= 32)
      return decoded
  }

  return createHash('sha256').update(raw, 'utf8').digest()
}

function deriveContextKey(master: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', master, salt, Buffer.from('stacks:sealed:v2', 'utf8'), 32))
}

/**
 * Encrypt `plaintext` with AES-256-GCM bound to Associated Authenticated Data
 * (`context`, e.g. `workspace:1:project:2:channel:3`). Ciphertext copied to a
 * different tenant or record fails authentication tag verification.
 */
export function sealWithContext(plaintext: string, context: string, key?: string): string {
  if (!context)
    throw new Error('sealWithContext() requires a non-empty context binding')

  const master = resolveSealedKeyMaterial(key)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const derived = deriveContextKey(master, salt)

  try {
    const cipher = createCipheriv('aes-256-gcm', derived, iv, { authTagLength: 16 })
    cipher.setAAD(Buffer.from(context, 'utf8'))
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return SEALED_CONTEXT_PREFIX + Buffer.concat([salt, iv, tag, encrypted]).toString('base64')
  }
  finally {
    derived.fill(0)
    master.fill(0)
  }
}

function openContextWithKey(payload: Buffer, context: string, key: string): string {
  const salt = payload.subarray(0, 16)
  const iv = payload.subarray(16, 28)
  const tag = payload.subarray(28, 44)
  const ciphertext = payload.subarray(44)
  const master = resolveSealedKeyMaterial(key)
  const derived = deriveContextKey(master, salt)

  try {
    const decipher = createDecipheriv('aes-256-gcm', derived, iv, { authTagLength: 16 })
    decipher.setAAD(Buffer.from(context, 'utf8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }
  finally {
    derived.fill(0)
    master.fill(0)
  }
}

/**
 * Decrypt a value sealed with {@link sealWithContext}, supporting automatic
 * fallback across `APP_PREVIOUS_KEYS` (or explicit `previousKeys`) for seamless
 * key rotation. Rejects tampered ciphertext or mismatched `context`.
 */
export function openSealedWithContext(
  stored: string,
  context: string,
  options?: string | { key?: string, previousKeys?: string[] },
): string {
  if (!stored.startsWith(SEALED_CONTEXT_PREFIX))
    throw new Error('Expected a context-sealed v2 ciphertext')
  if (!context)
    throw new Error('openSealedWithContext() requires a non-empty context binding')

  const payload = Buffer.from(stored.slice(SEALED_CONTEXT_PREFIX.length), 'base64')
  if (payload.length < 16 + 12 + 16)
    throw new Error('Invalid or truncated context-sealed ciphertext')

  const primaryKey = typeof options === 'string'
    ? options
    : (options?.key || process.env.APP_KEY || config.app.key)
  if (!primaryKey)
    throw new Error('APP_KEY is not defined')

  const previousKeys = typeof options === 'string'
    ? []
    : (options?.previousKeys !== undefined ? getPreviousAppKeys(options.previousKeys) : (options?.key ? [] : getPreviousAppKeys()))

  let primaryError: unknown

  try {
    return openContextWithKey(payload, context, primaryKey)
  }
  catch (err) {
    primaryError = err
  }

  for (const prev of previousKeys) {
    if (prev === primaryKey) continue

    try {
      return openContextWithKey(payload, context, prev)
    }
    catch {
      // Try remaining previous keys.
    }
  }

  throw primaryError
}
