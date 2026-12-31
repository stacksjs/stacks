/**
 * Activity-log trait: a readable feed of what happened to a model.
 *
 * `traits: { useActivityLog: true }` writes one `activities` row per create,
 * update and delete: what happened, to which record, who did it, from where,
 * and which attributes were involved.
 *
 * ### Not the same thing as `useAudit`
 *
 * Both trails record writes, and the two tables say what each is for.
 * `model_audits` carries `old_values` and `new_values` - a diff, for asking
 * later what a row used to be. `activities` carries `type`, `description`,
 * `subject_type`/`subject_id`, `causer` and `properties` - a feed, for showing
 * a person what has been going on. The `Activity` model even ships
 * `useApi: { routes: ['index', 'show'] }`, because something reads it.
 *
 * A model may declare both. They write different rows to different tables and
 * neither reads the other.
 *
 * ### Which attributes are recorded
 *
 * `useActivityLog: true` records every attribute except the model's `hidden`
 * ones and anything matching the shared sensitive-field denylist - a password
 * hash in a feed row is a credential leak whichever table it lands in.
 *
 * The object form narrows it further:
 *
 * ```ts
 * traits: {
 *   useActivityLog: { logOnly: ['status', 'total'] },  // only these
 *   // or
 *   useActivityLog: { exclude: ['internal_notes'] },   // everything but these
 *   // or
 *   useActivityLog: { include: ['name', 'email'] },    // same as logOnly, Spatie's spelling
 * }
 * ```
 *
 * `logOnly` and `include` mean the same thing and `logOnly` wins if both are
 * given. `exclude` applies after either. A `logOnly` naming a hidden attribute
 * still does not get it: asking for a column by name is not a reason to put a
 * password in a feed.
 *
 * @see https://github.com/stacksjs/stacks/issues/2435
 */
import { sqlDateTime } from '@stacksjs/database/runtime'
import type { TrailHooks } from './trail-scope'
import { inStaticTrailWrite, runStaticTrailWrite } from './trail-scope'
import { log as logger } from '@stacksjs/logging'
import { originalAttributes } from './trail-scope'
import { redactSensitive, reportTrailFailure, resolveTrailActorId, resolveTrailIp, resolveTrailRequestId } from './actor'

const ACTIVITIES_TABLE = 'activities'

/** The lifecycle moments an activity row is written for. */
export type ActivityEvent = 'created' | 'updated' | 'deleted'

export interface ActivityLogOptions {
  /** Record only these attributes. Wins over `include` when both are given. */
  logOnly?: string[]
  /** Spelling of `logOnly` carried over from Spatie's activitylog. */
  include?: string[]
  /** Drop these, after `logOnly` / `include` has been applied. */
  exclude?: string[]
}

/**
 * Normalise the trait declaration.
 *
 * Returns `null` when the trait is off, so the caller can skip building hooks
 * at all rather than building ones that no-op per write.
 */
export function resolveActivityLogOptions(declaration: unknown): ActivityLogOptions | null {
  if (!declaration)
    return null

  if (declaration === true)
    return {}

  if (typeof declaration !== 'object')
    return null

  const options = declaration as ActivityLogOptions
  return {
    logOnly: Array.isArray(options.logOnly) ? options.logOnly : undefined,
    include: Array.isArray(options.include) ? options.include : undefined,
    exclude: Array.isArray(options.exclude) ? options.exclude : undefined,
  }
}

/**
 * The attributes this row should carry.
 *
 * Hidden attributes are dropped before the selection is applied, not after, so
 * naming one in `logOnly` cannot pull it back in.
 */
export function selectLoggedProperties(
  attributes: Record<string, unknown> | null | undefined,
  options: ActivityLogOptions,
  hidden: readonly string[] = [],
): Record<string, unknown> | null {
  const safe = redactSensitive(attributes)
  if (!safe)
    return null

  const hiddenSet = new Set(hidden)
  const wanted = options.logOnly ?? options.include
  const excluded = new Set(options.exclude ?? [])

  const properties: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(safe)) {
    if (hiddenSet.has(key) || excluded.has(key))
      continue
    if (wanted && !wanted.includes(key))
      continue

    properties[key] = value
  }

  return properties
}

/** `User 42 was created` - the line a feed shows when nothing else is set. */
export function describeActivity(modelName: string, event: ActivityEvent, id: number | string | null): string {
  return id == null ? `${modelName} was ${event}` : `${modelName} ${String(id)} was ${event}`
}

/**
 * Write one activity row.
 *
 * Never throws. The row describes a write that already succeeded, and failing
 * that write because its description could not be filed would be the wrong way
 * round - `activities` is a feed, not a ledger the application depends on. A
 * failure is reported once, by name, rather than swallowed.
 */
export interface ActivityRow {
  type: string
  description: string
  subject_type: string
  subject_id: number | string | null
  properties: Record<string, unknown> | null
  causer: string | null
  user_id: number | string | null
  ip_address: string | null
  /** The team the subject belongs to, so a team can read its own feed. */
  team_id?: number | null
  /** The router's id for the request that wrote it (`X-Request-Id`). */
  request_id?: string | null
  /** On an update: each attribute that changed, `{ from, to }`. */
  changes?: Record<string, { from: unknown, to: unknown }> | null
}

/** The columns added after the feed first shipped; an app that has not migrated yet lacks them. */
const LATER_COLUMNS = ['team_id', 'request_id', 'changes'] as const
let warnedAboutColumns = false

function isMissingColumn(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? '')
  return /no such column|has no column named|unknown column|column .* does not exist/i.test(message)
}

export async function writeActivityRow(payload: ActivityRow): Promise<void> {
  const row: Record<string, unknown> = {
    type: payload.type,
    description: payload.description,
    subject_type: payload.subject_type,
    subject_id: payload.subject_id,
    causer: payload.causer,
    properties: payload.properties ? JSON.stringify(payload.properties) : null,
    ip_address: payload.ip_address,
    user_id: payload.user_id,
    created_at: sqlDateTime(),
  }
  if (payload.team_id != null)
    row.team_id = payload.team_id
  if (payload.request_id != null)
    row.request_id = payload.request_id
  if (payload.changes && Object.keys(payload.changes).length > 0)
    row.changes = JSON.stringify(payload.changes)

  try {
    const { db } = await import('@stacksjs/database/runtime')

    try {
      await db.insertInto(ACTIVITIES_TABLE).values(row).executeTakeFirst()
    }
    catch (error) {
      // An app on an older `activities` table still gets its feed row, without
      // the columns it has yet to migrate, and is told once how to get them.
      if (!isMissingColumn(error) || !LATER_COLUMNS.some(column => column in row))
        throw error

      if (!warnedAboutColumns) {
        warnedAboutColumns = true
        logger.warn('[orm] activities is missing team_id, request_id or changes; run `buddy migrate` to record them.')
      }

      for (const column of LATER_COLUMNS)
        delete row[column]
      await db.insertInto(ACTIVITIES_TABLE).values(row).executeTakeFirst()
    }
  }
  catch (error) {
    reportTrailFailure('activity', `${payload.subject_type}#${String(payload.subject_id)}`, error)
  }
}

/** Each logged attribute whose value differs from before the write, as `{ from, to }`. */
export function activityChanges(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): Record<string, { from: unknown, to: unknown }> | null {
  if (!before || !after)
    return null
  const changes: Record<string, { from: unknown, to: unknown }> = {}
  for (const key of Object.keys(after)) {
    if (key === 'updated_at' || !(key in before))
      continue

    const from = before[key]
    const to = after[key]
    if (from !== to && String(from ?? '') !== String(to ?? ''))
      changes[key] = { from, to }
  }
  return changes
}

/** A `team_id` attribute as a team id, when the subject carries one. */
function teamIdOf(attributes: Record<string, unknown> | null | undefined): number | null {
  const value = Number(attributes?.team_id ?? attributes?.teamId)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

export interface ActivityEntry {
  /** What happened, `noun.verb`: `api_key.rotated`, `team.ownership_transferred`. */
  type: string
  /** A sentence for people; defaults to the type. */
  description?: string
  /** What it happened to. */
  subject?: { type: string, id: number | string | null }
  /** The team whose feed it belongs in. */
  teamId?: number | null
  /** Extra detail. Credentials are dropped, as from every feed row. */
  properties?: Record<string, unknown> | null
  changes?: Record<string, { from: unknown, to: unknown }> | null
  /**
   * Who did it. Defaults to the signed-in user (`User:<id>`); pass `'system'`
   * for a job, a webhook or a command acting on its own.
   */
  causer?: string | null
}

/**
 * Write a feed row for something that is not a plain model write: a key shown
 * once, a password confirmed, ownership handed over, a plan changed by a
 * webhook. Same table, redaction, actor, address and request id as the trait.
 */
export async function logActivity(entry: ActivityEntry): Promise<void> {
  const actorId = await resolveTrailActorId()
  const causer = entry.causer !== undefined ? entry.causer : (actorId == null ? null : `User:${String(actorId)}`)
  await writeActivityRow({
    type: entry.type,
    description: entry.description ?? entry.type,
    subject_type: entry.subject?.type ?? '',
    subject_id: entry.subject?.id ?? null,
    properties: redactSensitive(entry.properties ?? null),
    causer,
    user_id: causer === 'system' ? null : actorId,
    ip_address: await resolveTrailIp(),
    team_id: entry.teamId ?? null,
    request_id: await resolveTrailRequestId(),
    changes: entry.changes ?? null,
  })
}

/**
 * Record one lifecycle moment.
 *
 * Exported so the hook builder stays a thin wrapper and this stays testable
 * without a model definition.
 */
export async function recordActivity(context: {
  modelName: string
  event: ActivityEvent
  attributes: Record<string, unknown> | null | undefined
  primaryKey: string
  options: ActivityLogOptions
  hidden?: readonly string[]
  /** On an update, the attributes before it, so the row says what changed. */
  previous?: Record<string, unknown> | null
}): Promise<void> {

  const { attributes, event, modelName, options, primaryKey } = context
  const id = (attributes?.[primaryKey] as number | string | undefined) ?? null
  const actorId = await resolveTrailActorId()
  const properties = selectLoggedProperties(attributes, options, context.hidden)

  await writeActivityRow({
    // `user.created`, matching the event names `observe` dispatches and the
    // shapes the Activity model's own factory generates.
    type: `${modelName.toLowerCase()}.${event}`,
    description: describeActivity(modelName, event, id),
    subject_type: modelName,
    subject_id: id,
    properties,
    causer: actorId == null ? null : `User:${String(actorId)}`,
    user_id: actorId,
    ip_address: await resolveTrailIp(),
    team_id: teamIdOf(attributes),
    request_id: await resolveTrailRequestId(),
    changes: event === 'updated' ? activityChanges(selectLoggedProperties(context.previous, options, context.hidden), properties) : null,
  })
}

/** A value reduced to its bare attribute bag, whatever shape the caller passed. */
function plainAttributes(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object')
    return null

  const candidate = value as { attributes?: Record<string, unknown>, _attributes?: Record<string, unknown> }
  if (candidate.attributes && typeof candidate.attributes === 'object')
    return { ...candidate.attributes }
  if (candidate._attributes && typeof candidate._attributes === 'object')
    return { ...candidate._attributes }

  return { ...(value as Record<string, unknown>) }
}

/**
 * Wire the feed into a model's static surface.
 *
 * Wrapping `create` / `update` / `delete` rather than using the lifecycle
 * hooks, for the reason `applyAudit` does the same: bun-query-builder's
 * `afterUpdate` and `afterDelete` do not fire for the STATIC
 * `Model.update(id, …)` and `Model.delete(id)` paths, which is how most
 * application code writes. Verified before this was written - hooks alone
 * logged the create and silently missed both of the others.
 *
 * `update` and `delete` read the row first, because the feed's whole value is
 * saying what the record was: after an update the model returns the new state,
 * and after a delete there is nothing left to read.
 */
export function applyActivityLog(
  baseModel: Record<string, unknown>,
  modelName: string,
  primaryKey: string,
  options: ActivityLogOptions,
  hidden: readonly string[] = [],
): void {
  // The feed must not describe itself: an Activity row for an Activity write is
  // an unbounded loop through this same wrapper.
  if (modelName === 'Activity')
    return

  const model = baseModel as { find?: (id: number | string) => Promise<unknown> }
  const readRow = async (id: number | string): Promise<Record<string, unknown> | null> =>
    typeof model.find === 'function' ? plainAttributes(await model.find(id)) : null

  const log = async (event: ActivityEvent, attributes: Record<string, unknown> | null, previous: Record<string, unknown> | null = null): Promise<void> => {
    await recordActivity({ modelName, event, attributes, primaryKey, options, hidden, previous })
  }

  const originalCreate = baseModel.create

  if (typeof originalCreate === 'function') {
    baseModel.create = async function (...args: unknown[]) {
      return await runStaticTrailWrite(modelName, async () => {
        const result = await (originalCreate as (...a: unknown[]) => unknown).apply(this, args)
        await log('created', plainAttributes(result))
        return result
      })
    }
  }

  const originalCreateMany = baseModel.createMany

  if (typeof originalCreateMany === 'function') {
    baseModel.createMany = async function (...args: unknown[]) {
      return await runStaticTrailWrite(modelName, async () => {
        const result = await (originalCreateMany as (...a: unknown[]) => unknown).apply(this, args)
        for (const record of Array.isArray(result) ? result : [])
          await log('created', plainAttributes(record))
        return result
      })
    }
  }

  const originalUpdate = baseModel.update

  if (typeof originalUpdate === 'function') {
    baseModel.update = async function (id: number | string, data: Record<string, unknown>) {
      return await runStaticTrailWrite(modelName, async () => {
        // Read first, so the row can say what each changed attribute was.
        const previous = await readRow(id)
        const result = await (originalUpdate as (i: number | string, d: Record<string, unknown>) => unknown).call(this, id, data)
        await log('updated', plainAttributes(result) ?? await readRow(id), previous)
        return result
      })
    }
  }

  const originalDelete = baseModel.delete

  if (typeof originalDelete === 'function') {
    baseModel.delete = async function (id: number | string) {
      return await runStaticTrailWrite(modelName, async () => {
        // Read BEFORE the delete: afterwards the row is gone and the feed would
        // have nothing to say about what was removed.
        const before = await readRow(id)
        const result = await (originalDelete as (i: number | string) => unknown).call(this, id)
        // `false` is no row, or an observer that cancelled: nothing was deleted.
        if (result !== false)
          await log('deleted', before ?? { [primaryKey]: id })
        return result
      })
    }
  }
}

/**
 * The lifecycle hooks that log INSTANCE writes to the feed: `row.update(data)`,
 * `row.save()`, `row.delete()`, and a new row's `save()`.
 *
 * {@link applyActivityLog} wraps the static writes, since the static update
 * fires no hook; an instance write fires only the hooks, and used to leave no
 * `activities` row. The static create and delete fire the hooks as well, and
 * are skipped here while the static wrapper logs them (see ./trail-scope).
 */
export function activityLogHooks(
  modelName: string,
  primaryKey: string,
  options: ActivityLogOptions,
  hidden: readonly string[] = [],
): TrailHooks {
  if (modelName === 'Activity')
    return {}

  const before = new WeakMap<object, Record<string, unknown>>()
  const log = async (event: ActivityEvent, model: unknown, previous: Record<string, unknown> | null = null): Promise<void> => {
    if (inStaticTrailWrite(modelName))
      return

    await recordActivity({ modelName, event, attributes: plainAttributes(model), primaryKey, options, hidden, previous })
  }
  return {
    afterCreate: model => log('created', model),
    beforeUpdate: (model) => {
      if (inStaticTrailWrite(modelName) || !model || typeof model !== 'object')
        return

      const original = originalAttributes(model)
      if (original)
        before.set(model, original)
    },
    afterUpdate: async (model) => {
      const previous = model && typeof model === 'object' ? before.get(model) ?? null : null
      if (model && typeof model === 'object')
        before.delete(model)
      await log('updated', model, previous)
    },
    afterDelete: model => log('deleted', model),
  }
}
