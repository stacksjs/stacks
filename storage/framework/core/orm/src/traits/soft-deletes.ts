/**
 * Soft-delete trait helpers.
 *
 * When a model declares `traits: { useSoftDeletes: true }`, callers
 * get back:
 *   - `instance.delete()` writes `deleted_at = NOW()` instead of
 *     issuing DELETE
 *   - `instance.restore()` clears `deleted_at`
 *   - `instance.forceDelete()` issues a real DELETE
 *   - `Model.withTrashed()` returns a query builder that includes
 *     soft-deleted rows (default queries hide them)
 *   - `Model.onlyTrashed()` returns just the soft-deleted rows
 *
 * The trait also accepts an object form for cascade configuration:
 *
 *   `traits: { useSoftDeletes: { cascade: ['posts', 'comments'] } }`
 *
 * When the parent is soft-deleted, each named relation is also soft-deleted
 * (or hard-deleted, if the child model doesn't itself have softDeletes on).
 * Cascade works for `restore()` too, so a single restore brings the parent
 * and its children back together — see the JSDoc on `restore` for the
 * tradeoff this makes.
 *
 * The implementation here is a thin layer that sits on top of the
 * underlying bun-query-builder primitives — it doesn't change the
 * model definition surface, just the runtime behavior of `delete()`
 * and friends when the trait is on.
 */

import { mutationCount, sqlDateTime } from '@stacksjs/database/runtime'
import { resolveRegisteredModel } from '../relations-runtime'
import { log } from '@stacksjs/logging'

export interface SoftDeleteQueryLike {
  where: (...args: unknown[]) => SoftDeleteQueryLike
  whereNotNull?: (column: string) => SoftDeleteQueryLike
  withTrashed?: () => SoftDeleteQueryLike
  onlyTrashed?: () => SoftDeleteQueryLike
  update?: (data: Record<string, unknown>) => Promise<unknown>
  forceDelete?: () => Promise<unknown>
  delete?: () => Promise<unknown>
  get?: () => Promise<unknown[]>
  first: () => Promise<unknown>
}

interface SoftDeleteCapableModel {
  where: (...args: unknown[]) => SoftDeleteQueryLike
  query?: () => SoftDeleteQueryLike
  delete?: (...args: unknown[]) => unknown
}

const DELETED_AT_COLUMN = 'deleted_at'

/**
 * Object-form options for `traits.useSoftDeletes`.
 *
 * @example
 * ```ts
 * traits: {
 *   useSoftDeletes: {
 *     // Names of relations declared on this model (hasMany / hasOne)
 *     // that should be soft-deleted alongside the parent.
 *     cascade: ['posts', 'comments'],
 *   },
 * }
 * ```
 */
export interface SoftDeleteOptions {
  /**
   * Relation names (matching keys on the model definition's `hasMany` /
   * `hasOne`) that should be soft-deleted when the parent is deleted, and
   * restored when the parent is restored.
   */
  cascade?: ReadonlyArray<string>
}

export interface SoftDeleteHelpers {
  /** Mark a row as soft-deleted (sets `deleted_at`). `false` when no live row has the id. */
  softDelete: (id: number | string, at?: string) => Promise<boolean>
  /** Restore a soft-deleted row. `false` when no trashed row has the id. */
  restore: (id: number | string) => Promise<boolean>
  /** Issue a real DELETE, bypassing the soft-delete trait. */
  forceDelete: (id: number | string) => Promise<boolean>
  /** Query builder including soft-deleted rows. */
  withTrashed: () => SoftDeleteQueryLike
  /** Query builder restricted to soft-deleted rows. */
  onlyTrashed: () => SoftDeleteQueryLike
}

/**
 * Build the runtime methods backing the soft-delete trait. The trait is
 * applied via `applySoftDeletes()` in `define-model.ts`.
 *
 * @example
 * ```ts
 * const helpers = createSoftDeleteMethods(model, 'id')
 * await helpers.softDelete(42)
 * ```
 */
export function createSoftDeleteMethods(model: SoftDeleteCapableModel, primaryKey: string = 'id'): SoftDeleteHelpers {
  return {
    async softDelete(id, at = sqlDateTime()) {
      const q = model.where(primaryKey, id)
      if (typeof q?.update === 'function')
        return mutationCount(await q.update({ [DELETED_AT_COLUMN]: at })) > 0
      return false
    },

    async restore(id) {
      const q = model.where(primaryKey, id).onlyTrashed?.()
      if (typeof q?.update === 'function')
        return mutationCount(await q.update({ [DELETED_AT_COLUMN]: null })) > 0

      return false
    },

    async forceDelete(id) {
      // A real DELETE, over trashed rows too, as `restore` above does.
      // Without `withTrashed()` the default scope added `deleted_at IS NULL`,
      // so a row that was already soft-deleted - the usual reason to
      // force-delete - matched nothing and survived, while this still
      // answered `true`. The answer is whether a row went away; a DELETE's
      // count means the same on every dialect, unlike an UPDATE's.
      // bun-query-builder 0.2.70 routes its native `remove(id)` here.
      //
      // Through the builder's own `forceDelete()`. Since bun-query-builder
      // 0.3.0 its query `delete()` honours soft deletes, so on this model it
      // MARKS the row: calling it here turned every force delete into a soft
      // one, with `deleted_at` stamped and the row still in the table.
      const q = model.where(primaryKey, id)
      const scoped = typeof q?.withTrashed === 'function' ? q.withTrashed() : q
      if (typeof scoped?.forceDelete === 'function')
        return mutationCount(await scoped.forceDelete()) > 0

      return false
    },

    withTrashed() {
      // Through the builder's own `withTrashed()`. A plain `query()` on a
      // soft-delete model already adds `deleted_at IS NULL`, so returning it
      // as it was hid exactly the rows this is for.
      const q = typeof model.query === 'function' ? model.query() : (model as unknown as SoftDeleteQueryLike)
      return typeof q?.withTrashed === 'function' ? q.withTrashed() : q
    },

    onlyTrashed() {
      // The builder's own `onlyTrashed()` replaces that default scope. A
      // `deleted_at IS NOT NULL` added on top of it matched no row at all.
      const q = typeof model.query === 'function' ? model.query() : (model as unknown as SoftDeleteQueryLike)
      if (typeof q?.onlyTrashed === 'function') return q.onlyTrashed()
      if (typeof q?.whereNotNull === 'function') return q.whereNotNull(DELETED_AT_COLUMN)
      // Fallback for builders that don't expose whereNotNull
      return q?.where?.(DELETED_AT_COLUMN, '!=', null) ?? q
    },
  }
}

/**
 * Convert `traits.useSoftDeletes` into a normalized options object. The
 * trait accepts either `true` (legacy) or `{ cascade: [...] }` (new), so
 * downstream code should always go through this resolver.
 *
 * @example
 * ```ts
 * resolveSoftDeleteOptions(true)                       // → {}
 * resolveSoftDeleteOptions({ cascade: ['posts'] })     // → { cascade: ['posts'] }
 * ```
 */
export function resolveSoftDeleteOptions(value: unknown): SoftDeleteOptions {
  if (value === true || value == null) return {}

  if (typeof value === 'object' && !Array.isArray(value)) {
    const v = value as { cascade?: unknown }

    if (Array.isArray(v.cascade)) {
      const cascade = v.cascade.filter((x): x is string => typeof x === 'string')
      return cascade.length ? { cascade } : {}
    }

    return {}
  }

  return {}
}

/**
 * Look up a child model by its relation name (hasMany / hasOne) on the
 * parent definition and return its loaded module from globalThis (where
 * @stacksjs/orm injects every loaded model). Returns `null` when the
 * relation isn't declared or the child model hasn't been loaded yet —
 * either case logs a warning so users know cascade silently skipped.
 *
 * The lookup uses globalThis specifically because traits can't statically
 * import sibling models (cycle: User → cascade Posts → Post → User). The
 * orm barrel populates globalThis once both ends are resolved.
 */
type RelationEntry = string | { model?: string, name?: string, foreignKey?: string }

function extractRelationSpec(entry: RelationEntry): { className: string, foreignKey?: string } | null {
  if (typeof entry === 'string') return { className: entry }

  if (entry && typeof entry === 'object') {
    const className = typeof entry.model === 'string' ? entry.model : (typeof entry.name === 'string' ? entry.name : '')
    if (!className) return null

    return { className, foreignKey: typeof entry.foreignKey === 'string' ? entry.foreignKey : undefined }
  }

  return null
}

function resolveChildModel(
  parentDefinition: { hasMany?: ReadonlyArray<RelationEntry>, hasOne?: ReadonlyArray<RelationEntry> },
  relationName: string,
): { className: string, model: Record<string, unknown>, foreignKey?: string } | null {
  const hasMany = (parentDefinition.hasMany ?? []).map(extractRelationSpec).filter((s): s is { className: string, foreignKey?: string } => s !== null)
  const hasOne = (parentDefinition.hasOne ?? []).map(extractRelationSpec).filter((s): s is { className: string, foreignKey?: string } => s !== null)
  const matchMany = hasMany.find(c => relationMatches(c.className, relationName, true))
  const matchOne = hasOne.find(c => relationMatches(c.className, relationName, false))
  const matched = matchMany ?? matchOne
  if (!matched) {
    log.warn(`[orm] soft-delete cascade: '${relationName}' is not a declared hasMany/hasOne relation - skipping`)
    return null
  }

  const g = globalThis as Record<string, unknown>
  const model = (resolveRegisteredModel(matched.className) ?? g[matched.className]) as Record<string, unknown> | undefined
  if (!model) {
    log.warn(`[orm] soft-delete cascade: model '${matched.className}' is not yet registered - skipping cascade for '${relationName}'`)
    return null
  }
  return { className: matched.className, model, foreignKey: matched.foreignKey }
}

function toSnakeCase(str: string): string {
  return str
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

/** Lowercase/snake_case + (optionally) pluralize a class name for relation matching. */
function relationMatches(className: string, relationName: string, plural: boolean): boolean {
  const candidates = new Set<string>([className.toLowerCase(), toSnakeCase(className)])
  const normalizedRel = toSnakeCase(relationName)

  for (const base of candidates) {
    if (relationName === base || normalizedRel === base) return true
    if (plural && (relationName === `${base}s` || normalizedRel === `${base}s`)) return true
    if (plural && base.endsWith('y') && (relationName === `${base.slice(0, -1)}ies` || normalizedRel === `${base.slice(0, -1)}ies`)) return true
  }

  return false
}

/**
 * Soft-delete (or hard-delete, if the child has no softDeletes trait) all
 * rows of `childModel` that point at the parent via `foreignKey`.
 *
 * **Error semantics (stacksjs/stacks#1876 O-3):** child failures now
 * re-throw so the caller (typically `cascadeSoftDelete` inside a
 * `db.transaction`) can roll the parent back. Previously this swallowed
 * errors after logging, leaving the parent committed while one or more
 * children remained in an inconsistent state — a bug callers couldn't
 * detect from the return value. Legacy fire-and-forget semantics are
 * available via `STACKS_ORM_CASCADE_SWALLOW=true` for code that
 * predates the new contract and hasn't been audited yet.
 */
async function cascadeChildren(
  parentClassName: string,
  parentId: number | string,
  childModel: Record<string, unknown>,
  foreignKey: string,
  action: 'softDelete' | 'restore',
): Promise<void> {
  try {
    // eslint-disable-next-line pickier/no-unused-vars
    const where = childModel.where as ((...a: unknown[]) => SoftDeleteQueryLike) | undefined

    if (typeof where !== 'function') {
      log.warn(`[orm] cascade ${action}: child model has no .where()`)
      return
    }

    if (action === 'softDelete') {
      // Prefer the child's own soft-delete shim — it does the right thing
      // (timestamp + any per-model audit hook). If the child has no
      // softDelete static, fall back to a real DELETE so we still respect
      // the user's intent of "remove these dependents."
      // eslint-disable-next-line pickier/no-unused-vars
      const childSoftDelete = childModel.softDelete as ((...a: unknown[]) => Promise<unknown>) | undefined

      if (typeof childSoftDelete === 'function') {
        // We need each child's PK to call softDelete(id). Pull the rows
        // first, then iterate. For very large fan-outs this is slower than
        // a bulk update, but it preserves any per-row hooks (audit trait,
        // observers) the child has wired up — that's worth more than raw
        // throughput here.
        const q = where.call(childModel, foreignKey, parentId)
        const rows: unknown[] = typeof q?.get === 'function' ? await q.get() : (Array.isArray(q) ? q : [])
        const childPk = (childModel as { primaryKey?: string }).primaryKey || 'id'
        const ids = rows
          .map(r => (r as Record<string, unknown>)?.[childPk] as number | string | undefined)
          .filter((id): id is number | string => id != null)
        // One at a time: these share the transaction's one connection, and a
        // child that cascades itself opens a savepoint on it. Two savepoints
        // open at once are released in the wrong order.
        for (const id of ids)
          await childSoftDelete.call(childModel, id)
        return
      }

      // Child has no softDelete — issue a bulk DELETE via the query builder.
      const q = where.call(childModel, foreignKey, parentId)

      if (typeof q?.delete === 'function') {
        log.debug(`[orm] cascade soft-delete: child has no softDeletes trait, hard-deleting from ${String(childModel.table ?? '?')}`)
        await q.delete()
        return
      }
    }
    else {
      // Restore: only meaningful if the child actually has soft-deletes.
      // Without it there's no `deleted_at` column to clear.
      // eslint-disable-next-line pickier/no-unused-vars
      const childRestore = childModel.restore as ((...a: unknown[]) => Promise<unknown>) | undefined

      if (typeof childRestore !== 'function') {
        log.debug(`[orm] cascade restore: child has no restore() - nothing to do`)
        return
      }
      // Only the trashed ones: restoring a row that was never deleted would
      // fire its restore hooks for nothing.
      const onlyTrashed = childModel.onlyTrashed as (() => SoftDeleteQueryLike) | undefined
      const baseQ = typeof onlyTrashed === 'function' ? onlyTrashed.call(childModel) : (childModel as unknown as SoftDeleteQueryLike)
      const q = baseQ.where?.(foreignKey, parentId)
      const rows: unknown[] = typeof q?.get === 'function' ? await q.get() : []
      const childPk = (childModel as { primaryKey?: string }).primaryKey || 'id'
      const ids = rows
        .map(r => (r as Record<string, unknown>)?.[childPk] as number | string | undefined)
        .filter((id): id is number | string => id != null)
      for (const id of ids)
        await childRestore.call(childModel, id)
    }
  }
  catch (err) {
    log.warn(`[orm] soft-delete cascade ${action} on ${parentClassName}#${String(parentId)} failed`, { error: err })
    // Re-throw so the surrounding db.transaction rolls back the parent.
    // Opt-out for legacy code: STACKS_ORM_CASCADE_SWALLOW=true preserves
    // the old fire-and-forget behavior. We log either way so the
    // failure is visible.
    if (process.env.STACKS_ORM_CASCADE_SWALLOW !== 'true')
      throw err
  }
}

/**
 * Run cascade soft-delete (or restore) for every relation listed in
 * `options.cascade`. Called by `define-model.ts` immediately after the
 * parent's own soft-delete or restore succeeds, in the same transaction, so a
 * child that fails rolls the parent back.
 *
 * @example
 * ```ts
 * await cascadeSoftDelete(parentDefinition, options, parentId, 'softDelete')
 * ```
 */
export async function cascadeSoftDelete(
  parentDefinition: { name: string, hasMany?: ReadonlyArray<RelationEntry>, hasOne?: ReadonlyArray<RelationEntry> },
  options: SoftDeleteOptions,
  parentId: number | string,
  action: 'softDelete' | 'restore',
): Promise<void> {
  const cascade = options.cascade
  if (!cascade || cascade.length === 0) return

  // Convention: a child's foreign key to its parent is `<parent>_id` in
  // snake_case (e.g. BlogPost -> blog_post_id, not blogpost_id).
  const defaultFk = `${toSnakeCase(parentDefinition.name)}_id`

  for (const relationName of cascade) {
    const resolved = resolveChildModel(parentDefinition, relationName)
    if (!resolved) continue
    // eslint-disable-next-line no-await-in-loop
    await cascadeChildren(resolved.className, parentId, resolved.model, resolved.foreignKey ?? defaultFk, action)
  }
}
