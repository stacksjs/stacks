import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { config } from '@stacksjs/config/core-runtime'
import { decrypt as cryptoDecrypt, encrypt as cryptoEncrypt } from 'ts-security-crypto'

/**
 * Strip the `base64:` prefix that `./buddy key:generate` writes into
 * APP_KEY. The prefix is a Laravel-compat marker — every passphrase
 * Stacks generates looks like `base64:<32 random bytes, base64-encoded>`.
 * The underlying `ts-security-crypto` passphrase is a string of any
 * shape, so passing the marker through verbatim worked but baked an
 * 8-byte fixed prefix into every PBKDF2 derivation and made
 * passphrases inconsistent with what other tooling (and the docs)
 * call the "key" (stacksjs/stacks#1861 M-10).
 */
function normalizePassphrase(passphrase: string): string {
  return passphrase.startsWith('base64:') ? passphrase.slice('base64:'.length) : passphrase
}

// =============================================================================
// Stacks-side AES-GCM with 600k PBKDF2 iterations (stacksjs/stacks#1866 M-9)
// =============================================================================
//
// `ts-security-crypto` hardcodes PBKDF2-SHA256 at 100,000 iterations.
// OWASP 2026 guidance is ≥600,000 for PBKDF2-SHA256. Since the app key
// passphrase is reused across many encrypt/decrypt calls (token-id
// encryption, userland calls to `encrypt(...)`), this is both a
// performance and security concern.
//
// Stacks now mints all NEW ciphertexts with 600k iterations via the
// `STACKS_CRYPT_V1` format (a 1-byte version marker + 16-byte salt +
// 12-byte IV + ciphertext). Old ts-security-crypto ciphertexts (no
// version marker) still decrypt via the legacy fallback path so live
// data survives the upgrade.
//
// Caching: derived keys are memoised in an LRU keyed by
// `(passphrase, base64(salt), iterations)`. Repeat encrypts/decrypts
// of messages with the same salt + passphrase combination skip the
// 600k-round derivation. The dominant gain is on the decrypt side
// when the same ciphertext is read multiple times in a single
// request; encrypt always uses a fresh salt so each encrypt costs
// one derivation.

// =============================================================================
// V2: HKDF for a key that is already random (stacksjs/stacks#2910)
// =============================================================================
//
// PBKDF2 stretching exists to make guessing a low-entropy human secret
// expensive. `generateAppKey()` emits 32 uniformly random bytes, so there is
// no dictionary to slow down and the 600k iterations buy nothing while
// costing 46ms per call, measured. A backfill over 1,000 rows is ~46 seconds
// of CPU, and the per-message salt defeats the key cache, so the cost is paid
// every time.
//
// HKDF is the right primitive for a key that is already uniformly random:
// same per-message salt, same envelope shape, microseconds instead of tens of
// milliseconds. V2 is used whenever APP_KEY is a `base64:` key of at least 32
// bytes, which is everything `./buddy key:generate` has ever produced. An
// APP_KEY that is a human-chosen passphrase still takes the V1 path, because
// for that input the stretching is doing real work.
//
// Residual, and deliberate: V1 stays readable so existing ciphertexts keep
// working, which means a FORGED envelope with its version byte set to 1 still
// costs one 600k derivation. Nothing in the framework feeds untrusted input
// to `decrypt` today, so this is latent. Refusing V1 outright is the fix, and
// it belongs behind a migration rather than in this change.

const STACKS_CRYPT_V1 = 0x01
const STACKS_CRYPT_V2 = 0x02
const HKDF_INFO = 'stacks:encrypt:v2'
const PBKDF2_ITERATIONS_V1 = 600_000
const KEY_BYTES = 32 // AES-256
const SALT_BYTES = 16
const IV_BYTES = 12
const DERIVED_KEY_CACHE_MAX = 64

interface CachedKey {
  key: CryptoKey
  hits: number
}

const derivedKeyCache = new Map<string, CachedKey>()

function cacheKey(passphrase: string, salt: Uint8Array, iterations: number): string {
  const passphraseDigest = createHash('sha256').update(passphrase).digest('hex')
  return `${iterations}:${Buffer.from(salt).toString('base64')}:${passphraseDigest}`
}

function storeDerivedKeyInCache(key: string, derived: CryptoKey): void {
  derivedKeyCache.delete(key)
  derivedKeyCache.set(key, { key: derived, hits: 1 })

  if (derivedKeyCache.size > DERIVED_KEY_CACHE_MAX) {
    const oldest = derivedKeyCache.keys().next().value
    if (oldest !== undefined) derivedKeyCache.delete(oldest)
  }
}

async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  options: { cacheOnMiss?: boolean } = {},
): Promise<{ key: CryptoKey, cacheId: string, fromCache: boolean }> {
  const key = cacheKey(passphrase, salt, iterations)
  const cached = derivedKeyCache.get(key)
  if (cached) {
    cached.hits++
    // Refresh LRU position.
    derivedKeyCache.delete(key)
    derivedKeyCache.set(key, cached)
    return { key: cached.key, cacheId: key, fromCache: true }
  }

  const passphraseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey'],
  )

  const derived = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: new Uint8Array(salt), iterations, hash: 'SHA-256' },
    passphraseKey,
    { name: 'AES-GCM', length: KEY_BYTES * 8 },
    false,
    ['encrypt', 'decrypt'],
  )

  if (options.cacheOnMiss !== false) {
    storeDerivedKeyInCache(key, derived)
  }
  return { key: derived, cacheId: key, fromCache: false }
}

/**
 * The raw bytes behind a `base64:` app key, or null when APP_KEY is not one.
 *
 * `./buddy key:generate` writes `base64:` followed by 32 random bytes. Anything
 * else is treated as a human-chosen passphrase and keeps the V1 stretching.
 */
function randomKeyMaterial(passphrase: string): Uint8Array | null {
  if (!passphrase.startsWith('base64:'))
    return null

  const raw = Buffer.from(passphrase.slice('base64:'.length), 'base64')
  return raw.length >= KEY_BYTES ? new Uint8Array(raw) : null
}

/**
 * Derive the message key from already-random key material.
 *
 * Not cached, unlike the V1 derivation. It is fast enough not to need it, and
 * the cache is keyed by a salt the message carries: feeding it salts from
 * attacker-supplied ciphertexts would evict the entries that are doing work.
 */
async function deriveKeyV2(keyMaterial: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  // Copied into a fresh ArrayBuffer for the same reason the V1 path does it
  // with its salt: a plain Uint8Array is backed by ArrayBufferLike, which is
  // not assignable to BufferSource.
  const base = await crypto.subtle.importKey('raw', new Uint8Array(keyMaterial), 'HKDF', false, ['deriveKey'])

  return await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(salt), info: new TextEncoder().encode(HKDF_INFO) },
    base,
    { name: 'AES-GCM', length: KEY_BYTES * 8 },
    false,
    ['encrypt', 'decrypt'],
  )
}

async function encryptV2(message: string, keyMaterial: Uint8Array): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const key = await deriveKeyV2(keyMaterial, salt)
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(message)))

  // Format: [version=0x02][salt 16][iv 12][cipher N], same shape as V1.
  const out = new Uint8Array(1 + SALT_BYTES + IV_BYTES + cipher.byteLength)
  out[0] = STACKS_CRYPT_V2
  out.set(salt, 1)
  out.set(iv, 1 + SALT_BYTES)
  out.set(cipher, 1 + SALT_BYTES + IV_BYTES)
  return Buffer.from(out).toString('base64')
}

async function decryptV2(encrypted: string, keyMaterial: Uint8Array): Promise<string | null> {
  const combined = Buffer.from(encrypted, 'base64')
  if (combined.length < 1 + SALT_BYTES + IV_BYTES + 16) return null
  if (combined[0] !== STACKS_CRYPT_V2) return null

  const salt = new Uint8Array(combined.subarray(1, 1 + SALT_BYTES))
  const iv = new Uint8Array(combined.subarray(1 + SALT_BYTES, 1 + SALT_BYTES + IV_BYTES))
  const cipher = new Uint8Array(combined.subarray(1 + SALT_BYTES + IV_BYTES))

  const key = await deriveKeyV2(keyMaterial, salt)

  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher))
  }
  catch {
    return null
  }
}

async function encryptV1(message: string, passphrase: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const { key } = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS_V1, { cacheOnMiss: true })
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(message),
  )
  const cipher = new Uint8Array(cipherBuf)

  // Format: [version=0x01][salt 16][iv 12][cipher N]
  const out = new Uint8Array(1 + SALT_BYTES + IV_BYTES + cipher.byteLength)
  out[0] = STACKS_CRYPT_V1
  out.set(salt, 1)
  out.set(iv, 1 + SALT_BYTES)
  out.set(cipher, 1 + SALT_BYTES + IV_BYTES)
  return Buffer.from(out).toString('base64')
}

async function decryptV1(encrypted: string, passphrase: string): Promise<string | null> {
  const combined = Buffer.from(encrypted, 'base64')
  if (combined.length < 1 + SALT_BYTES + IV_BYTES + 16) return null
  if (combined[0] !== STACKS_CRYPT_V1) return null

  const salt = new Uint8Array(combined.subarray(1, 1 + SALT_BYTES))
  const iv = new Uint8Array(combined.subarray(1 + SALT_BYTES, 1 + SALT_BYTES + IV_BYTES))
  const cipher = new Uint8Array(combined.subarray(1 + SALT_BYTES + IV_BYTES))

  // Do NOT populate the derived-key cache until AES-GCM tag verification succeeds,
  // preventing unauthenticated/forged salts from evicting legitimate cached keys.
  const { key, cacheId, fromCache } = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS_V1, { cacheOnMiss: false })

  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher)

    if (!fromCache) {
      storeDerivedKeyInCache(cacheId, key)
    }

    return new TextDecoder().decode(plain)
  }
  catch {
    return null
  }
}

export interface DecryptOptions {
  key?: string
  previousKeys?: readonly string[]
  /**
   * Opt in to legacy `ts-security-crypto` PBKDF2 fallback when a ciphertext
   * begins with a V2 (`0x02`) envelope byte. Defaults to `false` to prevent
   * PBKDF2 CPU amplification on forged or wrong-key V2 ciphertexts.
   */
  allowLegacyFallbackForV2?: boolean
  /**
   * Opt in to legacy `ts-security-crypto` PBKDF2 fallback when a ciphertext
   * begins with a V1 (`0x01`) envelope byte. Defaults to `false` to prevent
   * extra 200k-iteration PBKDF2 amplification after a failed V1 decrypt.
   */
  allowLegacyFallbackForV1?: boolean
}

/**
 * Parse comma-separated previous application keys from `process.env.APP_PREVIOUS_KEYS`
 * (or an explicit list), trimming whitespace and omitting empty segments.
 */
function getPreviousAppKeys(explicitKeys?: readonly string[]): string[] {
  if (explicitKeys !== undefined) {
    return explicitKeys
      .map(key => key.trim())
      .filter(Boolean)
  }

  const raw = process.env.APP_PREVIOUS_KEYS

  if (raw !== undefined) {
    return raw
      .split(',')
      .map(key => key.trim())
      .filter(Boolean)
  }

  const configured = (config.app as { previousKeys?: string | string[] } | undefined)?.previousKeys
  if (Array.isArray(configured)) {
    return configured.map(key => String(key).trim()).filter(Boolean)
  }

  if (typeof configured === 'string') {
    return configured.split(',').map(key => key.trim()).filter(Boolean)
  }

  return []
}

function resolvePrimaryKey(customKey?: string): string {
  const passphrase = customKey || process.env.APP_KEY || config.app.key

  if (!passphrase)
    throw new Error('APP_KEY is not defined')

  return passphrase
}

function parseDecryptArgs(
  customPassphraseOrOptions?: string | DecryptOptions,
  options?: { previousKeys?: readonly string[], allowLegacyFallbackForV2?: boolean, allowLegacyFallbackForV1?: boolean },
): { primaryKey: string, previousKeys: string[], allowLegacyFallbackForV2: boolean, allowLegacyFallbackForV1: boolean } {
  if (typeof customPassphraseOrOptions === 'object' && customPassphraseOrOptions !== null) {
    const primaryKey = resolvePrimaryKey(customPassphraseOrOptions.key)
    const previousKeys = customPassphraseOrOptions.previousKeys !== undefined
      ? getPreviousAppKeys(customPassphraseOrOptions.previousKeys)
      : customPassphraseOrOptions.key !== undefined
        ? []
        : getPreviousAppKeys()
    return {
      primaryKey,
      previousKeys,
      allowLegacyFallbackForV2: customPassphraseOrOptions.allowLegacyFallbackForV2 === true,
      allowLegacyFallbackForV1: customPassphraseOrOptions.allowLegacyFallbackForV1 === true,
    }
  }

  const customPassphrase = customPassphraseOrOptions
  const primaryKey = resolvePrimaryKey(customPassphrase)
  const allowLegacyFallbackForV2 = options?.allowLegacyFallbackForV2 === true
  const allowLegacyFallbackForV1 = options?.allowLegacyFallbackForV1 === true

  if (options?.previousKeys !== undefined) {
    return { primaryKey, previousKeys: getPreviousAppKeys(options.previousKeys), allowLegacyFallbackForV2, allowLegacyFallbackForV1 }
  }

  // When using the default APP_KEY (no explicit custom passphrase), fall back
  // to APP_PREVIOUS_KEYS automatically for seamless key rotation.
  const previousKeys = customPassphrase !== undefined ? [] : getPreviousAppKeys()
  return { primaryKey, previousKeys, allowLegacyFallbackForV2, allowLegacyFallbackForV1 }
}

function hasValidV2EnvelopePrefix(encrypted: string): boolean {
  const combined = Buffer.from(encrypted, 'base64')
  return combined.length >= 1 + SALT_BYTES + IV_BYTES + 16 && combined[0] === STACKS_CRYPT_V2
}

function hasValidV1EnvelopePrefix(encrypted: string): boolean {
  const combined = Buffer.from(encrypted, 'base64')
  return combined.length >= 1 + SALT_BYTES + IV_BYTES + 16 && combined[0] === STACKS_CRYPT_V1
}

async function decryptWithSingleKey(
  encrypted: string,
  passphrase: string,
  allowLegacyFallbackForV2 = false,
  allowLegacyFallbackForV1 = false,
): Promise<string> {
  const normalized = normalizePassphrase(passphrase)

  // Newest format first. Each branch returns null on a version-byte mismatch
  // without deriving anything, so reading a V2 ciphertext never pays V1's
  // 600k iterations.
  const keyMaterial = randomKeyMaterial(passphrase)

  if (keyMaterial) {
    const v2 = await decryptV2(encrypted, keyMaterial)
    if (v2 !== null) return v2
  }

  // Avoid PBKDF2 amplification (200k iterations across legacy fallbacks) when
  // the input carries a valid V2 envelope header unless explicitly opted in.
  if (!allowLegacyFallbackForV2 && hasValidV2EnvelopePrefix(encrypted)) {
    throw new Error('Failed to decrypt V2 ciphertext')
  }

  const v1 = await decryptV1(encrypted, normalized)
  if (v1 !== null) return v1

  // Block legacy PBKDF2 fallback (200k extra iterations) for V1-header ciphertexts
  // unless explicitly opted in.
  if (!allowLegacyFallbackForV1 && hasValidV1EnvelopePrefix(encrypted)) {
    throw new Error('Failed to decrypt V1 ciphertext')
  }

  // Legacy fallback for ciphertexts produced before stacksjs/stacks#1866
  // by ts-security-crypto (100k PBKDF2, no version byte, format
  // [salt 16][iv 12][cipher N + 16-byte GCM tag]). Skip PBKDF2 entirely when
  // the input is not valid base64 or shorter than the minimum AES-GCM frame.
  const decodedLegacy = Buffer.from(encrypted, 'base64')
  if (decodedLegacy.length < SALT_BYTES + IV_BYTES + 16) {
    throw new Error('Failed to decrypt ciphertext: invalid or truncated payload')
  }

  try {
    return await cryptoDecrypt(encrypted, normalized)
  }
  catch (firstErr) {
    // Even older fallback: rows encrypted before stacksjs/stacks#1861
    // M-10 used the un-normalized `base64:…` passphrase. Try that once
    // before giving up so any in-flight data survives the upgrade.
    if (normalized !== passphrase) {
      try {
        return await cryptoDecrypt(encrypted, passphrase)
      }
      catch { /* fall through to the original error */ }
    }

    throw firstErr
  }
}

async function encrypt(message: string, customPassphrase?: string): Promise<string> {
  if (!message && message !== '') {
    throw new Error('encrypt() requires a string message')
  }

  const passphrase = resolvePrimaryKey(customPassphrase)

  // A random app key takes the V2 (HKDF) path; a passphrase keeps V1's
  // stretching. Both older formats continue to decrypt.
  const keyMaterial = randomKeyMaterial(passphrase)
  if (keyMaterial)
    return await encryptV2(message, keyMaterial)

  return await encryptV1(message, normalizePassphrase(passphrase))
}

async function decrypt(
  encrypted: string,
  customPassphraseOrOptions?: string | DecryptOptions,
  options?: { previousKeys?: readonly string[], allowLegacyFallbackForV2?: boolean, allowLegacyFallbackForV1?: boolean },
): Promise<string> {
  if (!encrypted) {
    throw new Error('decrypt() requires a non-empty encrypted string')
  }

  const { primaryKey, previousKeys, allowLegacyFallbackForV2, allowLegacyFallbackForV1 } = parseDecryptArgs(customPassphraseOrOptions, options)

  let primaryError: unknown

  try {
    return await decryptWithSingleKey(encrypted, primaryKey, allowLegacyFallbackForV2, allowLegacyFallbackForV1)
  }
  catch (err) {
    primaryError = err
  }

  for (const previousKey of previousKeys) {
    if (previousKey === primaryKey) continue

    try {
      return await decryptWithSingleKey(encrypted, previousKey, allowLegacyFallbackForV2, allowLegacyFallbackForV1)
    }
    catch {
      // Try the next previous key in order.
    }
  }

  throw primaryError
}

/**
 * Returns `true` if `encrypted` fails decryption under the primary APP_KEY
 * but decrypts cleanly under one of the previous keys (`APP_PREVIOUS_KEYS` or
 * `options.previousKeys`), indicating the value should be re-encrypted with
 * the primary key on read.
 */
async function needsReencryption(
  encrypted: string,
  customPassphraseOrOptions?: string | DecryptOptions,
  options?: { previousKeys?: readonly string[], allowLegacyFallbackForV2?: boolean, allowLegacyFallbackForV1?: boolean },
): Promise<boolean> {
  if (!encrypted) {
    return false
  }

  const { primaryKey, previousKeys, allowLegacyFallbackForV2, allowLegacyFallbackForV1 } = parseDecryptArgs(customPassphraseOrOptions, options)
  if (previousKeys.length === 0) {
    return false
  }

  try {
    await decryptWithSingleKey(encrypted, primaryKey, allowLegacyFallbackForV2, allowLegacyFallbackForV1)
    return false
  }
  catch {
    // Primary key did not decrypt it; check previous keys.
  }

  for (const previousKey of previousKeys) {
    if (previousKey === primaryKey) continue

    try {
      await decryptWithSingleKey(encrypted, previousKey, allowLegacyFallbackForV2, allowLegacyFallbackForV1)
      return true
    }
    catch {
      // Continue trying remaining previous keys.
    }
  }

  return false
}

// Re-export pre-existing helpers from ts-security-crypto so callers
// that imported them from `@stacksjs/security` keep working.
export { decrypt, encrypt, getPreviousAppKeys, needsReencryption }
export { cryptoEncrypt as legacyEncrypt }
