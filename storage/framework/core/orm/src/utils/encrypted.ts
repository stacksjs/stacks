/**
 * Encrypted-attribute helpers.
 *
 * Used by `define-model.ts` when a model declares
 * `attributes: { ssn: { type: 'string', encrypted: true } }` to transparently
 * encrypt on write and decrypt on read.
 *
 * ### Cipher format
 *
 * Stored values use a self-describing string so raw DB dumps are obvious:
 *
 * ```
 * enc:<iv-base64>:<auth-tag-base64>:<ciphertext-base64>
 * ```
 *
 * The `enc:` prefix doubles as an idempotency marker — passing an already-
 * encrypted value back through `encryptValue()` returns it unchanged. This
 * makes backfill migrations safer: re-running an encrypt loop is a no-op
 * instead of double-encrypting and corrupting the column.
 *
 * ### Algorithm
 *
 * AES-256-GCM with a fresh 12-byte IV per write. The key is derived from
 * the app key (config.app.key / APP_KEY) by SHA-256 hashing — this means
 * any APP_KEY length (the framework default is base64) yields a usable
 * 32-byte key.
 *
 * ### Failure mode
 *
 * `decryptValue()` deliberately swallows decrypt errors and returns null
 * after logging a warning. Reasons:
 *   - Key rotation: an old row encrypted under a previous APP_KEY will
 *     fail to decrypt, but failing the whole read would render the row
 *     unrecoverable. Returning null lets the app keep functioning while
 *     a re-encrypt job runs.
 *   - Mid-migration: a row written before the trait was on doesn't have
 *     the `enc:` prefix; we return it as-is rather than crash.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { log } from '@stacksjs/logging'
import { snakeCase } from '@stacksjs/strings'

const PREFIX = 'enc:'
const ALGO = 'aes-256-gcm'
const IV_LEN = 12 // GCM-recommended nonce length; ciphertext-derived key bytes are unaffected.

let _cachedKey: Buffer | null = null

/**
 * Resolve and cache the 32-byte encryption key derived from the app key.
 * Read order:
 *   1. `process.env.APP_KEY` (works in every runtime, including before
 *      `@stacksjs/config` has finished evaluating).
 *   2. `config.app.key` via lazy import (works inside the running app).
 *
 * The cache is keyed by the concrete key value — if APP_KEY is rotated at
 * runtime by an external mechanism the cache is intentionally NOT
 * invalidated automatically. This is the safer default: an attacker who
 * could flip APP_KEY mid-process could otherwise force every subsequent
 * read to use the new key and silently fail. Apps that genuinely rotate
 * keys at runtime should call `_clearEncryptedKeyCache()` themselves.
 */
/**
 * The key, when it can be had without waiting: already derived, or in the
 * environment, which is where a running app has it. `undefined` means the
 * config module has to be imported to find out, and that takes a turn.
 */
function getKeyNow(): Buffer | undefined {
  if (_cachedKey) return _cachedKey
  const raw = process.env.APP_KEY
  if (!raw) return undefined
  _cachedKey = createHash('sha256').update(raw).digest()
  return _cachedKey
}

async function getKey(): Promise<Buffer | null> {
  if (_cachedKey) return _cachedKey
  let raw: string | undefined = process.env.APP_KEY
  if (!raw) {
    try {
      const cfg = await import('@stacksjs/config').catch(() => null)
      raw = cfg?.config?.app?.key as string | undefined
    }
    catch { /* config not available — fall through to null */ }
  }
  if (!raw) return null
  // SHA-256 deterministically produces 32 bytes regardless of APP_KEY's
  // own length / encoding (base64, hex, raw). Same input → same key.
  _cachedKey = createHash('sha256').update(raw).digest()
  return _cachedKey
}

/**
 * Internal escape hatch for tests / key-rotation flows that need to force
 * the next read to re-derive the key from APP_KEY. Not exported from the
 * package barrel on purpose.
 */
export function _clearEncryptedKeyCache(): void {
  _cachedKey = null
}

/**
 * Returns true iff `value` is a string that already carries the
 * `enc:` envelope. Used by both the encrypt and decrypt paths to make
 * each idempotent.
 *
 * @example
 * ```ts
 * isEncrypted('enc:AAA:BBB:CCC') // → true
 * isEncrypted('plain string')    // → false
 * ```
 */
const AUTH_TAG_LEN = 16
const BASE64_PART = /^[A-Za-z0-9+/]*={0,2}$/

export function isEncrypted(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(PREFIX))
    return false
  const parts = value.split(':')
  if (parts.length !== 4)
    return false
  const [, ivB64, tagB64, ctB64] = parts
  if (!ivB64 || !tagB64 || ctB64 === undefined)
    return false
  if (!BASE64_PART.test(ivB64) || !BASE64_PART.test(tagB64) || !BASE64_PART.test(ctB64))
    return false
  return Buffer.from(ivB64, 'base64').length === IV_LEN
    && Buffer.from(tagB64, 'base64').length === AUTH_TAG_LEN
}

/**
 * Encrypt a value with AES-256-GCM under the app key. Idempotent: an
 * already-prefixed value is returned untouched, so backfill jobs that
 * run twice don't double-encrypt.
 *
 * @example
 * ```ts
 * const ciphertext = await encryptValue('123-45-6789')
 * // → 'enc:<iv>:<tag>:<ciphertext>'
 * ```
 */
export async function encryptValue(value: unknown): Promise<unknown> {
  if (value == null) return value
  if (isEncrypted(value)) return value
  // Only strings get encrypted; numbers/booleans/etc. would lose their type
  // through stringification. Callers who need to encrypt a JSON blob should
  // pre-stringify it themselves.
  if (typeof value !== 'string') return value
  return encryptWith(value, await getKey())
}

/**
 * `encryptValue`, answering in place when the key is at hand (see
 * `decryptValueInPlace`): a write to an encrypted column does not have to wait
 * for a cipher that is synchronous.
 */
export function encryptValueInPlace(value: unknown): unknown | Promise<unknown> {
  if (value == null) return value
  if (isEncrypted(value)) return value
  if (typeof value !== 'string') return value
  const key = getKeyNow()
  return key ? encryptWith(value, key) : encryptValue(value)
}

function encryptWith(value: string, key: Buffer | null): unknown {
  if (!key) {
    throw new Error('[orm] encrypted attribute: APP_KEY is not set - refusing to store encrypted attribute in plaintext')
  }

  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`
}

/**
 * Decrypt an `enc:`-prefixed value. Plaintext (no prefix) passes through
 * unchanged so the trait works against rows written before the column
 * was marked encrypted.
 *
 * Returns `null` on any decrypt failure (after logging) so a corrupted /
 * key-rotated row doesn't bring down the whole read path.
 *
 * @example
 * ```ts
 * const ssn = await decryptValue(row.ssn) // null if undecryptable
 * ```
 */
export async function decryptValue(value: unknown): Promise<unknown> {
  if (value == null) return value
  if (typeof value !== 'string') return value
  if (!isEncrypted(value)) return value // pre-encryption legacy rows
  return decryptEnvelope(value, await getKey())
}

/**
 * `decryptValue`, answering in place when it can.
 *
 * A model read returns its value where it is written, and a read of an
 * encrypted column should not be the exception. The cipher is synchronous;
 * only finding the key ever waited, and in a running app the key is in the
 * environment. So this returns the plaintext directly whenever the key is at
 * hand, and a promise of it only when the config module has to be loaded to
 * find one.
 */
export function decryptValueInPlace(value: unknown): unknown | Promise<unknown> {
  if (value == null) return value
  if (typeof value !== 'string') return value
  if (!isEncrypted(value)) return value
  const key = getKeyNow()
  return key ? decryptEnvelope(value, key) : decryptValue(value)
}

function decryptEnvelope(value: string, key: Buffer | null): unknown {
  try {
    if (!key) {
      log.warn('[orm] encrypted attribute: APP_KEY not set - cannot decrypt')
      return null
    }
    const parts = value.split(':')
    if (parts.length !== 4) {
      log.warn('[orm] encrypted attribute: malformed envelope, returning null')
      return null
    }
    const [, ivB64, tagB64, ctB64] = parts
    if (!ivB64 || !tagB64 || ctB64 === undefined) {
      log.warn('[orm] encrypted attribute: malformed envelope, returning null')
      return null
    }
    const iv = Buffer.from(ivB64, 'base64')
    const tag = Buffer.from(tagB64, 'base64')
    if (iv.length !== IV_LEN || tag.length !== AUTH_TAG_LEN) {
      log.warn('[orm] encrypted attribute: invalid IV or auth tag length, returning null')
      return null
    }
    const ct = Buffer.from(ctB64, 'base64')
    const decipher = createDecipheriv(ALGO, key, iv)
    decipher.setAuthTag(tag)
    const pt = Buffer.concat([decipher.update(ct), decipher.final()])
    return pt.toString('utf8')
  }
  catch (err) {
    // GCM auth failures throw here — most commonly because APP_KEY was
    // rotated after the row was written. We log + null instead of throwing
    // so the rest of the read survives; a re-encrypt job can heal these
    // rows on next save.
    log.warn('[orm] encrypted attribute: decrypt failed (key rotation? corrupted ciphertext?)', { error: err })
    return null
  }
}

/**
 * Walk a row's attributes, encrypting each key listed in `encryptedKeys`
 * before write. Mutates a shallow copy of the row, not the original — so
 * caller-side debug dumps still see the plaintext value.
 *
 * @example
 * ```ts
 * const safe = await encryptRowForWrite({ name, ssn: '...' }, ['ssn'])
 * await db.insertInto('users').values(safe).execute()
 * ```
 */
export async function encryptRowForWrite(
  row: Record<string, unknown>,
  encryptedKeys: ReadonlyArray<string>,
): Promise<Record<string, unknown>> {
  if (!row || typeof row !== 'object' || encryptedKeys.length === 0) return row
  const out = { ...row }
  for (const key of encryptedKeys) {
    if (key in out) out[key] = await encryptValue(out[key])
  }
  return out
}

/**
 * Walk a row's attributes, decrypting each key listed in `encryptedKeys`
 * after read. Mirror of `encryptRowForWrite()`.
 *
 * @example
 * ```ts
 * const row = await db.selectFrom('users').selectAll().executeTakeFirst()
 * const decrypted = await decryptRowForRead(row, ['ssn'])
 * ```
 */
export async function decryptRowForRead(
  row: Record<string, unknown>,
  encryptedKeys: ReadonlyArray<string>,
): Promise<Record<string, unknown>> {
  if (!row || typeof row !== 'object' || encryptedKeys.length === 0) return row
  const out = { ...row }
  for (const key of encryptedKeys) {
    if (key in out) out[key] = await decryptValue(out[key])
  }
  return out
}

/**
 * Extract the list of attribute names that have `encrypted: true` from a
 * model definition's `attributes` block. Returns `[]` for models without
 * any encrypted columns so callers don't need to guard.
 *
 * @example
 * ```ts
 * const keys = collectEncryptedAttributes({
 *   attributes: { ssn: { type: 'string', encrypted: true }, name: { type: 'string' } },
 * })
 * // → ['ssn']
 * ```
 */
export function collectEncryptedAttributes(
  definition: { attributes?: Record<string, { encrypted?: boolean } & Record<string, unknown>> },
): string[] {
  const attrs = definition.attributes
  if (!attrs || typeof attrs !== 'object') return []
  const out: string[] = []
  for (const [name, def] of Object.entries(attrs)) {
    if (def && typeof def === 'object' && def.encrypted === true) out.push(name)
  }
  return out
}

/**
 * Every table a model defines, and which of its columns are encrypted, as
 * `defineModel()` registers them.
 *
 * A model's `encrypted: true` attributes are encrypted on the model's own
 * writes, but code that writes through the query builder
 * (`db.insertInto('table').values(row)`) bypassed that and stored plaintext,
 * and the query builder has no row hooks to put it back on the path
 * (stacksjs/stacks#3359). These maps are what `encryptRow()` and
 * `decryptRow()` read.
 */
const encryptedByTable = new Map<string, { model: string, columns: Map<string, string> }>()

/** Called by `defineModel()`: `attributes` are the model's encrypted attribute names. */
export function registerEncryptedTable(table: string, model: string, attributes: ReadonlyArray<string>): void {
  const columns = new Map<string, string>()
  for (const attribute of attributes) {
    const column = snakeCase(attribute)
    columns.set(column, column)
    columns.set(attribute, column)
  }
  encryptedByTable.set(table, { model, columns })
}

function tableEncryption(table: string): { model: string, columns: Map<string, string> } {
  const entry = encryptedByTable.get(table)
  if (!entry) {
    throw new Error(
      `[orm] encryptRow/decryptRow: no model defines the table "${table}" in this process, so its encrypted columns are unknown. `
      + 'Import the model before writing or reading its rows through the query builder.',
    )
  }
  return entry
}

/**
 * The encrypted columns of `table`, in their database spelling. Throws for a
 * table no loaded model defines, rather than answering "none" and letting a
 * write go out in plaintext.
 */
export function encryptedColumns(table: string): string[] {
  return [...new Set(tableEncryption(table).columns.values())]
}

/**
 * `row` with every encrypted column of `table` encrypted, ready for the query
 * builder. Keys may be column names (`api_token`) or attribute names
 * (`apiToken`). Idempotent, like `encryptValue()`. Returns a copy.
 *
 * @example
 * ```ts
 * await db.insertInto('social_accounts').values(await encryptRow('social_accounts', { user_id, api_token })).execute()
 * ```
 */
export async function encryptRow<T extends Record<string, unknown>>(table: string, row: T): Promise<T> {
  const { columns } = tableEncryption(table)
  if (columns.size === 0 || !row || typeof row !== 'object') return row
  const out: Record<string, unknown> = { ...row }
  for (const key of Object.keys(out)) {
    if (columns.has(key)) out[key] = await encryptValue(out[key])
  }
  return out as T
}

/**
 * `row`, read through the query builder, with every encrypted column of
 * `table` decrypted. Keys may be column or attribute names. Returns a copy;
 * a value that fails to decrypt comes back null, as `decryptValue()` does.
 *
 * @example
 * ```ts
 * const account = await decryptRow('social_accounts', await db.selectFrom('social_accounts').where('id', '=', id).selectAll().executeTakeFirst())
 * ```
 */
export async function decryptRow<T extends Record<string, unknown> | null | undefined>(table: string, row: T): Promise<T> {
  const { columns } = tableEncryption(table)
  if (columns.size === 0 || !row || typeof row !== 'object') return row
  const out: Record<string, unknown> = { ...row }
  for (const key of Object.keys(out)) {
    if (columns.has(key)) out[key] = await decryptValue(out[key])
  }
  return out as T
}

/** `decryptRow()` for every row of a query-builder result. */
export async function decryptRows<T extends Record<string, unknown>>(table: string, rows: ReadonlyArray<T>): Promise<T[]> {
  return Promise.all(rows.map(row => decryptRow(table, row)))
}
