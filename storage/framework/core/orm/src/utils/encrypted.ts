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
 * A value that does not decrypt, because there is no app key, the key is not
 * the one it was encrypted with, or the stored value was changed, is an
 * `EncryptedAttributeError` (stacksjs/stacks#3615). It is logged and handed
 * to the error reporter, so a replaced key cannot go unnoticed. Under a
 * compliance profile, or with `database.encryptedAttributes.throwOnDecryptFailure`
 * on, the read then throws it; otherwise the value reads as `null`. Reading
 * the value as `null` does not change it: a model saved after such a read
 * leaves the stored value alone.
 *
 * A value without the `enc:` envelope was written before the attribute was
 * encrypted, and reads as it is.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { complianceDefault, config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { snakeCase } from '@stacksjs/strings'
import { loadOptionalPackage } from './optional-import'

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

  _cachedKey = deriveKey(raw)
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
  _cachedKey = deriveKey(raw)
  return _cachedKey
}

function deriveKey(raw: string): Buffer {
  return createHash('sha256').update(raw).digest()
}

function previousAttributeKeys(): Buffer[] {
  const configured = (config.app as { previousKeys?: string | string[] } | undefined)?.previousKeys
  const candidates = process.env.APP_PREVIOUS_KEYS ?? configured ?? []
  const keys = typeof candidates === 'string' ? candidates.split(',') : candidates
  return keys.map(key => key.trim()).filter(Boolean).map(deriveKey)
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
export function encryptValueInPlace(value: unknown, sensitiveField?: string): unknown | Promise<unknown> {
  if (value == null) return value
  if (sensitiveField && typeof value !== 'string')
    throw new TypeError(`[orm] Sensitive attribute '${sensitiveField}' requires a string or null.`)
  if (isEncrypted(value)) return value
  if (typeof value !== 'string') return value

  const key = getKeyNow()
  return key ? encryptWith(value, key) : encryptValue(value)
}

function encryptWith(value: string, key: Buffer | null): string {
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
 * Why a value of an `encrypted` attribute could not be decrypted.
 *
 * - `no-key`: no app key is set.
 * - `wrong-key`: AES-GCM refused the value. Either it was encrypted under
 *   another app key, as after `APP_KEY` is replaced, or it was changed after
 *   it was encrypted. The cipher cannot tell the two apart.
 * - `malformed`: the stored value is not a whole `enc:` envelope.
 */
export type DecryptFailureReason = 'no-key' | 'wrong-key' | 'malformed'

/** Where a value was read from, for the message of the error it fails with. */
export interface DecryptSource {
  model?: string
  table?: string
  attribute?: string
}

const EXPLANATIONS: Record<DecryptFailureReason, string> = {
  'no-key': 'no app key is set (APP_KEY)',
  'wrong-key': 'the app key is not the one it was encrypted with, or the stored value was changed',
  'malformed': 'the stored value is not a complete encrypted value',
}

function describeSource(source: DecryptSource): string {
  const owner = source.model ?? source.table
  if (owner && source.attribute) return `${owner}.${source.attribute}`
  if (source.attribute) return `the encrypted attribute "${source.attribute}"`

  return 'an encrypted attribute'
}

/**
 * A value of an attribute marked `encrypted` that could not be decrypted
 * (stacksjs/stacks#3615).
 *
 * It is logged and reported either way. Under a compliance profile, or with
 * `database.encryptedAttributes.throwOnDecryptFailure` on, the read throws
 * it; otherwise the value reads as `null`. The message names the model and
 * the attribute, never the value or the key.
 */
export class EncryptedAttributeError extends Error {
  readonly reason: DecryptFailureReason
  readonly model: string | undefined
  readonly table: string | undefined
  readonly attribute: string | undefined

  constructor(reason: DecryptFailureReason, source: DecryptSource = {}, options?: { cause?: unknown }) {
    super(`[orm] ${describeSource(source)} could not be decrypted: ${EXPLANATIONS[reason]}.`, options)
    this.name = 'EncryptedAttributeError'
    this.reason = reason
    this.model = source.model
    this.table = source.table
    this.attribute = source.attribute
  }
}

/**
 * Whether a value that does not decrypt fails the read: the app's
 * `database.encryptedAttributes.throwOnDecryptFailure` when it set one, on
 * under a compliance profile, and off otherwise.
 */
function throwsOnDecryptFailure(): boolean {
  const explicit = config.database?.encryptedAttributes?.throwOnDecryptFailure
  return complianceDefault('throwOnDecryptFailure', typeof explicit === 'boolean' ? explicit : undefined, false)
}

// A replaced key fails every row of every read. Each failure is logged, but
// the reporter hears about an attribute once a minute, not once for each row.
const REPORT_EVERY_MS = 60_000
const lastReported = new Map<string, number>()

function reportFailure(error: EncryptedAttributeError): void {
  const key = `${error.table ?? error.model ?? ''}.${error.attribute ?? ''}:${error.reason}`
  const now = Date.now()
  const last = lastReported.get(key)
  if (last !== undefined && now >= last && now - last < REPORT_EVERY_MS) return

  lastReported.set(key, now)
  // The error reporter is an optional peer of the ORM, loaded when a value
  // first fails, so an app bundle that never meets one does not carry it.
  void loadOptionalPackage<typeof import('@stacksjs/error-handling')>('@stacksjs/error-handling')
    .then(({ report }) => report(error, { model: error.model, table: error.table, attribute: error.attribute, reason: error.reason }))
    .catch(() => { /* reporting must never fail the read it reports on */ })
}

/**
 * A value that did not decrypt: logged and reported, then thrown when the app
 * asks for that and read as null otherwise. It is reported here even when it
 * is thrown, because a caller that catches it, as the generated API does to
 * answer 500, may only log it.
 */
function failed(reason: DecryptFailureReason, source: DecryptSource | undefined, cause?: unknown): null {
  const error = new EncryptedAttributeError(reason, source, cause === undefined ? undefined : { cause })
  log.warn(error.message)
  reportFailure(error)
  if (throwsOnDecryptFailure()) throw error

  return null
}

/**
 * Decrypt an `enc:`-prefixed value. Plaintext (no prefix) passes through
 * unchanged so the trait works against rows written before the column
 * was marked encrypted.
 *
 * A value that does not decrypt is reported as an `EncryptedAttributeError`,
 * which is thrown under a compliance profile; without one the value reads as
 * `null`. `source` names the model and attribute in that error.
 *
 * @example
 * ```ts
 * const ssn = await decryptValue(row.ssn, { model: 'Patient', attribute: 'ssn' })
 * ```
 */
export async function decryptValue(value: unknown, source?: DecryptSource): Promise<unknown> {
  if (value == null) return value
  if (typeof value !== 'string') return value
  if (!value.startsWith(PREFIX)) return value // pre-encryption legacy rows

  return decryptEnvelope(value, await getKey(), source)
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
export function decryptValueInPlace(value: unknown, source?: DecryptSource): unknown | Promise<unknown> {
  if (value == null) return value
  if (typeof value !== 'string') return value
  if (!value.startsWith(PREFIX)) return value

  const key = getKeyNow()
  return key ? decryptEnvelope(value, key, source) : decryptValue(value, source)
}

function envelopeParts(value: string): { iv: Buffer, tag: Buffer, ciphertext: Buffer } | undefined {
  const parts = value.split(':')
  const [, ivB64, tagB64, ctB64] = parts
  if (parts.length !== 4 || !ivB64 || !tagB64 || ctB64 === undefined) return

  const iv = Buffer.from(ivB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  if (iv.length !== IV_LEN || tag.length !== AUTH_TAG_LEN) return

  return { iv, tag, ciphertext: Buffer.from(ctB64, 'base64') }
}

function decryptWith(parts: NonNullable<ReturnType<typeof envelopeParts>>, key: Buffer): string {
  const decipher = createDecipheriv(ALGO, key, parts.iv)
  decipher.setAuthTag(parts.tag)
  return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]).toString('utf8')
}

function decryptEnvelope(value: string, key: Buffer | null, source: DecryptSource | undefined): unknown {
  if (!key) return failed('no-key', source)

  const parts = envelopeParts(value)
  if (!parts) return failed('malformed', source)

  try {
    return decryptWith(parts, key)
  }
  catch (cause) {
    for (const previous of previousAttributeKeys()) {
      if (previous.equals(key)) continue

      try { return decryptWith(parts, previous) }
      catch { /* try the next key */ }
    }

    return failed('wrong-key', source, cause)
  }
}

/** Rewrite an encrypted attribute only when a previous key authenticated it. */
export function reencryptAttribute(value: string, currentKey: string, previousKeys: readonly string[]): string | undefined {
  if (!value.startsWith(PREFIX)) return

  const parts = envelopeParts(value)
  if (!parts) throw new EncryptedAttributeError('malformed')

  const primary = deriveKey(currentKey)

  try {
    decryptWith(parts, primary)
    return
  }
  catch { /* the value may use a previous key */ }

  for (const previous of previousKeys) {
    if (previous === currentKey) continue

    let plaintext: string
    try { plaintext = decryptWith(parts, deriveKey(previous)) }
    catch { continue }
    return encryptWith(plaintext, primary)
  }

  throw new EncryptedAttributeError('wrong-key')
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
  sensitiveFields?: ReadonlySet<string>,
): Promise<Record<string, unknown>> {
  if (!row || typeof row !== 'object' || encryptedKeys.length === 0) return row

  const out = { ...row }

  for (const key of encryptedKeys) {
    if (key in out) out[key] = await encryptValueInPlace(out[key], sensitiveFields?.has(key) ? key : undefined)
  }

  return out
}

/**
 * Walk a row's attributes, decrypting each key listed in `encryptedKeys`
 * after read. Mirror of `encryptRowForWrite()`. `source` names the model and
 * table in the error a value that does not decrypt fails with.
 *
 * @example
 * ```ts
 * const row = await db.selectFrom('users').selectAll().executeTakeFirst()
 * const decrypted = await decryptRowForRead(row, ['ssn'], { model: 'User', table: 'users' })
 * ```
 */
export async function decryptRowForRead(
  row: Record<string, unknown>,
  encryptedKeys: ReadonlyArray<string>,
  source?: Omit<DecryptSource, 'attribute'>,
): Promise<Record<string, unknown>> {
  if (!row || typeof row !== 'object' || encryptedKeys.length === 0) return row

  const out = { ...row }

  for (const key of encryptedKeys) {
    if (key in out) out[key] = await decryptValue(out[key], { ...source, attribute: key })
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
  definition: { attributes?: Readonly<Record<string, unknown>> },
): string[] {
  const attrs = definition.attributes
  if (!attrs || typeof attrs !== 'object') return []

  const out: string[] = []

  for (const [name, def] of Object.entries(attrs)) {
    if (def && typeof def === 'object' && ((def as { encrypted?: unknown }).encrypted === true || (def as { sensitive?: unknown }).sensitive === true)) out.push(name)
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
interface TableEncryption {
  model: string
  columns: Map<string, string>
  sensitive: Set<string>
}

const encryptedByTable = new Map<string, TableEncryption>()

/** Called by `defineModel()`: `attributes` are the model's encrypted attribute names. */
export function registerEncryptedTable(table: string, model: string, attributes: ReadonlyArray<string>, sensitiveAttributes: ReadonlyArray<string> = []): void {
  const columns = new Map<string, string>()

  for (const attribute of attributes) {
    const column = snakeCase(attribute)
    columns.set(column, column)
    columns.set(attribute, column)
  }

  encryptedByTable.set(table, { model, columns, sensitive: new Set(sensitiveAttributes.map(name => snakeCase(name))) })
}

function tableEncryption(table: string): TableEncryption {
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
  const { columns, sensitive } = tableEncryption(table)
  if (columns.size === 0 || !row || typeof row !== 'object') return row

  const out: Record<string, unknown> = { ...row }

  for (const key of Object.keys(out)) {
    const column = columns.get(key)
    if (column) out[key] = await encryptValueInPlace(out[key], sensitive.has(column) ? key : undefined)
  }

  return out as T
}

/**
 * `row`, read through the query builder, with every encrypted column of
 * `table` decrypted. Keys may be column or attribute names. Returns a copy.
 * A value that does not decrypt fails as it does in `decryptValue()`: it is
 * reported, and throws under a compliance profile or reads as null without
 * one.
 *
 * @example
 * ```ts
 * const account = await decryptRow('social_accounts', await db.selectFrom('social_accounts').where('id', '=', id).selectAll().executeTakeFirst())
 * ```
 */
export async function decryptRow<T extends Record<string, unknown> | null | undefined>(table: string, row: T): Promise<T> {
  const { model, columns } = tableEncryption(table)
  if (columns.size === 0 || !row || typeof row !== 'object') return row

  const out: Record<string, unknown> = { ...row }

  for (const key of Object.keys(out)) {
    if (columns.has(key)) out[key] = await decryptValue(out[key], { model, table, attribute: key })
  }

  return out as T
}

/** `decryptRow()` for every row of a query-builder result. */
export async function decryptRows<T extends Record<string, unknown>>(table: string, rows: ReadonlyArray<T>): Promise<T[]> {
  return Promise.all(rows.map(row => decryptRow(table, row)))
}
