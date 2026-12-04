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
 *   event           VARCHAR(32)  NOT NULL,  -- 'created' | 'updated' | 'deleted'
 *   old_values      TEXT,                   -- JSON, null on create
 *   new_values      TEXT,                   -- JSON, null on delete
 *   user_id         INTEGER,                -- nullable (CLI/cron audits have none)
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
import { sqlDateTime } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { resolveRequestTrailActorId, SENSITIVE_FIELD_PATTERNS } from './actor'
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
 * The `transactional` parameter is threaded through from
 * `applyAudit()` — see that function's docstring for opt-in shape.
 */
async function writeAuditRow(payload: {
  auditable_type: string
  auditable_id: number | string
  event: 'created' | 'updated' | 'deleted'
  old_values: Record<string, unknown> | null
  new_values: Record<string, unknown> | null
  user_id: number | string | null
}, transactional = false): Promise<void> {
  try {
    const { appendToAuditChain } = await import('@stacksjs/database/runtime')
    await appendToAuditChain(AUDITS_TABLE, {
      auditable_type: payload.auditable_type,
      auditable_id: payload.auditable_id,
      event: payload.event,
      old_values: payload.old_values ? JSON.stringify(payload.old_values) : null,
      new_values: payload.new_values ? JSON.stringify(payload.new_values) : null,
      user_id: payload.user_id,
      created_at: sqlDateTime(),
    })
  }
  catch (err) {
    log.warn(`[orm] audit row write failed for ${payload.auditable_type}#${String(payload.auditable_id)} (${payload.event})`, { error: err })
    if (transactional) throw err
  }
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
}

interface AuditCapableModel {
  name: string
  create?: (...args: unknown[]) => unknown
  update?: (...args: unknown[]) => unknown
  delete?: (...args: unknown[]) => unknown
  find?: (...args: unknown[]) => unknown
  softDelete?: (...args: unknown[]) => unknown
}

/**
 * Build the public-facing audit helper(s). Right now that's just
 * `audits(id)` — the rest is wired up via `applyAudit()` which intercepts
 * the model's write methods.
 */
export function createAuditMethods(modelName: string): AuditHelpers {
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
export function resolveAuditOptions(useAudit: unknown): { transactional: boolean } {
  if (useAudit && typeof useAudit === 'object' && 'transactional' in useAudit)
    return { transactional: (useAudit as { transactional?: unknown }).transactional === true }
  return { transactional: false }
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
  opts: { transactional?: boolean } = {},
  hidden: readonly string[] = [],
): void {
  const transactional = opts.transactional === true
  const extraHidden = hidden.length > 0 ? new Set(hidden) : undefined
  const model = baseModel as AuditCapableModel & Record<string, unknown>

  // Expose the public `Model.audits(id)` query helper. Assigned only if the
  // model doesn't already have one (a userland override or generator output
  // wins over the trait's default).
  if (typeof baseModel.audits !== 'function') {
    baseModel.audits = createAuditMethods(modelName).audits
  }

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
    baseModel.create = async function (...args: unknown[]) {
      return await runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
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
    baseModel.createMany = async function (...args: unknown[]) {
      return await runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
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
    baseModel.update = async function (id: number | string, data: Record<string, unknown>) {
      return await runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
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
    baseModel[key] = async function (id: number | string) {
      return await runStaticTrailWrite(modelName, () => runWithOptionalTx(async () => {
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
 * With `{ transactional: true }` a failed audit row fails the instance write's
 * promise. The row itself is already written by then; to roll it back with the
 * audit, run the write inside `db.transaction()`.
 */
export function auditHooks(
  modelName: string,
  primaryKey: string = 'id',
  opts: { transactional?: boolean } = {},
  hidden: readonly string[] = [],
): TrailHooks {
  const transactional = opts.transactional === true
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
    async afterCreate(model) {
      if (inStaticTrailWrite(modelName))
        return
      const attrs = plainAttrs(model)
      await write('created', attrs?.[primaryKey] ?? model?.[primaryKey], null, attrs)
    },
    beforeUpdate(model) {
      if (inStaticTrailWrite(modelName) || !model || typeof model !== 'object')
        return
      const original = originalAttributes(model)
      if (original)
        before.set(model, original)
    },
    async afterUpdate(model) {
      if (inStaticTrailWrite(modelName) || !model || typeof model !== 'object')
        return
      const old = before.get(model) ?? null
      before.delete(model)
      const { old: changedFrom, next } = diffAttrs(old, plainAttrs(model))
      if (!next || Object.keys(next).length === 0)
        return
      await write('updated', plainAttrs(model)?.[primaryKey] ?? model[primaryKey], changedFrom, next)
    },
    async afterDelete(model) {
      if (inStaticTrailWrite(modelName))
        return
      const attrs = plainAttrs(model)
      await write('deleted', attrs?.[primaryKey] ?? model?.[primaryKey], attrs, null)
    },
  }
}
