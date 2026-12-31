/**
 * Audit log trait helpers.
 *
 * When a model declares `traits: { useAudit: true }`, every create/update/delete
 * writes a row to the `model_audits` table capturing what changed, who changed
 * it, and when. The intent is to give apps a no-effort change log they can
 * surface in admin dashboards without rolling their own observers.
 *
 * The trait wires three things into the model:
 *   - `Model.create(...)`     → writes an `event: 'created'` audit row
 *   - `Model.update(id, ...)` → writes an `event: 'updated'` audit row with
 *                                old_values / new_values diff
 *   - `Model.delete(id)`      → writes an `event: 'deleted'` audit row with
 *                                the final pre-delete state. Plays nicely with
 *                                soft-deletes — it audits regardless of which
 *                                trait runs first.
 *
 * Sensitive fields (passwords, tokens, secrets) are stripped before logging
 * so the audit table never becomes a credential leak.
 *
 * ### `model_audits` table schema
 *
 * The trait expects (and the framework will create on first install) a table
 * shaped like this:
 *
 * ```sql
 * CREATE TABLE model_audits (
 *   id              INTEGER PRIMARY KEY AUTOINCREMENT,
 *   auditable_type  VARCHAR(255) NOT NULL,  -- e.g. 'User', 'Post'
 *   auditable_id    INTEGER NOT NULL,       -- PK of the audited row
 *   event           VARCHAR(32)  NOT NULL,  -- e.g. 'created', 'updated', 'deleted', 'read'
 *   old_values      TEXT,                   -- JSON, null on create
 *   new_values      TEXT,                   -- JSON, null on delete
 *   user_id         INTEGER,                -- nullable (CLI/cron audits have none)
 *   ip_address      VARCHAR(45),            -- client address from the router
 *   user_agent      VARCHAR(512),
 *   request_id      VARCHAR(100),
 *   created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 *   chain_seq       BIGINT UNIQUE,          -- its place in the hash chain
 *   chain_hash      VARCHAR(64)             -- SHA-256 over the previous hash and this row
 * );
 * CREATE INDEX idx_model_audits_lookup
 *   ON model_audits (auditable_type, auditable_id, created_at);
 * ```
 *
 * The migration that creates this table lives at
 * `storage/framework/core/database/src/custom/audits.ts`, and
 * `migrateAuditChains()` in `database/src/audit-chain.ts` adds the chain
 * columns (stacksjs/stacks#3611).
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { complianceProfile } from '@stacksjs/config/compliance'
import { parseSqlDateTime, sqlDateTime } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { assertSafeIdentifier } from '@stacksjs/query-builder'
import { snakeCase } from '@stacksjs/strings'
import type { ModelReadAuditOptions } from '@stacksjs/types'
import { resolveRequestTrailActorId, resolveTrailIp, resolveTrailRequestId, resolveTrailUserAgent, SENSITIVE_FIELD_PATTERNS } from './actor'
import type { TrailHooks } from './trail-scope'
import { inStaticTrailWrite, originalAttributes, runStaticTrailWrite } from './trail-scope'

const AUDITS_TABLE = 'model_audits'

/**
 * Module-level audit user override. Useful for queue jobs, CLI commands, and
 * cron tasks that have no associated HTTP request — set this once at the
 * top of the job and the same id is used for every audit row written during
 * the run. Cleared with `setAuditUser(null)`.
 */
const auditUserStorage = new AsyncLocalStorage<number | string | null>()
let _explicitAuditUserId: number | string | null = null

/**
 * Override the user id attached to subsequent audit rows. Useful in queue
 * workers, scheduled jobs, and CLI commands where there is no current HTTP
 * request to extract the user from. Pass `null` to clear the override and
 * fall back to the request-derived id.
 */
export function setAuditUser(id: number | string | null): void {
  _explicitAuditUserId = id
}

/**
 * Run `fn` with an async-context-isolated audit user id, safe under
 * concurrent HTTP requests and parallel queue jobs.
 */
export function withAuditUser<T>(id: number | string | null, fn: () => T): T {
  return auditUserStorage.run(id, fn)
}

/**
 * Resolve the user id to attach to an audit row. Priority order:
 *   1. The async-scoped override via `withAuditUser()` or explicit `setAuditUser()`.
 *   2. The current HTTP request's authed user.
 *   3. `null` — perfectly fine; the table column is nullable.
 */
async function resolveAuditUserId(): Promise<number | string | null> {
  const scoped = auditUserStorage.getStore()
  if (scoped !== undefined) return scoped
  if (_explicitAuditUserId != null) return _explicitAuditUserId

  return resolveRequestTrailActorId()
}

/**
 * Strip fields whose names match the sensitive-field denylist or the model's
 * hidden/encrypted attribute set. Returns a new object — never mutates the
 * input, since the caller is also using the original to write to the database.
 */
function redactSensitive(row: Record<string, unknown> | null | undefined, extraHidden?: ReadonlySet<string>): Record<string, unknown> | null {
  if (!row || typeof row !== 'object') return null

  const out: Record<string, unknown> = {}

  for (const [k, v] of Object.entries(row)) {
    if (SENSITIVE_FIELD_PATTERNS.some(rx => rx.test(k))) continue
    if (extraHidden?.has(k)) continue

    out[k] = v
  }

  return out
}

/**
 * Resolve a value down to its bare attribute bag. Stacks model instances
 * carry their data on `_attributes`; falling back to the value itself
 * lets callers pass already-plain rows (e.g. from `Model.find()` after
 * `toAttrs()`).
 */
function plainAttrs(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null

  const v = value as { _attributes?: Record<string, unknown> }
  if (v._attributes && typeof v._attributes === 'object') return { ...v._attributes }

  return { ...(value as Record<string, unknown>) }
}

/**
 * Compute the diff between an old and new row, returning only the keys that
 * actually changed. Used so an audit row's `old_values` / `new_values`
 * captures the meaningful delta, not the full table dump.
 */
function diffAttrs(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): { old: Record<string, unknown> | null, next: Record<string, unknown> | null } {
  if (!before || !after) return { old: before, next: after }
  const old: Record<string, unknown> = {}
  const next: Record<string, unknown> = {}
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const k of keys) {
    if (before[k] !== after[k]) {
      old[k] = before[k]
      next[k] = after[k]
    }
  }
  return { old, next }
}

function serializeAuditValues(values: Record<string, unknown> | null): string | null {
  return values === null
    ? null
    // eslint-disable-next-line pickier/no-unused-vars
    : JSON.stringify(values, (key, value) => typeof value === 'bigint' ? String(value) : value)
}

/**
 * Insert a single audit row, as the next link of the `model_audits` hash
 * chain (stacksjs/stacks#3611), so `buddy audit-log:verify` shows whether it was
 * later edited or deleted.
 *
 * **Error semantics** (stacksjs/stacks#1876 X-2):
 *   - Default: errors swallowed + logged. Auditing is best-effort.
 *     If the table is missing or the DB hiccupped, we don't abort
 *     the user's actual write that already succeeded.
 *   - With `traits.useAudit: { transactional: true }`: errors
 *     re-throw so the surrounding transaction rolls the user's
 *     write back. Use this for compliance scenarios (SOX, HIPAA)
 *     where a missing audit entry is itself a failure mode.
 *
 * Audited HTTP reads also require the audit to persist before returning data.
 */
async function writeAuditRow(payload: {
  auditable_type: string
  auditable_id: number | string
  event: 'created' | 'updated' | 'deleted' | 'restored' | 'read'
  old_values: Record<string, unknown> | null
  new_values: Record<string, unknown> | null
  user_id: number | string | null
}, required = false): Promise<void> {

  try {
    const { appendToAuditChain } = await import('@stacksjs/database/runtime')
    const ip = (await resolveTrailIp())?.slice(0, 45)
    const userAgent = resolveTrailUserAgent()
    const requestId = await resolveTrailRequestId()
    await appendToAuditChain(AUDITS_TABLE, {
      auditable_type: payload.auditable_type,
      auditable_id: payload.auditable_id,
      event: payload.event,
      old_values: serializeAuditValues(payload.old_values),
      new_values: serializeAuditValues(payload.new_values),
      user_id: payload.user_id,
      ...(ip && { ip_address: ip }),
      ...(userAgent && { user_agent: userAgent }),
      ...(requestId && { request_id: requestId }),
      created_at: sqlDateTime(),
    })
  }
  catch (err) {
    log.warn(`[orm] audit row write failed for ${payload.auditable_type}#${String(payload.auditable_id)} (${payload.event})`, { error: err })
    if (required) throw err
  }
}

/** Record an ORM-style audit for a write that needs its own database statements.
 * The caller runs both the write and this audit in the same transaction.
 */
export async function recordModelAudit(
  modelName: string,
  id: number | string | bigint,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): Promise<void> {
  if (!before && !after) return

  const { old, next } = diffAttrs(before, after)
  if (before && after && next && Object.keys(next).length === 0) return

  await writeAuditRow({
    auditable_type: modelName,
    auditable_id: String(id),
    event: before ? (after ? 'updated' : 'deleted') : 'created',
    old_values: redactSensitive(old),
    new_values: redactSensitive(next),
    user_id: await resolveAuditUserId(),
  }, true)
}

type ModelReadOperation = 'index' | 'show'

/** Resolve read auditing separately from the model's write audit trait. */
export function auditsModelReads(model: {
  audit?: ModelReadAuditOptions
  attributes?: Record<string, { sensitive?: boolean }>
}): boolean {

  return model.audit?.reads ?? (complianceProfile() === 'hipaa'
    && Object.values(model.attributes ?? {}).some(attribute => attribute?.sensitive === true))
}

/** Persist the identifiers actually returned, before releasing the HTTP response. */
export async function recordModelRead(modelName: string, operation: ModelReadOperation, ids: readonly unknown[]): Promise<void> {
  if (ids.length === 0) return

  const keys = new Set<string>()

  for (const id of ids) {
    if (typeof id !== 'number' && typeof id !== 'string' && typeof id !== 'bigint')
      throw new Error(`[orm] Cannot audit a ${modelName} read without a record identifier.`)

    keys.add(String(id))
  }

  const recordIds = [...keys]
  await writeAuditRow({
    auditable_type: modelName,
    auditable_id: recordIds[0]!,
    event: 'read',
    old_values: null,
    new_values: { operation, ids: recordIds },
    user_id: await resolveRequestTrailActorId(),
  }, true)
}

export type AuditTarget = Date | string | number

export interface AuditDiff {
  added: Record<string, unknown>
  removed: Record<string, unknown>
  changed: Record<string, { before: unknown, after: unknown }>
}

export interface RestoreToOptions {
  /** When true, return the computed diff without modifying the database or writing an audit row. */
  dryRun?: boolean
  /** Actor/user id attributed to the `'restored'` audit entry. */
  actor?: number | string | null
  /** Optional human-readable reason for the restoration. */
  reason?: string
}

export interface RestoreToResult {
  restored: boolean
  dryRun: boolean
  id: number | string
  before: Record<string, unknown> | null
  after: Record<string, unknown>
  diff: AuditDiff
  actor?: number | string | null
  reason?: string
}

export interface AuditHelpers {
  /**
   * Fetch the audit trail for a single row, newest first.
   *
   * @example
   * ```ts
   * const trail = await User.audits(userId)
   * for (const entry of trail) {
   *   console.log(entry.event, entry.created_at, entry.user_id)
   * }
   * ```
   */
  audits: (id: number | string) => Promise<Array<Record<string, unknown>>>
  /** Reconstruct the historical attribute snapshot of record `id` at a timestamp, audit id, or chain_seq. */
  at: (id: number | string, target: AuditTarget) => Promise<Record<string, unknown> | null>
  /** Compute a structured `{ added, removed, changed }` diff between two points in history. */
  diffAudits: (id: number | string, fromTarget: AuditTarget, toTarget: AuditTarget) => Promise<AuditDiff>
  /** Restore record `id` to its historical state at `target` (or preview when `dryRun: true`). */
  restoreTo: (id: number | string, target: AuditTarget, options?: RestoreToOptions) => Promise<RestoreToResult>
}

interface AuditCapableModel {
  name: string
  table?: string
  create?: (...args: unknown[]) => unknown
  update?: (...args: unknown[]) => unknown
  delete?: (...args: unknown[]) => unknown
  find?: (...args: unknown[]) => unknown
  softDelete?: (...args: unknown[]) => unknown
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false

    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }

    return true
  }

  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length) return false

  for (const k of keysA) {
    if (!Object.hasOwn(objB, k) || !deepEqual(objA[k], objB[k])) return false
  }

  return true
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null

  const parsed = typeof value === 'string' ? safeJsonParse(value) : value
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>
  }

  return null
}

function parseTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const t = value.getTime()
    return Number.isFinite(t) ? t : null
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }

  const sqlParsed = parseSqlDateTime(value)
  if (sqlParsed && Number.isFinite(sqlParsed.getTime())) return sqlParsed.getTime()

  if (typeof value === 'string') {
    const direct = new Date(value)
    if (Number.isFinite(direct.getTime())) return direct.getTime()
  }

  return null
}

async function fetchAuditHistoryAscending(modelName: string, id: number | string): Promise<Array<Record<string, unknown>>> {
  const { db } = await import('@stacksjs/database/runtime')
  const rows = await db
    .selectFrom(AUDITS_TABLE)
    .selectAll()
    .where('auditable_type', '=', modelName)
    .where('auditable_id', '=', id)
    .orderBy('id', 'asc')
    .execute()
  return (rows ?? []) as Array<Record<string, unknown>>
}

function selectAuditsUpToTarget(
  rows: Array<Record<string, unknown>>,
  target: AuditTarget,
): Array<Record<string, unknown>> {
  if (rows.length === 0) return []

  if (typeof target === 'number') {
    // 1) Exact match on audit row `id`
    const byIdIndex = rows.findIndex(r => Number(r.id) === target)
    if (byIdIndex >= 0) return rows.slice(0, byIdIndex + 1)

    // 2) Exact match on `chain_seq`
    const bySeqIndex = rows.findIndex(r => r.chain_seq != null && Number(r.chain_seq) === target)
    if (bySeqIndex >= 0) return rows.slice(0, bySeqIndex + 1)

    // 3) Epoch ms timestamp (> 10^11)
    if (target > 1e11) {
      return rows.filter((r) => {
        const ts = parseTimestampMs(r.created_at)
        return ts !== null && ts <= target
      })
    }

    // 4) Position <= target by `chain_seq` (when present) or `id`
    const hasChainSeq = rows.some(r => r.chain_seq != null)
    if (hasChainSeq) {
      return rows.filter(r => r.chain_seq != null && Number(r.chain_seq) <= target)
    }

    return rows.filter(r => Number(r.id) <= target)
  }

  const targetMs = parseTimestampMs(target)
  if (targetMs === null) {
    throw new RangeError(`[orm] Invalid audit target timestamp: ${String(target)}`)
  }

  return rows.filter((r) => {
    const ts = parseTimestampMs(r.created_at)
    return ts !== null && ts <= targetMs
  })
}

function replayAuditRows(rows: Array<Record<string, unknown>>): Record<string, unknown> | null {
  if (rows.length === 0) return null

  let state: Record<string, unknown> | null = null

  for (const row of rows) {
    const event = String(row.event ?? '')
    const oldValues = parseJsonObject(row.old_values)
    const newValues = parseJsonObject(row.new_values)

    if (event === 'created') {
      state = newValues ? { ...newValues } : {}
    }
    else if (event === 'updated') {
      if (state === null) {
        state = oldValues ? { ...oldValues } : {}
      }

      if (oldValues) {
        for (const k of Object.keys(oldValues)) {
          if (newValues && !(k in newValues)) {
            delete state[k]
          }
        }
      }

      if (newValues) {
        for (const [k, v] of Object.entries(newValues)) {
          if (v === undefined) delete state[k]
          else state[k] = v
        }
      }
    }
    else if (event === 'restored') {
      if (state === null) {
        state = newValues ? { ...newValues } : {}
      }
      else {
        if (oldValues) {
          for (const k of Object.keys(oldValues)) {
            if (newValues && !(k in newValues)) {
              delete state[k]
            }
          }
        }

        if (newValues) {
          for (const [k, v] of Object.entries(newValues)) {
            if (v === undefined) delete state[k]
            else state[k] = v
          }
        }
      }
    }
    else if (event === 'deleted') {
      state = null
    }
  }

  return state
}

/**
 * Compute a structured `{ added, removed, changed }` diff between two attribute snapshots.
 */
export function diffAuditSnapshots(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): AuditDiff {
  const added: Record<string, unknown> = {}
  const removed: Record<string, unknown> = {}
  const changed: Record<string, { before: unknown, after: unknown }> = {}

  if (!before && !after) return { added, removed, changed }

  if (!before && after) {
    for (const [k, v] of Object.entries(after)) added[k] = v
    return { added, removed, changed }
  }

  if (before && !after) {
    for (const [k, v] of Object.entries(before)) removed[k] = v
    return { added, removed, changed }
  }

  const keys = new Set([...Object.keys(before!), ...Object.keys(after!)])

  for (const key of keys) {
    const inBefore = Object.hasOwn(before!, key)
    const inAfter = Object.hasOwn(after!, key)

    if (!inBefore && inAfter) {
      added[key] = after![key]
    }
    else if (inBefore && !inAfter) {
      removed[key] = before![key]
    }
    else if (!deepEqual(before![key], after![key])) {
      changed[key] = { before: before![key], after: after![key] }
    }
  }

  return { added, removed, changed }
}

/**
 * Reconstruct the historical attribute snapshot of `modelName#id` at `target`
 * (a `Date`, ISO/SQL timestamp string, `model_audits.id`, or `chain_seq`).
 */
export async function auditAt(
  modelName: string,
  id: number | string,
  target: AuditTarget,
): Promise<Record<string, unknown> | null> {
  const rows = await fetchAuditHistoryAscending(modelName, id)
  const slice = selectAuditsUpToTarget(rows, target)
  return replayAuditRows(slice)
}

/**
 * Compute the structured diff for `modelName#id` between two historical targets.
 */
export async function diffAudits(
  modelName: string,
  id: number | string,
  fromTarget: AuditTarget,
  toTarget: AuditTarget,
): Promise<AuditDiff> {
  const [before, after] = await Promise.all([
    auditAt(modelName, id, fromTarget),
    auditAt(modelName, id, toTarget),
  ])
  return diffAuditSnapshots(before, after)
}

/**
 * Restore `modelName#id` in `table` back to its historical state at `target`
 * inside a transaction (or preview without writing when `dryRun: true`),
 * appending a `'restored'` entry to `model_audits`.
 */
export async function restoreAuditTo(
  modelName: string,
  table: string,
  id: number | string,
  target: AuditTarget,
  options: RestoreToOptions & { primaryKey?: string, hidden?: readonly string[] } = {},
): Promise<RestoreToResult> {
  const primaryKey = options.primaryKey || 'id'
  assertSafeIdentifier(table, { context: 'audit restore table' })
  assertSafeIdentifier(primaryKey, { context: 'audit restore primary key' })

  const targetState = await auditAt(modelName, id, target)
  if (!targetState) {
    throw new Error(`[orm] Cannot restore ${modelName}#${String(id)}: no historical state exists at target ${String(target)}`)
  }

  const { db } = await import('@stacksjs/database/runtime')
  const extraHidden = options.hidden && options.hidden.length > 0 ? new Set(options.hidden) : undefined
  const resolvedActor = options.actor !== undefined ? options.actor : await resolveAuditUserId()

  const readCurrent = async (): Promise<Record<string, unknown> | null> => {
    const existing = await db
      .selectFrom(table)
      .selectAll()
      .where(primaryKey, '=', id)
      .execute() as Array<Record<string, unknown>>
    return existing?.[0] ? { ...existing[0] } : null
  }

  if (options.dryRun) {
    const before = await readCurrent()
    const diff = diffAuditSnapshots(before, targetState)
    return {
      restored: false,
      dryRun: true,
      id,
      before,
      after: targetState,
      diff,
      actor: resolvedActor,
      reason: options.reason,
    }
  }

  return await db.transaction(async () => {
    const before = await readCurrent()
    const diff = diffAuditSnapshots(before, targetState)

    if (before) {
      const updatePayload: Record<string, unknown> = {}

      for (const [k, v] of Object.entries(targetState)) {
        if (k === primaryKey) continue

        updatePayload[k] = v
      }

      if (Object.keys(updatePayload).length > 0) {
        await db
          .updateTable(table)
          .set(updatePayload as never)
          .where(primaryKey, '=', id)
          .execute()
      }
    }
    else {
      const insertPayload: Record<string, unknown> = {
        ...targetState,
        [primaryKey]: targetState[primaryKey] ?? id,
      }
      await db
        .insertInto(table)
        .values(insertPayload as never)
        .execute()
    }

    const { old, next } = before
      ? diffAttrs(before, targetState)
      : { old: null, next: targetState }

    await writeAuditRow({
      auditable_type: modelName,
      auditable_id: id,
      event: 'restored',
      old_values: redactSensitive(old, extraHidden),
      new_values: redactSensitive(next, extraHidden),
      user_id: resolvedActor,
    }, true)

    return {
      restored: true,
      dryRun: false,
      id,
      before,
      after: targetState,
      diff,
      actor: resolvedActor,
      reason: options.reason,
    }
  })
}

/**
 * Build the public-facing audit helpers (`audits`, `at`, `diffAudits`, `restoreTo`).
 */
export function createAuditMethods(
  modelName: string,
  options: { table?: string, primaryKey?: string, hidden?: readonly string[] } = {},
): AuditHelpers {
  const table = options.table || snakeCase(`${modelName}s`)
  const primaryKey = options.primaryKey || 'id'

  return {
    async audits(id) {
      try {
        const { db } = await import('@stacksjs/database/runtime')
        const rows = await db
          .selectFrom(AUDITS_TABLE)
          .selectAll()
          .where('auditable_type', '=', modelName)
          .where('auditable_id', '=', id)
          .orderBy('created_at', 'desc')
          .execute()
        // Inflate JSON columns so callers don't have to JSON.parse every row.
        return (rows ?? []).map((r: Record<string, unknown>) => ({
          ...r,
          old_values: typeof r.old_values === 'string' ? safeJsonParse(r.old_values) : r.old_values,
          new_values: typeof r.new_values === 'string' ? safeJsonParse(r.new_values) : r.new_values,
        }))
      }
      catch (err) {
        log.warn(`[orm] audits() lookup failed for ${modelName}#${String(id)}`, { error: err })
        return []
      }
    },
    at(id, target) {
      return auditAt(modelName, id, target)
    },
    diffAudits(id, fromTarget, toTarget) {
      return diffAudits(modelName, id, fromTarget, toTarget)
    },
    restoreTo(id, target, restoreOptions = {}) {
      return restoreAuditTo(modelName, table, id, target, {
        ...restoreOptions,
        primaryKey,
        hidden: options.hidden,
      })
    },
  }
}

function safeJsonParse(value: string): unknown {
  try { return JSON.parse(value) }
  catch { return value }
}

/**
 * Resolve the transactional opt-in from a model's `traits.useAudit`
 * declaration. Accepts both `true` (default, best-effort) and
 * `{ transactional: true }` (audit failures roll back the user's
 * write). Centralized so the wrapper functions below have a single
 * boolean to check.
 */
export interface AuditOptions {
  transactional?: boolean
  /** Evaluate at the write boundary when policy may be loaded after the model. */
  enabled?: () => boolean
}

export function resolveAuditOptions(useAudit: unknown): AuditOptions {
  if (!useAudit || typeof useAudit !== 'object') return {}

  const options = useAudit as AuditOptions
  return {
    transactional: options.transactional === true,
    enabled: typeof options.enabled === 'function' ? options.enabled : undefined,
  }
}

/**
 * Wire the audit trait into a model's static surface. Wraps `create`,
 * `update`, and `delete` so each one writes a `model_audits` row after a
 * successful operation. Idempotent against the proxy machinery — relies on
 * the same wrapping pattern used by `applySoftDeletes`.
 *
 * Must run AFTER the static-helpers / cast / soft-delete wrappers have
 * installed their own versions of `create` / `update` / `delete`, so that
 * we wrap the final composed function rather than something that gets
 * shadowed later.
 *
 * **Transactional opt-in (stacksjs/stacks#1876 X-2):** pass
 * `{ transactional: true }` to wrap each create/update/delete in a
 * `db.transaction(...)` so audit-row write failures roll back the
 * underlying user write. Default is best-effort (audit failures are
 * logged but don't abort the operation) — appropriate for a debug /
 * change-log use case but NOT for compliance scenarios where a missing
 * audit entry is itself a failure mode.
 *
 * @example
 * ```ts
 * // Best-effort (default): audit failures don't abort writes.
 * defineModel({ traits: { useAudit: true } })
 *
 * // Transactional (compliance): audit failures roll back the write.
 * defineModel({ traits: { useAudit: { transactional: true } } })
 * ```
 */
export function applyAudit(
  baseModel: Record<string, unknown>,
  modelName: string,
  primaryKey: string = 'id',
  opts: AuditOptions & { table?: string } = {},
  hidden: readonly string[] = [],
): void {
  const transactional = opts.transactional === true
  const enabled = opts.enabled
  const extraHidden = hidden.length > 0 ? new Set(hidden) : undefined
  const model = baseModel as AuditCapableModel & Record<string, unknown>
  const tableName = opts.table || (typeof baseModel.table === 'string' && baseModel.table) || snakeCase(`${modelName}s`)

  // Expose the public `Model.audits(id)`, `Model.at(id, target)`,
  // `Model.diffAudits(id, from, to)`, and `Model.restoreTo(id, target, opts)`
  // helpers. Assigned only if the model doesn't already have one.
  const methods = createAuditMethods(modelName, { table: tableName, primaryKey, hidden })
  if (typeof baseModel.audits !== 'function') baseModel.audits = methods.audits
  if (typeof baseModel.at !== 'function') baseModel.at = methods.at
  if (typeof baseModel.diffAudits !== 'function') baseModel.diffAudits = methods.diffAudits
  if (typeof baseModel.restoreTo !== 'function') baseModel.restoreTo = methods.restoreTo

  // Helper: wrap an async op in a db.transaction if transactional mode
  // is on, otherwise just await it. The transaction ensures the audit
  // row write is part of the same atomic unit as the underlying op,
  // so a failed audit insert rolls the user write back
  // (stacksjs/stacks#1876 X-2).
  const runWithOptionalTx = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!transactional) return await fn()

    const { db } = await import('@stacksjs/database/runtime')
    return await db.transaction(async () => fn())
  }

  // CREATE: capture the inserted row as new_values.
  const origCreate = baseModel.create

  if (typeof origCreate === 'function') {
    baseModel.create = function (...args: unknown[]) {
      if (enabled && !enabled())
        return origCreate.apply(this, args)
      return runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
        const result = await (origCreate as (...a: unknown[]) => unknown).apply(this, args)

        try {
          const newAttrs = plainAttrs(result)
          const id = newAttrs?.[primaryKey] as number | string | undefined

          if (id != null) {
            const userId = await resolveAuditUserId()
            await writeAuditRow({
              auditable_type: modelName,
              auditable_id: id,
              event: 'created',
              old_values: null,
              new_values: redactSensitive(newAttrs, extraHidden),
              user_id: userId,
            }, transactional)
          }
        }
        catch (err) {
          log.warn(`[orm] audit(create) failed for ${modelName}`, { error: err })
          if (transactional) throw err
        }

        return result
      }))
    }
  }

  // CREATE MANY: one audit row per record, the same as create() would write.
  // The batch and its audit rows share the optional transaction.
  const origCreateMany = baseModel.createMany

  if (typeof origCreateMany === 'function') {
    baseModel.createMany = function (...args: unknown[]) {
      if (enabled && !enabled())
        return origCreateMany.apply(this, args)
      return runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
        const result = await (origCreateMany as (...a: unknown[]) => unknown).apply(this, args)

        try {
          const userId = Array.isArray(result) && result.length ? await resolveAuditUserId() : null

          for (const record of Array.isArray(result) ? result : []) {
            const newAttrs = plainAttrs(record)
            const id = newAttrs?.[primaryKey] as number | string | undefined
            if (id == null)
              continue

            await writeAuditRow({
              auditable_type: modelName,
              auditable_id: id,
              event: 'created',
              old_values: null,
              new_values: redactSensitive(newAttrs, extraHidden),
              user_id: userId,
            }, transactional)
          }
        }
        catch (err) {
          log.warn(`[orm] audit(createMany) failed for ${modelName}`, { error: err })
          if (transactional) throw err
        }

        return result
      }))
    }
  }

  // UPDATE: read the row before and after so we can diff. The `before` read
  // happens before the actual write, so a failed write produces no audit
  // row — exactly what we want.
  const origUpdate = baseModel.update

  if (typeof origUpdate === 'function') {
    baseModel.update = function (id: number | string, data: Record<string, unknown>) {
      if (enabled && !enabled())
        return origUpdate.call(this, id, data)
      return runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
        const find = model.find as ((_id: number | string) => Promise<unknown>) | undefined
        const before = typeof find === 'function' ? plainAttrs(await find.call(model, id)) : null
        const result = await (origUpdate as (i: number | string, d: Record<string, unknown>) => unknown).call(this, id, data)

        try {
          const after = plainAttrs(result) ?? (typeof find === 'function' ? plainAttrs(await find.call(model, id)) : null)
          const { old, next } = diffAttrs(before, after)
          // Skip the audit row entirely if nothing actually changed — saves
          // a row per redundant-update call site (idempotent saves are
          // common in queue retries).
          if (next && Object.keys(next).length > 0) {
            const userId = await resolveAuditUserId()
            await writeAuditRow({
              auditable_type: modelName,
              auditable_id: id,
              event: 'updated',
              old_values: redactSensitive(old, extraHidden),
              new_values: redactSensitive(next, extraHidden),
              user_id: userId,
            }, transactional)
          }
        }
        catch (err) {
          log.warn(`[orm] audit(update) failed for ${modelName}#${String(id)}`, { error: err })
          if (transactional) throw err
        }

        return result
      }))
    }
  }

  // DELETE: snapshot the row before deletion so we can record its final
  // state. Wraps both `delete` and (if soft-deletes is on) `softDelete`,
  // since the trait may have aliased one to the other.
  const wrapDelete = (key: 'delete' | 'softDelete') => {
    const orig = baseModel[key]
    if (typeof orig !== 'function') return

    baseModel[key] = function (id: number | string) {
      if (enabled && !enabled())
        return orig.call(this, id)
      return runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
        const find = model.find as ((_id: number | string) => Promise<unknown>) | undefined
        const before = typeof find === 'function' ? plainAttrs(await find.call(model, id)) : null
        const result = await (orig as (i: number | string) => unknown).call(this, id)

        try {
          // Only audit when the underlying op claims it actually deleted
          // something — `delete()` returns `false` for missing rows.
          if (result !== false && before) {
            const userId = await resolveAuditUserId()
            await writeAuditRow({
              auditable_type: modelName,
              auditable_id: id,
              event: 'deleted',
              old_values: redactSensitive(before, extraHidden),
              new_values: null,
              user_id: userId,
            }, transactional)
          }
        }
        catch (err) {
          log.warn(`[orm] audit(${key}) failed for ${modelName}#${String(id)}`, { error: err })
          if (transactional) throw err
        }

        return result
      }))
    }
  }

  wrapDelete('delete')
  wrapDelete('softDelete')
}

/**
 * The lifecycle hooks that audit INSTANCE writes: `row.update(data)`,
 * `row.save()`, `row.delete()`, and a new row's `save()`.
 *
 * {@link applyAudit} wraps the static `create` / `update` / `delete`, because
 * the static update fires no hook. An instance write goes through the hooks
 * and nothing else, so before these it left no audit row at all: a create
 * followed by two `row.update()` calls recorded only the create. The static
 * create and delete fire the hooks as well; those are skipped here while the
 * static wrapper records them (see ./trail-scope).
 *
 * With `{ transactional: true }`, `wrapModelInstance()` wraps instance
 * `save()`, `update()`, and `delete()` in `db.transaction(...)` so a failed
 * audit write rolls back the model mutation atomically.
 */
export function auditHooks(
  modelName: string,
  primaryKey: string = 'id',
  opts: AuditOptions = {},
  hidden: readonly string[] = [],
): TrailHooks {
  const transactional = opts.transactional === true
  const enabled = opts.enabled
  const active = () => !inStaticTrailWrite(modelName) && (!enabled || enabled())
  const extraHidden = hidden.length > 0 ? new Set(hidden) : undefined
  const before = new WeakMap<object, Record<string, unknown>>()

  const write = async (event: 'created' | 'updated' | 'deleted', id: unknown, old: Record<string, unknown> | null, next: Record<string, unknown> | null): Promise<void> => {
    if (id == null)
      return

    try {
      await writeAuditRow({
        auditable_type: modelName,
        auditable_id: id as number | string,
        event,
        old_values: redactSensitive(old, extraHidden),
        new_values: redactSensitive(next, extraHidden),
        user_id: await resolveAuditUserId(),
      }, transactional)
    }
    catch (err) {
      log.warn(`[orm] audit(${event}) failed for ${modelName}#${String(id)}`, { error: err })
      if (transactional) throw err
    }
  }

  return {
    afterCreate(model) {
      if (!active())
        return

      const attrs = plainAttrs(model)
      return write('created', attrs?.[primaryKey] ?? model?.[primaryKey], null, attrs)
    },
    beforeUpdate(model) {
      if (!active() || !model || typeof model !== 'object')
        return

      const original = originalAttributes(model)
      if (original)
        before.set(model, original)
    },
    afterUpdate(model) {
      if (!active() || !model || typeof model !== 'object')
        return

      const old = before.get(model) ?? null
      before.delete(model)
      const { old: changedFrom, next } = diffAttrs(old, plainAttrs(model))
      if (!next || Object.keys(next).length === 0)
        return

      return write('updated', plainAttrs(model)?.[primaryKey] ?? model[primaryKey], changedFrom, next)
    },
    afterDelete(model) {
      if (!active())
        return

      const attrs = plainAttrs(model)
      return write('deleted', attrs?.[primaryKey] ?? model?.[primaryKey], attrs, null)
    },
  }
}
