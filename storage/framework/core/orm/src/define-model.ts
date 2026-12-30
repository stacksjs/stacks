import { createModel, assertSafeIdentifier, assertSafeOperator, type OrmModelDefinition as BQBModelDefinition, type OrmModelStatic, registerModel, settle, wait } from '@stacksjs/query-builder'
import type { AttributeKeys, InferRelationNames, ModelAttributes, ModelQueryBuilder, PaginateOptions } from '@stacksjs/query-builder'
import type { Faker } from '@stacksjs/faker'
import type { ApiMiddleware, DashboardModelOptions, GeoPoint, ModelReadAuditOptions, ScopedSearchKeyOptions, SearchCollectionSchema, SearchEngineDriver, SearchEngineSearchParams, SearchEngineSearchResponse, SearchFilter, SearchGeoParams, SearchOptions } from '@stacksjs/types'
import type { Validator } from '@stacksjs/validation'
import { addScrubFields, log } from '@stacksjs/logging/runtime'
import { db, ensureQueryBuilderBootstrapped, getDatabaseDialect, hasBeforeQueryHooks, hasReadReplicas, isPretending, markContextWrote, mutationCount, recordPretendedQuery, runBeforeQueryHooks, serializeSqliteWrite, shouldRouteCurrentReadToReplica, sqlDateTime } from '@stacksjs/database/runtime'
import { snakeCase } from '@stacksjs/strings'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import * as modelEvents from '@stacksjs/events'
import { type CursorPaginator, type Paginator, type SimplePaginator, toCursorPaginator, toPaginator, toSimplePaginator } from '@stacksjs/pagination'
import { enrichPaginatorUrls, resolveCursorArgs, resolvePageArgs } from './paginator-request'
import { dateTimeWriteKeys, hasWriteValidators, isUniqueViolation, normalizeTimestampWrites, validateWriteBody } from './auto-crud'
import type { BelongsToForeignKeys, CastValueOf, ModelRow } from './model-types'
import type { ModelOwnership } from './ownership'
import type { GdprTraitOptions, PersonalAttribute } from './gdpr/types'
import {
  clearObservers,
  getObservers,
  observe,
  ModelEventCancelledError,
  ObserverCancelledError,
  runObserverHook,
  type ModelObserver,
  type ModelObserverConstructor,
  type ModelObserverInput,
  type ObserverHookName,
} from './observers'
import {
  resolveOptimisticLockingConfig,
  StaleObjectError,
  type OptimisticLockingOptions,
} from './optimistic-lock'
import {
  MissingTenantError,
  resolveTenancyConfig,
  Tenancy,
  type BelongsToTenantOptions,
  type TenantId,
} from './tenancy'
import {
  applyStateDefaultsToPayload,
  createModelStateMachineHelper,
  defineStateMachine,
  InvalidTransitionError,
  type ModelStateMachineMethods,
  type ModelStatesConfig,
  type StateMachine,
  type StateMachineConfig,
  type StateTransitionContext,
  type StateTransitionHistoryEntry,
} from './state-machine'
import { inStaticTrailWrite } from './traits/trail-scope'
import { createPivotWrites, type PivotWrites } from './pivot-writes'
import { loadOptionalPackage } from './utils/optional-import'
import {
  applyMultiAttributeSet,
  builtInCasters,
  castAttributes,
  enumCast,
  InvalidEnumCastError,
  isMultiAttributeCaster,
  resolveModelCasts,
  type CastDefinition,
  type CasterInterface,
  type CastsAttributes,
  type CastType,
  type EnumCastDefinition,
} from './casts'
import {
  handleDiscardedAttributeViolationUsing,
  handleLazyLoadingViolationUsing,
  handleMissingAttributeViolationUsing,
  preventAccessingMissingAttributes,
  preventLazyLoading,
  preventsAccessingMissingAttributes,
  preventSilentlyDiscardingAttributes,
  preventsLazyLoading,
  preventsSilentlyDiscardingAttributes,
  shouldBeStrict,
  triggerDiscardedAttributeViolation,
  triggerLazyLoadingViolation,
  triggerMissingAttributeViolation,
} from './strict-mode'
import {
  attachRelationAggregates,
  buildRelationExistsClause,
  executeOrmSql,
  type BulkStatement,
  executeBulkStatements,
  executeOrmWrite,
  getDeclaredRelationNames,
  loadMissingRelations,
  loadRelations,
  loadRelationTree,
  mergeWithArgs,
  parseAggregateSpecs,
  quoteSqlIdent,
  resolveOrmRelation,
  touchInstance,
  touchParents,
  type AggregateKind,
  type OrmInstanceLike,
  type OrmReadMode,
  type OrmRelationModelDef,
  type OrmRelationQueryBuilder,
  type RelationAggregateSpec,
  type WithConstraint,
  type WithInput,
  type WithTreeNode,
} from './relations-runtime'

export { builtInCasters, enumCast, InvalidEnumCastError }
export type { CastDefinition, CasterInterface, CastsAttributes, CastType, EnumCastDefinition }
export { clearObservers, getObservers, ModelEventCancelledError, observe, ObserverCancelledError }
export type { ModelObserver, ModelObserverConstructor, ModelObserverInput, ObserverHookName }
export { StaleObjectError }
export type { OptimisticLockingOptions }
export { MissingTenantError, Tenancy }
export type { BelongsToTenantOptions, TenantId }
export { defineStateMachine, InvalidTransitionError }
export type { ModelStateMachineMethods, ModelStatesConfig, StateMachine, StateMachineConfig, StateTransitionContext, StateTransitionHistoryEntry }

// Cache only the loaded namespace; listener state stays in the live event bus.
/**
 * Work a write started and did not wait for.
 *
 * A write returns its row where it is written. What follows from the write,
 * and is not part of deciding whether it happens, runs after: the search
 * index update and the broadcast. (Lifecycle listeners are called in place;
 * one that is asynchronous was never waited for by `dispatch`.) That work is
 * kept here so it is not lost track of: a failure is reported when it
 * happens, and anything that is about to end the process, or wants to see the
 * result, can wait for it with `modelWorkSettled()`.
 *
 * On `globalThis` under a registered symbol, because the ORM can be loaded
 * more than once in a process (source and published copy) and because the
 * tinker session and the CLI ask for it without importing the ORM.
 */
interface ModelWork {
  pending: Set<Promise<unknown>>
  failures: unknown[]
}
const MODEL_WORK = Symbol.for('stacks.orm.modelWork')
const MODEL_WORK_SETTLED = Symbol.for('stacks.orm.modelWorkSettled')

function modelWork(): ModelWork {
  const host = globalThis as unknown as Record<symbol, ModelWork | undefined>
  return host[MODEL_WORK] ??= { pending: new Set(), failures: [] }
}

/** Let `work` run on after the write that started it, and remember it until it ends. */
/**
 * A server never calls `modelWorkSettled()`, so the failures it would report
 * must not pile up for the life of the process. Each was logged as it happened;
 * only the most recent are kept for whoever does ask.
 */
const REMEMBERED_FAILURES = 32

function rememberFailure(error: unknown): void {
  const { failures } = modelWork()
  failures.push(error)
  if (failures.length > REMEMBERED_FAILURES)
    failures.splice(0, failures.length - REMEMBERED_FAILURES)
}

function runAfterWrite(label: string, work: () => unknown): void {
  let started: unknown

  try {
    started = work()
  }
  catch (error) {
    console.error(`[ORM] ${label} failed:`, error)
    rememberFailure(error)
    return
  }

  if (!started || typeof (started as { then?: unknown }).then !== 'function') return

  const registry = modelWork()
  const tracked: Promise<unknown> = (started as Promise<unknown>).then(
    () => { registry.pending.delete(tracked) },
    (error) => {
      registry.pending.delete(tracked)
      rememberFailure(error)
      console.error(`[ORM] ${label} failed:`, error)
    },
  )
  registry.pending.add(tracked)
}

/**
 * Wait for everything writes have started and not waited for: search index
 * updates and broadcasts. Resolves when none is left, including work that
 * was started while waiting.
 *
 * Rejects with the failures since the last call, when there were any, so a
 * test or a script can see them; each was also logged when it happened. A
 * server never needs this. A script that writes and then calls
 * `process.exit()`, and a test that asserts on the index, do.
 *
 * @example
 * ```ts
 * const post = Post.create({ title: 'Indexed' })
 * await modelWorkSettled()
 * expect(await searchIndex.find(post.id)).toBeDefined()
 * ```
 */
export async function modelWorkSettled(): Promise<void> {
  const registry = modelWork()
  while (registry.pending.size > 0)
    await Promise.all([...registry.pending])
  if (registry.failures.length === 0) return

  const failures = registry.failures.splice(0)
  throw new AggregateError(failures, `[ORM] ${failures.length} piece(s) of work started by a model write failed: ${failures.map(failure => failure instanceof Error ? failure.message : String(failure)).join('; ')}`)
}

;(globalThis as unknown as Record<symbol, unknown>)[MODEL_WORK_SETTLED] = modelWorkSettled

/**
 * Event-suppression scope. When the current async context's store reports
 * `suppressed: true`, every model lifecycle dispatcher (`creating`,
 * `created`, `updating`, `updated`, `saving`, `saved`, `deleting`,
 * `deleted`, `restoring`, `restored`) becomes a no-op.
 *
 * Used by `Model.withoutEvents(fn)` and `inst.saveQuietly()` to suppress
 * downstream observers during bulk imports / backfills / migration jobs
 * where firing every per-row event would either overwhelm the queue or
 * cause feedback loops (e.g., an `updated` listener that itself updates
 * the row).
 */
const eventSuppression = new AsyncLocalStorage<{ suppressed: boolean }>()

function eventsAreSuppressed(): boolean {
  return eventSuppression.getStore()?.suppressed === true
}

/**
 * Run a callback with model lifecycle events suppressed for its entire
 * (synchronous + async) duration. Any nested awaits inside the callback
 * inherit the suppression via the AsyncLocalStorage propagation.
 *
 * @example
 * ```ts
 * await User.withoutEvents(async () => {
 *   for (const row of importedRows) await User.create(row) // no events fire
 * })
 * ```
 */
export function withoutEvents<T>(fn: () => T | Promise<T>): Promise<T> {
  // A promise whatever `fn` does: a write inside may answer in place and may
  // throw in place, and the caller of this was promised a promise.
  try {
    return Promise.resolve(eventSuppression.run({ suppressed: true }, fn as () => Promise<T>))
  }
  catch (error) {
    return Promise.reject(error)
  }
}

/**
 * Validation-suppression scope, the same shape as {@link withoutEvents}.
 *
 * Declared `validation.rule`s run on every direct write. A bulk import or a
 * backfill sometimes needs to land rows that predate a rule, so this is the
 * escape hatch — deliberately an explicit scope rather than a per-call
 * `{ validate: false }`, so skipping validation is a visible decision about a
 * block of code rather than an option buried in one call site.
 */
const validationSuppression = new AsyncLocalStorage<{ suppressed: boolean }>()

function validationIsSuppressed(): boolean {
  return validationSuppression.getStore()?.suppressed === true
}

/**
 * Run a callback with model validation suppressed for its entire duration.
 *
 * @example
 * ```ts
 * await User.withoutValidation(async () => {
 *   for (const row of legacyRows) await User.create(row) // rules do not run
 * })
 * ```
 */
export function withoutValidation<T>(fn: () => T | Promise<T>): Promise<T> {
  // A promise whatever `fn` does: a write inside may answer in place and may
  // throw in place, and the caller of this was promised a promise.
  try {
    return Promise.resolve(validationSuppression.run({ suppressed: true }, fn as () => Promise<T>))
  }
  catch (error) {
    return Promise.reject(error)
  }
}

/**
 * Search-sync suppression scope (`withoutSyncingToSearch(fn)`).
 * Suppresses automatic search-index upsert/delete hooks for the entire
 * synchronous + async duration of `fn` without disabling other lifecycle events.
 */
const searchSyncSuppression = new AsyncLocalStorage<{ suppressed: boolean }>()

function searchSyncIsSuppressed(): boolean {
  return searchSyncSuppression.getStore()?.suppressed === true
}

/**
 * Run a callback with search-index synchronization suppressed.
 *
 * @example
 * ```ts
 * await withoutSyncingToSearch(async () => {
 *   for (const row of bulkRows) await Post.create(row)
 * })
 * ```
 */
export function withoutSyncingToSearch<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return Promise.resolve(searchSyncSuppression.run({ suppressed: true }, fn as () => Promise<T>))
  }
  catch (error) {
    return Promise.reject(error)
  }
}

export type GlobalScopeFn<TQuery = OrmRelationQueryBuilder> = {
  bivarianceHack(query: TQuery): unknown
}['bivarianceHack']

export type OrmScopeCallback = {
  bivarianceHack(query: OrmRelationQueryBuilder, ...args: never[]): unknown
}['bivarianceHack']

interface DynamicQueryBuilder extends OrmRelationQueryBuilder {
  toSql?: () => { sql: string, params: unknown[] }
  orWhereRaw: (sql: string, params?: unknown[]) => OrmRelationQueryBuilder
  chunkById: (size: number, callback: (items: OrmInstanceLike[]) => void | boolean | Promise<void | boolean>, column?: string) => Promise<boolean>
  lazy: (chunkSize?: number) => AsyncIterable<OrmInstanceLike>
  withoutTenancy: () => DynamicQueryBuilder
  scope: (name: string, ...args: unknown[]) => DynamicQueryBuilder
  onWriteConnection?: () => DynamicQueryBuilder
  useReadReplica?: () => DynamicQueryBuilder
  [STACKS_QB_PROXY_TAG]?: boolean
}

interface SearchEngineOptionalModule {
  useSearchEngine: () => SearchEngineDriver
  searchEngineReady: () => Promise<SearchEngineDriver>
}

interface QueueOptionalModule {
  Jobs: {
    dispatch: (name: string, payload: Record<string, unknown>) => Promise<unknown>
  }
}

type LooseModelDef = OrmRelationModelDef & {
  hooks?: Record<string, (...args: unknown[]) => unknown>
  scopes?: Record<string, (query: OrmRelationQueryBuilder, ...args: unknown[]) => unknown>
  states?: ModelStatesConfig
  casts?: Record<string, CastDefinition>
  appends?: readonly string[]
  get?: Record<string, (model: WrappedModelInstance) => unknown>
  set?: Record<string, (attrs: Record<string, unknown>) => unknown>
  __traitMethods?: TraitMethods
  __writesWait?: boolean | (() => boolean)
  __lifecycle?: ModelLifecycle
  [key: string]: unknown
}

type StaticModelTarget = Record<string, unknown> & {
  query?: () => DynamicQueryBuilder
  make?: (data?: Record<string, unknown>) => OrmInstanceLike
  find?: (id: unknown) => unknown
  all?: () => unknown
  get?: () => unknown
  where?: (...args: unknown[]) => DynamicQueryBuilder
  count?: () => unknown
  update?: (id: unknown, data: Record<string, unknown>) => unknown
  name?: string
}

/** Per-model global scopes keyed by model definition object. */
const modelGlobalScopes = new WeakMap<object, Map<string, GlobalScopeFn>>()

function getOrCreateGlobalScopes(definition: object): Map<string, GlobalScopeFn> {
  let scopes = modelGlobalScopes.get(definition)

  if (!scopes) {
    scopes = new Map<string, GlobalScopeFn>()
    modelGlobalScopes.set(definition, scopes)
  }

  return scopes
}

/**
 * Thrown when a direct write fails a declared `validation.rule`.
 *
 * Carries `status = 422` and a per-field `errors` map, matching the shape the
 * generated REST routes already return, so a handler that catches this can
 * respond with the same body it would have produced through auto-CRUD. It is
 * duck-typed by `mapWriteError`, which preserves any integer `status` in
 * 400-599 — so an over-length value now surfaces as a 422 instead of the
 * driver's raw 22001 becoming a 500 (stacksjs/stacks#2233).
 */
/**
 * Where `defineModel` keeps the definition it was handed.
 *
 * `Symbol.for`, so two copies of the ORM in one process still agree — the
 * dist-only-app split makes that a real arrangement, not a hypothetical.
 */
export const MODEL_DEFINITION: unique symbol = Symbol.for('stacks.orm.modelDefinition') as never

export class ModelValidationError extends Error {
  readonly status = 422
  readonly errors: Record<string, string[]>

  constructor(modelName: string, errors: Record<string, string[]>) {
    const fields = Object.keys(errors).join(', ')
    super(`${modelName} validation failed: ${fields}`)
    this.name = 'ModelValidationError'
    this.errors = errors
  }
}

// Model attribute names are stable and repeated across every instance. Keep
// their default snake_case conversion so camelCase reads and writes do not
// rerun the full tokenizer on every Proxy trap. The cap keeps dynamic property
// access from turning this process-wide fast path into an unbounded cache.
const COLUMN_NAME_CACHE_LIMIT = 4096
const columnNameCache: Record<string, string> = Object.create(null)
let columnNameCacheSize = 0

function toColumnName(attribute: string): string {
  const cached = columnNameCache[attribute]
  if (cached !== undefined) return cached

  const column = snakeCase(attribute)

  if (columnNameCacheSize < COLUMN_NAME_CACHE_LIMIT) {
    columnNameCache[attribute] = column
    columnNameCacheSize++
  }

  return column
}

/**
 * Internal keys on bun-query-builder's ModelInstance that should NOT leak
 * through attribute-access proxies (would let `{ ...model }` dump the
 * model's private bookkeeping into a response payload).
 */
function isModelInstanceInternalKey(key: string): boolean {
  return key === '_attributes'
    || key === '_original'
    || key === '_definition'
    || key === '_hasSaved'
    || key === '_relations'
}

const STACKS_PROXY_TAG = Symbol.for('stacks.modelInstanceProxy')
// Proxy traps receive all per-row state through their target. Only casts are
// closure state, so one handler can serve every instance of the same model.
let defaultModelInstanceProxyHandler: ProxyHandler<WrappedModelInstance> | undefined
const castModelInstanceProxyHandlers = new WeakMap<object, ProxyHandler<WrappedModelInstance>>()

/**
 * Maps each trait-bag method name to how it must be invoked when called on
 * a hydrated model instance (`user.checkout(...)`, `post.like(userId)`)
 * instead of the static bag (`User._billable.checkout(user, ...)`).
 *
 * `buildTraitMethods()` builds two shapes of trait function depending on
 * the trait:
 *   - 'id'    — taggable/categorizable/commentable/likeable functions take
 *               the row's primary key as their first argument.
 *   - 'model' — billable/twoFactor functions take the whole model (so they
 *               can read arbitrary columns like `stripe_id` and call
 *               `model.update(...)`) as their first argument.
 *
 * `likedBy` is intentionally omitted: it looks up every row liked *by* a
 * given user — a reverse, cross-row query unrelated to any single
 * instance's own id — so it stays reachable only via the static bag
 * (`Model._likeable.likedBy(userId)`).
 */
const TRAIT_INSTANCE_METHOD_BINDINGS: Record<string, { bag: keyof TraitMethods, mode: 'id' | 'model' }> = {
  messenger: { bag: '_messaging', mode: 'id' },
  tags: { bag: '_taggable', mode: 'id' },
  tagCount: { bag: '_taggable', mode: 'id' },
  addTag: { bag: '_taggable', mode: 'id' },
  activeTags: { bag: '_taggable', mode: 'id' },
  inactiveTags: { bag: '_taggable', mode: 'id' },
  removeTag: { bag: '_taggable', mode: 'id' },

  categories: { bag: '_categorizable', mode: 'id' },
  categoryCount: { bag: '_categorizable', mode: 'id' },
  addCategory: { bag: '_categorizable', mode: 'id' },
  activeCategories: { bag: '_categorizable', mode: 'id' },
  inactiveCategories: { bag: '_categorizable', mode: 'id' },
  removeCategory: { bag: '_categorizable', mode: 'id' },

  comments: { bag: '_commentable', mode: 'id' },
  commentCount: { bag: '_commentable', mode: 'id' },
  addComment: { bag: '_commentable', mode: 'id' },
  approvedComments: { bag: '_commentable', mode: 'id' },
  pendingComments: { bag: '_commentable', mode: 'id' },
  rejectedComments: { bag: '_commentable', mode: 'id' },

  likes: { bag: '_likeable', mode: 'id' },
  likeCount: { bag: '_likeable', mode: 'id' },
  like: { bag: '_likeable', mode: 'id' },
  unlike: { bag: '_likeable', mode: 'id' },
  isLiked: { bag: '_likeable', mode: 'id' },

  // Every billable method, from the one list `isBillable` also reads, so the
  // surface an instance binds and the surface callers check are the same.
  ...Object.fromEntries(BILLABLE_INSTANCE_METHODS.map(name => [name, { bag: '_billable', mode: 'model' } as const])),

  generateTwoFactorForModel: { bag: '_twoFactor', mode: 'model' },
  verifyTwoFactorCode: { bag: '_twoFactor', mode: 'model' },
}

/**
 * Walk a dot-separated path against a relations map and return the
 * resolved value, or `null` if any segment misses. Used by
 * `toSearchableObject` to pull denormalised cross-table fields out of
 * `_relations` without an extra database round-trip (the caller is
 * expected to have eager-loaded the relevant relations via
 * `.with(...)`). See stacksjs/stacks#1918.
 */
function resolveRelationPath(
  relations: Record<string, unknown> | undefined,
  path: string,
): unknown {
  if (!relations || !path) return null

  const segments = path.split('.')
  let current: unknown = relations

  for (const segment of segments) {
    if (current == null || typeof current !== 'object') return null

    const obj = current as Record<string, unknown>
    const definition = obj._definition as BQBModelDefinition | undefined
    if (sensitiveColumn(definition, segment))
      return null

    // Relations are wrapped instances — read from `_attributes` first
    // so the path-walk doesn't need to know about the proxy tag.
    if ('_attributes' in obj && obj._attributes && typeof obj._attributes === 'object') {
      const attrs = obj._attributes as Record<string, unknown>

      if (segment in attrs) {
        current = attrs[segment]
        continue
      }
    }

    if (segment in obj) {
      current = obj[segment]
      continue
    }

    return null
  }

  return current ?? null
}

/**
 * Wrap a bun-query-builder ModelInstance in a Proxy that:
 *
 *   1. Forwards attribute reads to `_attributes` so `user.password` /
 *      `car.slug` work (instead of returning undefined and silently
 *      breaking auth, ownership checks, etc.).
 *   2. Cleans up `{ ...instance }` spreads — only attribute keys appear,
 *      not the model's private `_attributes` / `_original` / etc. fields.
 *   3. Keeps every instance method (.update, .save, .toJSON, etc.) bound
 *      to the underlying instance.
 *
 * Hidden fields (`hidden: true` attrs) are NOT auto-stripped — call
 * `toAttrs(instance)` or `instance.toJSON()` for that. This proxy is about
 * making direct property access work, not about output sanitization.
 */
/**
 * A model instance, in the terms this proxy reads it.
 *
 * `wrapModelInstance` is generic over `T extends object`, so nothing inside
 * the handler knew that its target carries `_attributes`, `save`, `isDirty`
 * and the rest - and it reached for them through 31 separate
 * `target` casts. Each one unchecked the whole instance, so a
 * renamed internal (`_attributes` is the one this file is built on) would
 * have gone unnoticed at every single site.
 *
 * Named once, and the target narrowed to it once, so the handler body is
 * checked against the members it genuinely depends on.
 */
/**
 * The shared model definition, as this handler mutates it.
 *
 * `saveAsync` blanks `def.set` around the inner `save()` so the sync path does
 * not run the setters a second time, then restores it on a `finally`. That
 * assignment is to a `readonly` field, and on an object the comment there
 * already notes is shared across every instance of the model - which the
 * `(target)` reads made invisible at the point of assignment.
 */
type MutableModelDefinition = Omit<ModelDefinition, 'set' | 'traits'> & {
  set?: ModelDefinition['set']
  appends?: readonly string[]
  traits?: ModelDefinition['traits'] & { useAudit?: boolean | Record<string, unknown> }
  /** Trait method bags, attached by the trait installers. */
  __traitMethods?: unknown
  /** Stamped by `defineModel`: whether this model's writes wait (see `modelWritesWait`). */
  __writesWait?: boolean | (() => boolean)
  /** Stamped by `defineModel`: how this model's rows are deleted and restored. */
  __lifecycle?: ModelLifecycle
}

interface WrappedModelInstance {
  /** Guaranteed: `wrapModelInstance` returns early when it is absent. */
  _attributes: Record<string, unknown>
  _original?: Record<string, unknown> | null
  _definition: MutableModelDefinition
  _relations?: Record<string, unknown>
  id?: unknown
  isDirty?: (_key?: string) => boolean
  getChanges?: () => Record<string, unknown>
  fill?: (_data: Record<string, unknown>) => unknown
  toJSON?: () => Record<string, unknown>
  fresh?: () => unknown
  _exists?: boolean
  _hasSaved?: boolean
  save: () => unknown
  saveAsync: () => unknown
  update: (_data: Record<string, unknown>) => unknown
  updateAsync: (_data: Record<string, unknown>) => unknown
  delete: () => unknown
  restore?: (..._args: unknown[]) => unknown
  replicate?: () => WrappedModelInstance
  set?: (_key: string, _value: unknown) => unknown
  [key: string]: unknown
}

/** The traits whose work a write has to wait for: the soft-delete transaction, the audit row, the activity row. */
const WAITING_TRAITS = ['useSoftDeletes', 'softDeletable', 'useAudit', 'useActivityLog'] as const

function isAsyncFunction(value: unknown): boolean {
  return typeof value === 'function' && value.constructor?.name === 'AsyncFunction'
}

function hasAsyncMember(bag: unknown): boolean {
  return Boolean(bag) && typeof bag === 'object' && Object.values(bag as object).some(isAsyncFunction)
}

/**
 * Whether a model's writes have something to wait for.
 *
 * A read returns its value where it is written, on every model, and so does
 * a write: `const user = User.create(data)` is the row. Lifecycle listeners
 * are called in place, and what merely follows from the write (the search
 * index update, the broadcast) runs after it (see `modelWorkSettled`).
 *
 * What still makes a write wait is work that decides the write or belongs to
 * it and cannot answer in place:
 *
 *  - a soft delete, an audit row, an activity row: each goes through the
 *    query builder's own connection, which answers with a promise;
 *  - an `async` `set:` hook, whose value is what gets written;
 *  - an `async` hook of the model's own.
 *
 * It is decided from what the model declares, not from what happens to run,
 * so the answer is the same for every write on the model and the types can
 * give it too: `ModelWritesWait<TDef>` reads the same declarations. Such a
 * model returns a promise from every write, whether or not this one had to
 * wait.
 *
 * One thing is not in the declaration and can still make a write wait: an
 * asynchronous listener on a before-event (`creating`, `saving`, `updating`,
 * `deleting`). It can cancel the write, so it is waited for, and that write
 * is then a promise. It is logged once when it first happens.
 */
export function modelWritesWait(definition: object): boolean {
  const traits = (definition as { traits?: Record<string, unknown> }).traits

  if (traits) {
    for (const trait of WAITING_TRAITS) {
      const value = traits[trait]
      if (value === undefined || value === null || value === false) continue
      if (trait !== 'useAudit' || resolveAuditOptions(value).enabled?.() !== false) return true
    }
  }

  return hasAsyncMember((definition as { set?: unknown }).set) || hasAsyncMember((definition as { hooks?: unknown }).hooks)
}

function waitsForWrite(setting: boolean | (() => boolean) | undefined): boolean {
  return typeof setting === 'function' ? setting() : Boolean(setting)
}

function waitsForTransactionalAudit(definition: MutableModelDefinition | undefined): boolean {
  const useAudit = definition?.traits?.useAudit
  if (!useAudit || inStaticTrailWrite(String(definition.name ?? ''))) return false

  const audit = resolveAuditOptions(useAudit)
  return audit.transactional === true && audit.enabled?.() !== false
}

/**
 * A write on a model whose writes wait (see {@link modelWritesWait}): always
 * a promise, with a failure as its rejection, so `Model.create(data).then(...)`
 * means the same thing on every such model whether or not a listener happened
 * to be registered.
 */
function promisedWrite<R>(run: () => R): Promise<Awaited<R>> {
  try {
    return Promise.resolve(run()) as Promise<Awaited<R>>
  }
  catch (error) {
    return Promise.reject(error)
  }
}

/** A write as its model returns it: a promise where the model's writes wait, the value where they do not. */
function writeResult<R>(waits: boolean, run: () => R): R | Promise<Awaited<R>> {
  return waits ? promisedWrite(run) : run()
}

/** Instance methods that write (see {@link writeResult}). */
const INSTANCE_WRITES: Record<string, true> = Object.assign(Object.create(null), { update: true, delete: true, forceDelete: true })

/**
 * A raw query-builder instance returned from the wrapped model's own
 * `save()` turned back into the wrapper. The builder's `save()` ends with
 * `return this` — the unwrapped object, whose columns sit in a private
 * `_attributes` and read as `undefined` — so `await model.save()`, and
 * `forceCreate()` which returns it, handed callers a record with every
 * field missing but `id`. Anything else (a different object, a boolean)
 * passes through untouched.
 */
function keepWrapped<R>(result: R, raw: object, wrapped: object): R {
  if (result && typeof (result as { then?: unknown }).then === 'function')
    return (result as unknown as Promise<unknown>).then(value => (value === raw ? wrapped : value)) as unknown as R

  return (result === raw ? wrapped : result) as R
}

/**
 * Hold an instance write to the rules `Model.create` and `Model.update(id, data)`
 * already apply: the changed attributes are validated (`updating` for a stored
 * row, `creating` for a new one) and datetime attributes are converted to the
 * form their column stores.
 *
 * `row.update(data)` and `row.save()` used to reach the builder's own save with
 * neither, so the same model wrote `2026-11-17T10:00:00.000` through `create`
 * and `2026-11-17T10:00:00Z` through `row.update`, and a rule a static write
 * enforced could be skipped by loading the row first.
 */
const persistedChangesByTarget = new WeakMap<object, Record<string, unknown>>()
const activeAccessorReads = new WeakMap<object, Set<string>>()

function computeDirtyAttributes(target: WrappedModelInstance): Record<string, unknown> {
  if (typeof target.getChanges === 'function')
    return target.getChanges()

  return {}
}

const IGNORED_STRICT_PROPS = new Set([
  'then', 'catch', 'finally', 'toJSON', 'toArray', 'valueOf', 'toString',
  'constructor', 'prototype', '__proto__', 'inspect', 'asymmetricMatch',
  '$$typeof', 'nodeType', 'length', 'splice', 'callee',
])

function isIgnoredStrictProperty(prop: string): boolean {
  return prop.startsWith('_') || IGNORED_STRICT_PROPS.has(prop)
}

function prepareInstanceWrite(target: WrappedModelInstance): void {
  const def = target._definition
  if (!def) return

  // A row about to be inserted (`make(data).save()`, `forceCreate`) gets the
  // declared defaults it leaves out, as `Model.create` does.
  if (target._exists === false && target._attributes && typeof target._attributes === 'object') {
    const missing = missingDeclaredDefaults(def, target._attributes)
    if (missing) Object.assign(target._attributes, missing)
  }

  const changes = computeDirtyAttributes(target)
  if (!changes || Object.keys(changes).length === 0) return

  if (!validationIsSuppressed() && hasWriteValidators(def)) {
    const result = validateWriteBody(changes, def, target._exists === false ? 'creating' : 'updating')
    if (!result.valid)
      throw new ModelValidationError(String(def.name ?? 'Model'), result.errors)
  }

  const normalized = normalizeTimestampWrites(changes, def)
  if (normalized === changes) return

  for (const [key, value] of Object.entries(normalized)) {
    if (value !== changes[key])
      target._attributes[key] = value
  }
}

interface InstanceSerializationState {
  hidden: Set<string> | null
  visible: Set<string> | null
  appends: Set<string>
}

const serializationStateByTarget = new WeakMap<object, InstanceSerializationState>()
const retrievedObserverFired = new WeakSet<object>()
const retrievedObserverSuppression = new AsyncLocalStorage<{ suppressed: boolean }>()
const settersAlreadyApplied = new WeakSet<object>()

/**
 * An instance's attributes as a `set:` hook reads them: under the declared
 * name as well as the column.
 *
 * An instance keys its attributes by column, while `create` hands the hook the
 * names the caller wrote. Without this, a hook reading `attrs.nickName` was
 * given `undefined` on every instance write and stored whatever it made of it.
 * A sibling the hook assigns lands on its column for the same reason.
 */
function attributesByDeclaredName(attributes: Record<string, unknown>): Record<string, unknown> {
  if (!attributes || typeof attributes !== 'object') return attributes

  const keyFor = (target: object, prop: string | symbol): string | symbol => {
    if (typeof prop !== 'string' || prop in target) return prop

    const column = toColumnName(prop)
    return Object.hasOwn(target, column) ? column : prop
  }

  return new Proxy(attributes, {
    get: (target, prop) => Reflect.get(target, keyFor(target, prop)),
    set: (target, prop, value) => Reflect.set(target, keyFor(target, prop), value),
    has: (target, prop) => Reflect.has(target, keyFor(target, prop)),
  })
}

function withoutRetrievedObserver<T>(fn: () => T): T {
  return retrievedObserverSuppression.run({ suppressed: true }, fn)
}

function getOrCreateSerializationState(rawTarget: object): InstanceSerializationState {
  let state = serializationStateByTarget.get(rawTarget)

  if (!state) {
    state = { hidden: null, visible: null, appends: new Set() }
    serializationStateByTarget.set(rawTarget, state)
  }

  return state
}

function normalizeAttrList(attrs: string | readonly string[]): string[] {
  return Array.isArray(attrs) ? attrs.map(String) : [String(attrs)]
}

function matchesAttrSet(set: Set<string>, key: string): boolean {
  if (set.has(key)) return true

  const col = toColumnName(key)
  if (set.has(col)) return true

  const camel = key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
  return set.has(camel)
}

function serializeModelInstance(
  rawTarget: object,
  target: WrappedModelInstance,
  recv: WrappedModelInstance,
): Record<string, unknown> {
  const state = serializationStateByTarget.get(rawTarget)
  const defAppends = Array.isArray(target._definition?.appends)
    ? target._definition.appends
    : []
  const defaultHidden = hiddenAttributeNames(target._definition as BQBModelDefinition | undefined)

  if (!state && defAppends.length === 0 && defaultHidden.size === 0 && typeof target.toJSON === 'function') {
    return target.toJSON()
  }

  const out: Record<string, unknown> = {}
  const attrs = target._attributes ?? {}
  const effectiveHidden = state?.hidden ?? defaultHidden
  const effectiveVisible = state?.visible ?? null

  const isKeyIncluded = (key: string): boolean => {
    if (effectiveVisible !== null) return matchesAttrSet(effectiveVisible, key)

    return !matchesAttrSet(effectiveHidden, key)
  }

  for (const [k, v] of Object.entries(attrs)) {
    if (isKeyIncluded(k)) out[k] = v
  }

  const rels = target._relations

  if (rels && typeof rels === 'object') {
    for (const [relName, relVal] of Object.entries(rels)) {
      if (!isKeyIncluded(relName)) continue

      if (Array.isArray(relVal)) {
        out[relName] = relVal.map(item => (item && typeof (item as { toJSON?: () => unknown }).toJSON === 'function') ? (item as { toJSON: () => unknown }).toJSON() : item)
      }
      else if (relVal && typeof (relVal as { toJSON?: () => unknown }).toJSON === 'function') {
        out[relName] = (relVal as { toJSON: () => unknown }).toJSON()
      }
      else {
        out[relName] = relVal
      }
    }
  }

  const allAppends = new Set<string>([...defAppends, ...(state?.appends ?? [])])

  for (const attr of allAppends) {
    if (effectiveVisible !== null && !matchesAttrSet(effectiveVisible, attr)) continue
    if (effectiveVisible === null && matchesAttrSet(effectiveHidden, attr)) continue

    out[attr] = recv[attr]
  }

  return out
}

function notifyRetrievedInstance(instance: unknown): void {
  if (retrievedObserverSuppression.getStore()?.suppressed === true) return
  if (!instance || typeof instance !== 'object') return

  const raw = (instance as { _attributes?: Record<string, unknown>, _definition?: LooseModelDef, _exists?: boolean })
  if (!raw._attributes || !raw._definition || raw._exists === false) return
  if (retrievedObserverFired.has(raw._attributes)) return
  if (getObservers(raw._definition).length === 0) return

  retrievedObserverFired.add(raw._attributes)
  void runObserverHook(raw._definition, 'retrieved', instance, eventsAreSuppressed)
}

function appendActiveScopePredicates(
  def: { name?: string, traits?: Record<string, unknown> } | undefined,
  dialect: ReturnType<typeof getDatabaseDialect>,
  whereParts: string[],
  whereParams: unknown[],
): void {
  const traits = def?.traits as Record<string, unknown> | undefined
  if (!traits) return

  const tenancyCfg = resolveTenancyConfig(traits)

  if (tenancyCfg && !Tenancy.isSuspended()) {
    const tenantId = Tenancy.current()

    if (tenantId !== null) {
      assertSafeIdentifier(tenancyCfg.column, { context: 'tenancy column' })
      whereParts.push(`${quoteSqlIdent(tenancyCfg.column, dialect)} = ?`)
      whereParams.push(tenantId)
    }
    else if (tenancyCfg.required) {
      throw new MissingTenantError(String(def?.name ?? 'Model'), tenancyCfg.column)
    }
  }

  if (traits.useSoftDeletes || traits.softDeletable) {
    whereParts.push(`${quoteSqlIdent('deleted_at', dialect)} IS NULL`)
  }
}

function hasTopLevelLimit(sql: string): boolean {
  let depth = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    const next = sql[i + 1]

    if (inSingle) {
      if (ch === '\'' && next === '\'') { i++; continue }
      if (ch === '\'') inSingle = false
      continue
    }

    if (inDouble) {
      if (ch === '"' && next === '"') { i++; continue }
      if (ch === '"') inDouble = false
      continue
    }

    if (inBacktick) {
      if (ch === '`' && next === '`') { i++; continue }
      if (ch === '`') inBacktick = false
      continue
    }

    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inBacktick = true; continue }

    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < sql.length - 1 && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i++
      continue
    }

    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }

    if (depth === 0 && (ch === 'L' || ch === 'l')) {
      const slice = sql.slice(i, i + 5)

      if (slice.toUpperCase() === 'LIMIT') {
        const prev = i > 0 ? sql[i - 1]! : ' '
        const after = i + 5 < sql.length ? sql[i + 5]! : ' '
        if (!/[a-z0-9_]/i.test(prev) && !/[a-z0-9_]/i.test(after))
          return true
      }
    }
  }

  return false
}

async function executeAtomicIncrement(
  table: string,
  columnDeltas: Record<string, number>,
  extra: Record<string, unknown>,
  whereSql: string,
  whereParams: unknown[],
  hasTimestamps: boolean,
  definition?: { attributes?: Record<string, unknown> },
): Promise<number> {
  assertSafeIdentifier(table, { context: 'increment table' })
  const entries = Object.entries(columnDeltas)
  if (entries.length === 0) return 0

  const dialect = getDatabaseDialect()
  const q = (ident: string) => quoteSqlIdent(ident, dialect)
  const setClauses: string[] = []
  const params: unknown[] = []

  for (const [rawCol, delta] of entries) {
    const col = toColumnName(rawCol)
    assertSafeIdentifier(col, { context: 'increment column' })
    if (sensitiveColumn(definition, col))
      throw new TypeError(`[orm] Sensitive attribute '${col}' cannot be incremented.`)

    const amount = Number(delta)
    if (!Number.isFinite(amount))
      throw new TypeError(`[ORM] Increment amount for '${rawCol}' must be a finite number`)

    const qCol = q(col)

    if (amount >= 0) {
      setClauses.push(`${qCol} = COALESCE(${qCol}, 0) + ?`)
      params.push(amount)
    }
    else {
      setClauses.push(`${qCol} = COALESCE(${qCol}, 0) - ?`)
      params.push(Math.abs(amount))
    }
  }

  const extraColumns = new Set<string>()

  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(await encryptWritePayload(definition, extra))) {
      const col = toColumnName(k)
      assertSafeIdentifier(col, { context: 'increment extra column' })
      setClauses.push(`${q(col)} = ?`)
      params.push(v)
      extraColumns.add(col)
    }
  }

  if (hasTimestamps && !extraColumns.has('updated_at')) {
    setClauses.push(`${q('updated_at')} = ?`)
    params.push(sqlDateTime())
  }

  markContextWrote()
  const sql = `UPDATE ${q(table)} SET ${setClauses.join(', ')}${whereSql ? ` WHERE ${whereSql}` : ''}`
  return await executeOrmWrite(sql, [...params, ...whereParams])
}

async function executeInstanceIncrement(
  target: WrappedModelInstance,
  columnDeltas: Record<string, number>,
  extra: Record<string, unknown> = {},
): Promise<number> {
  const def = target._definition as BQBModelDefinition | undefined
  if (!def?.table)
    throw new Error('[ORM] increment/decrement requires a model with a table definition')

  const pk = def.primaryKey || 'id'
  const pkVal = target._attributes?.[pk] ?? target.id
  if (pkVal == null)
    throw new Error(`[ORM] Cannot increment/decrement unsaved ${def.name} instance without primary key '${pk}'`)

  assertSafeIdentifier(pk, { context: 'increment primary key' })
  const dialect = getDatabaseDialect()
  const whereParts = [`${quoteSqlIdent(pk, dialect)} = ?`]
  const whereParams: unknown[] = [pkVal]
  appendActiveScopePredicates(def as { name?: string, traits?: Record<string, unknown> }, dialect, whereParts, whereParams)

  const hasTimestamps = Boolean(def.traits?.useTimestamps || def.traits?.timestampable)
  const affected = await executeAtomicIncrement(def.table, columnDeltas, extra, whereParts.join(' AND '), whereParams, hasTimestamps, def)

  if (affected > 0 && target._attributes) {
    for (const [rawCol, delta] of Object.entries(columnDeltas)) {
      const col = toColumnName(rawCol)
      const current = Number(target._attributes[col] ?? target._attributes[rawCol] ?? 0)
      const next = current + Number(delta)
      target._attributes[col] = next
      if (target._original && typeof target._original === 'object')
        target._original[col] = next
    }

    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        const col = toColumnName(k)
        target._attributes[col] = v
        if (target._original && typeof target._original === 'object')
          target._original[col] = v
      }
    }
  }

  return affected
}

async function executeOptimisticInstanceUpdate(
  rawTarget: object,
  target: WrappedModelInstance,
  recv: WrappedModelInstance,
  versionCol: string,
): Promise<unknown> {
  const def = target._definition as (Omit<BQBModelDefinition, 'hooks'> & { hooks?: Record<string, (...a: unknown[]) => unknown>, touches?: readonly string[] }) | undefined
  if (!def?.table)
    throw new Error('[ORM] Optimistic locking requires a table definition')

  const pk = def.primaryKey || 'id'
  const pkVal = target._attributes?.[pk] ?? target.id
  if (pkVal == null)
    throw new Error(`[ORM] Cannot update ${def.name} without primary key '${pk}'`)

  if (target._original?.[pk] !== pkVal)
    throw new Error(`[ORM] Cannot change the primary key of ${def.name} during an optimistic update`)

  assertSafeIdentifier(def.table, { context: 'optimistic lock table' })
  assertSafeIdentifier(pk, { context: 'optimistic lock primary key' })
  assertSafeIdentifier(versionCol, { context: 'optimistic lock version column' })

  const setters = def.set as Record<string, (attrs: Record<string, unknown>) => unknown> | undefined

  if (setters && typeof target.isDirty === 'function') {
    for (const [key, fn] of Object.entries(setters)) {
      if (typeof fn !== 'function') continue

      const column = toColumnName(key)
      if (!target.isDirty(column)) continue

      target._attributes[column] = await fn(target._attributes as Record<string, unknown>)
    }
  }

  const casts = castsOf(def)
  const observed = casts && getObservers(def).length > 0
  if (observed) castForReading(target, casts)

  // Run observer before-hooks (`saving`, `updating`) + model `beforeUpdate` hooks
  if (!(await runObserverHook(def, 'saving', recv, eventsAreSuppressed)))
    return false
  if (!(await runObserverHook(def, 'updating', recv, eventsAreSuppressed)))
    return false

  if (typeof def.hooks?.beforeUpdate === 'function') {
    try {
      await (def.hooks.beforeUpdate as (model: unknown) => unknown)(recv)
    }
    catch (err) {
      if (err instanceof ObserverCancelledError) return false

      throw err
    }
  }

  const expectedVersion = Number(target._original?.[versionCol] ?? target._attributes?.[versionCol] ?? 1)
  const nextVersion = expectedVersion + 1
  if (casts) castForStorage(target, casts)
  const dirtyBeforeSave: Record<string, unknown> = { ...await encryptWritePayload(def, computeDirtyAttributes(target)) }

  const dialect = getDatabaseDialect()
  const setClauses: string[] = []
  const params: unknown[] = []
  const writtenCols = new Set<string>()
  const tenancyCfg = resolveTenancyConfig(def.traits as Record<string, unknown> | undefined)

  for (const [k, v] of Object.entries(dirtyBeforeSave)) {
    const col = toColumnName(k)
    if (col === pk || col === versionCol) continue
    if (tenancyCfg && !Tenancy.isSuspended() && Tenancy.current() !== null && col === tenancyCfg.column && String(v) !== String(Tenancy.current()))
      throw new MassAssignmentException(def.name, k, 'guarded')

    assertSafeIdentifier(col, { context: 'optimistic lock update column' })
    setClauses.push(`${quoteSqlIdent(col, dialect)} = ?`)
    params.push(v)
    writtenCols.add(col)
  }

  const hasTimestamps = Boolean(def.traits?.useTimestamps || def.traits?.timestampable)
  const now = hasTimestamps && !writtenCols.has('updated_at') ? sqlDateTime() : undefined

  if (now !== undefined) {
    setClauses.push(`${quoteSqlIdent('updated_at', dialect)} = ?`)
    params.push(now)
  }

  const qVersion = quoteSqlIdent(versionCol, dialect)
  setClauses.push(`${qVersion} = ${qVersion} + 1`)

  const whereParts = [`${quoteSqlIdent(pk, dialect)} = ?`, `${qVersion} = ?`]
  const whereParams: unknown[] = [pkVal, expectedVersion]
  appendActiveScopePredicates(def as { name?: string, traits?: Record<string, unknown> }, dialect, whereParts, whereParams)

  markContextWrote()
  const sql = `UPDATE ${quoteSqlIdent(def.table, dialect)} SET ${setClauses.join(', ')} WHERE ${whereParts.join(' AND ')}`
  const affected = await executeOrmWrite(sql, [...params, ...whereParams])

  if (affected === 0)
    throw new StaleObjectError(def.name, pkVal, expectedVersion, versionCol)

  target._attributes[versionCol] = nextVersion
  if (now !== undefined) target._attributes.updated_at = now
  if (observed) castForReading(target, casts)
  target._original = { ...target._attributes }
  persistedChangesByTarget.set(rawTarget, { ...dirtyBeforeSave, [versionCol]: nextVersion })

  await runObserverHook(def, 'updated', recv, eventsAreSuppressed)
  await runObserverHook(def, 'saved', recv, eventsAreSuppressed)
  if (typeof def.hooks?.afterUpdate === 'function')
    await def.hooks.afterUpdate(recv)
  if (def.touches?.length)
    await touchParents(def as OrmRelationModelDef, recv as OrmInstanceLike)
  const searchCfg = resolveSearchConfig(def.traits?.useSearch, def as BQBModelDefinition)

  if (searchCfg && !eventsAreSuppressed() && !searchSyncIsSuppressed()) {
    const idxName = searchCfg.index ?? def.table ?? snakeCase(`${def.name}s`)
    runAfterWrite(`Search index update for ${def.name}`, async () => {
      if (typeof searchCfg.shouldBeSearchable === 'function' && !(await searchCfg.shouldBeSearchable(recv))) {
        await removeInline(idxName, normalizeSearchDocumentId(pkVal), def.name)
        return
      }

      const doc = await projectDocumentFromTrait(recv, searchCfg)

      if (!doc) {
        await removeInline(idxName, normalizeSearchDocumentId(pkVal), def.name)
        return
      }

      await indexInline(idxName, doc, def.name, searchCfg)
    })
  }

  return recv
}

function applyTenancyDefaultsToPayload(
  definition: OrmRelationModelDef,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const tenancyCfg = resolveTenancyConfig(definition.traits as Record<string, unknown> | undefined)
  if (!tenancyCfg || Tenancy.isSuspended()) return payload

  const col = tenancyCfg.column
  const camelCol = col.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
  const providedSnake = payload[col] !== undefined && payload[col] !== null
  const providedCamel = payload[camelCol] !== undefined && payload[camelCol] !== null
  const tenantId = Tenancy.current()

  if (tenantId !== null) {
    if (providedSnake && String(payload[col]) !== String(tenantId))
      throw new MassAssignmentException(String(definition.name ?? 'Model'), col, 'guarded')
    if (providedCamel && String(payload[camelCol]) !== String(tenantId))
      throw new MassAssignmentException(String(definition.name ?? 'Model'), camelCol, 'guarded')

    const out = { ...payload, [col]: tenantId }
    if (camelCol !== col)
      delete out[camelCol]
    return out
  }

  if (providedSnake || providedCamel) return payload

  if (tenancyCfg.required) {
    throw new MissingTenantError(String(definition.name ?? 'Model'), col)
  }

  return payload
}

interface ProxyMethodContext {
  rawTarget: object
  target: WrappedModelInstance
  recv: WrappedModelInstance
  casts?: Record<string, CastDefinition>
}

type ProxyMethodFactory = (ctx: ProxyMethodContext) => unknown

const STATE_MACHINE_METHOD_NAMES = new Set<string>([
  'canTransitionTo',
  'canTransitionFieldTo',
  'availableTransitions',
  'transitionTo',
  'transitionFieldTo',
  'stateHistory',
])

const instanceMethodCache = new WeakMap<object, Map<string | symbol, unknown>>()
const instanceRelationWrapperCache = new WeakMap<object, Map<string, { raw: unknown, wrapped: unknown }>>()
const instanceBoundFnCache = new WeakMap<object, Map<string | symbol, { rawFn: unknown, bound: unknown }>>()

function getOrCreateMethodCache(rawTarget: object): Map<string | symbol, unknown> {
  let cache = instanceMethodCache.get(rawTarget)

  if (!cache) {
    cache = new Map<string | symbol, unknown>()
    instanceMethodCache.set(rawTarget, cache)
  }

  return cache
}

/**
 * `row` with every encrypted attribute in it encrypted, under whichever name
 * it was sent: the one step every write takes on its way to the database.
 *
 * It has to be the last one. A `set:` hook, a cast, a lifecycle hook or a
 * listener that runs after it can put plain text back, and one that runs
 * before it is given the text rather than an `enc:` envelope. Instance writes
 * and inserts reach it from `encryptionHooks()`, the writes that build their
 * own SQL and a query's `update()` call it themselves.
 *
 * A value that is ciphertext already is left as it is.
 */
function encryptWritePayload<Row extends Record<string, unknown>>(definition: { attributes?: Record<string, unknown> } | undefined, row: Row): Row {
  const fields = definition ? collectEncryptedAttributes(definition) : []
  if (!fields.length)
    return row

  return settle(function* (): Generator<unknown, Row, unknown> {
    const safe = { ...row } as Record<string, unknown>
    for (const field of fields) {
      const sensitive = sensitiveColumn(definition, field)

      for (const key of encryptedAliases(field)) {
        if (Object.hasOwn(row, key))
          safe[key] = yield* wait(encryptValueInPlace(row[key], sensitive))
      }
    }
    return safe as Row
  })
}

/**
 * The lifecycle hooks that encrypt what an insert or an instance update is
 * about to store. `last` goes after every other hook of the model, so what
 * those change is encrypted too. `first` goes before every other one: an
 * `updated` listener reads the text it always has, except for a `sensitive`
 * attribute, which stays ciphertext there.
 */
function encryptionHooks(
  definition: { name: string, table?: string, attributes?: Record<string, unknown> },
): { first?: BQBModelDefinition['hooks'], last?: BQBModelDefinition['hooks'] } {
  const fields = collectEncryptedAttributes(definition)
  if (!fields.length)
    return {}
  const source = encryptionSource(definition)
  const readable = fields.filter(field => !sensitiveColumn(definition, field))
  const encryptInto = (bag: Record<string, unknown>, values: Record<string, unknown>) => settle(function* () {
    const safe = yield* wait(encryptWritePayload(definition, values))
    for (const field of fields) {
      for (const key of encryptedAliases(field)) {
        if (Object.hasOwn(safe, key))
          bag[key] = safe[key]
      }
    }
  })
  return {
    first: { afterUpdate: (model: unknown) => decryptAttrsInPlace(model, readable, source) },
    last: {
      beforeCreate: (data: Record<string, unknown>) => encryptInto(data, data),
      // Both, because the builder's versions differ in which one they write:
      // some read the instance again, later ones copy `data` onto it first.
      // The optimistic-lock update passes no `data` and encrypts for itself.
      beforeUpdate: (model: unknown, data?: Record<string, unknown>) => settle(function* () {
        if (!data) return
        const instance = model as WrappedModelInstance
        yield* wait(encryptInto(instance._attributes, computeDirtyAttributes(instance)))
        yield* wait(encryptInto(data, data))
      }),
    },
  } as { first: BQBModelDefinition['hooks'], last: BQBModelDefinition['hooks'] }
}

/**
 * The builder's own save, with the instance handed back in plain text: the
 * columns `encryptionHooks()` encrypted for the database are decrypted again,
 * whether the write succeeded or not.
 */
function saveInPlainText(target: WrappedModelInstance): unknown {
  const def = target._definition
  const fields = def ? collectEncryptedAttributes(def) : []
  if (!def || fields.length === 0)
    return serializeSqliteWrite(() => target.save())

  return settle(function* () {
    try {
      return yield* wait(serializeSqliteWrite(() => target.save()))
    }
    finally {
      yield* wait(decryptAttrsInPlace(target, fields, encryptionSource(def)))
    }
  })
}

function createSaveMethod(
  rawTarget: object,
  target: WrappedModelInstance,
  recv: WrappedModelInstance,
  asAsync: boolean,
): () => unknown {
  const executeSave = (): unknown => settle(function* (): Generator<unknown, unknown, unknown> {
    prepareInstanceWrite(target)
    markContextWrote()
    const def = target._definition
    const isNew = target._exists === false

    // Auto-fill tenant column, initial state defaults, and optimistic-lock version column on insert
    if (isNew && target._attributes && def) {
      const withTenant = applyTenancyDefaultsToPayload(def, target._attributes)
      if (withTenant !== target._attributes) Object.assign(target._attributes, withTenant)
      const states = (def as { states?: ModelStatesConfig }).states

      if (states) {
        const withStates = applyStateDefaultsToPayload(states, target._attributes)
        if (withStates !== target._attributes) Object.assign(target._attributes, withStates)
      }

      const optLock = resolveOptimisticLockingConfig(def.traits as Record<string, unknown> | undefined)

      if (optLock && (target._attributes[optLock.column] === undefined || target._attributes[optLock.column] === null)) {
        target._attributes[optLock.column] = 1
      }
    }

    // Optimistic locking conditional UPDATE on existing rows
    const optLock = !isNew ? resolveOptimisticLockingConfig(def?.traits as Record<string, unknown> | undefined) : null
    if (optLock) {
      return yield* wait(saveKeepingReadable(target, () => executeOptimisticInstanceUpdate(rawTarget, target, recv, optLock.column)))
    }

    const setters = def?.set as Record<string, (attrs: Record<string, unknown>) => unknown> | undefined
    if (!setters || Object.keys(setters).length === 0 || typeof target.isDirty !== 'function') {
      const dirtyBeforeSave = computeDirtyAttributes(target)

      try {
        const saved = yield* wait(keepWrapped(saveKeepingReadable(target, () => saveInPlainText(target)), rawTarget, recv))
        persistedChangesByTarget.set(rawTarget, dirtyBeforeSave)
        return saved
      }
      catch (err) {
        if (err instanceof ObserverCancelledError) return false

        throw err
      }
    }

    for (const [key, fn] of Object.entries(setters)) {
      if (typeof fn !== 'function') continue

      const column = toColumnName(key)
      if (!target.isDirty(column)) continue

      target._attributes[column] = yield* wait(fn(target._attributes as Record<string, unknown>))
    }
    const dirtyBeforeSave = computeDirtyAttributes(target)
    // Guard against double-running setters during inner target.save() using a per-instance
    // WeakSet rather than mutating the shared `def.set` object across concurrent async saves.
    const attrObj = target._attributes as object | undefined
    if (attrObj) settersAlreadyApplied.add(attrObj)
    try {
      const result = yield* wait(keepWrapped(saveKeepingReadable(target, () => saveInPlainText(target)), rawTarget, recv))
      persistedChangesByTarget.set(rawTarget, dirtyBeforeSave)
      return result
    }
    catch (err) {
      if (err instanceof ObserverCancelledError) return false

      throw err
    }
    finally {
      if (attrObj) settersAlreadyApplied.delete(attrObj)
    }
  })

  const save = (): unknown => {
    const def = target._definition
    if (waitsForTransactionalAudit(def)) {
      return db.transaction(async () => await executeSave())
    }

    return writeResult(waitsForWrite(def?.__writesWait), () => serializeSqliteWrite(executeSave))
  }
  return asAsync ? async () => save() : save
}

const PROXY_METHOD_DISPATCH: Record<string, ProxyMethodFactory> = {
  getDirty: ({ target }) => function () {
    return computeDirtyAttributes(target)
  },
  getChanges: ({ rawTarget }) => function () {
    return { ...(persistedChangesByTarget.get(rawTarget) ?? {}) }
  },
  wasChanged: ({ rawTarget }) => function (attributes?: string | string[]) {
    const changes = persistedChangesByTarget.get(rawTarget)
    if (!changes) return false
    const keys = Object.keys(changes)
    if (keys.length === 0) return false
    if (attributes === undefined) return true
    const list = Array.isArray(attributes) ? attributes : [attributes]
    return list.some(key => Object.hasOwn(changes, key) || Object.hasOwn(changes, toColumnName(key)))
  },
  is: ({ target }) => function (other: unknown): boolean {
    if (!other || typeof other !== 'object') return false
    const otherObj = other as WrappedModelInstance
    const selfDef = target._definition
    const otherDef = otherObj._definition
    const selfTable = selfDef?.table
    const otherTable = otherDef?.table
    if (!selfTable || !otherTable || selfTable !== otherTable) return false
    const pk = selfDef?.primaryKey || 'id'
    const otherPk = otherDef?.primaryKey || 'id'
    if (pk !== otherPk) return false
    const selfId = target._attributes?.[pk] ?? target.id
    const otherId = otherObj._attributes?.[otherPk] ?? otherObj.id
    if (selfId === null || selfId === undefined || otherId === null || otherId === undefined) return false
    return selfId === otherId
  },
  isNot: ({ recv }) => function (other: unknown): boolean {
    return !(recv as unknown as { is: (o: unknown) => boolean }).is(other)
  },
  makeVisible: ({ rawTarget, target, recv }) => function (attrs: string | readonly string[]) {
    const st = getOrCreateSerializationState(rawTarget)
    const list = normalizeAttrList(attrs)
    if (st.hidden === null)
      st.hidden = new Set(hiddenAttributeNames(target._definition as BQBModelDefinition | undefined))
    for (const attr of list) {
      const snake = toColumnName(attr)
      const camel = attr.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
      st.hidden.delete(attr)
      st.hidden.delete(snake)
      st.hidden.delete(camel)
      if (st.visible !== null) st.visible.add(attr)
    }
    return recv
  },
  makeHidden: ({ rawTarget, target, recv }) => function (attrs: string | readonly string[]) {
    const st = getOrCreateSerializationState(rawTarget)
    const list = normalizeAttrList(attrs)
    if (st.hidden === null)
      st.hidden = new Set(hiddenAttributeNames(target._definition as BQBModelDefinition | undefined))
    for (const attr of list) {
      const snake = toColumnName(attr)
      const camel = attr.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
      st.hidden.add(attr)
      st.hidden.add(snake)

      if (st.visible !== null) {
        st.visible.delete(attr)
        st.visible.delete(snake)
        st.visible.delete(camel)
      }
    }
    return recv
  },
  setVisible: ({ rawTarget, recv }) => function (attrs: string | readonly string[]) {
    const st = getOrCreateSerializationState(rawTarget)
    st.visible = new Set(normalizeAttrList(attrs))
    return recv
  },
  setHidden: ({ rawTarget, recv }) => function (attrs: string | readonly string[]) {
    const st = getOrCreateSerializationState(rawTarget)
    st.hidden = new Set(normalizeAttrList(attrs))
    st.visible = null
    return recv
  },
  append: ({ rawTarget, recv }) => function (attrs: string | readonly string[]) {
    const st = getOrCreateSerializationState(rawTarget)
    for (const attr of normalizeAttrList(attrs)) st.appends.add(attr)
    return recv
  },
  toJSON: ({ rawTarget, target, recv }) => function () {
    return serializeModelInstance(rawTarget, target, recv)
  },
  toArray: ({ rawTarget, target, recv }) => function () {
    return serializeModelInstance(rawTarget, target, recv)
  },
  fresh: ({ target, casts }) => function (relations?: WithInput | WithInput[]) {
    const def = target._definition as BQBModelDefinition | undefined
    const loadAfter = (freshRaw: unknown) => {
      if (!freshRaw) return null

      const wrappedFresh = wrapModelInstance(freshRaw as object, casts)
      if (relations === undefined || (Array.isArray(relations) && relations.length === 0))
        return wrappedFresh

      const relArgs = Array.isArray(relations) ? relations : [relations]
      return loadRelations([wrappedFresh], ...relArgs).then(() => wrappedFresh)
    }

    if (typeof target.fresh === 'function') {
      const out = target.fresh()
      if (out && typeof (out as PromiseLike<unknown>).then === 'function')
        return (out as Promise<unknown>).then(loadAfter)

      return loadAfter(out)
    }

    const pk = def?.primaryKey || 'id'
    const pkVal = target._attributes?.[pk] ?? target.id
    if (pkVal == null || !def?.table) return null
    assertSafeIdentifier(def.table, { context: 'fresh table' })
    assertSafeIdentifier(pk, { context: 'fresh primary key' })
    return executeOrmSql(`SELECT * FROM ${quoteSqlIdent(def.table)} WHERE ${quoteSqlIdent(pk)} = ? LIMIT 1`, [pkVal]).then((rows) => {
      if (!rows[0]) return null

      return loadAfter({ ...target, _attributes: { ...rows[0] }, _original: { ...rows[0] }, _exists: true, _relations: {} })
    })
  },
  increment: ({ target }) => function (column: string, amount: number = 1, extra: Record<string, unknown> = {}) {
    return executeInstanceIncrement(target, { [column]: Number(amount) }, extra)
  },
  decrement: ({ target }) => function (column: string, amount: number = 1, extra: Record<string, unknown> = {}) {
    return executeInstanceIncrement(target, { [column]: -Number(amount) }, extra)
  },
  incrementEach: ({ target }) => function (columns: Record<string, number>, extra: Record<string, unknown> = {}) {
    return executeInstanceIncrement(target, columns, extra)
  },
  decrementEach: ({ target }) => function (columns: Record<string, number>, extra: Record<string, unknown> = {}) {
    const negated: Record<string, number> = {}
    for (const [k, v] of Object.entries(columns)) negated[k] = -Number(v)
    return executeInstanceIncrement(target, negated, extra)
  },
  load: ({ recv }) => async function (...relations: WithInput[]) {
    await loadRelations([recv], ...relations)
    return recv
  },
  loadMissing: ({ recv }) => async function (...relations: WithInput[]) {
    await loadMissingRelations([recv], ...relations)
    return recv
  },
  touch: ({ target, recv }) => function (attribute?: string) {
    return touchInstance(recv, target._definition, attribute)
  },
  restore: ({ rawTarget, target, recv }) => {
    if (typeof target.restore !== 'function') return undefined

    return function (...args: unknown[]) {
      const lifecycle = (target._definition as MutableModelDefinition | undefined)?.__lifecycle
      const write = () => serializeSqliteWrite(() => target.restore!(...args))
      if (!lifecycle) return keepWrapped(write(), rawTarget, recv)
      return lifecycle.restore(recv, write).then(out => keepWrapped(out, rawTarget, recv))
    }
  },
  fill: ({ target, recv, casts }) => {
    if (typeof target.fill !== 'function') return undefined

    return function (data: Record<string, unknown>) {
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        let expanded = data

        if (casts && Object.keys(casts).length > 0) {
          expanded = castAttributes(data, casts, 'set', recv)
        }

        if (preventsSilentlyDiscardingAttributes()) {
          const defAttrs = target._definition?.attributes as Record<string, { fillable?: boolean, guarded?: boolean }> | undefined

          if (defAttrs) {
            const { allowed, guarded } = resolveMassAssignmentRuleSet(defAttrs)
            const discarded: string[] = []

            for (const key of Object.keys(expanded)) {
              const col = toColumnName(key)
              if (MASS_ASSIGNMENT_SYSTEM_COLUMNS.has(col)) continue

              if (guarded.has(col)) {
                discarded.push(key)
                continue
              }

              if (col.endsWith('_id')) continue

              if (!allowed.has(col)) discarded.push(key)
            }

            if (discarded.length > 0)
              triggerDiscardedAttributeViolation(recv, String(target._definition?.name ?? 'Model'), discarded)
          }
        }

        ;(target.fill as (payload: Record<string, unknown>) => unknown)(expanded)

        for (const column of casts ? Object.keys(casts) : []) {
          if (Object.hasOwn(expanded, column) && Object.is(target._attributes[column], expanded[column]))
            markStoredForm(target._attributes, column)
        }
      }
      return recv
    }
  },
  save: ({ rawTarget, target, recv }) => createSaveMethod(rawTarget, target, recv, false),
  saveAsync: ({ rawTarget, target, recv }) => createSaveMethod(rawTarget, target, recv, true),
  saveOrFail: ({ target, recv }) => function () {
    return settle(function* () {
      const result = yield* wait((recv as WrappedModelInstance).save())
      if (result === false || result === null || result === undefined || result === 0)
        throw new Error(`[ORM] Failed to save ${String(target._definition?.name ?? 'Model')} instance`)
      return result
    })
  },
  update: ({ target, recv }) => {
    if (typeof target.fill !== 'function') return undefined

    return function (data: Record<string, unknown>) {
      ;(recv as WrappedModelInstance).fill!(data)
      return (recv as WrappedModelInstance).save()
    }
  },
  updateOrFail: ({ target, recv }) => function (data: Record<string, unknown>) {
    return settle(function* () {
      const result = yield* wait((recv as WrappedModelInstance).update(data))
      if (result === false || result === null || result === undefined || result === 0)
        throw new Error(`[ORM] Failed to update ${String(target._definition?.name ?? 'Model')} instance`)
      return result
    })
  },
  updateAsync: ({ target, recv }) => async function (data: Record<string, unknown>) {
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (typeof target.fill === 'function') {
        ;(recv as WrappedModelInstance).fill!(data)
      }
      else {
        const def = target._definition
        if (def) applyMassAssignmentRules(def as BQBModelDefinition, data)

        for (const [k, v] of Object.entries(data)) {
          ;(recv)[k] = v
        }
      }
    }
    return (recv).saveAsync()
  },
  saveQuietly: ({ recv }) => function () {
    return withoutEvents(() => (recv as WrappedModelInstance).save())
  },
  saveAsyncQuietly: ({ recv }) => function () {
    return withoutEvents(() => (recv).saveAsync())
  },
  updateQuietly: ({ recv }) => function (data: Record<string, unknown>) {
    return withoutEvents(() => (recv as WrappedModelInstance).update(data))
  },
  updateAsyncQuietly: ({ recv }) => function (data: Record<string, unknown>) {
    return withoutEvents(() => (recv).updateAsync(data))
  },
  deleteQuietly: ({ recv }) => function () {
    return withoutEvents(() => (recv as WrappedModelInstance).delete())
  },
  replicate: ({ target, casts }) => function (except?: readonly string[]) {
    const def = target._definition as BQBModelDefinition | undefined
    const pk = def?.primaryKey || 'id'
    const strip = new Set<string>([pk, 'id', 'created_at', 'updated_at', 'deleted_at', 'uuid'])
    if (Array.isArray(except)) {
      for (const col of except) {
        strip.add(col)
        strip.add(toColumnName(col))
      }
    }

    let cloned: WrappedModelInstance
    if (typeof target.replicate === 'function') {
      cloned = target.replicate()
    }
    else {
      cloned = Object.assign(Object.create(Object.getPrototypeOf(target)), target, {
        _attributes: { ...(target._attributes ?? {}) },
      }) as WrappedModelInstance
    }

    if (cloned && typeof cloned === 'object') {
      cloned._exists = false
      cloned._hasSaved = false
      cloned._original = null
      cloned._relations = {}

      if (cloned._attributes && typeof cloned._attributes === 'object') {
        for (const key of Object.keys(cloned._attributes)) {
          if (strip.has(key) || strip.has(toColumnName(key)))
            delete cloned._attributes[key]
        }

        // The copy holds what the row held: do not cast it a second time.
        const forms = storedForms.get(target._attributes)
        if (forms) storedForms.set(cloned._attributes, forms === NO_STORED_FORMS ? forms : new Map(forms))
      }
    }

    return wrapModelInstance(cloned, casts)
  },
  toSearchableObject: ({ target }) => function toSearchableObject() {
    const def = target._definition as (BQBModelDefinition & { traits?: { useSearch?: boolean | SearchOptions } }) | undefined
    const searchCfg = resolveSearchConfig(def?.traits?.useSearch, def)
    if (!searchCfg) return null

    const attrs = target._attributes as Record<string, unknown> | undefined
    if (!attrs) return null

    const doc = searchDocumentFromRow(
      attrs,
      searchCfg,
      hiddenAttributeNames(def),
      target._relations as Record<string, unknown> | undefined,
    )
    if ((searchCfg as SearchableTraitConfig).softDelete && !('__soft_deleted' in doc))
      doc.__soft_deleted = Boolean(attrs.deleted_at)
    return doc
  },
}

const PROXY_RESERVED_KEYS = new Set<string>([
  ...Object.keys(PROXY_METHOD_DISPATCH),
  ...STATE_MACHINE_METHOD_NAMES,
])

function childCastsFor(item: unknown): Record<string, CastDefinition> | undefined {
  return (item as { _definition?: { casts?: Record<string, CastDefinition> } } | null | undefined)?._definition?.casts
}

/**
 * Which cast attributes of a row hold their column's stored form.
 *
 * A row holds its cast attributes as a read gives them, except for what
 * `fill()` put there, which is cast for the column already. The two cannot be
 * told apart by looking, and casting either of them again gives another value
 * or one the driver refuses. An attribute bag that was cast for reading has an
 * entry here, listing the stored form of the attributes that were given one;
 * such an attribute holds it for as long as the two are identical. A bag with
 * no entry comes straight from the database and is in stored form throughout.
 */
const storedForms = new WeakMap<object, Map<string, unknown>>()
const NO_STORED_FORMS: Map<string, unknown> = new Map()

function castsOf(definition: unknown): Record<string, CastDefinition> | undefined {
  return (definition as { casts?: Record<string, CastDefinition> } | undefined)?.casts
}

/** Note that `column` holds the stored form of its value. */
function markStoredForm(attributes: Record<string, unknown>, column: string): void {
  const forms = storedForms.get(attributes)
  if (forms === NO_STORED_FORMS) storedForms.set(attributes, new Map([[column, attributes[column]]]))
  else forms?.set(column, attributes[column])
}

/** Cast the attributes that are in stored form for reading, each of them once. */
function castForReading(instance: WrappedModelInstance, casts: Record<string, CastDefinition>): void {
  const attributes = instance._attributes
  const known = storedForms.get(attributes)
  if (known === NO_STORED_FORMS) return

  // An update that is under way keeps the stored form of what it reads here,
  // for `castForStorage()` to put back where nothing changed the value since.
  const forms = known ?? (instance._original ? new Map<string, unknown>() : NO_STORED_FORMS)

  for (const { attr, kind, caster } of resolveModelCasts(casts)) {
    if (kind === 'multi' || !Object.hasOwn(attributes, attr)) continue

    const held = attributes[attr]
    if (known && !(known.has(attr) && known.get(attr) === held)) continue

    if (forms !== NO_STORED_FORMS) forms.set(attr, held)
    attributes[attr] = (caster as CasterInterface).get.call(caster, held)
  }

  storedForms.set(attributes, forms)
}

/**
 * Cast the attributes a write is about to store for their columns: every one
 * of a new row, the changed ones of a stored row.
 */
function castForStorage(instance: WrappedModelInstance, casts: Record<string, CastDefinition>): void {
  const attributes = instance._attributes
  const forms = storedForms.get(attributes)
  if (!forms) return

  const isNew = instance._exists === false
  const original = isNew ? null : instance._original
  // Nothing was set on a stored row that has no originals yet.
  if (!isNew && !original) return

  const changes = isNew ? attributes : computeDirtyAttributes(instance)

  for (const { attr, kind, caster } of resolveModelCasts(casts)) {
    if (kind === 'multi' || !Object.hasOwn(attributes, attr) || !(Object.hasOwn(changes, attr) || forms.has(attr))) continue

    const cast = caster as CasterInterface
    const held = attributes[attr]
    const stored = forms.get(attr)
    const unchanged = forms.has(attr) && (held === stored || isDeepStrictEqual(held, cast.get.call(cast, stored)))
    attributes[attr] = unchanged ? stored : cast.set.call(cast, held)
    markStoredForm(attributes, attr)

    // The stored form of the new value can be what the old one reads as (cents
    // and whole amounts), which would pass for no change at all.
    if (original && Object.is(original[attr], attributes[attr])) {
      const before = cast.set.call(cast, original[attr])
      if (!Object.is(before, attributes[attr]))
        instance._original = { ...instance._original, [attr]: before }
    }
  }
}

/** The last hook but encryption: what the others left on the row, as its columns store it. */
function castHooks(definition: BQBModelDefinition): BQBModelDefinition['hooks'] {
  const casts = castsOf(definition)
  if (!casts || Object.keys(casts).length === 0) return undefined

  return { beforeUpdate: (model: unknown) => { castForStorage(model as WrappedModelInstance, casts) } }
}

/** Run a save that stores cast attributes, and leave the row as a read gives it. */
function saveKeepingReadable(target: WrappedModelInstance, write: () => unknown): unknown {
  const casts = castsOf(target._definition)
  if (!casts || !target._attributes || Object.keys(casts).length === 0) return write()

  const { _attributes: attributes, _original: original } = target

  if (target._exists === false) {
    castForStorage(target, casts)
    // An insert puts back every column it wrote, in stored form.
    storedForms.delete(attributes)
  }

  return settle(function* () {
    let saved = false
    try {
      const result = yield* wait(write())
      saved = true
      return result
    }
    finally {
      if (!saved && target._exists !== false) target._original = original
      const before = { ...attributes }
      castForReading(target, casts)

      if (saved && target._original) {
        for (const column of Object.keys(casts)) {
          if (Object.hasOwn(attributes, column) && Object.is(target._original[column], before[column]))
            target._original[column] = attributes[column]
        }

        storedForms.set(attributes, NO_STORED_FORMS)
      }
    }
  })
}

function wrapModelInstance<T extends object>(
  instance: T,
  casts?: Record<string, CastDefinition>,
): T {
  if (!instance || typeof instance !== 'object') return instance

  // The same members the handler below reads, named the same way.
  const candidate = instance as T & WrappedModelInstance & { [STACKS_PROXY_TAG]?: boolean }

  if (candidate[STACKS_PROXY_TAG]) return instance

  const attrs = candidate._attributes
  if (!attrs || typeof attrs !== 'object') return instance

  // Apply single-column & enum read-side casts once at wrap-time so every
  // downstream access (`car.charges_enabled`, `{ ...car }`, `car.toJSON()`)
  // sees the same correctly-typed value. Multi-attribute `CastsAttributes`
  // resolve dynamically in the Proxy `get` trap so they always reflect the
  // latest values of all constituent columns.
  // Once per attribute bag, however often its instance is wrapped.
  if (casts) castForReading(candidate, casts)

  let handler = casts
    ? castModelInstanceProxyHandlers.get(casts)
    : defaultModelInstanceProxyHandler

  if (!handler) {
    const resolvedCasts = casts ? resolveModelCasts(casts) : null
    const castByAttr = resolvedCasts
      ? new Map(resolvedCasts.map(entry => [entry.attr, entry]))
      : null

    handler = {
    get(rawTarget, prop, recv) {
      if (prop === STACKS_PROXY_TAG) return true

      const target = rawTarget as T & WrappedModelInstance

      if (typeof prop === 'string') {
        const a = target._attributes
        const isReserved = PROXY_RESERVED_KEYS.has(prop)
        const isInternal = !isReserved && isModelInstanceInternalKey(prop)

        // Fast path: plain data attributes bypass all method dispatch, reflection,
        // and wrapper allocations when there is no custom getter or multi-attr cast.
        if (!isReserved && !isInternal && a && Object.hasOwn(a, prop)) {
          const getters = target._definition?.get as Record<string, (model: WrappedModelInstance) => unknown> | undefined
          const hasGetter = getters !== undefined && typeof getters[prop] === 'function'
          const castEntry = castByAttr?.get(prop)
          if (!hasGetter && !(castEntry && castEntry.kind === 'multi'))
            return a[prop]
        }

        // Static dispatch table + per-instance method wrapper cache for ORM methods
        if (isReserved) {
          const methodCache = getOrCreateMethodCache(rawTarget)
          if (methodCache.has(prop))
            return methodCache.get(prop)

          const factory = PROXY_METHOD_DISPATCH[prop]

          if (factory) {
            const fn = factory({ rawTarget, target, recv, casts })

            if (fn !== undefined) {
              methodCache.set(prop, fn)
              return fn
            }
          }
          else if (STATE_MACHINE_METHOD_NAMES.has(prop)) {
            const states = (target._definition as { states?: ModelStatesConfig } | undefined)?.states

            if (states && Object.keys(states).length > 0) {
              const helper = createModelStateMachineHelper(recv, states)

              for (const smKey of STATE_MACHINE_METHOD_NAMES) {
                methodCache.set(smKey, (helper as unknown as Record<string, unknown>)[smKey])
              }

              return methodCache.get(prop)
            }
          }
        }

        if (!isInternal) {
          // 1) User-defined `get:` accessors on direct property access (e.g. `instance.fullName`).
          //    Guarded against re-entrancy so `get: { name: m => String(m.name).toUpperCase() }`
          //    reads the raw column inside the accessor without recursing infinitely.
          const getters = target._definition?.get as Record<string, (model: WrappedModelInstance) => unknown> | undefined

          if (getters) {
            const getterFn = typeof getters[prop] === 'function' ? getters[prop] : undefined

            if (getterFn) {
              let active = activeAccessorReads.get(rawTarget)

              if (!active?.has(prop)) {
                if (!active) {
                  active = new Set<string>()
                  activeAccessorReads.set(rawTarget, active)
                }

                active.add(prop)

                try {
                  const computed = getterFn(recv)
                  if (computed !== undefined || !(a && Object.hasOwn(a, prop)))
                    return computed
                }
                finally {
                  active.delete(prop)
                }
              }
            }
          }

          // 2) Multi-attribute `CastsAttributes` value-object read (may span multiple columns
          //    even when `prop` itself is not a real column in `_attributes`).
          const castEntry = castByAttr?.get(prop)

          if (castEntry && castEntry.kind === 'multi') {
            let active = activeAccessorReads.get(rawTarget)

            if (!active?.has(prop)) {
              if (!active) {
                active = new Set<string>()
                activeAccessorReads.set(rawTarget, active)
              }

              active.add(prop)

              try {
                const multi = castEntry.caster as CastsAttributes
                return multi.get.call(multi, recv, prop, a?.[prop], a ?? {})
              }
              finally {
                active.delete(prop)
              }
            }
          }

          // 3) Direct attribute on `_attributes` (e.g. after re-entrant getter read)
          if (a && Object.hasOwn(a, prop)) return a[prop]

          // 4) Eloquent-style relation access on `_relations` (cached per raw reference)
          const rels = target._relations

          if (rels && Object.hasOwn(rels, prop)) {
            const related = rels[prop]

            if (related && typeof related === 'object') {
              let relCache = instanceRelationWrapperCache.get(rawTarget)

              if (!relCache) {
                relCache = new Map<string, { raw: unknown, wrapped: unknown }>()
                instanceRelationWrapperCache.set(rawTarget, relCache)
              }

              const cachedRel = relCache.get(prop)
              if (cachedRel && cachedRel.raw === related)
                return cachedRel.wrapped

              const wrapped = Array.isArray(related)
                ? related.map(x => wrapModelInstance(x as object, childCastsFor(x)))
                : wrapModelInstance(related, childCastsFor(related))
              relCache.set(prop, { raw: related, wrapped })
              return wrapped
            }

            return related
          }

          // 5) Trait instance methods (cached per instance)
          const binding = TRAIT_INSTANCE_METHOD_BINDINGS[prop]

          if (binding) {
            const methodCache = getOrCreateMethodCache(rawTarget)
            if (methodCache.has(prop))
              return methodCache.get(prop)

            const traitBags = target._definition?.__traitMethods as TraitMethods | undefined
            const bag = traitBags?.[binding.bag] as Record<string, (...args: unknown[]) => unknown> | undefined
            const fn = bag?.[prop]

            if (typeof fn === 'function') {
              const boundTrait = binding.mode === 'model'
                ? (...args: unknown[]) => fn(recv, ...args)
                : (...args: unknown[]) => fn(target.id, ...args)
              methodCache.set(prop, boundTrait)
              return boundTrait
            }
          }

          // 6) camelCase -> snake_case attribute alias
          if (a) {
            const column = toColumnName(prop)
            if (column !== prop && Object.hasOwn(a, column))
              return a[column]
          }

          const definition = target._definition

          if (definition?.belongsToMany && (prop === 'pivot' || getDeclaredRelationNames(definition).has(prop))) {
            const pivot = (name: string) => {
              const relation = resolveOrmRelation(definition, name)
              if (relation?.type !== 'belongsToMany' || !definition.table)
                throw new Error(`'${name}' is not a belongsToMany relation on ${definition.name}.`)

              return createPivotWrites(definition.table, target._attributes?.[relation.localKey], relation, () => {
                if (target._relations)
                  delete target._relations[relation.name]
                instanceRelationWrapperCache.get(rawTarget)?.delete(relation.name)
              })
            }
            if (prop === 'pivot' && !(prop in target))
              return pivot

            if (resolveOrmRelation(definition, prop)?.type === 'belongsToMany') {
              const query = Reflect.get(target, prop, target)
              return () => Object.assign(typeof query === 'function' ? query.call(target) : {}, pivot(prop))
            }
          }

          // 7) Strict mode checks on existing instances when property was not found
          if (target._exists !== false && !(prop in (target as object))) {
            if (preventsLazyLoading() && getDeclaredRelationNames(target._definition).has(prop)) {
              triggerLazyLoadingViolation(recv, String(target._definition?.name ?? 'Model'), prop)
              return undefined
            }

            if (preventsAccessingMissingAttributes() && !isIgnoredStrictProperty(prop)) {
              triggerMissingAttributeViolation(recv, String(target._definition?.name ?? 'Model'), prop)
              return undefined
            }
          }
        }
      }

      const v = Reflect.get(target, prop, target)

      if (typeof v === 'function') {
        let boundCache = instanceBoundFnCache.get(rawTarget)

        if (!boundCache) {
          boundCache = new Map<string | symbol, { rawFn: unknown, bound: unknown }>()
          instanceBoundFnCache.set(rawTarget, boundCache)
        }

        const hit = boundCache.get(prop)
        if (hit && hit.rawFn === v)
          return hit.bound

        const wrappedFn = typeof prop === 'string' && INSTANCE_WRITES[prop]
          ? function (...args: unknown[]) {
              markContextWrote()
              const def = target._definition
              const runWrite = () => settle(function* () {
                try {
                  return yield* wait(keepWrapped((v as (...inner: unknown[]) => unknown).apply(target, args), rawTarget, recv))
                }
                catch (err) {
                  if (err instanceof ObserverCancelledError) return false

                  throw err
                }
              })
              if (waitsForTransactionalAudit(def) || (prop === 'delete' && cascadesInTransaction(def))) {
                return db.transaction(async () => await runWrite())
              }
              return writeResult(waitsForWrite(def?.__writesWait), () => serializeSqliteWrite(runWrite))
            }
          : v.bind(target)

        boundCache.set(prop, { rawFn: v, bound: wrappedFn })
        return wrappedFn
      }

      return v
    },
    set(rawTarget, prop, value, recv) {
      const target = rawTarget as T & WrappedModelInstance

      if (typeof prop === 'string' && !isModelInstanceInternalKey(prop)) {
        const a = target._attributes
        const setter = target.set

        // Multi-attribute or enum cast on direct property assignment (`inst.address = ...`)
        const castEntry = castByAttr?.get(prop)

        if (castEntry && a) {
          if (castEntry.kind === 'multi') {
            const out = applyMultiAttributeSet(castEntry.caster as CastsAttributes, recv, prop, value, a)

            if (out.isMap) {
              for (const [col, colVal] of Object.entries(out.columns)) {
                if (typeof setter === 'function') setter.call(target, col, colVal)
                else a[col] = colVal
              }

              return true
            }

            if (typeof setter === 'function') setter.call(target, prop, out.value)
            else a[prop] = out.value
            return true
          }

          if (castEntry.kind === 'enum') {
            const validated = (castEntry.caster as CasterInterface).set.call(castEntry.caster, value)
            if (typeof setter === 'function') setter.call(target, prop, validated)
            else a[prop] = validated
            return true
          }
        }

        if (a && Object.hasOwn(a, prop)) {
          if (typeof setter === 'function') setter.call(target, prop, value)
          else a[prop] = value
          return true
        }

        if (a) {
          const column = toColumnName(prop)

          if (column !== prop && Object.hasOwn(a, column)) {
            if (typeof setter === 'function') setter.call(target, column, value)
            else a[column] = value
            return true
          }
        }

        if (a && !(prop in (target as object))) {
          if (typeof setter === 'function') setter.call(target, prop, value)
          else a[prop] = value
          return true
        }
      }

      return Reflect.set(target, prop, value, recv)
    },
    has(rawTarget, prop) {
      const target = rawTarget as T & WrappedModelInstance

      if (typeof prop === 'string' && !isModelInstanceInternalKey(prop)) {
        const a = target._attributes
        if (a && Object.hasOwn(a, prop)) return true

        const rels = target._relations
        if (rels && Object.hasOwn(rels, prop)) return true

        const getters = target._definition?.get as Record<string, unknown> | undefined
        if (getters && typeof getters[prop] === 'function') return true
        if (castByAttr?.has(prop)) return true

        if (a) {
          const column = toColumnName(prop)
          if (column !== prop && Object.hasOwn(a, column)) return true
        }
      }

      return Reflect.has(target, prop)
    },
    deleteProperty(rawTarget, prop) {
      const target = rawTarget as T & WrappedModelInstance

      if (typeof prop === 'string' && !isModelInstanceInternalKey(prop)) {
        const a = target._attributes

        if (a && Object.hasOwn(a, prop)) {
          delete a[prop]
          return true
        }
      }

      return Reflect.deleteProperty(target, prop)
    },
    ownKeys(rawTarget) {
      const target = rawTarget as T & WrappedModelInstance

      const a = target._attributes
      return a ? Object.keys(a) : []
    },
    getOwnPropertyDescriptor(rawTarget, prop) {
      const target = rawTarget as T & WrappedModelInstance

      if (typeof prop === 'string') {
        const a = target._attributes
        if (a && Object.hasOwn(a, prop)) {
          return { configurable: true, enumerable: true, value: a[prop], writable: true }
        }
      }

      return Object.getOwnPropertyDescriptor(target, prop)
    },
    }

    if (casts) castModelInstanceProxyHandlers.set(casts, handler)
    else defaultModelInstanceProxyHandler = handler
  }

  return new Proxy(instance, handler as ProxyHandler<T>) as T
}

/**
 * Per-query-builder state for Stacks ORM extensions (nested/constrained `with()`,
 * relation aggregates, global scope exclusions, read-replica routing).
 */
interface ExtendedQbState {
  definition?: LooseModelDef
  model?: StaticModelTarget
  withTree: Map<string, WithTreeNode>
  aggregates: RelationAggregateSpec[]
  excludedGlobalScopes: Set<string> | 'all'
  globalScopesApplied: boolean
  readMode: OrmReadMode
  lockMode: 'update' | 'share' | null
}

const qbExtendedStates = new WeakMap<object, ExtendedQbState>()

function getOrCreateQbState(
  rawQb: object,
  definition?: LooseModelDef,
  model?: StaticModelTarget,
): ExtendedQbState {
  let state = qbExtendedStates.get(rawQb)

  if (!state) {
    state = {
      definition,
      model,
      withTree: new Map(),
      aggregates: [],
      excludedGlobalScopes: new Set(),
      globalScopesApplied: false,
      readMode: 'auto',
      lockMode: null,
    }
    qbExtendedStates.set(rawQb, state)
  }
  else {
    if (!state.definition && definition) state.definition = definition
    if (!state.model && model) state.model = model
  }

  return state
}

function applyActiveGlobalScopes(state: ExtendedQbState, wrappedQb: DynamicQueryBuilder): void {
  if (state.globalScopesApplied || !state.definition) return

  state.globalScopesApplied = true
  if (state.excludedGlobalScopes === 'all') return

  const scopes = modelGlobalScopes.get(state.definition)
  if (!scopes || scopes.size === 0) return

  for (const [name, fn] of scopes.entries()) {
    if (state.excludedGlobalScopes.has(name)) continue

    fn(wrappedQb)
  }
}

const QB_TERMINATORS: Record<string, true> = Object.assign(Object.create(null), {
  get: true,
  first: true,
  last: true,
  firstOrFail: true,
  find: true,
  findOrFail: true,
  all: true,
  paginate: true,
  simplePaginate: true,
  cursorPaginate: true,
})
const QB_SCOPE_APPLY_METHODS = new Set([
  ...Object.keys(QB_TERMINATORS),
  'count', 'exists', 'doesntExist', 'sum', 'avg', 'min', 'max', 'pluck',
  'sole', 'chunk', 'toSql', 'update', 'delete', 'forceDelete', 'increment', 'decrement',
])
const PAGINATE_ADAPTERS: Record<string, (r: Record<string, unknown>) => unknown> = {
  paginate: r => toPaginator(r as Parameters<typeof toPaginator>[0]),
  simplePaginate: r => toSimplePaginator(r as Parameters<typeof toSimplePaginator>[0]),
  cursorPaginate: r => toCursorPaginator(r as Parameters<typeof toCursorPaginator>[0]),
}
const STACKS_QB_PROXY_TAG = Symbol.for('stacks.queryBuilderProxy')

function extractInstancesFromResult(result: unknown): OrmInstanceLike[] {
  if (!result) return []
  if (Array.isArray(result)) return result.filter(Boolean) as OrmInstanceLike[]
  if (typeof result === 'object' && Array.isArray((result as { data?: unknown }).data))
    return ((result as { data: unknown[] }).data).filter(Boolean) as OrmInstanceLike[]
  if (typeof result === 'object') return [result as OrmInstanceLike]

  return []
}

function hydrateRowsForModel(
  rawRows: Record<string, unknown>[],
  model: StaticModelTarget | undefined,
  casts?: Record<string, CastDefinition>,
): OrmInstanceLike[] {
  if (!model || typeof model.make !== 'function')
    return rawRows

  return rawRows.map((row) => {
    const castedRow = casts && Object.keys(casts).length > 0 ? castAttributes(row, casts, 'get') : row
    const inst = model.make!(castedRow)

    if (inst && typeof inst === 'object') {
      inst._exists = true

      if (inst._attributes) {
        for (const [k, v] of Object.entries(castedRow)) {
          if (!(k in inst._attributes))
            inst._attributes[k] = v
        }

        inst._original = { ...inst._attributes }
      }
    }

    return wrapModelInstance(inst, casts)
  })
}

function finalizeQueryResult(
  result: unknown,
  propName: string,
  casts?: Record<string, CastDefinition>,
  waits = false,
  state?: ExtendedQbState,
): unknown {
  if (QB_TERMINATORS[propName]) {
    let wrapped: unknown

    if (Array.isArray(result)) {
      wrapped = result.map(item => wrapModelInstance(item as object, casts))
    }
    else {
      const adapter = PAGINATE_ADAPTERS[propName]
      const paginated = result && typeof result === 'object' ? result as { data?: unknown[] } : null

      if (adapter && paginated && Array.isArray(paginated.data)) {
        const wrappedData = paginated.data.map(item => wrapModelInstance(item as object, casts))
        const canonical = adapter({ ...paginated, data: wrappedData })
        wrapped = enrichPaginatorUrls(canonical as Parameters<typeof enrichPaginatorUrls>[0])
      }
      else if (paginated && Array.isArray(paginated.data)) {
        wrapped = { ...paginated, data: paginated.data.map(item => wrapModelInstance(item as object, casts)) }
      }
      else {
        wrapped = result && typeof result === 'object' ? wrapModelInstance(result, casts) : result
      }
    }

    for (const item of extractInstancesFromResult(wrapped)) {
      notifyRetrievedInstance(item)
    }

    // Only turn into a Promise when Stacks-level eager loads or aggregates were requested;
    // otherwise preserve synchronous in-place reads!
    if (state && state.definition && (state.withTree.size > 0 || state.aggregates.length > 0)) {
      const items = extractInstancesFromResult(wrapped)
      if (items.length > 0) {
        return (async () => {
          if (state.withTree.size > 0)
            await loadRelationTree(items, state.definition!, state.withTree, { missingOnly: false })
          if (state.aggregates.length > 0)
            await attachRelationAggregates(items, state.definition!, state.aggregates)
          return wrapped
        })()
      }
    }

    return wrapped
  }

  if (result && typeof result === 'object' && typeof (result as { get?: unknown }).get === 'function')
    return wrapQueryBuilder(result as DynamicQueryBuilder, casts, waits, state?.definition, state?.model)

  return result
}

/**
 * Scan top-level (paren depth 0, outside string literals) SQL keyword offsets
 * so clauses inside subqueries are never truncated or mis-extracted.
 */
function findTopLevelSqlKeyword(sql: string, keywordRe: RegExp, startFrom = 0): { index: number, length: number } | null {
  let depth = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false

  for (let i = startFrom; i < sql.length; i++) {
    const ch = sql[i]!

    if (inSingle) {
      if (ch === '\'' && sql[i + 1] === '\'') { i++; continue }
      if (ch === '\'') inSingle = false
      continue
    }

    if (inDouble) {
      if (ch === '"' && sql[i + 1] === '"') { i++; continue }
      if (ch === '"') inDouble = false
      continue
    }

    if (inBacktick) {
      if (ch === '`' && sql[i + 1] === '`') { i++; continue }
      if (ch === '`') inBacktick = false
      continue
    }

    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inBacktick = true; continue }
    if (ch === '(') { depth++; continue }
    if (ch === ')') { if (depth > 0) depth--; continue }

    if (depth === 0) {
      const prev = i > 0 ? sql[i - 1]! : ' '
      if (/[A-Za-z0-9_$]/.test(prev)) continue

      keywordRe.lastIndex = i
      const m = keywordRe.exec(sql)
      if (m && m.index === i) {
        return { index: i, length: m[0].length }
      }
    }
  }

  return null
}

function extractSqlWhereClause(sql: string): string | null {
  const whereHit = findTopLevelSqlKeyword(sql, /WHERE(?=\s|\()/iy)
  if (!whereHit) return null

  const start = whereHit.index + whereHit.length
  const endHit = findTopLevelSqlKeyword(sql, /(?:GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FOR\s+UPDATE|FOR\s+SHARE)(?=\s|$)/iy, start)
  const slice = (endHit ? sql.slice(start, endHit.index) : sql.slice(start)).trim()
  return slice || null
}

/**
 * The WHERE clause of a built query, grouped so it can be combined with more
 * conditions. Paging appends `AND id > ?`, and `AND` binds tighter than `OR`:
 * without the parentheses `a OR b` became `a OR (b AND id > ?)`, so every page
 * returned the `a` rows again and the walk ended early.
 */
function extractGroupedWhereClause(sql: string): string | null {
  const where = extractSqlWhereClause(sql)
  return where === null ? null : `(${where})`
}

function extractSqlOrderClause(sql: string): Array<{ col: string, dir: 'asc' | 'desc' }> {
  const orderHit = findTopLevelSqlKeyword(sql, /ORDER\s+BY(?=\s)/iy)
  if (!orderHit) return []

  const start = orderHit.index + orderHit.length
  const endHit = findTopLevelSqlKeyword(sql, /(?:LIMIT|OFFSET|FOR\s+UPDATE|FOR\s+SHARE)(?=\s|$)/iy, start)
  const clause = (endHit ? sql.slice(start, endHit.index) : sql.slice(start)).trim()
  if (!clause) return []

  return clause.split(',').map((part) => {
    const tokens = part.trim().split(/\s+/)
    const col = (tokens[0] ?? '').replace(/[`"]/g, '')
    const dir: 'asc' | 'desc' = tokens[1]?.toLowerCase() === 'desc' ? 'desc' : 'asc'
    return { col, dir }
  }).filter(item => Boolean(item.col))
}

function hasComplexQueryClauses(sql: string): boolean {
  if (findTopLevelSqlKeyword(sql, /(?:JOIN|GROUP\s+BY|HAVING|DISTINCT)(?=\s)/iy))
    return true

  const selectHit = findTopLevelSqlKeyword(sql, /SELECT(?=\s)/iy)
  const fromHit = findTopLevelSqlKeyword(sql, /FROM(?=\s)/iy, selectHit ? selectHit.index + selectHit.length : 0)

  if (selectHit && fromHit) {
    const projection = sql.slice(selectHit.index + selectHit.length, fromHit.index).trim()
    if (projection !== '*' && !/^[`"']?\w+[`"']?\.\*$/.test(projection))
      return true
  }

  return false
}

function appendKeysetConditionToSql(baseSql: string, pkCol: string, dialect: string): string {
  const qPk = quoteSqlIdent(pkCol, dialect)
  const whereHit = findTopLevelSqlKeyword(baseSql, /WHERE(?=\s|\()/iy)
  const tailHit = findTopLevelSqlKeyword(baseSql, /(?:GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FOR\s+UPDATE|FOR\s+SHARE)(?=\s|$)/iy, whereHit ? whereHit.index + whereHit.length : 0)
  const head = tailHit ? baseSql.slice(0, tailHit.index).trimEnd() : baseSql.trimEnd()
  const tail = tailHit ? ` ${baseSql.slice(tailHit.index).trimStart()}` : ''

  if (whereHit) {
    // Group the caller's conditions for the same reason as extractGroupedWhereClause.
    const conditionStart = whereHit.index + whereHit.length
    return `${head.slice(0, conditionStart)} (${head.slice(conditionStart).trim()}) AND ${qPk} > ?${tail}`
  }

  return `${head} WHERE ${qPk} > ?${tail}`
}

function stripTopLevelOrderLimitOffset(sql: string): string {
  const cutHit = findTopLevelSqlKeyword(sql, /(?:ORDER\s+BY|LIMIT|OFFSET|FOR\s+UPDATE|FOR\s+SHARE)(?=\s|$)/iy)
  return (cutHit ? sql.slice(0, cutHit.index) : sql).trim()
}

function wrapQueryBuilder(
  qb: DynamicQueryBuilder,
  casts?: Record<string, CastDefinition>,
  waits = false,
  definition?: LooseModelDef,
  model?: StaticModelTarget,
): DynamicQueryBuilder {
  if (!qb || typeof qb !== 'object') return qb
  if (qb[STACKS_QB_PROXY_TAG]) return qb

  const state = getOrCreateQbState(qb, definition, model)

  return new Proxy(qb, {
    get(target, prop, recv) {
      if (prop === STACKS_QB_PROXY_TAG) return true

      const propName = typeof prop === 'string' ? prop : ''

      // Constrained & nested dot-path `.with(...)`
      if (propName === 'with') {
        return function (...args: unknown[]) {
          mergeWithArgs(state.withTree, args)
          return recv
        }
      }

      // Relation aggregates: withCount / withSum / withAvg / withMin / withMax / withExists
      if (
        propName === 'withCount'
        || propName === 'withSum'
        || propName === 'withAvg'
        || propName === 'withMin'
        || propName === 'withMax'
        || propName === 'withExists'
      ) {
        const kind = propName.slice(4).toLowerCase() as AggregateKind
        return function (...args: unknown[]) {
          state.aggregates.push(...parseAggregateSpecs(kind, args))
          return recv
        }
      }

      // Relationship existence queries: has / doesntHave / whereHas / whereDoesntHave / orWhereHas / orWhereDoesntHave
      if (
        propName === 'has'
        || propName === 'doesntHave'
        || propName === 'whereHas'
        || propName === 'whereDoesntHave'
        || propName === 'orWhereHas'
        || propName === 'orWhereDoesntHave'
      ) {
        return function (...args: unknown[]) {
          if (!state.definition)
            throw new Error(`[ORM] ${propName}() requires a model definition`)
          const relation = String(args[0] ?? '')
          let callback: WithConstraint | undefined
          let operator = '>='
          let count = 1
          const isOr = propName === 'orWhereHas' || propName === 'orWhereDoesntHave'
          const negate = propName === 'doesntHave' || propName === 'whereDoesntHave' || propName === 'orWhereDoesntHave'

          if (propName === 'has') {
            if (typeof args[1] === 'string') {
              operator = args[1]
              count = args[2] !== undefined ? Number(args[2]) : 1
            }
            else if (typeof args[1] === 'number') {
              count = args[1]
            }
          }
          else if (!negate) {
            // whereHas(rel, cb?, op?, count?) / orWhereHas(rel, cb?, op?, count?)
            if (typeof args[1] === 'function') {
              callback = args[1] as WithConstraint

              if (typeof args[2] === 'string') {
                operator = args[2]
                count = args[3] !== undefined ? Number(args[3]) : 1
              }
              else if (typeof args[2] === 'number') {
                count = args[2]
              }
            }
            else if (typeof args[1] === 'string') {
              operator = args[1]
              count = args[2] !== undefined ? Number(args[2]) : 1
            }
            else if (typeof args[1] === 'number') {
              count = args[1]
            }
          }
          else {
            // doesntHave(rel) / whereDoesntHave(rel, cb?) / orWhereDoesntHave(rel, cb?)
            if (typeof args[1] === 'function')
              callback = args[1] as WithConstraint
          }

          const clause = buildRelationExistsClause(state.definition, relation, {
            callback,
            operator,
            count,
            negate,
          })
          if (isOr) target.orWhereRaw(clause.sql, clause.params)
          else target.whereRaw(clause.sql, clause.params)
          return recv
        }
      }

      // Global scope exclusions & multi-tenancy bypass
      if (propName === 'withoutGlobalScope') {
        return function (name: string) {
          if (state.excludedGlobalScopes !== 'all')
            state.excludedGlobalScopes.add(name)
          return recv
        }
      }

      if (propName === 'withoutGlobalScopes') {
        return function (names?: string[]) {
          if (!names) {
            state.excludedGlobalScopes = 'all'
          }
          else if (state.excludedGlobalScopes !== 'all') {
            for (const name of names) state.excludedGlobalScopes.add(name)
          }
          return recv
        }
      }

      if (propName === 'withoutTenancy') {
        return function () {
          if (state.excludedGlobalScopes !== 'all')
            state.excludedGlobalScopes.add('tenant')
          return recv
        }
      }

      // Row-level locking: `.lockForUpdate()` / `.sharedLock()`
      if (propName === 'lockForUpdate') {
        return function () {
          state.lockMode = 'update'
          state.readMode = 'primary'
          return recv
        }
      }

      if (propName === 'sharedLock') {
        return function () {
          state.lockMode = 'share'
          state.readMode = 'primary'
          return recv
        }
      }

      if (propName === 'getLockMode') {
        return function () {
          return state.lockMode
        }
      }

      // Conditional builder methods: `.when(cond, cb, defaultCb?)`, `.unless(cond, cb, defaultCb?)`, `.tap(cb)`
      if (propName === 'when') {
        return function (
          condition: unknown,
          callback: (query: DynamicQueryBuilder, value: unknown) => unknown,
          defaultCallback?: (query: DynamicQueryBuilder, value: unknown) => unknown,
        ) {
          const resolved = typeof condition === 'function' ? (condition as (q: DynamicQueryBuilder) => unknown)(recv as DynamicQueryBuilder) : condition

          if (resolved) {
            const out = callback(recv as DynamicQueryBuilder, resolved)
            return out && typeof out === 'object' ? wrapQueryBuilder(out as DynamicQueryBuilder, casts, waits, state.definition, state.model) : recv
          }

          if (typeof defaultCallback === 'function') {
            const out = defaultCallback(recv as DynamicQueryBuilder, resolved)
            return out && typeof out === 'object' ? wrapQueryBuilder(out as DynamicQueryBuilder, casts, waits, state.definition, state.model) : recv
          }

          return recv
        }
      }

      if (propName === 'unless') {
        return function (
          condition: unknown,
          callback: (query: DynamicQueryBuilder, value: unknown) => unknown,
          defaultCallback?: (query: DynamicQueryBuilder, value: unknown) => unknown,
        ) {
          const resolved = typeof condition === 'function' ? (condition as (q: DynamicQueryBuilder) => unknown)(recv as DynamicQueryBuilder) : condition

          if (!resolved) {
            const out = callback(recv as DynamicQueryBuilder, resolved)
            return out && typeof out === 'object' ? wrapQueryBuilder(out as DynamicQueryBuilder, casts, waits, state.definition, state.model) : recv
          }

          if (typeof defaultCallback === 'function') {
            const out = defaultCallback(recv as DynamicQueryBuilder, resolved)
            return out && typeof out === 'object' ? wrapQueryBuilder(out as DynamicQueryBuilder, casts, waits, state.definition, state.model) : recv
          }

          return recv
        }
      }

      if (propName === 'tap') {
        return function (callback: (query: DynamicQueryBuilder) => unknown) {
          callback(recv as DynamicQueryBuilder)
          return recv
        }
      }

      // Single-column value / strict sole value / findSole / findMany
      if (propName === 'value') {
        return function (column: string) {
          return settle(function* () {
            const row = yield* wait(recv.first())
            if (!row || typeof row !== 'object') return null
            const col = toColumnName(column)
            const val = (row as Record<string, unknown>)[column]
            if (val !== undefined) return val
            const snakeVal = (row as Record<string, unknown>)[col]
            return snakeVal !== undefined ? snakeVal : null
          })
        }
      }

      if (propName === 'soleValue') {
        return function (column: string) {
          return settle(function* () {
            const rows = (yield* wait(recv.limit(2).get())) as unknown[]
            const modelName = String(state.definition?.name ?? 'Model')
            if (!rows || rows.length === 0)
              throw new ModelNotFoundError(modelName)
            if (rows.length > 1)
              throw new MultipleRecordsFoundError(modelName, rows.length)
            const row = rows[0] as Record<string, unknown>
            const col = toColumnName(column)
            const val = row[column]
            if (val !== undefined) return val
            const snakeVal = row[col]
            return snakeVal !== undefined ? snakeVal : null
          })
        }
      }

      if (propName === 'findSole') {
        return function (id: number | string) {
          return settle(function* () {
            const pk = state.definition?.primaryKey || 'id'
            const modelName = String(state.definition?.name ?? 'Model')
            const rows = (yield* wait(recv.where(pk, id).limit(2).get())) as unknown[]
            if (!rows || rows.length === 0)
              throw new ModelNotFoundError(modelName, id)
            if (rows.length > 1)
              throw new MultipleRecordsFoundError(modelName, rows.length)
            return rows[0]
          })
        }
      }

      if (propName === 'findMany') {
        return function (ids: ReadonlyArray<number | string>) {
          if (!Array.isArray(ids) || ids.length === 0) return []
          const pk = state.definition?.primaryKey || 'id'
          return recv.whereIn(pk, ids).get()
        }
      }

      // Query-builder atomic increment / decrement / incrementEach / decrementEach
      if (propName === 'increment' || propName === 'decrement' || propName === 'incrementEach' || propName === 'decrementEach') {
        return async function (...incArgs: unknown[]): Promise<number> {
          if (!state.definition?.table)
            throw new Error(`[ORM] ${propName}() requires a model table definition`)
          applyActiveGlobalScopes(state, recv)
          const built = typeof target.toSql === 'function' ? target.toSql() as { sql: string, params: unknown[] } : { sql: '', params: [] }
          const whereSql = extractSqlWhereClause(built.sql) ?? ''
          const whereParams = built.params ?? []
          const hasTimestamps = Boolean(state.definition.traits?.useTimestamps || state.definition.traits?.timestampable)

          if (propName === 'increment') {
            const col = String(incArgs[0] ?? '')
            const amount = incArgs[1] !== undefined ? Number(incArgs[1]) : 1
            const extra = (incArgs[2] && typeof incArgs[2] === 'object' ? incArgs[2] : {}) as Record<string, unknown>
            return await executeAtomicIncrement(state.definition.table, { [col]: amount }, extra, whereSql, whereParams, hasTimestamps, state.definition)
          }
          if (propName === 'decrement') {
            const col = String(incArgs[0] ?? '')
            const amount = incArgs[1] !== undefined ? Number(incArgs[1]) : 1
            const extra = (incArgs[2] && typeof incArgs[2] === 'object' ? incArgs[2] : {}) as Record<string, unknown>
            return await executeAtomicIncrement(state.definition.table, { [col]: -amount }, extra, whereSql, whereParams, hasTimestamps, state.definition)
          }
          const colsMap = (incArgs[0] && typeof incArgs[0] === 'object' ? incArgs[0] : {}) as Record<string, number>
          const extra = (incArgs[1] && typeof incArgs[1] === 'object' ? incArgs[1] : {}) as Record<string, unknown>
          if (propName === 'decrementEach') {
            const negated: Record<string, number> = {}
            for (const [k, v] of Object.entries(colsMap)) negated[k] = -Number(v)
            return await executeAtomicIncrement(state.definition.table, negated, extra, whereSql, whereParams, hasTimestamps, state.definition)
          }
          return await executeAtomicIncrement(state.definition.table, colsMap, extra, whereSql, whereParams, hasTimestamps, state.definition)
        }
      }

      // SQL preview including row-level lock clauses for Postgres/MySQL
      if (propName === 'toSql') {
        return function (options?: { dialect?: string }) {
          applyActiveGlobalScopes(state, recv)
          const built = target.toSql!()
          const dialect = options?.dialect ?? getDatabaseDialect()
          let sql = built.sql
          if (state.lockMode && dialect !== 'sqlite') {
            const clause = state.lockMode === 'update' ? 'FOR UPDATE' : 'FOR SHARE'
            if (!/\bFOR\s+(?:UPDATE|SHARE)\b/i.test(sql))
              sql = `${sql} ${clause}`
          }
          return { ...built, sql }
        }
      }

      // Read-replica / primary connection routing toggles
      if (propName === 'onWriteConnection') {
        return function () {
          state.readMode = 'primary'
          return recv
        }
      }

      if (propName === 'useReadReplica') {
        return function () {
          state.readMode = 'replica'
          return recv
        }
      }

      // Local scopes: `qb.scope('published', ...args)`
      if (propName === 'scope') {
        return function (name: string, ...scopeArgs: unknown[]) {
          const scopeFn = state.definition?.scopes?.[name]
          if (typeof scopeFn !== 'function')
            throw new Error(`[ORM] Unknown scope '${name}' on model '${state.definition?.name ?? 'Model'}'`)
          const out = scopeFn(recv, ...scopeArgs)
          return out && typeof out === 'object' ? wrapQueryBuilder(out as DynamicQueryBuilder, casts, waits, state.definition, state.model) : recv
        }
      }

      // Multi-column predicates (`whereAny`, `whereAll`, `whereNone`)
      if (propName === 'whereAny' || propName === 'whereAll' || propName === 'whereNone') {
        return function (columns: readonly string[], operatorOrValue: unknown, ...rest: unknown[]) {
          if (!Array.isArray(columns))
            throw new TypeError(`[ORM] ${propName}() expects an array of column names`)
          const hasOperator = rest.length > 0
          const operator = hasOperator ? String(operatorOrValue) : '='
          const value = hasOperator ? rest[0] : operatorOrValue
          assertSafeOperator(operator, `${propName} operator`)

          if (columns.length === 0) {
            if (propName === 'whereAny')
              target.whereRaw('1 = 0', [])
            return recv
          }

          const dialect = getDatabaseDialect()
          const params: unknown[] = []
          const clauses: string[] = []
          const opLower = operator.trim().toLowerCase()
          for (const rawCol of columns) {
            const rawStr = String(rawCol)
            assertSafeIdentifier(rawStr, { context: `${propName} column` })
            const col = toColumnName(rawStr)
            assertSafeIdentifier(col, { context: `${propName} column` })
            const quoted = quoteSqlIdent(col, dialect)

            if (value === null && (operator === '=' || opLower === 'is')) {
              clauses.push(`${quoted} IS NULL`)
            }
            else if (value === null && (operator === '!=' || operator === '<>' || opLower === 'is not')) {
              clauses.push(`${quoted} IS NOT NULL`)
            }
            else if (opLower === 'in' || opLower === 'not in') {
              if (!Array.isArray(value))
                throw new TypeError(`[ORM] ${propName}() with '${operator}' requires an array value`)

              if (value.length === 0) {
                clauses.push(opLower === 'in' ? '1 = 0' : '1 = 1')
              }
              else {
                clauses.push(`${quoted} ${opLower.toUpperCase()} (${value.map(() => '?').join(', ')})`)
                params.push(...value)
              }
            }
            else if (opLower === 'between' || opLower === 'not between') {
              if (!Array.isArray(value) || value.length !== 2)
                throw new TypeError(`[ORM] ${propName}() with '${operator}' requires a 2-element [min, max] array`)

              clauses.push(`${quoted} ${opLower.toUpperCase()} ? AND ?`)
              params.push(value[0], value[1])
            }
            else if (opLower === 'ilike') {
              if (dialect === 'postgres') {
                clauses.push(`${quoted} ILIKE ?`)
              }
              else {
                clauses.push(`LOWER(${quoted}) LIKE LOWER(?)`)
              }

              params.push(value)
            }
            else {
              clauses.push(`${quoted} ${operator.toUpperCase()} ?`)
              params.push(value)
            }
          }

          const sql = propName === 'whereAll'
            ? `(${clauses.join(' AND ')})`
            : propName === 'whereNone'
              ? `NOT (${clauses.join(' OR ')})`
              : `(${clauses.join(' OR ')})`
          target.whereRaw(sql, params)
          return recv
        }
      }

      // Chunking by ID (keyset pagination)
      if (propName === 'chunkById') {
        return async function (
          size: number,
          callback: (items: OrmInstanceLike[]) => void | boolean | Promise<void | boolean>,
          column?: string,
        ): Promise<boolean> {
          if (!Number.isSafeInteger(size) || size < 1)
            throw new RangeError('[ORM] chunkById() size must be a positive integer')
          if (!state.model || !state.definition)
            throw new Error('[ORM] chunkById() requires a model context')

          applyActiveGlobalScopes(state, recv as DynamicQueryBuilder)
          const pk = column ?? state.definition.primaryKey ?? 'id'
          assertSafeIdentifier(pk, { context: 'chunkById column' })
          const built = target.toSql!()
          const existingWhere = extractGroupedWhereClause(built.sql)
          const existingParams = built.params ?? []
          const complex = hasComplexQueryClauses(built.sql)
          const baseSql = complex ? stripTopLevelOrderLimitOffset(built.sql) : ''
          const dialect = getDatabaseDialect()
          let lastId: unknown

          for (;;) {
            let rows: OrmInstanceLike[]

            if (complex) {
              const pageSql = `${lastId !== undefined ? appendKeysetConditionToSql(baseSql, pk, dialect) : baseSql} ORDER BY ${quoteSqlIdent(pk, dialect)} ASC LIMIT ?`
              const pageParams = lastId !== undefined ? [...existingParams, lastId, size] : [...existingParams, size]
              const rawRows = await executeOrmSql(pageSql, pageParams)
              rows = hydrateRowsForModel(rawRows, state.model, casts)
            }
            else {
              let pageQb = state.model.query!().withoutGlobalScopes() as DynamicQueryBuilder
              if (state.readMode === 'primary' && typeof pageQb.onWriteConnection === 'function')
                pageQb = pageQb.onWriteConnection()
              else if (state.readMode === 'replica' && typeof pageQb.useReadReplica === 'function')
                pageQb = pageQb.useReadReplica()
              if (existingWhere) pageQb = pageQb.whereRaw(existingWhere, existingParams) as DynamicQueryBuilder
              if (lastId !== undefined) pageQb = pageQb.where(pk, '>', lastId) as DynamicQueryBuilder
              pageQb = pageQb.orderBy(pk, 'asc').limit(size) as DynamicQueryBuilder
              rows = (await pageQb.get()) ?? []
            }

            if (rows.length === 0) break

            if (state.withTree.size > 0)
              await loadRelationTree(rows, state.definition, state.withTree, { missingOnly: false })
            if (state.aggregates.length > 0)
              await attachRelationAggregates(rows, state.definition, state.aggregates)

            const keepGoing = await callback(rows)
            if (keepGoing === false) return false
            if (rows.length < size) break

            const nextLast = rows.at(-1)?.[pk] ?? rows.at(-1)?._attributes?.[pk]
            if (nextLast === undefined || nextLast === null || nextLast === lastId) break

            lastId = nextLast
          }

          return true
        }
      }

      // Per-item keyset iteration (`eachById`)
      if (propName === 'eachById') {
        return async function (
          count: number,
          callback: (item: OrmInstanceLike, index: number) => void | boolean | Promise<void | boolean>,
          column?: string,
        ): Promise<boolean> {
          if (!Number.isSafeInteger(count) || count < 1)
            throw new RangeError('[ORM] eachById() count must be a positive integer')

          let index = 0
          return await (recv as DynamicQueryBuilder).chunkById(count, async (items: OrmInstanceLike[]) => {
            for (const item of items) {
              const keepGoing = await callback(item, index++)
              if (keepGoing === false) return false
            }

            return true
          }, column)
        }
      }

      // Chunked mapping (`chunkMap`)
      if (propName === 'chunkMap') {
        return async function <TResult = unknown>(
          count: number,
          callback: (item: OrmInstanceLike, index: number) => TResult | Promise<TResult>,
          column?: string,
        ): Promise<TResult[]> {
          if (!Number.isSafeInteger(count) || count < 1)
            throw new RangeError('[ORM] chunkMap() count must be a positive integer')

          const results: TResult[] = []
          let index = 0
          const built = typeof target.toSql === 'function' ? target.toSql() : { sql: '' }
          const hasExplicitOrder = !column && extractSqlOrderClause(built.sql).length > 0

          if (hasExplicitOrder) {
            for await (const item of (recv as DynamicQueryBuilder).lazy(count)) {
              results.push(await callback(item, index++))
            }

            return results
          }

          await (recv as DynamicQueryBuilder).chunkById(count, async (items: OrmInstanceLike[]) => {
            for (const item of items) {
              results.push(await callback(item, index++))
            }
          }, column)

          return results
        }
      }

      // Lazy AsyncIterable (offset-chunked, preserves any explicit orderBy)
      if (propName === 'lazy') {
        return function (chunkSize: number = 1000): AsyncIterable<OrmInstanceLike> {
          if (!Number.isSafeInteger(chunkSize) || chunkSize < 1)
            throw new RangeError('[ORM] lazy() chunkSize must be a positive integer')
          return {
            async *[Symbol.asyncIterator]() {
              if (!state.model || !state.definition) return
              applyActiveGlobalScopes(state, recv as DynamicQueryBuilder)
              const built = target.toSql!()
              const existingWhere = extractGroupedWhereClause(built.sql)
              const existingParams = built.params ?? []
              const existingOrders = extractSqlOrderClause(built.sql)
              const pk = state.definition.primaryKey || 'id'
              const complex = hasComplexQueryClauses(built.sql)
              const baseSql = complex ? stripTopLevelOrderLimitOffset(built.sql) : ''
              const dialect = getDatabaseDialect()
              let offset = 0

              for (;;) {
                let rows: OrmInstanceLike[]

                if (complex) {
                  const orderSql = existingOrders.length > 0
                    ? existingOrders.map(o => `${quoteSqlIdent(o.col, dialect)} ${o.dir.toUpperCase()}`).join(', ')
                    : `${quoteSqlIdent(pk, dialect)} ASC`
                  const pageSql = `${baseSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`
                  const rawRows = await executeOrmSql(pageSql, [...existingParams, chunkSize, offset])
                  rows = hydrateRowsForModel(rawRows, state.model, casts)
                }
                else {
                  let pageQb = state.model.query!().withoutGlobalScopes() as DynamicQueryBuilder
                  if (state.readMode === 'primary' && typeof pageQb.onWriteConnection === 'function')
                    pageQb = pageQb.onWriteConnection()
                  else if (state.readMode === 'replica' && typeof pageQb.useReadReplica === 'function')
                    pageQb = pageQb.useReadReplica()
                  if (existingWhere) pageQb = pageQb.whereRaw(existingWhere, existingParams) as DynamicQueryBuilder

                  if (existingOrders.length > 0) {
                    for (const ord of existingOrders) pageQb = pageQb.orderBy(ord.col, ord.dir) as DynamicQueryBuilder
                  }
                  else {
                    pageQb = pageQb.orderBy(pk, 'asc') as DynamicQueryBuilder
                  }

                  pageQb = pageQb.limit(chunkSize).offset(offset) as DynamicQueryBuilder
                  rows = (await pageQb.get()) ?? []
                }

                if (rows.length === 0) break

                if (state.withTree.size > 0)
                  await loadRelationTree(rows, state.definition, state.withTree, { missingOnly: false })
                if (state.aggregates.length > 0)
                  await attachRelationAggregates(rows, state.definition, state.aggregates)

                for (const row of rows) yield row
                if (rows.length < chunkSize) break

                offset += rows.length
              }
            },
          }
        }
      }

      // LazyById AsyncIterable (keyset-chunked, constant cost at any depth)
      if (propName === 'lazyById') {
        return function (chunkSize: number = 1000, column?: string): AsyncIterable<OrmInstanceLike> {
          if (!Number.isSafeInteger(chunkSize) || chunkSize < 1)
            throw new RangeError('[ORM] lazyById() chunkSize must be a positive integer')
          return {
            async *[Symbol.asyncIterator]() {
              if (!state.model || !state.definition) return
              applyActiveGlobalScopes(state, recv as DynamicQueryBuilder)
              const pk = column ?? state.definition.primaryKey ?? 'id'
              assertSafeIdentifier(pk, { context: 'lazyById column' })
              const built = target.toSql!()
              const existingWhere = extractGroupedWhereClause(built.sql)
              const existingParams = built.params ?? []
              const complex = hasComplexQueryClauses(built.sql)
              const baseSql = complex ? stripTopLevelOrderLimitOffset(built.sql) : ''
              const dialect = getDatabaseDialect()
              let lastId: unknown

              for (;;) {
                let rows: OrmInstanceLike[]

                if (complex) {
                  const pageSql = `${lastId !== undefined ? appendKeysetConditionToSql(baseSql, pk, dialect) : baseSql} ORDER BY ${quoteSqlIdent(pk, dialect)} ASC LIMIT ?`
                  const pageParams = lastId !== undefined ? [...existingParams, lastId, chunkSize] : [...existingParams, chunkSize]
                  const rawRows = await executeOrmSql(pageSql, pageParams)
                  rows = hydrateRowsForModel(rawRows, state.model, casts)
                }
                else {
                  let pageQb = state.model.query!().withoutGlobalScopes() as DynamicQueryBuilder
                  if (state.readMode === 'primary' && typeof pageQb.onWriteConnection === 'function')
                    pageQb = pageQb.onWriteConnection()
                  else if (state.readMode === 'replica' && typeof pageQb.useReadReplica === 'function')
                    pageQb = pageQb.useReadReplica()
                  if (existingWhere) pageQb = pageQb.whereRaw(existingWhere, existingParams) as DynamicQueryBuilder
                  if (lastId !== undefined) pageQb = pageQb.where(pk, '>', lastId) as DynamicQueryBuilder
                  pageQb = pageQb.orderBy(pk, 'asc').limit(chunkSize) as DynamicQueryBuilder
                  rows = (await pageQb.get()) ?? []
                }

                if (rows.length === 0) break

                if (state.withTree.size > 0)
                  await loadRelationTree(rows, state.definition, state.withTree, { missingOnly: false })
                if (state.aggregates.length > 0)
                  await attachRelationAggregates(rows, state.definition, state.aggregates)

                for (const row of rows) yield row
                if (rows.length < chunkSize) break

                const nextLast = rows.at(-1)?.[pk] ?? rows.at(-1)?._attributes?.[pk]
                if (nextLast === undefined || nextLast === null || nextLast === lastId) break

                lastId = nextLast
              }
            },
          }
        }
      }

      const v = Reflect.get(target, prop, recv)

      // Dynamic named local scopes on builder: e.g. `Post.where(...).published()`
      if (v === undefined && propName && state.definition?.scopes && typeof state.definition.scopes[propName] === 'function') {
        return function (...scopeArgs: unknown[]) {
          const out = state.definition!.scopes![propName]!(recv as DynamicQueryBuilder, ...scopeArgs)
          return out && typeof out === 'object' ? wrapQueryBuilder(out as DynamicQueryBuilder, casts, waits, state.definition, state.model) : recv
        }
      }

      if (typeof v !== 'function') return v

      // eslint-disable-next-line pickier/no-unused-vars
      return function (this: unknown, ...args: unknown[]) {
        if (QB_SCOPE_APPLY_METHODS.has(propName)) {
          applyActiveGlobalScopes(state, recv as DynamicQueryBuilder)
        }

        // Dry-run capture when inside `DB.pretend(...)`
        if (isPretending() && QB_SCOPE_APPLY_METHODS.has(propName) && typeof target.toSql === 'function') {
          const built = recv.toSql() as { sql: string, params: unknown[] }
          recordPretendedQuery(built.sql, built.params ?? [])
          if (propName === 'first' || propName === 'firstOrFail' || propName === 'find' || propName === 'findOrFail' || propName === 'sole')
            return null
          if (propName === 'count' || propName === 'sum' || propName === 'avg' || propName === 'update' || propName === 'delete' || propName === 'forceDelete')
            return 0
          if (propName === 'exists') return false
          if (propName === 'doesntExist') return true

          return []
        }

        // Execute with SQL row-level lock clause on Postgres / MySQL
        const currentDialect = getDatabaseDialect()
        if (state.lockMode && currentDialect !== 'sqlite' && (propName === 'get' || propName === 'first' || propName === 'firstOrFail' || propName === 'all') && typeof target.toSql === 'function') {
          const built = target.toSql() as { sql: string, params: unknown[] }
          let sql = (propName === 'first' || propName === 'firstOrFail') && !hasTopLevelLimit(built.sql)
            ? `${built.sql} LIMIT 1`
            : built.sql
          const clause = state.lockMode === 'update' ? 'FOR UPDATE' : 'FOR SHARE'
          if (!/\bFOR\s+(?:UPDATE|SHARE)\b/i.test(sql))
            sql = `${sql} ${clause}`
          return executeOrmSql(sql, built.params ?? [], { readMode: 'primary' }).then((rawRows) => {
            const hydrated = hydrateRowsForModel(rawRows, state.model, casts)
            if (propName === 'first')
              return finalizeQueryResult(hydrated[0], propName, casts, waits, state)

            if (propName === 'firstOrFail') {
              if (!hydrated[0]) throw new ModelNotFoundError(String(state.definition?.name ?? 'Model'))

              return finalizeQueryResult(hydrated[0], propName, casts, waits, state)
            }

            return finalizeQueryResult(hydrated, propName, casts, waits, state)
          })
        }

        // Route read queries to a configured read replica when requested or auto-routed
        const useReplica = ((state.readMode === 'replica' && hasReadReplicas()) || (state.readMode === 'auto' && shouldRouteCurrentReadToReplica()))
          && (propName === 'get' || propName === 'first' || propName === 'firstOrFail' || propName === 'all')
        if (useReplica && typeof target.toSql === 'function') {
          const built = target.toSql() as { sql: string, params: unknown[] }
          const sql = (propName === 'first' || propName === 'firstOrFail') && !hasTopLevelLimit(built.sql)
            ? `${built.sql} LIMIT 1`
            : built.sql
          return executeOrmSql(sql, built.params ?? [], { readMode: state.readMode }).then((rawRows) => {
            const hydrated = hydrateRowsForModel(rawRows, state.model, casts)
            if (propName === 'first')
              return finalizeQueryResult(hydrated[0], propName, casts, waits, state)

            if (propName === 'firstOrFail') {
              if (!hydrated[0]) throw new ModelNotFoundError(String(state.definition?.name ?? 'Model'))

              return finalizeQueryResult(hydrated[0], propName, casts, waits, state)
            }

            return finalizeQueryResult(hydrated, propName, casts, waits, state)
          })
        }

        let callArgs = args
        if (propName === 'paginate') {
          const { perPage, page } = resolvePageArgs(args[0] as number | undefined, args[1] as number | undefined)
          callArgs = [{ perPage, page }]
        }
        else if (propName === 'simplePaginate') {
          const { perPage, page } = resolvePageArgs(args[0] as number | undefined, args[1] as number | undefined)
          callArgs = [perPage, page]
        }
        else if (propName === 'cursorPaginate') {
          const { perPage, cursor } = resolveCursorArgs(args[0] as number | undefined, args[1] as string | number | unknown[] | null | undefined)
          callArgs = [perPage, cursor, args[2], args[3]]
        }

        const isWriteTerminal = propName === 'delete' || propName === 'forceDelete' || propName === 'update' || propName === 'increment' || propName === 'decrement'
        if (isWriteTerminal) {
          markContextWrote()
        }
        const invokeTerminal = () => {
          if (propName === 'delete' && cascadesInTransaction(state.definition))
            return db.transaction(async () => await v.apply(target, callArgs))
          if (propName === 'delete' || propName === 'forceDelete')
            return writeResult(waits, () => serializeSqliteWrite(() => v.apply(target, callArgs)))

          if (propName === 'update' && callArgs[0] && typeof callArgs[0] === 'object') {
            return settle(function* () {
              const values = yield* wait(encryptWritePayload(state.definition, callArgs[0] as Record<string, unknown>))
              return (yield* wait(serializeSqliteWrite(() => v.call(target, values, ...callArgs.slice(1)))))
            })
          }

          const result = isWriteTerminal
            ? serializeSqliteWrite(() => v.apply(target, callArgs))
            : v.apply(target, callArgs)
          if (!QB_TERMINATORS[propName] && result === target)
            return recv

          if (result && typeof (result as { then?: unknown }).then === 'function') {
            return (result as Promise<unknown>).then(resolved => finalizeQueryResult(resolved, propName, casts, waits, state))
          }

          return finalizeQueryResult(result, propName, casts, waits, state)
        }
        if (QB_TERMINATORS[propName] && hasBeforeQueryHooks()) {
          return runBeforeQueryHooks().then(() => invokeTerminal())
        }
        return invokeTerminal()
      }
    },
  })
}

function wrapReadsWithProxy(
  baseModel: Record<string, unknown>,
  casts?: Record<string, CastDefinition>,
  waits: boolean | (() => boolean) = false,
  definition?: LooseModelDef,
) {
  const applyReadResult = (result: unknown) => Array.isArray(result)
    ? result.map(item => wrapModelInstance(item as object, casts))
    : (result && typeof result === 'object' ? wrapModelInstance(result, casts) : result)

  const hasActiveGlobalScopes = (): boolean => {
    if (!definition) return false

    const scopes = modelGlobalScopes.get(definition)
    return Boolean(scopes && scopes.size > 0)
  }

  const directReads = ['find', 'first', 'last', 'all', 'firstOrFail', 'findOrFail', 'findMany']

  for (const method of directReads) {
    const original = baseModel[method]
    if (typeof original !== 'function') continue

    baseModel[method] = function (...args: unknown[]) {
      // When global scopes are registered on this model, route direct static
      // reads through `query()` so global scopes apply consistently everywhere.
      if (hasActiveGlobalScopes() && typeof baseModel.query === 'function') {
        const qb = (baseModel.query as () => DynamicQueryBuilder)()
        const pk = definition?.primaryKey || 'id'

        if (method === 'findMany') {
          const ids = args[0]
          if (!Array.isArray(ids) || ids.length === 0) return []

          return qb.whereIn(pk, ids).get()
        }

        if (method === 'all') return qb.get()
        if (typeof qb[method] === 'function') return (qb[method] as (...inner: unknown[]) => unknown)(...args)
      }
      const result = (original as (this: unknown, ...inner: unknown[]) => unknown).apply(this, args)
      const finalizeDirect = (res: unknown) => {
        const wrapped = applyReadResult(res)

        for (const item of extractInstancesFromResult(wrapped)) {
          notifyRetrievedInstance(item)
        }

        return wrapped
      }
      if (result && typeof (result as { then?: unknown }).then === 'function') return (result as Promise<unknown>).then(finalizeDirect)
      return finalizeDirect(result)
    }
  }

  const writeReturningInstance = ['create', 'createMany', 'firstOrCreate', 'updateOrCreate']

  for (const method of writeReturningInstance) {
    const original = baseModel[method]
    if (typeof original !== 'function') continue

    const firesRetrieved = method === 'firstOrCreate' || method === 'updateOrCreate'
    baseModel[method] = function (...args: unknown[]) {
      markContextWrote()
      const self = this
      const result = serializeSqliteWrite(() => (original as (this: unknown, ...inner: unknown[]) => unknown).apply(self, args))
      const finalizeDirect = (res: unknown) => {
        const wrapped = applyReadResult(res)

        if (firesRetrieved) {
          for (const item of extractInstancesFromResult(wrapped)) {
            notifyRetrievedInstance(item)
          }
        }

        return wrapped
      }
      if (result && typeof (result as { then?: unknown }).then === 'function') return (result as Promise<unknown>).then(finalizeDirect)
      return finalizeDirect(result)
    }
  }

  const make = baseModel.make

  if (typeof make === 'function') {
    baseModel.make = function (...args: unknown[]) {
      return applyReadResult((make as (this: unknown, ...inner: unknown[]) => unknown).apply(this, args))
    }
  }

  const queryBuilderEntrypoints = [
    'query', 'where', 'orWhere', 'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull',
    'whereLike', 'whereBetween', 'whereNotBetween', 'orderBy', 'orderByDesc',
    'select', 'limit', 'take', 'skip', 'latest', 'oldest',
  ]

  for (const method of queryBuilderEntrypoints) {
    const original = baseModel[method]
    if (typeof original !== 'function') continue

    baseModel[method] = function (...args: unknown[]) {
      const qb = (original as (this: unknown, ...inner: unknown[]) => DynamicQueryBuilder).apply(this, args)
      return wrapQueryBuilder(qb, casts, waitsForWrite(waits), definition, baseModel as StaticModelTarget)
    }
  }

  // `Model.with(...)` routes through `Model.query().with(...)` so nested dot
  // paths, constrained eager loading, polymorphic relations, and hasOneOfMany all work.
  baseModel.with = function (...args: unknown[]) {
    const qb = (baseModel.query as () => DynamicQueryBuilder)()
    return qb.with(...(args as WithInput[]))
  }

  // Static pagination enters the same wrapper as chained model reads.
  for (const method of ['paginate', 'simplePaginate', 'cursorPaginate']) {
    if (typeof baseModel[method] !== 'function') continue

    baseModel[method] = (...args: unknown[]) => {
      const query = (baseModel.query as () => Record<string, unknown>)()
      return (query[method] as (...values: unknown[]) => unknown)(...args)
    }
  }

  // Static aggregates (`count`, `sum`, `avg`, `min`, `max`, `pluck`) respect global scopes when registered.
  for (const agg of ['count', 'sum', 'avg', 'min', 'max', 'pluck'] as const) {
    const orig = baseModel[agg]
    if (typeof orig !== 'function') continue

    baseModel[agg] = function (...args: unknown[]) {
      if (hasActiveGlobalScopes() && typeof baseModel.query === 'function') {
        const qb = (baseModel.query as () => DynamicQueryBuilder)()
        if (typeof qb[agg] === 'function') return (qb[agg] as (...inner: unknown[]) => unknown)(...args)
      }
      return (orig as (this: unknown, ...inner: unknown[]) => unknown).apply(this, args)
    }
  }
}

/**
 * Thrown by `Model.findOrFail(id)` (and other strict lookups) when no row matches.
 * Callers can `instanceof` against this to distinguish "missing" from other errors.
 */
export class ModelNotFoundError extends Error {
  readonly model: string
  readonly id: number | string | undefined

  constructor(model: string, id?: number | string) {
    super(id != null ? `[ORM] ${model} not found for id=${String(id)}` : `[ORM] No matching ${model} row`)
    this.name = 'ModelNotFoundError'
    this.model = model
    this.id = id
  }
}

/**
 * Thrown by `sole()` / `soleValue()` / `findSole()` when more than one row matches.
 */
export class MultipleRecordsFoundError extends Error {
  readonly model: string
  readonly count: number

  constructor(model: string, count: number = 2) {
    super(`[ORM] Expected exactly one ${model} record, but found multiple (${count >= 2 ? '2+' : count})`)
    this.name = 'MultipleRecordsFoundError'
    this.model = model
    this.count = count
  }
}

/**
 * Thrown when a write payload (`Model.create` / `Model.update` /
 * `firstOrCreate` / `updateOrCreate`) contains an attribute the model
 * forbids from mass assignment. There are two reasons this fires:
 *
 *   • `guarded`  — the attribute is explicitly marked `guarded: true`.
 *   • `not-fillable` — the model is in *allowlist* mode (at least one
 *     attribute has `fillable: true`) and the write payload contains a
 *     non-allowlisted field.
 *
 * The check exists to stop unfiltered request payloads from landing
 * directly in the DB. If you genuinely need to write a normally-protected
 * column, use the `force*` escape hatches (`Model.forceCreate(...)`,
 * `Model.forceUpdate(id, ...)`) — those bypass the check by design and
 * make the bypass auditable in code review.
 */
export class MassAssignmentException extends Error {
  readonly model: string
  readonly attribute: string
  readonly reason: 'guarded' | 'not-fillable'

  constructor(model: string, attribute: string, reason: 'guarded' | 'not-fillable') {
    const why = reason === 'guarded'
      ? `'${attribute}' is marked guarded`
      : `'${attribute}' is not in the fillable allowlist`
    super(`[ORM] Mass assignment to ${model} forbidden: ${why}. Use ${model}.forceCreate(...) / .forceUpdate(...) to bypass.`)
    this.name = 'MassAssignmentException'
    this.model = model
    this.attribute = attribute
    this.reason = reason
  }
}

/**
 * Columns the runtime always allows through mass assignment regardless of
 * `fillable`/`guarded` markings. Built-in framework bookkeeping that the
 * developer would never explicitly mark fillable but that nevertheless
 * has to be writeable from internal pathways.
 */
const MASS_ASSIGNMENT_SYSTEM_COLUMNS = new Set([
  'id', 'created_at', 'updated_at', 'deleted_at', 'uuid',
])

interface MassAssignmentRuleSet {
  allowed: Set<string>
  guarded: Set<string>
}

const massAssignmentRuleSets = new WeakMap<object, MassAssignmentRuleSet>()

function resolveMassAssignmentRuleSet(
  attrs: Record<string, { fillable?: boolean, guarded?: boolean }>,
): MassAssignmentRuleSet {
  const cached = massAssignmentRuleSets.get(attrs)
  if (cached) return cached

  const declared = new Set<string>()
  const fillable = new Set<string>()
  const guarded = new Set<string>()

  for (const [key, attribute] of Object.entries(attrs)) {
    const column = toColumnName(key)
    declared.add(column)
    if (attribute?.fillable === true) fillable.add(column)
    if (attribute?.guarded === true) guarded.add(column)
  }

  const rules = { allowed: fillable.size > 0 ? fillable : declared, guarded }
  massAssignmentRuleSets.set(attrs, rules)
  return rules
}

/**
 * Apply mass-assignment rules to a write payload. Returns the validated
 * payload (unchanged) or throws `MassAssignmentException` on the first
 * forbidden field it sees.
 *
 * Deny-by-default. Once a model declares `attributes`, only those declared
 * columns may be mass-assigned, so a request body can't smuggle in an
 * undeclared column like `role` / `is_admin`:
 *
 *   • If any attribute carries `fillable: true` → the allowlist is exactly
 *     that explicit `fillable` subset (Laravel `$fillable`).
 *   • Else → the allowlist is every declared attribute (minus `guarded`).
 *   • `guarded: true` always wins — including on foreign-key (`*_id`)
 *     columns. The old code blanket-exempted every `*_id` key, so a
 *     `guarded` `owner_id` / `account_id` was still mass-assignable and an
 *     attacker could re-parent a record or cross tenants. Now guarded FKs
 *     throw like any other guarded column.
 *   • Non-guarded `*_id` columns stay assignable even when not separately
 *     declared in `attributes`, so `belongsTo` writes keep working.
 *   • A model that declares no `attributes` at all has no column vocabulary
 *     to validate against → permissive (the only escape hatch left).
 *
 * Callers can opt out per-call via `{ force: true }` — used by the
 * `forceCreate` / `forceUpdate` static helpers.
 */
function applyMassAssignmentRules(
  definition: BQBModelDefinition,
  data: Record<string, unknown>,
  options: { force?: boolean } = {},
): Record<string, unknown> {
  if (options.force) return data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data

  const attrs = (definition).attributes as Record<string, { fillable?: boolean, guarded?: boolean }> | undefined
  if (!attrs) return data

  const { allowed, guarded } = resolveMassAssignmentRuleSet(attrs)
  const casts = (definition as { casts?: Record<string, CastDefinition> }).casts
  const optLockCfg = resolveOptimisticLockingConfig(definition.traits as Record<string, unknown> | undefined)
  const tenancyCfg = resolveTenancyConfig(definition.traits as Record<string, unknown> | undefined)

  for (const key in data) {
    if (!Object.hasOwn(data, key)) continue

    const col = toColumnName(key)

    if (MASS_ASSIGNMENT_SYSTEM_COLUMNS.has(col)) continue
    if (optLockCfg && col === optLockCfg.column) continue

    if (tenancyCfg && col === tenancyCfg.column) {
      if (!Tenancy.isSuspended() && Tenancy.current() !== null && String(data[key]) !== String(Tenancy.current()))
        throw new MassAssignmentException(definition.name, key, 'guarded')
      if (guarded.has(col))
        throw new MassAssignmentException(definition.name, key, 'guarded')
      if (!Tenancy.isSuspended() && Tenancy.current() === null && !allowed.has(col))
        throw new MassAssignmentException(definition.name, key, 'not-fillable')
      continue
    }

    // Guarded wins for every column, FK included.
    if (guarded.has(col))
      throw new MassAssignmentException(definition.name, key, 'guarded')

    // Multi-attribute value-object cast keys (e.g. `address`) expand into real
    // columns in `castAttributes`; validate their expanded columns there.
    if (casts && Object.hasOwn(casts, key) && isMultiAttributeCaster(casts[key]))
      continue

    // Non-guarded foreign keys remain assignable so belongsTo writes work
    // even when the FK column isn't separately declared as an attribute.
    if (col.endsWith('_id'))
      continue

    if (!allowed.has(col))
      throw new MassAssignmentException(definition.name, key, 'not-fillable')
  }

  return data
}

/**
 * Run a model's user-defined `set:` hooks against an arbitrary write
 * payload. Used by Model.update(id, data) (and the auto-CRUD update path
 * via the duplicated helper in routes.ts) to keep static-write call sites
 * from bypassing the same hashing / serialization the instance.save()
 * pipeline would have applied.
 *
 * For each `set: { foo: (attrs) => ... }` declared on the model, when
 * `data.foo` is present, replaces it with the setter's result. The setter
 * is called with the merged-attribute view so it can read sibling fields
 * if needed (e.g. password setter that wants the user's email for salting).
 */
function applyDefinedSetters(
  definition: BQBModelDefinition,
  data: Record<string, unknown>,
): Record<string, unknown> {
  return settle(function* (): Generator<unknown, Record<string, unknown>, unknown> {
    const setters = (definition).set as Record<string, (attrs: Record<string, unknown>) => unknown> | undefined
    if (!setters || typeof setters !== 'object') return data
    const out: Record<string, unknown> = { ...data }
    for (const [key, fn] of Object.entries(setters)) {
      if (typeof fn !== 'function') continue

      const snakeKey = snakeCase(key)
      const targetKey = key in out ? key : (snakeKey in out ? snakeKey : null)
      if (!targetKey) continue

      out[targetKey] = (yield* wait(fn(out)))
    }
    return out
})
}

/**
 * The declared attribute `default`s a new row's attributes leave out, keyed by
 * column, or `null` when there are none.
 *
 * The migration writes each declared default as the column's `DEFAULT`, so a
 * create that left the attribute out stored it, but handed back only what the
 * caller sent: `IndexBuild.create({ release })` came back without the `status`
 * its row had (stacksjs/stacks#3584). Filling them in before the INSERT makes
 * the returned instance the stored row, and puts them in front of the
 * `creating` listeners and hooks as well.
 *
 * An attribute counts as given when the data holds it under either its
 * declared name or its column, with any value but `undefined`: `null` is a
 * value and is kept. The defaults are added after the mass-assignment check
 * and the `set:` hooks, since they are the model's own values rather than the
 * caller's, and stored as declared, as the column's `DEFAULT` would store them.
 */
function missingDeclaredDefaults(
  definition: { attributes?: unknown } | undefined,
  data: Record<string, unknown>,
): Record<string, unknown> | null {
  const attributes = definition?.attributes as Record<string, { default?: unknown } | undefined> | undefined
  if (!attributes || typeof attributes !== 'object') return null

  let missing: Record<string, unknown> | null = null

  for (const [key, attribute] of Object.entries(attributes)) {
    if (!attribute || typeof attribute !== 'object' || !Object.hasOwn(attribute, 'default') || attribute.default === undefined) continue

    const column = toColumnName(key)
    if (data[key] !== undefined || data[column] !== undefined) continue

    missing ??= {}
    missing[column] = attribute.default
  }

  return missing
}

/** `data` with the declared defaults it leaves out (see {@link missingDeclaredDefaults}). */
function withDeclaredDefaults(
  definition: { attributes?: unknown } | undefined,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data

  const missing = missingDeclaredDefaults(definition, data)
  if (!missing) return data

  const out: Record<string, unknown> = {}

  // A key that is only `undefined` gives way to its default, under whichever
  // name it was sent, so the INSERT does not see the column twice.
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined && Object.hasOwn(missing, toColumnName(key))) continue

    out[key] = value
  }

  return Object.assign(out, missing)
}

function definedBulkValues(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined))
}

interface BulkChunk {
  columns: string[]
  updates: string[]
  rows: Record<string, unknown>[]
}

// Only consecutive rows with matching insert and update columns may share
// SQL. Keep input order when the same conflict key occurs more than once.
function appendBulkRow(chunks: BulkChunk[], row: Record<string, unknown>, updates: string[] = []): void {
  const columns = Object.keys(row)
  const last = chunks.at(-1)

  // DEFAULT VALUES inserts one row at a time.
  if (last && columns.length > 0 && last.rows.length < Math.floor(900 / columns.length)
    && columns.length === last.columns.length && last.columns.every(col => Object.hasOwn(row, col))
    && updates.length === last.updates.length && last.updates.every(col => updates.includes(col))) {
    last.rows.push(row)
  }
  else {
    chunks.push({ columns, updates, rows: [row] })
  }
}

/**
 * Add Laravel-style static CRUD sugar to a Stacks model.
 *
 * bun-query-builder ships only the query-builder/instance forms
 * (`instance.update(data)`, `query.update(data)`, `query.delete()`), which
 * means the common static call sites used across Stacks app actions
 * (`Model.update(id, payload)`, `Model.delete(id)`, `Model.findOrFail(id)`,
 * `Model.firstOrCreate(...)`, `Model.updateOrCreate(...)`) all silently
 * 404 or throw confusing errors. This installs the missing helpers and
 * leaves any upstream-provided implementation untouched.
 */
function addStaticHelpers(baseModel: Record<string, unknown>, definition: BQBModelDefinition) {
  const pk = definition.primaryKey || 'id'

  // Capture the un-wrapped `create` reference at install time. Later
  // `wrapWritesWithMassAssignment` rebinds `baseModel.create` to a wrapper
  // that throws on guarded fields — `forceCreate` needs to reach the
  // *underlying* create so the escape hatch actually escapes.
  const unwrappedCreate = baseModel.create

  type WhereMethod = (this: unknown, ...args: unknown[]) => {
    update: (data: Record<string, unknown>) => unknown
    delete: () => unknown
    first?: () => unknown
    get?: () => unknown
    count?: () => unknown
  }
  type FindMethod = (this: unknown, id: unknown) => unknown
  type CreateMethod = (this: unknown, data: Record<string, unknown>, ...rest: unknown[]) => unknown
  type UpdateMethod = (this: unknown, id: unknown, data: Record<string, unknown>, ...rest: unknown[]) => unknown
  type ZeroArgMethod = (this: unknown) => unknown

  function getWhere(method: string): WhereMethod {
    const w = baseModel.where
    if (typeof w !== 'function')
      throw new Error(`[ORM] ${definition.name}.${method} needs a working where(): the underlying query builder did not expose one`)

    return w as WhereMethod
  }

  function getFind(method: string): FindMethod {
    const f = baseModel.find
    if (typeof f !== 'function')
      throw new Error(`[ORM] ${definition.name}.${method} needs a working find(): the underlying query builder did not expose one`)

    return f as FindMethod
  }

  function getCreate(method: string): CreateMethod {
    const c = baseModel.create
    if (typeof c !== 'function')
      throw new Error(`[ORM] ${definition.name}.${method} cannot create: the underlying query builder did not expose create()`)

    return c as CreateMethod
  }

  // Model.update(id, data) — wrap where(pk, id).update(data) and re-read.
  // Pre-checks that the row exists so we don't issue a no-op UPDATE that
  // looks successful but actually changed nothing — callers who want
  // strict semantics still see the same null vs row distinction, but
  // misuse like `Model.update(undefined, ...)` now throws loudly instead
  // of silently writing nothing.
  //
  // SECURITY: also runs user-defined `set:` hooks (e.g. User.set.password
  // = bcrypt). Without this, `User.update(id, { password: 'plain' })`
  // would store plaintext because raw query.update() bypasses the
  // ModelInstance.save() pipeline entirely.
  //
  // SECURITY 2: filters the payload through the mass-assignment rules
  // (`fillable`/`guarded`). Pre-fix, an unfiltered `req.json()` could land
  // straight in the DB — a request body with `is_admin: true` would write
  // it even on models that mark the column guarded. Use `forceUpdate` to
  // bypass when intentional.
  //
  // Installed unconditionally, unlike the helpers around it. bun-query-builder
  // 0.2.70 ships a native static `update(id, data)`, and the guard these used
  // (`if (typeof baseModel.update !== 'function')`) let it silently win: it
  // fills through the instance, which drops a guarded attribute instead of
  // rejecting it, and calls `set:` hooks without awaiting them, so an async
  // setter bound a Promise and `User.update(id, { password })` threw. Both
  // contracts above are this method's, so this is the one a model gets.
  // tests/static-helper-precedence.test.ts pins it, with a tripwire on the
  // builder's other natives.
  {
    baseModel.update = function (id: number | string, data: Record<string, unknown>) {
      return settle(function* () {
        if (id == null) throw new Error(`[ORM] ${definition.name}.update requires an id as the first argument`)
        if (!data || typeof data !== 'object' || Array.isArray(data))
          throw new Error(`[ORM] ${definition.name}.update requires a data object as the second argument`)
        if (Object.keys(data).length === 0) {
          log.debug(`[orm] ${definition.name}.update called with empty data - short-circuiting and returning current row`)
          const f = baseModel.find as FindMethod | undefined
          return typeof f === 'function' ? (yield* wait(f.call(baseModel, id))) : null
        }

        applyMassAssignmentRules(definition, data)
        const finalData = (yield* wait(applyDefinedSetters(definition, data)))

        const hasObservers = getObservers(definition).length > 0
        const optLockCfg = resolveOptimisticLockingConfig(definition.traits as Record<string, unknown> | undefined)
        const findFn = baseModel.find as FindMethod | undefined

        let existingForHooks: unknown
        if (hasObservers && typeof findFn === 'function') {
          existingForHooks = yield* wait(withoutRetrievedObserver(() => findFn.call(baseModel, id)))

          if (existingForHooks) {
            const savingOk = yield* wait(runObserverHook(definition, 'saving', existingForHooks, eventsAreSuppressed))
            if (!savingOk) return null

            const updatingOk = yield* wait(runObserverHook(definition, 'updating', existingForHooks, eventsAreSuppressed))
            if (!updatingOk) return null
          }
        }

        markContextWrote()
        if (optLockCfg && definition.table) {
          const dialect = getDatabaseDialect()
          const versionCol = optLockCfg.column
          assertSafeIdentifier(definition.table, { context: 'static optimistic update table' })
          assertSafeIdentifier(pk, { context: 'static optimistic update pk' })
          assertSafeIdentifier(versionCol, { context: 'static optimistic update version' })
          const defCasts = (definition as { casts?: Record<string, CastDefinition> }).casts
          const castedData = defCasts && Object.keys(defCasts).length > 0
            ? castAttributes(finalData, defCasts, 'set')
            : finalData
          const encryptedData = yield* wait(encryptWritePayload(definition, castedData))
          let expectedVersionRaw: unknown
          const setClauses: string[] = []
          const params: unknown[] = []
          const writtenCols = new Set<string>()
          const tenancyCfg = resolveTenancyConfig(definition.traits as Record<string, unknown> | undefined)

          for (const [k, v] of Object.entries(encryptedData)) {
            const col = toColumnName(k)

            if (col === versionCol) {
              expectedVersionRaw = v
              continue
            }

            if (col === pk) continue
            if (tenancyCfg && !Tenancy.isSuspended() && Tenancy.current() !== null && col === tenancyCfg.column && String(v) !== String(Tenancy.current()))
              throw new MassAssignmentException(definition.name, k, 'guarded')

            assertSafeIdentifier(col, { context: 'static optimistic update col' })
            setClauses.push(`${quoteSqlIdent(col, dialect)} = ?`)
            params.push(v)
            writtenCols.add(col)
          }

          if ((definition.traits?.useTimestamps || definition.traits?.timestampable) && !writtenCols.has('updated_at')) {
            setClauses.push(`${quoteSqlIdent('updated_at', dialect)} = ?`)
            params.push(sqlDateTime())
          }

          const qVersion = quoteSqlIdent(versionCol, dialect)
          setClauses.push(`${qVersion} = ${qVersion} + 1`)
          const whereParts = [`${quoteSqlIdent(pk, dialect)} = ?`]
          const whereParams: unknown[] = [id]

          if (expectedVersionRaw !== undefined && expectedVersionRaw !== null) {
            const expectedVersion = Number(expectedVersionRaw)
            whereParts.push(`${qVersion} = ?`)
            whereParams.push(expectedVersion)
            appendActiveScopePredicates(definition as { name?: string, traits?: Record<string, unknown> }, dialect, whereParts, whereParams)
            const affected = yield* wait(executeOrmWrite(
              `UPDATE ${quoteSqlIdent(definition.table, dialect)} SET ${setClauses.join(', ')} WHERE ${whereParts.join(' AND ')}`,
              [...params, ...whereParams],
            ))
            if (affected === 0)
              throw new StaleObjectError(definition.name, id, expectedVersion, versionCol)
          }
          else {
            appendActiveScopePredicates(definition as { name?: string, traits?: Record<string, unknown> }, dialect, whereParts, whereParams)
            yield* wait(executeOrmWrite(
              `UPDATE ${quoteSqlIdent(definition.table, dialect)} SET ${setClauses.join(', ')} WHERE ${whereParts.join(' AND ')}`,
              [...params, ...whereParams],
            ))
          }
        }
        else {
          yield* wait(getWhere('update').call(baseModel, pk, id).update(finalData))
        }

        const updated = (typeof findFn === 'function' ? (yield* wait(withoutRetrievedObserver(() => findFn.call(baseModel, id)))) : null) as OrmInstanceLike | null
        if (updated && hasObservers) {
          yield* wait(runObserverHook(definition, 'updated', updated, eventsAreSuppressed))
          yield* wait(runObserverHook(definition, 'saved', updated, eventsAreSuppressed))
        }
        if (updated && (definition as { touches?: readonly string[] }).touches?.length) {
          yield* wait(touchParents(definition as unknown as OrmRelationModelDef, updated))
        }
        const updateSearchCfg = resolveSearchConfig(definition.traits?.useSearch, definition)
        if (updated && updateSearchCfg && !eventsAreSuppressed() && !searchSyncIsSuppressed()) {
          const idxName = updateSearchCfg.index ?? definition.table ?? snakeCase(`${definition.name}s`)
          runAfterWrite(`Search index update for ${definition.name}`, async () => {
            if (typeof updateSearchCfg.shouldBeSearchable === 'function' && !(await updateSearchCfg.shouldBeSearchable(updated))) {
              await removeInline(idxName, normalizeSearchDocumentId(id), definition.name)
              return
            }

            const doc = await projectDocumentFromTrait(updated, updateSearchCfg)

            if (!doc) {
              await removeInline(idxName, normalizeSearchDocumentId(id), definition.name)
              return
            }

            await indexInline(idxName, doc, definition.name, updateSearchCfg)
          })
        }
        return updated
      })
    }
  }

  // Model.forceUpdate(id, data) — bypass mass-assignment rules. Used for
  // internal pathways (background jobs, console commands) that need to
  // touch guarded columns intentionally.
  if (typeof baseModel.forceUpdate !== 'function') {
    baseModel.forceUpdate = function (id: number | string, data: Record<string, unknown>) {
      return settle(function* () {
        if (id == null) throw new Error(`[ORM] ${definition.name}.forceUpdate requires an id as the first argument`)
        if (!data || typeof data !== 'object' || Array.isArray(data))
          throw new Error(`[ORM] ${definition.name}.forceUpdate requires a data object as the second argument`)
        const finalData = (yield* wait(applyDefinedSetters(definition, data)))
        yield* wait(getWhere('forceUpdate').call(baseModel, pk, id).update(finalData))
        const f = baseModel.find as FindMethod | undefined
        return typeof f === 'function' ? (yield* wait(f.call(baseModel, id))) : null
      })
    }
  }

  // Model.forceCreate(data) — bypass mass-assignment for create as well.
  //
  // Routed through `make().forceFill().save()` rather than the un-wrapped
  // `create`. Bypassing this layer's rule-enforcing wrapper is not enough on
  // its own: the query builder's `create()` fills via `fill()`, which only
  // accepts `fillable && !guarded` attributes, so a guarded column never
  // reached the INSERT. A guarded NOT NULL column threw a constraint error and
  // a nullable one silently wrote NULL — exactly the columns (API keys,
  // idempotency keys) that are marked guarded precisely so they can only be
  // written deliberately. `forceFill()` is the builder's own bypass and keeps
  // that intent.
  //
  // Falls back to the un-wrapped `create` when the builder predates
  // `forceFill`, so an older query-builder still creates rows.
  if (typeof baseModel.forceCreate !== 'function') {
    baseModel.forceCreate = function (data: Record<string, unknown>) {
      return settle(function* () {
        if (!data || typeof data !== 'object' || Array.isArray(data))
          throw new Error(`[ORM] ${definition.name}.forceCreate requires a data object`)

        const make = baseModel.make
        if (typeof make === 'function') {
          // Awaited because `make()` is not always synchronous: on a model with
          // encrypted attributes the read wrappers hand back a promise, and an
          // un-awaited promise has no forceFill/save, so this silently fell
          // through to the un-forced path.
          const instance = (yield* wait((make as ZeroArgMethod).call(baseModel))) as {
            forceFill?: (data: Record<string, unknown>) => unknown
            save?: () => unknown
          } | null
          if (instance && typeof instance.forceFill === 'function' && typeof instance.save === 'function') {
            instance.forceFill(data)
            // `save()` waits for a setter that answers with a promise and
            // answers in place when none does.
            const saved = (yield* wait(instance.save()))
            // The wrapped instance, never the builder's raw `this`: that one
            // reads every column as undefined (see keepWrapped).
            return saved && typeof saved === 'object' && saved !== instance && !(saved as { [STACKS_PROXY_TAG]?: boolean })[STACKS_PROXY_TAG]
              ? instance
              : (saved ?? instance)
          }
        }

        if (typeof unwrappedCreate !== 'function')
          throw new Error(`[ORM] ${definition.name}.forceCreate cannot create: the underlying query builder did not expose create()`)
        return (yield* wait((unwrappedCreate as CreateMethod).call(baseModel, data)))
      })
    }
  }

  // Model.delete(id) — wrap where(pk, id).delete() and report whether a row went away.
  //
  // Unconditional for the same reason as `update`: 0.2.70 also ships a native
  // static `delete(id)`, which would otherwise replace this one unannounced.
  {
    baseModel.delete = function (id: number | string): boolean {
      return settle(function* (): Generator<unknown, boolean, unknown> {
        if (id == null) throw new Error(`[ORM] ${definition.name}.delete requires an id as the first argument`)
        const existed = (yield* wait(withoutRetrievedObserver(() => getFind('delete').call(baseModel, id))))
        if (!existed) return false
        markContextWrote()
        try {
          // The builder runs the delete hooks, and with them the observers and
          // the parent touches. Running those here as well called each twice.
          yield* wait(getWhere('delete').call(baseModel, pk, id).delete())
        }
        catch (err) {
          if (err instanceof ObserverCancelledError) return false

          throw err
        }
        return true
      })
    }
  }

  // Model.upsert(rows, uniqueBy, updateColumns?) — atomic INSERT ... ON CONFLICT DO UPDATE / ON DUPLICATE KEY UPDATE
  if (typeof baseModel.upsert !== 'function') {
    baseModel.upsert = async function (
      rows: Record<string, unknown>[],
      uniqueBy: string | readonly string[],
      updateColumns?: readonly string[],
    ): Promise<number> {
      if (!Array.isArray(rows) || rows.length === 0) return 0

      const uniqueCols = (Array.isArray(uniqueBy) ? uniqueBy : [uniqueBy]).map(c => toColumnName(String(c)))
      if (uniqueCols.length === 0)
        throw new Error(`[ORM] ${definition.name}.upsert requires at least one uniqueBy column`)

      assertSafeIdentifier(definition.table, { context: 'upsert table' })
      for (const col of uniqueCols) assertSafeIdentifier(col, { context: 'upsert uniqueBy column' })

      const casts = (definition as { casts?: Record<string, CastDefinition> }).casts
      const traits = (definition as { traits?: Record<string, unknown> }).traits
      const hasTimestamps = Boolean(traits?.useTimestamps || traits?.timestampable)
      const hasUuid = Boolean(traits?.useUuid)
      const tenancyCfg = resolveTenancyConfig(traits)
      const optLock = resolveOptimisticLockingConfig(traits)
      const now = sqlDateTime()

      const chunks: BulkChunk[] = []
      const uniqueSet = new Set(uniqueCols)
      const tenantCol = tenancyCfg && !Tenancy.isSuspended() ? tenancyCfg.column : null
      const optVersionCol = optLock?.column ?? null
      const requested = updateColumns?.map(c => toColumnName(String(c)))
      for (const col of requested ?? []) assertSafeIdentifier(col, { context: 'upsert updateColumn' })

      for (const rawRow of rows) {
        applyMassAssignmentRules(definition, rawRow)
        let processed: Record<string, unknown> = await applyDefinedSetters(definition, definedBulkValues(rawRow))
        if (casts && Object.keys(casts).length > 0)
          processed = castAttributes(processed, casts, 'set')
        const supplied = new Set(Object.keys(processed).filter(key => processed[key] !== undefined).map(toColumnName))
        processed = withDeclaredDefaults(definition, processed)
        processed = await encryptWritePayload(definition, processed)
        const snakeRow: Record<string, unknown> = {}

        for (const [k, v] of Object.entries(processed)) {
          const col = toColumnName(k)
          assertSafeIdentifier(col, { context: 'upsert column' })
          if (v !== undefined) snakeRow[col] = v
        }

        if (hasUuid && !snakeRow.uuid) {
          snakeRow.uuid = crypto.randomUUID()
        }

        if (hasTimestamps) {
          if (snakeRow.created_at === undefined) {
            snakeRow.created_at = now
          }

          if (snakeRow.updated_at === undefined) {
            snakeRow.updated_at = now
          }
        }

        const withTenant = applyTenancyDefaultsToPayload(definition as unknown as OrmRelationModelDef, snakeRow)

        if (withTenant !== snakeRow) {
          for (const [tk, tv] of Object.entries(withTenant)) {
            const col = toColumnName(tk)
            assertSafeIdentifier(col, { context: 'upsert tenant column' })
            snakeRow[col] = tv
          }
        }

        if (optLock && snakeRow[optLock.column] === undefined) {
          assertSafeIdentifier(optLock.column, { context: 'upsert optimistic lock column' })
          snakeRow[optLock.column] = 1
        }

        // Defaults and generated UUIDs belong to inserts only.
        if (hasUuid && !processed.uuid) supplied.delete('uuid')
        if (hasTimestamps) supplied.add('updated_at')
        const updates = (requested ?? [...supplied].filter(c => !uniqueSet.has(c) && c !== pk && c !== 'created_at'))
          .filter(c => c !== tenantCol && supplied.has(c))
        if (optVersionCol && updates.length > 0 && !updates.includes(optVersionCol))
          updates.push(optVersionCol)
        appendBulkRow(chunks, snakeRow, updates)
      }

      const dialect = getDatabaseDialect()
      const isMysqlWire = dialect === 'mysql' || (dialect as string) === 'singlestore' || (dialect as string) === 'vitess'
      const qTable = quoteSqlIdent(definition.table, dialect)
      const statements: BulkStatement[] = []

      for (const { columns, updates: resolvedUpdateCols, rows: chunk } of chunks) {
        const qCols = columns.map(c => quoteSqlIdent(c, dialect)).join(', ')
        const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`
        const valuesSql = chunk.map(() => rowPlaceholder).join(', ')
        const params: unknown[] = []

        for (const row of chunk) {
          for (const col of columns) params.push(row[col] ?? null)
        }

        let sql: string

        if (isMysqlWire) {
          if (resolvedUpdateCols.length === 0) {
            // INSERT IGNORE also suppresses constraint failures, leaving earlier chunks committed.
            const key = quoteSqlIdent(uniqueCols[0]!, dialect)
            sql = `INSERT INTO ${qTable} (${qCols}) VALUES ${valuesSql} ON DUPLICATE KEY UPDATE ${key} = ${key}`
          }
          else {
            const setClause = resolvedUpdateCols.map((c) => {
              const qc = quoteSqlIdent(c, dialect)
              if (optVersionCol && c === optVersionCol)
                return `${qc} = ${qc} + 1`

              return `${qc} = VALUES(${qc})`
            }).join(', ')
            sql = `INSERT INTO ${qTable} (${qCols}) VALUES ${valuesSql} ON DUPLICATE KEY UPDATE ${setClause}`
          }
        }
        else {
          const conflictTarget = `(${uniqueCols.map(c => quoteSqlIdent(c, dialect)).join(', ')})`

          if (resolvedUpdateCols.length === 0) {
            // SQLite forbids ON CONFLICT after DEFAULT VALUES. Assigning NULL to
            // its implicit rowid allocates a key and keeps the conflict target.
            const values = columns.length > 0
              ? `(${qCols}) VALUES ${valuesSql}`
              : dialect === 'sqlite' ? '(_rowid_) VALUES (NULL)' : 'DEFAULT VALUES'
            sql = `INSERT INTO ${qTable} ${values} ON CONFLICT ${conflictTarget} DO NOTHING`
          }
          else {
            const setClause = resolvedUpdateCols.map((c) => {
              const qc = quoteSqlIdent(c, dialect)
              if (optVersionCol && c === optVersionCol)
                return `${qc} = ${qTable}.${qc} + 1`

              return `${qc} = excluded.${qc}`
            }).join(', ')
            const tenantGuard = tenantCol && columns.includes(tenantCol)
              ? ` WHERE ${qTable}.${quoteSqlIdent(tenantCol, dialect)} = excluded.${quoteSqlIdent(tenantCol, dialect)}`
              : ''
            sql = `INSERT INTO ${qTable} (${qCols}) VALUES ${valuesSql} ON CONFLICT ${conflictTarget} DO UPDATE SET ${setClause}${tenantGuard}`
          }
        }

        statements.push({ sql, params })
      }

      return executeBulkStatements(statements)
    }
  }

  // Model.insertOrIgnore(rows) — insert ignoring unique/PK conflicts, returning inserted row count.
  if (typeof baseModel.insertOrIgnore !== 'function') {
    baseModel.insertOrIgnore = async function (
      rowsOrRow: Record<string, unknown> | Record<string, unknown>[],
    ): Promise<number> {
      const rows = Array.isArray(rowsOrRow) ? rowsOrRow : [rowsOrRow]
      if (rows.length === 0) return 0

      assertSafeIdentifier(definition.table, { context: 'insertOrIgnore table' })
      const casts = (definition as { casts?: Record<string, CastDefinition> }).casts
      const traits = (definition as { traits?: Record<string, unknown> }).traits
      const hasTimestamps = Boolean(traits?.useTimestamps || traits?.timestampable)
      const hasUuid = Boolean(traits?.useUuid)
      const optLock = resolveOptimisticLockingConfig(traits)
      const now = sqlDateTime()

      const chunks: BulkChunk[] = []

      for (const rawRow of rows) {
        applyMassAssignmentRules(definition, rawRow)
        let processed: Record<string, unknown> = await applyDefinedSetters(definition, definedBulkValues(rawRow))
        if (casts && Object.keys(casts).length > 0)
          processed = castAttributes(processed, casts, 'set')
        processed = withDeclaredDefaults(definition, processed)
        processed = applyTenancyDefaultsToPayload(definition as unknown as OrmRelationModelDef, processed)
        processed = await encryptWritePayload(definition, processed)
        const snakeRow: Record<string, unknown> = {}

        for (const [k, v] of Object.entries(processed)) {
          const col = toColumnName(k)
          assertSafeIdentifier(col, { context: 'insertOrIgnore column' })
          if (v !== undefined) snakeRow[col] = v
        }

        if (hasUuid && !snakeRow.uuid) {
          snakeRow.uuid = crypto.randomUUID()
        }

        if (hasTimestamps) {
          if (snakeRow.created_at === undefined) {
            snakeRow.created_at = now
          }

          if (snakeRow.updated_at === undefined) {
            snakeRow.updated_at = now
          }
        }

        if (optLock && snakeRow[optLock.column] === undefined) {
          assertSafeIdentifier(optLock.column, { context: 'insertOrIgnore optimistic lock column' })
          snakeRow[optLock.column] = 1
        }

        appendBulkRow(chunks, snakeRow)
      }

      const dialect = getDatabaseDialect()
      const qTable = quoteSqlIdent(definition.table, dialect)
      const statements: BulkStatement[] = []

      for (const { columns, rows: chunk } of chunks) {
        if (columns.length === 0 && (dialect === 'sqlite' || dialect === 'postgres')) {
          const sql = dialect === 'postgres'
            ? `INSERT INTO ${qTable} DEFAULT VALUES ON CONFLICT DO NOTHING`
            : `INSERT OR IGNORE INTO ${qTable} DEFAULT VALUES`
          statements.push({ sql, params: [] })
          continue
        }

        const qCols = columns.map(c => quoteSqlIdent(c, dialect)).join(', ')
        const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`
        const valuesSql = chunk.map(() => rowPlaceholder).join(', ')
        const params: unknown[] = []

        for (const row of chunk) {
          for (const col of columns) params.push(row[col] ?? null)
        }

        let sql: string
        if (dialect === 'mysql' || (dialect as string) === 'singlestore' || (dialect as string) === 'vitess')
          sql = `INSERT IGNORE INTO ${qTable} (${qCols}) VALUES ${valuesSql}`
        else if (dialect === 'postgres')
          sql = `INSERT INTO ${qTable} (${qCols}) VALUES ${valuesSql} ON CONFLICT DO NOTHING`
        else
          sql = `INSERT OR IGNORE INTO ${qTable} (${qCols}) VALUES ${valuesSql}`

        statements.push({ sql, params })
      }

      return executeBulkStatements(statements)
    }
  }

  // Model.firstOrNew(where, defaults?) — returns existing persisted model or unsaved instance.
  if (typeof baseModel.firstOrNew !== 'function') {
    baseModel.firstOrNew = function (
      attrs: Record<string, unknown>,
      defaults: Record<string, unknown> = {},
    ) {
      return settle(function* () {
        if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs))
          throw new Error(`[ORM] ${definition.name}.firstOrNew requires a where-attrs object`)
        let q: DynamicQueryBuilder = (typeof baseModel.query === 'function' ? (baseModel.query as () => DynamicQueryBuilder)() : baseModel) as DynamicQueryBuilder
        for (const [k, v] of Object.entries(attrs)) {
          q = q.where(k, v) as DynamicQueryBuilder
        }
        const existing = typeof q.first === 'function' ? (yield* wait(q.first())) : (yield* wait(q))
        if (existing) return existing

        const merged = applyTenancyDefaultsToPayload(definition as unknown as OrmRelationModelDef, withDeclaredDefaults(definition, { ...attrs, ...defaults }))
        // eslint-disable-next-line pickier/no-unused-vars
        const make = baseModel.make as ((data?: Record<string, unknown>) => OrmInstanceLike) | undefined
        if (typeof make === 'function') {
          const instance = make.call(baseModel, merged)

          if (instance && typeof instance === 'object') {
            instance._exists = false
          }

          return instance
        }
        return merged
      })
    }
  }

  // Model.createOrFirst(where, defaults?) — race-safe insert-first catching unique conflicts.
  if (typeof baseModel.createOrFirst !== 'function') {
    baseModel.createOrFirst = async function (
      attrs: Record<string, unknown>,
      defaults: Record<string, unknown> = {},
    ) {
      if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs))
        throw new Error(`[ORM] ${definition.name}.createOrFirst requires a where-attrs object`)

      const payload = { ...attrs, ...defaults }
      applyMassAssignmentRules(definition, payload)

      try {
        return await (getCreate('createOrFirst').call(baseModel, payload))
      }
      catch (err) {
        if (!isUniqueViolation(err)) throw err

        let q: DynamicQueryBuilder = (typeof baseModel.query === 'function' ? (baseModel.query as () => DynamicQueryBuilder)() : baseModel) as DynamicQueryBuilder

        for (const [k, v] of Object.entries(attrs)) {
          q = q.where(k, v) as DynamicQueryBuilder
        }

        const existing = typeof q.first === 'function' ? await q.first() : await q
        if (existing) return existing

        throw err
      }
    }
  }

  // Model.findOrFail(id) — strict variant that throws ModelNotFoundError.
  if (typeof baseModel.findOrFail !== 'function') {
    baseModel.findOrFail = function (id: number | string) {
      return settle(function* () {
        const row = (yield* wait(getFind('findOrFail').call(baseModel, id)))
        if (row == null) throw new ModelNotFoundError(definition.name, id)
        return row
      })
    }
  }

  // Model.exists(id) — efficient `where(pk, id).count() > 0` check.
  if (typeof baseModel.exists !== 'function') {
    baseModel.exists = function (id: number | string): boolean {
      return settle(function* (): Generator<unknown, boolean, unknown> {
        if (id == null) return false
        const q = getWhere('exists').call(baseModel, pk, id) as { count?: () => unknown }
        if (typeof q.count === 'function') {
          const n = (yield* wait(q.count()))
          return Number(n) > 0
        }
        const f = baseModel.find as FindMethod | undefined
        return typeof f === 'function' ? ((yield* wait(f.call(baseModel, id)))) != null : false
      })
    }
  }

  // Model.firstOrCreate(where, defaults?) — find by attrs, otherwise insert.
  // Mass-assignment rules apply to the *insert* payload, not the where
  // clause: looking up by `email` is fine on a guarded `email`, but
  // *writing* a new row with a guarded field still needs the escape hatch.
  if (typeof baseModel.firstOrCreate !== 'function') {
    baseModel.firstOrCreate = function (
      attrs: Record<string, unknown>,
      defaults: Record<string, unknown> = {},
    ) {
      return settle(function* () {
        if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs))
          throw new Error(`[ORM] ${definition.name}.firstOrCreate requires a where-attrs object`)

        const q = getWhere('firstOrCreate').call(baseModel, attrs) as { first?: () => unknown }
        const existing = typeof q.first === 'function' ? (yield* wait(q.first())) : (yield* wait(q))
        if (existing) return existing

        const payload = { ...attrs, ...defaults }
        applyMassAssignmentRules(definition, payload)
        return (yield* wait(getCreate('firstOrCreate').call(baseModel, payload)))
      })
    }
  }

  // Model.updateOrCreate(where, attrs) — update if found, else create.
  if (typeof baseModel.updateOrCreate !== 'function') {
    baseModel.updateOrCreate = function (
      attrs: Record<string, unknown>,
      values: Record<string, unknown>,
    ) {
      return settle(function* () {
        if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs))
          throw new Error(`[ORM] ${definition.name}.updateOrCreate requires a where-attrs object`)
        if (!values || typeof values !== 'object' || Array.isArray(values))
          throw new Error(`[ORM] ${definition.name}.updateOrCreate requires a values object`)

        const q = getWhere('updateOrCreate').call(baseModel, attrs) as { first?: () => unknown }
        const existing = typeof q.first === 'function' ? (yield* wait(q.first())) : (yield* wait(q))
        if (existing) {
          applyMassAssignmentRules(definition, values)
          const id = (existing as Record<string, unknown>)[pk]

          if (typeof baseModel.update === 'function') {
            return (yield* wait((baseModel.update as UpdateMethod).call(baseModel, id, values)))
          }

          const hookedValues = (yield* wait(applyDefinedSetters(definition, values))) as Record<string, unknown>
          yield* wait(getWhere('updateOrCreate').call(baseModel, pk, id).update(hookedValues))
          const f = baseModel.find as FindMethod | undefined
          return typeof f === 'function' ? (yield* wait(f.call(baseModel, id))) : { ...existing, ...hookedValues }
        }

        const payload = { ...attrs, ...values }
        applyMassAssignmentRules(definition, payload)
        return (yield* wait(getCreate('updateOrCreate').call(baseModel, payload)))
      })
    }
  }

  // Model.count() — total row count.
  if (typeof baseModel.count !== 'function') {
    baseModel.count = function (): number {
      return settle(function* (): Generator<unknown, number, unknown> {
        const q = baseModel as StaticModelTarget
        if (typeof q.query === 'function') {
          const builder = q.query()

          if (typeof builder?.count === 'function') {
            const n = (yield* wait(builder.count()))
            return Number(n) || 0
          }
        }
        const all = baseModel.all as ZeroArgMethod | undefined
        const get = baseModel.get as ZeroArgMethod | undefined
        if (typeof all === 'function') return ((yield* wait(all.call(baseModel))) as unknown[] | null | undefined || []).length
        if (typeof get === 'function') return ((yield* wait(get.call(baseModel))) as unknown[] | null | undefined || []).length
        return 0
      })
    }
  }

  // Model.pluck('column') — flat array of one column's values across all rows.
  if (typeof baseModel.pluck !== 'function') {
    baseModel.pluck = function <T = unknown>(column: string): T[] {
      return settle(function* (): Generator<unknown, T[], unknown> {
        if (!column || typeof column !== 'string')
          throw new Error(`[ORM] ${definition.name}.pluck requires a column name`)
        const all = baseModel.all as ZeroArgMethod | undefined
        const rows = (typeof all === 'function' ? (yield* wait(all.call(baseModel))) : []) as Record<string, unknown>[] | null | undefined
        return (rows || []).map(r => r?.[column] as T)
      })
    }
  }

  // Model.whereIn(column, values) — rows whose column matches any value in the list.
  if (typeof baseModel.whereIn !== 'function') {
    baseModel.whereIn = function (column: string, values: ReadonlyArray<number | string>) {
      return settle(function* () {
        if (!column || typeof column !== 'string')
          throw new Error(`[ORM] ${definition.name}.whereIn requires a column name`)
        if (!Array.isArray(values))
          throw new Error(`[ORM] ${definition.name}.whereIn requires an array of values`)
        if (values.length === 0) return []

        const w = baseModel.where as WhereMethod | undefined
        if (typeof w !== 'function') return []
        const q = w.call(baseModel, column, 'in', values) as { get?: () => unknown } | null
        if (q && typeof q.get === 'function') return (yield* wait(q.get()))
        return (yield* wait(q))
      })
    }
  }

  // Model.latest(column?='created_at') / Model.oldest — first row by timestamp.
  const orderHelpers: ReadonlyArray<readonly ['latest' | 'oldest', 'asc' | 'desc']> = [
    ['latest', 'desc'],
    ['oldest', 'asc'],
  ]

  for (const [name, dir] of orderHelpers) {
    if (typeof baseModel[name] !== 'function') {
      baseModel[name] = function (column: string = 'created_at') {
        return settle(function* () {
          const q = baseModel as StaticModelTarget
          const builder = (typeof q.query === 'function' ? q.query() : q) as Partial<DynamicQueryBuilder>
          if (typeof builder?.orderBy === 'function') {
            const ordered = builder.orderBy(column, dir)
            if (typeof ordered.first === 'function') return (yield* wait(ordered.first()))

            if (typeof ordered.get === 'function') {
              const rows = (yield* wait(ordered.get())) as unknown[] | null | undefined
              return rows?.[0] ?? null
            }
          }
          const all = baseModel.all as ZeroArgMethod | undefined
          if (typeof all !== 'function') return null
          const rows = ((yield* wait(all.call(baseModel))) as Record<string, unknown>[] | null | undefined) || []
          const sorted = [...rows].sort((a, b) => {
            const av = a?.[column], bv = b?.[column]
            if (av === bv) return 0

            return ((av as string | number) > (bv as string | number) ? 1 : -1) * (dir === 'desc' ? -1 : 1)
          })
          return sorted[0] ?? null
        })
      }
    }
  }

  // Scout-style search statics (stacksjs/stacks#1891). Installed
  // only when `traits.useSearch` is set — otherwise these names
  // stay free for caller-defined statics. Each one is a thin
  // wrapper around the search-engine driver scoped to the model's
  // resolved index name.
  const searchConfig = resolveSearchConfig(definition.traits?.useSearch, definition)

  if (searchConfig) {
    const indexName = searchConfig.index ?? definition.table ?? snakeCase(`${definition.name}s`)
    describeSearchSource(indexName, definition, searchConfig)

    // Model.search(query, params?) — full-text search returning a
    // builder so callers can chain `.get()`, `.paginate(n)`,
    // `.hydrate()` (returns model instances) or pass through to the
    // raw driver response via `.raw()`.
    if (typeof baseModel.search !== 'function') {
      baseModel.search = function (query: string, params?: SearchEngineSearchParams) {
        return createSearchQueryBuilder(baseModel, indexName, query, params, searchConfig.searchable, Boolean(searchConfig.softDelete))
      }
    }

    // Model.makeAllSearchable() — bulk reindex every row, a keyset page at a
    // time (`WHERE pk > last ORDER BY pk LIMIT n`). Returns the number of
    // documents indexed.
    if (typeof baseModel.makeAllSearchable !== 'function') {
      baseModel.makeAllSearchable = async function (chunkSize: number = 500, options: { index?: string } = {}): Promise<number> {
        const target = options.index ?? indexName
        if (!Number.isSafeInteger(chunkSize) || chunkSize < 1)
          throw new RangeError('[ORM] Search indexing chunk size must be a positive integer')

        const { useSearchEngine } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
        const engine = useSearchEngine()
        await ensureSearchIndex(engine, target, searchConfig)
        let total = 0
        const write = async (rows: OrmInstanceLike[]) => {
          let eligible = rows

          if (typeof searchConfig.shouldBeSearchable === 'function') {
            const kept: OrmInstanceLike[] = []

            for (const row of rows) {
              if (await searchConfig.shouldBeSearchable(wrapModelInstance(row)))
                kept.push(row)
            }

            eligible = kept
          }

          const docs = await projectDocumentsFromTrait(eligible, searchConfig)
          if (docs.length > 0) await engine.addDocuments(target, docs)
          total += docs.length
        }

        type KeysetQuery = {
          where: (column: string, operator: string, value: unknown) => KeysetQuery
          orderBy: (column: string, direction: 'asc') => KeysetQuery
          limit: (count: number) => KeysetQuery
          withTrashed?: () => KeysetQuery
          get: () => Promise<OrmInstanceLike[]>
        }
        const query = baseModel.query as (() => Partial<KeysetQuery>) | undefined
        const probe = typeof query === 'function' ? query.call(baseModel) : undefined
        if (probe && typeof probe.where === 'function' && typeof probe.orderBy === 'function' && typeof probe.limit === 'function' && typeof probe.get === 'function') {
          const keyOf = (row: OrmInstanceLike | undefined) => row?.[pk] ?? row?._attributes?.[pk] ?? (typeof row?.get === 'function' ? (row.get as (col: string) => unknown)(pk) : undefined)
          let last: unknown

          for (;;) {
            let q = (last === undefined ? probe : query!.call(baseModel)) as KeysetQuery
            if (searchConfig.softDelete && typeof q.withTrashed === 'function')
              q = q.withTrashed()
            if (last !== undefined) q = q.where(pk, '>', last)
            const rows = await q.orderBy(pk, 'asc').limit(chunkSize).get()
            if (!rows || rows.length === 0) break

            await write(rows)
            if (rows.length < chunkSize) break

            const next = keyOf(rows.at(-1))
            if (next === undefined || next === null || next === last)
              throw new Error(`[ORM] ${definition.name}.makeAllSearchable cannot page by "${pk}": the last row of a page has no usable value for it`)

            last = next
          }

          return total
        }

        /*
         * No query builder to page with. Loading the table is only allowed
         * when it is known to be small: an unbounded all() on a large table
         * holds every row in memory at once.
         */
        const count = baseModel.count as (() => Promise<number>) | undefined
        const all = baseModel.all as (() => Promise<OrmInstanceLike[]>) | undefined
        if (typeof all !== 'function' || typeof count !== 'function')
          throw new Error(`[ORM] ${definition.name}.makeAllSearchable cannot run: the model exposes no query builder to page through`)
        const rowCount = Number(await count.call(baseModel))
        if (!(rowCount <= MAX_UNPAGED_REINDEX_ROWS))
          throw new Error(`[ORM] ${definition.name}.makeAllSearchable will not load ${rowCount} rows at once without a query builder to page with (limit ${MAX_UNPAGED_REINDEX_ROWS})`)

        const rows = (await all.call(baseModel)) || []
        for (let offset = 0; offset < rows.length; offset += chunkSize)
          await write(rows.slice(offset, offset + chunkSize))
        return total
      }
    }

    // Model.scopedSearchKey({ tenantId }, { parentKey }) — a key a browser or
    // tenant can search this model's index with directly, carrying a filter
    // it cannot lift. Attribute names map to the indexed (snake_case) fields,
    // as the documents do. Derived from a search-only parent key, so it is
    // revoked by revoking the parent or by its expiry.
    if (typeof baseModel.scopedSearchKey !== 'function') {
      baseModel.scopedSearchKey = async function (
        scope: Record<string, unknown>,
        options: Omit<ScopedSearchKeyOptions, 'filter'> & { parentKey: string },
      ): Promise<string> {
        if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).length === 0)
          throw new TypeError(`[ORM] ${definition.name}.scopedSearchKey needs the fields to scope by, e.g. { tenantId }`)

        const { parentKey, ...rest } = options ?? ({} as typeof options)
        const filter = Object.fromEntries(Object.entries(scope).map(([key, value]) => [snakeCase(key), value]))
        const { searchEngineReady } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
        const engine = await searchEngineReady()
        return await engine.createScopedSearchKey(parentKey, { indexes: [indexName], ...rest, filter })
      }
    }

    // Model.removeAllFromSearch() — drop every document from the
    // model's index, keeping the index and its settings. Useful before a
    // driver swap or schema-shape change. Idempotent: an empty or missing
    // index is not an error.
    //
    // This used to look for `deleteAllDocuments`, which no driver had, and
    // fall back to deleting the id of every row still in the database - so
    // every document whose row was already gone, the ones most worth
    // removing, stayed searchable. Every driver implements it now, and the
    // contract requires it, so there is nothing to guess.
    if (typeof baseModel.removeAllFromSearch !== 'function') {
      baseModel.removeAllFromSearch = async function (): Promise<void> {
        const { searchEngineReady } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
        const engine = await searchEngineReady()
        await engine.deleteAllDocuments(indexName)
      }
    }
  }
}

/**
 * Standalone projection helper (#1891) — used by both the lifecycle
 * sync and the bulk-reindex path so the document shape stays
 * consistent. Mirrors the closure inside `buildSearchHooks` but
 * lives at module scope so the static-helpers code can reach it.
 */
/**
 * Project a whole chunk at once.
 *
 * The entry point for every bulk indexing path. `shapeMany` gets the batch and
 * decides for itself how many queries that costs; without it this falls back to
 * projecting each row, which is what a column-rearranging `shape` wants anyway.
 */
function searchProjectionRecord(document: object): Record<string, unknown> {
  if (!document || typeof document !== 'object' || Array.isArray(document))
    throw new TypeError('[orm/search] A search projection must return a document object')

  return Object.fromEntries(Object.entries(document))
}

export async function projectDocumentsFromTrait(
  /** Model rows, projected into search documents by the trait's config. */
  models: Record<string, unknown>[],
  config: SearchableTraitConfig,
): Promise<Record<string, unknown>[]> {
  if (models.length === 0)
    return []

  if (typeof config.shapeMany === 'function') {
    const docs = await config.shapeMany(models)

    if (!Array.isArray(docs) || docs.length !== models.length) {
      throw new TypeError(
        `[orm/search] shapeMany returned ${Array.isArray(docs) ? docs.length : typeof docs} documents for ${models.length} rows. `
        + 'It must return one document per row, in order, or documents are indexed under the wrong ids.',
      )
    }

    return docs.filter(Boolean).map(doc => omitSensitiveSearchFields(searchProjectionRecord(doc), config.sensitive))
  }

  const projected = await Promise.all(models.map(model => projectDocumentFromTrait(model, config)))

  return projected.filter(Boolean) as Record<string, unknown>[]
}

/**
 * The attribute names a model declared `hidden`.
 *
 * `hidden: true` already means "never serialise this" - it is how `password`
 * is kept out of a JSON response - and the search projection ignored it. The
 * default projection is the whole row, so any model with a hidden attribute and
 * `useSearch` enabled wrote that attribute into the search index. For the
 * framework's own `User` that is the password hash, which turns a read of the
 * search node into an offline cracking target needing no further access, and
 * `email`, which makes every address on the instance queryable.
 *
 * `displayable` did not prevent it: that governs what a query returns, not what
 * is written.
 */
function hiddenAttributeNames(definition: BQBModelDefinition | undefined): Set<string> {
  const hidden = new Set<string>()
  const attributes = (definition as { attributes?: Record<string, { hidden?: boolean }> } | undefined)?.attributes ?? {}

  // Both spellings: an attribute declared `apiToken` arrives on the row as
  // `api_token`, and matching only the declared name let it through.
  for (const [name, attribute] of Object.entries(attributes)) {
    if (attribute?.hidden) {
      hidden.add(name)
      hidden.add(snakeCase(name))
    }
  }

  const modelHidden = (definition as { hidden?: readonly string[] } | undefined)?.hidden

  if (Array.isArray(modelHidden)) {
    for (const name of modelHidden) {
      if (typeof name === 'string' && name.length > 0) {
        hidden.add(name)
        hidden.add(snakeCase(name))
      }
    }
  }

  return hidden
}

/**
 * Say which table an index stands for and what of it a search may show.
 *
 * The other engines only ever hold the document that was sent to them. The
 * `database` driver searches the table itself, so without this it would show
 * hidden columns, deleted rows and undeclared fields, and look for a table
 * named after the index. Kept on `globalThis` because the search engine is an
 * optional package that is loaded later, or never.
 */
function describeSearchSource(indexName: string, definition: BQBModelDefinition, search: SearchableTraitConfig): void {
  const key = Symbol.for('stacks.search.sources')
  const slots = globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>
  const sources = slots[key] ??= new Map()
  const traits = definition.traits as Record<string, unknown> | undefined
  sources.set(indexName, {
    table: definition.table ?? snakeCase(`${definition.name}s`),
    fields: declaredSearchFields(search).map(field => snakeCase(field)),
    hidden: [...search.hidden ?? [], ...search.sensitive ?? []],
    // With `useSearch: { softDelete: true }` deleted rows stay in the index and
    // `Model.search()` filters them. Otherwise deleting a row takes it out.
    excludesTrashed: Boolean(traits?.useSoftDeletes || traits?.softDeletable) && !search.softDelete,
  })
}

/** The four field lists a `useSearch` object declares, plus cross-table paths. */
interface SearchFieldDeclaration {
  displayable?: readonly string[]
  searchable?: readonly string[]
  filterable?: readonly string[]
  sortable?: readonly string[]
  denormalize?: Record<string, string>
  sensitive?: ReadonlySet<string>
}

/**
 * The fields a model's search document may carry: `id` plus every field the
 * model named in `displayable`, `searchable`, `filterable` or `sortable`.
 *
 * An allow list, so a column added to the model later is not published to the
 * search engine until someone names it (stacksjs/stacks#2955). Forgetting a
 * field then means search does not work, which is noticed in a minute, instead
 * of a column being copied to a second datastore, which nobody notices.
 *
 * The union, not `displayable` alone. Indexing only `displayable` left out
 * every field that was declared searchable, sortable or filterable without
 * also being displayed, so 39 of the framework's own models could not sort by
 * the `createdAt` they declared sortable.
 */
function declaredSearchFields(search: SearchFieldDeclaration): string[] {
  return [...new Set([
    ...search.displayable ?? [],
    ...search.searchable ?? [],
    ...search.filterable ?? [],
    ...search.sortable ?? [],
  ])]
}

/**
 * The default search document for one row, shared by the per-save hook and the
 * bulk reindex.
 *
 * With fields declared it is exactly those fields and `id`. With none declared
 * (`useSearch: true`) it is the row minus every `hidden` attribute: before this
 * the boolean form wrote the whole row, `password` hash included, because the
 * hidden filter sat on a path that a model instance never reached.
 */
function searchDocumentFromRow(
  attrs: Record<string, unknown>,
  search: SearchFieldDeclaration,
  hidden: Set<string>,
  relations?: Record<string, unknown>,
): Record<string, unknown> {
  const fields = declaredSearchFields(search)
  const doc: Record<string, unknown> = {}

  if (fields.length === 0) {
    Object.assign(doc, withoutHidden(attrs, hidden))
  }
  else {
    // Pre-resolve any cross-table fields declared in `denormalize` by walking
    // the dot-path against `_relations`. Eager-loading is the caller's job
    // (`Model.query().with('court_house').get()`); this loop just reads the
    // already-loaded relation. See stacksjs/stacks#1918.
    const denormalize = search.denormalize ?? {}

    for (const key of fields) {
      const snake = snakeCase(key)
      if (search.sensitive?.has(snake))
        continue

      // 1) Own attribute on the row.
      const own = attrs[snake] ?? attrs[key]

      if (own !== undefined) {
        doc[snake] = own
        continue
      }

      // 2) Denormalised dot-path against `_relations`. A missing relation or
      //    segment resolves to `null` rather than `undefined` so the indexed
      //    document keeps the field (Meilisearch settings that declare a key
      //    as searchable expect every doc to carry it).
      const path = denormalize[key] ?? denormalize[snake]

      if (path) {
        doc[snake] = resolveRelationPath(relations, path)
        continue
      }

      doc[snake] = undefined
    }
  }

  // Search engines want string document ids.
  if (attrs.id != null) doc.id = String(attrs.id)
  return doc
}

/** Strip hidden attributes from a document the default projection produced. */
function withoutHidden(
  document: Record<string, unknown> | null | undefined,
  hidden: Set<string>,
): Record<string, unknown> | null | undefined {
  if (!document || hidden.size === 0)
    return document

  const safe: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(document)) {
    if (!hidden.has(key))
      safe[key] = value
  }

  return safe
}

function omitSensitiveSearchFields(document: Record<string, unknown>, fields?: ReadonlySet<string>): Record<string, unknown> {
  if (!fields?.size)
    return document

  const strip = (value: unknown): unknown => {
    if (Array.isArray(value))
      return value.map(strip)

    if (value && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
      return Object.fromEntries(Object.entries(value)
        .filter(([key]) => !fields.has(snakeCase(key.split('.').at(-1)!)))
        .map(([key, nested]) => [key, strip(nested)]))
    }

    return value
  }

  return strip(document) as Record<string, unknown>
}

async function projectDocumentFromTrait(
  model: unknown,
  config: SearchableTraitConfig,
): Promise<Record<string, unknown> | null | undefined> {
  const rec = (model && typeof model === 'object' ? model : null) as OrmInstanceLike & { toJSON?: () => Record<string, unknown> } | null
  const attrs = rec?._attributes ?? (typeof rec?.toJSON === 'function' ? rec.toJSON() : rec)
  const attachSoftDelete = (doc: Record<string, unknown> | null | undefined) => {
    if (doc && config.softDelete && !('__soft_deleted' in doc))
      doc.__soft_deleted = Boolean(attrs?.deleted_at)
    return doc
  }

  if (typeof config.shape === 'function') {
    const document = await config.shape(rec ?? {})
    return document == null ? document : attachSoftDelete(omitSensitiveSearchFields(searchProjectionRecord(document), config.sensitive))
  }

  const fromHook = (model as { toSearchableObject?: () => Record<string, unknown> | null } | null | undefined)?.toSearchableObject?.()
  if (fromHook !== undefined) return attachSoftDelete(fromHook && omitSensitiveSearchFields(fromHook, config.sensitive))

  if (!attrs || typeof attrs !== 'object')
    return null

  return attachSoftDelete(searchDocumentFromRow(attrs, config, config.hidden ?? new Set<string>(), rec?._relations))
}

function mergeSoftDeleteFilter(
  filter: SearchFilter | undefined,
  softDeleted: boolean,
): SearchFilter {
  if (filter == null)
    return { __soft_deleted: softDeleted }
  if (typeof filter === 'string')
    return `(${filter}) AND __soft_deleted = ${softDeleted}`
  if (Array.isArray(filter))
    return [...filter, `__soft_deleted = ${softDeleted}`]

  return { ...filter, __soft_deleted: softDeleted }
}

/**
 * Lightweight search-query builder returned by `Model.search()`
 * (#1891). Thin wrapper around the search-engine driver — defers
 * `.get()` / `.paginate()` / `.raw()` to the driver and lets
 * callers attach filter / facet params via the standard search
 * payload shape.
 */
export interface ModelSearchQueryBuilder<
  TRow extends object = Record<string, unknown>,
  TField extends string = string,
> {
  get: () => Promise<TRow[]>
  paginate: (perPage: number, page?: number) => Promise<{
    hits: TRow[]
    total: number
    page: number
    perPage: number
  }>
  raw: () => Promise<SearchEngineSearchResponse<TRow>>
  with: (params: SearchEngineSearchParams) => ModelSearchQueryBuilder<TRow, TField>
  where: (filter: SearchFilter) => ModelSearchQueryBuilder<TRow, TField>
  // eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves column autocomplete while staying open to nested geo fields
  near: (field: TField | (string & {}), point: GeoPoint, options?: Omit<SearchGeoParams, 'field' | 'near'>) => ModelSearchQueryBuilder<TRow, TField>
  withTrashed: () => ModelSearchQueryBuilder<TRow, TField>
  onlyTrashed: () => ModelSearchQueryBuilder<TRow, TField>
}

function createSearchQueryBuilder<
  TRow extends object = Record<string, unknown>,
  TField extends string = string,
>(
  _baseModel: Record<string, unknown>,
  indexName: string,
  query: string,
  initialParams?: SearchEngineSearchParams,
  searchableFields?: readonly string[],
  softDeleteEnabled: boolean = false,
): ModelSearchQueryBuilder<TRow, TField> {
  const defaultQueryBy = searchableFields && searchableFields.length > 0
    ? { query_by: [...searchableFields].join(',') }
    : {}

  let params: SearchEngineSearchParams = { q: query, ...defaultQueryBy, ...(initialParams ?? {}) }
  let trashedMode: 'exclude' | 'with' | 'only' = 'exclude'

  const effectiveParams = (extra?: Partial<SearchEngineSearchParams>): SearchEngineSearchParams => {
    const merged: SearchEngineSearchParams = { ...params, ...(extra ?? {}) }

    if (softDeleteEnabled && trashedMode !== 'with') {
      merged.filter = mergeSoftDeleteFilter(merged.filter, trashedMode === 'only')
    }

    return merged
  }

  const builder = {
    with(extra: SearchEngineSearchParams) {
      params = { ...params, ...extra }
      return builder
    },
    where(filter: SearchFilter) {
      params = { ...params, filter }
      return builder
    },
    near(field: string, point: GeoPoint, options: Omit<SearchGeoParams, 'field' | 'near'> = {}) {
      params = { ...params, geo: { ...options, field, near: point } }
      return builder
    },
    /** Include soft-deleted records in search results (`useSearch: { softDelete: true }`). */
    withTrashed() {
      trashedMode = 'with'
      return builder
    },
    /** Restrict search results to soft-deleted records (`useSearch: { softDelete: true }`). */
    onlyTrashed() {
      trashedMode = 'only'
      return builder
    },
    async get(): Promise<TRow[]> {
      const { useSearchEngine } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
      const engine = useSearchEngine()
      const result = await engine.search(indexName, effectiveParams())
      return ((result as { hits?: TRow[] })?.hits ?? []) as TRow[]
    },
    async paginate(perPage: number, page: number = 1) {
      if (!Number.isInteger(perPage) || perPage < 1)
        throw new TypeError(`[orm/search] paginate() needs a positive integer page size, got ${perPage}`)
      if (!Number.isInteger(page) || page < 1)
        throw new TypeError(`[orm/search] paginate() pages are 1-based, got ${page}`)

      const { useSearchEngine } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
      const engine = useSearchEngine()
      const result = await engine.search(indexName, effectiveParams({
        limit: perPage,
        offset: (page - 1) * perPage,
      })) as { hits?: TRow[], estimatedTotalHits?: number, nbHits?: number, total?: number }
      return {
        hits: result.hits ?? [],
        total: Number(result.estimatedTotalHits ?? result.nbHits ?? result.total ?? 0),
        page,
        perPage,
      }
    },
    async raw(): Promise<SearchEngineSearchResponse<TRow>> {
      const { useSearchEngine } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
      return await useSearchEngine().search(indexName, effectiveParams()) as SearchEngineSearchResponse<TRow>
    },
  }

  return builder as ModelSearchQueryBuilder<TRow, TField>
}

/**
 * Decrypt every `enc:`-prefixed value on a row's attribute bag in place.
 * Ignores values that are missing, null, or already plaintext (so the
 * mutator works against rows written before the trait was on, mid-migration).
 * Used by `wrapReadsWithEncryption()` and the cast-aware read wrappers.
 */
/**
 * The names an encrypted attribute can appear under.
 *
 * `collectEncryptedAttributes()` reports the name the model declared
 * (`encryptedValue`), while a row read back from the database is keyed by
 * column (`encrypted_value`). Checking only the declared name meant every
 * multi-word encrypted attribute silently skipped both encryption and
 * decryption: single-word ones like `ssn` worked because the two spellings
 * coincide, which is why this held up in testing.
 */
function encryptedAliases(key: string): string[] {
  const snake = snakeCase(key)
  return snake === key ? [key] : [key, snake]
}

/** The model and table an attribute that fails to decrypt is reported under. */
function encryptionSource(definition: { name: string, table?: string }): { model: string, table: string } {
  return { model: definition.name, table: definition.table ?? snakeCase(`${definition.name}s`) }
}

/**
 * Decrypt a row's encrypted columns where they sit. Returns nothing when the
 * key was at hand, which it is in a running app, and a promise only when it
 * had to be looked up (see `decryptValueInPlace`).
 */
function decryptAttrsInPlace(row: unknown, encryptedKeys: ReadonlyArray<string>, source: { model: string, table: string }): void | Promise<void> {
  if (!row || typeof row !== 'object') return

  return settle(function* () {
    // Stacks model instances carry their values on `_attributes`; plain rows
    // carry them at the top level. Try the proxy bag first.
    const { _attributes: attributes, _original: original } = row as { _attributes?: Record<string, unknown>, _original?: Record<string, unknown> | null }
    const bag: Record<string, unknown> = attributes ?? (row as Record<string, unknown>)
    for (const key of encryptedKeys) {
      for (const alias of encryptedAliases(key)) {
        const value = bag[alias]
        const stored = attributes ? original?.[alias] : undefined
        if (isEncrypted(value)) // plaintext or null — leave alone
          bag[alias] = yield* wait(decryptValueInPlace(value, { ...source, attribute: key }))
        // The value an insert left as the unchanged one is ciphertext as well.
        // Left so, the attribute counted as changed and the next update of any
        // other attribute wrote it again.
        if (original && isEncrypted(stored))
          original[alias] = stored === value ? bag[alias] : yield* wait(decryptValueInPlace(stored, { ...source, attribute: key }))
      }
    }
  })
}

/**
 * Install read wrappers that decrypt encrypted columns after each query
 * resolves. Runs in addition to the cast/proxy wrappers — those layers
 * see the already-decrypted plaintext, which means a `string` cast over
 * an encrypted column doesn't need any special handling.
 */
function wrapReadsWithEncryption(baseModel: Record<string, unknown>, encryptedKeys: ReadonlyArray<string>, source: { model: string, table: string }) {
  if (encryptedKeys.length === 0) return

  // Takes the query's answer as it comes, a value or a promise of one, and
  // hands back the same kind: a read stays in place when the query and the
  // key both were.
  const decryptResult = (answer: unknown): unknown => settle(function* () {
    const r = yield* wait(answer)
    if (Array.isArray(r)) {
      for (const item of r) yield* wait(decryptAttrsInPlace(item, encryptedKeys, source))
      return r
    }
    // paginate-shaped results: { data: [...], meta }
    if (r && typeof r === 'object' && Array.isArray((r as { data?: unknown }).data)) {
      for (const item of (r as { data: unknown[] }).data) yield* wait(decryptAttrsInPlace(item, encryptedKeys, source))
      return r
    }
    if (r) yield* wait(decryptAttrsInPlace(r, encryptedKeys, source))
    return r
  })

  type VariadicMethod = (this: unknown, ...args: unknown[]) => unknown

  const directReads = ['find', 'first', 'last', 'all', 'firstOrFail', 'findOrFail', 'findMany']

  for (const method of directReads) {
    const original = baseModel[method]
    if (typeof original !== 'function') continue

    baseModel[method] = function (...args: unknown[]) {
      return decryptResult((original as VariadicMethod).apply(this, args))
    }
  }

  // Writes return rows too; the freshly-inserted row's encrypted columns
  // come back from the DB as ciphertext, so we have to decrypt those for
  // the caller's `const u = await User.create(...); u.ssn` access.
  const writeReturningInstance = ['create', 'createMany', 'firstOrCreate', 'updateOrCreate', 'make']

  for (const method of writeReturningInstance) {
    const original = baseModel[method]
    if (typeof original !== 'function') continue

    baseModel[method] = function (...args: unknown[]) {
      const self = this
      return settle(function* () {
        const result = (yield* wait((original as VariadicMethod).apply(self, args)))
        return (yield* wait(decryptResult(result)))
      })
    }
  }

  // Static `Model.update(id, data)` re-reads after writing — decrypt that.
  for (const method of ['update', 'forceUpdate']) {
    const original = baseModel[method]
    if (typeof original !== 'function') continue

    baseModel[method] = function (id: number | string, data: Record<string, unknown>) {
      const self = this
      return settle(function* () {
        const result = (yield* wait((original as (this: unknown, id: number | string, data: Record<string, unknown>) => unknown).call(self, id, data)))
        return (yield* wait(decryptResult(result)))
      })
    }
  }

  // Query-builder reads. The direct helpers above only cover `Model.first()`
  // and friends; `Model.where(...).first()` resolves on the builder the entry
  // point returns, which nothing was decrypting. A lookup by anything other
  // than the primary key — `where('team_id', t).where('provider', p).first()`,
  // the natural way to fetch a stored credential — therefore handed back raw
  // `enc:` ciphertext, and callers passed it straight to the provider as if it
  // were the secret.
  //
  // Wrap the entry points that return a builder and decorate that builder's
  // terminal methods, so every path out of a query decrypts exactly once.
  const terminals = ['first', 'firstOrFail', 'get', 'all', 'find', 'findOrFail', 'last', 'paginate', 'simplePaginate', 'cursorPaginate']
  const decorateBuilder = (builder: unknown): unknown => {
    if (!builder || typeof builder !== 'object') return builder

    const target = builder as Record<string, unknown>
    if (target.__stacksEncryptedReads) return builder

    for (const method of terminals) {
      const original = target[method]
      if (typeof original !== 'function') continue

      target[method] = function (...args: unknown[]) {
        return decryptResult((original as VariadicMethod).apply(this, args))
      }
    }

    // Chainable methods hand back a builder (often `this`, sometimes a new
    // one); decorate whatever comes back so a longer chain stays covered.
    for (const method of ['where', 'whereIn', 'whereNull', 'whereNotNull', 'orWhere', 'orderBy', 'orderByDesc', 'limit', 'offset', 'with']) {
      const original = target[method]
      if (typeof original !== 'function') continue

      target[method] = function (...args: unknown[]) {
        return decorateBuilder((original as VariadicMethod).apply(this, args))
      }
    }

    Object.defineProperty(target, '__stacksEncryptedReads', { value: true, enumerable: false })
    return builder
  }

  for (const entry of ['where', 'whereIn', 'whereNull', 'whereNotNull', 'orderBy', 'orderByDesc', 'limit', 'query']) {
    const original = baseModel[entry]
    if (typeof original !== 'function') continue

    baseModel[entry] = function (...args: unknown[]) {
      return decorateBuilder((original as VariadicMethod).apply(this, args))
    }
  }
}

/**
 * Wrap the static write entry points so every write payload is filtered
 * through `applyMassAssignmentRules` AND through `applyDefinedSetters`
 * before it can hit the database. The wrapper runs *before* the cast
 * wrappers so a thrown exception fires on the raw user input (most useful
 * in error messages); casts only see payloads that already passed the
 * rule check.
 *
 * `create` is the bun-query-builder built-in. Pre-fix it bypassed the
 * setter pipeline entirely — `User.create({ password: 'plain' })`
 * persisted plaintext because the static create path doesn't go through
 * `ModelInstance.save()` (which is where setters fire for instance-mode
 * writes). Now setters run here too, awaiting any async `set:` hooks
 * (e.g. `bcrypt`) before the row hits the DB.
 *
 * `firstOrCreate` / `updateOrCreate` / `update` are added by
 * `addStaticHelpers` and apply the mass-assignment rule themselves;
 * `update` already calls `applyDefinedSetters` in that path, but the
 * `firstOrCreate`/`updateOrCreate` create branches also need it — wrap
 * them here so all create flows are setter-aware.
 */
function wrapWritesWithMassAssignment(baseModel: Record<string, unknown>, definition: BQBModelDefinition): void {
  const optLockCfg = resolveOptimisticLockingConfig(definition.traits as Record<string, unknown> | undefined)

  const prepareCreatePayload = (data: Record<string, unknown>) => settle(function* () {
    applyMassAssignmentRules(definition, data)
    let prepared: Record<string, unknown> = yield* wait(applyDefinedSetters(definition, data))
    prepared = withDeclaredDefaults(definition, prepared)
    prepared = applyStateDefaultsToPayload((definition as LooseModelDef).states, prepared)
    prepared = applyTenancyDefaultsToPayload(definition as unknown as OrmRelationModelDef, prepared)
    if (optLockCfg && (prepared[optLockCfg.column] === undefined || prepared[optLockCfg.column] === null)) {
      prepared = { ...prepared, [optLockCfg.column]: 1 }
    }
    return prepared
  })

  const origCreate = baseModel.create

  if (typeof origCreate === 'function') {
    baseModel.create = function (this: unknown, data: Record<string, unknown>, ...rest: unknown[]) {
      const self = this
      return withoutRetrievedObserver(() => settle(function* () {
        const finalData = (yield* wait(prepareCreatePayload(data))) as Record<string, unknown>
        try {
          return (yield* wait((origCreate as (this: unknown, data: Record<string, unknown>, ...rest: unknown[]) => unknown).call(self, finalData, ...rest)))
        }
        catch (err) {
          if (err instanceof ObserverCancelledError) return null

          throw err
        }
      }))
    }
  }

  // `createMany` batches the INSERT inside bun-query-builder, so it no longer
  // goes through the `create` above. The same rule and the same setters run
  // on every record here, before any of them is written.
  const origCreateMany = baseModel.createMany

  if (typeof origCreateMany === 'function') {
    baseModel.createMany = function (this: unknown, items: Record<string, unknown>[], ...rest: unknown[]) {
      const self = this
      return withoutRetrievedObserver(() => settle(function* () {
        const finalItems: Record<string, unknown>[] = []
        for (const data of items) {
          finalItems.push((yield* wait(prepareCreatePayload(data))) as Record<string, unknown>)
        }
        return (yield* wait((origCreateMany as (this: unknown, items: Record<string, unknown>[], ...rest: unknown[]) => unknown).call(self, finalItems, ...rest)))
      }))
    }
  }

  // Wrap `firstOrCreate` / `updateOrCreate` to push their *create branch*
  // payloads through `applyDefinedSetters` too. The rule check is applied
  // by addStaticHelpers; the setter pass is the missing piece.
  for (const method of ['firstOrCreate', 'updateOrCreate'] as const) {
    const orig = baseModel[method]
    if (typeof orig !== 'function') continue

    // The orig fn was already installed by addStaticHelpers, which
    // internally calls baseModel.create — that call now lands on the
    // setter-aware wrapper above. So orig already runs setters via the
    // outer create chain; no extra work needed here. Keeping the loop as
    // a marker for the audit trail in case someone replaces the chain.
    void orig
  }
}

/**
 * Enforce declared `validation.rule`s on every direct write.
 *
 * The rules were only ever run by the generated REST routes
 * (`routes.ts` → `validateWriteBody`). The direct model API — `create`,
 * `update`, `save`, `firstOrCreate`, `updateOrCreate` — went through
 * mass-assignment filtering and casts but never touched the declared rules, so
 * the same model got no width, type or enum enforcement when written from code
 * rather than over HTTP. The database was the first thing to notice, and on
 * Postgres an over-length varchar is a hard 22001 that surfaces as a 500 on
 * whichever endpoint performed the write (stacksjs/stacks#2233).
 *
 * Applied LAST in `defineModel`'s wrapper chain, which makes it the OUTERMOST
 * wrapper and therefore the first to run. That is deliberate: `validateWriteBody`
 * (and its `normalizeValidationValue`) is written against pre-cast input — an
 * ISO date string, not a `Date` — because the REST path validates the raw JSON
 * body. Validating after the cast wrapper would hand the rules values they were
 * never designed to see.
 *
 * `create` validates with the `creating` hook (absent fields are missing
 * values); `update` with `updating`, which skips fields the caller did not
 * send, so a partial update cannot trip a `required` rule on an untouched
 * sibling. `firstOrCreate` / `updateOrCreate` inherit it through the `create`
 * they call internally.
 */
function wrapWritesWithValidation(baseModel: Record<string, unknown>, definition: BQBModelDefinition): void {
  // A model with no rules still has datetime columns to normalize: the ones
  // its timestamp and soft-delete traits add (stacksjs/stacks#3014).
  const validates = hasWriteValidators(definition)
  if (!validates && dateTimeWriteKeys(definition).size === 0) return

  const modelName = String((definition)?.name ?? baseModel.name ?? 'Model')

  const check = (data: unknown, hook: 'creating' | 'updating'): void => {
    if (!validates || validationIsSuppressed()) return
    if (!data || typeof data !== 'object' || Array.isArray(data)) return

    const toCheck = hook === 'creating' && (definition as LooseModelDef).states
      ? applyStateDefaultsToPayload((definition as LooseModelDef).states, data as Record<string, unknown>)
      : data as Record<string, unknown>
    const result = validateWriteBody(toCheck, definition, hook)
    if (!result.valid)
      throw new ModelValidationError(modelName, result.errors)
  }

  const origCreate = baseModel.create

  if (typeof origCreate === 'function') {
    baseModel.create = function (this: unknown, data: Record<string, unknown>, ...rest: unknown[]) {
      const self = this
      return settle(function* () {
        check(data, 'creating')
        return (yield* wait((origCreate as (this: unknown, data: Record<string, unknown>, ...rest: unknown[]) => unknown).call(self, normalizeTimestampWrites(data, definition), ...rest)))
      })
    }
  }

  // Every record is checked before any is written, so one invalid record
  // rejects the batch rather than leaving half of it in the table.
  const origCreateMany = baseModel.createMany

  if (typeof origCreateMany === 'function') {
    baseModel.createMany = function (this: unknown, items: Record<string, unknown>[], ...rest: unknown[]) {
      const self = this
      return settle(function* () {
        if (Array.isArray(items)) {
          for (const data of items)
            check(data, 'creating')
        }
        const normalized = Array.isArray(items) ? items.map(data => normalizeTimestampWrites(data, definition)) : items
        return (yield* wait((origCreateMany as (this: unknown, items: Record<string, unknown>[], ...rest: unknown[]) => unknown).call(self, normalized, ...rest)))
      })
    }
  }

  // `update(id, data)` — the id is the first argument here, unlike `create`.
  const origUpdate = baseModel.update

  if (typeof origUpdate === 'function') {
    baseModel.update = function (this: unknown, id: unknown, data: Record<string, unknown>, ...rest: unknown[]) {
      const self = this
      return settle(function* () {
        check(data, 'updating')
        return (yield* wait((origUpdate as (this: unknown, id: unknown, data: Record<string, unknown>, ...rest: unknown[]) => unknown).call(self, id, normalizeTimestampWrites(data, definition), ...rest)))
      })
    }
  }
}

function wrapQueryMethodsWithCasts(baseModel: Record<string, unknown>, casts: Record<string, CastDefinition>) {
  // Read-side casts are handled inside `wrapModelInstance` so the proxy
  // (and its `toJSON`/`update`/etc. methods) survives. Wrapping reads here
  // again would `{ ...row }` the proxy and discard everything but the bare
  // attribute bag, breaking `instance.toJSON()` / `instance.update()`.
  const writeMethods = ['create', 'firstOrCreate', 'updateOrCreate']

  const originalCreateMany = baseModel.createMany

  if (typeof originalCreateMany === 'function') {
    baseModel.createMany = function (items: unknown[], ...rest: unknown[]) {
      const self = this
      return settle(function* () {
        const cast = Array.isArray(items)
          ? items.map(item => item && typeof item === 'object' && !Array.isArray(item) ? castAttributes(item as Record<string, unknown>, casts, 'set') : item)
          : items
        return (yield* wait((originalCreateMany as (this: unknown, items: unknown[], ...rest: unknown[]) => unknown).call(self, cast, ...rest)))
      })
    }
  }

  for (const method of writeMethods) {
    const original = baseModel[method]

    if (typeof original === 'function') {
      baseModel[method] = function (...args: unknown[]) {
        const self = this
        return settle(function* () {
          log.debug(`[orm] ${method.charAt(0).toUpperCase() + method.slice(1)} ${String(baseModel.name || 'unknown')}`, args[0])
          // Cast the input data before writing (booleans → 0/1, dates → ISO, …)
          if (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
            args[0] = castAttributes(args[0] as Record<string, unknown>, casts, 'set')
          }
          if ((method === 'updateOrCreate' || method === 'firstOrCreate') && args[1] && typeof args[1] === 'object' && !Array.isArray(args[1])) {
            args[1] = castAttributes(args[1] as Record<string, unknown>, casts, 'set')
          }
          return (yield* wait((original as (this: unknown, ...inner: unknown[]) => unknown).apply(self, args)))
        })
      }
    }
  }

  // Static `Model.update(id, data)` is added by addStaticHelpers (it doesn't
  // exist on bun-query-builder's base model). Wrap separately so set-side
  // casts apply to its data argument.
  const origUpdate = baseModel.update

  if (typeof origUpdate === 'function') {
    baseModel.update = function (id: number | string, data: Record<string, unknown>) {
      const self = this
      return settle(function* () {
        const cast = data && typeof data === 'object' && !Array.isArray(data)
          ? castAttributes(data, casts, 'set')
          : data
        return (yield* wait((origUpdate as (this: unknown, id: number | string, data: Record<string, unknown>) => unknown).call(self, id, cast)))
      })
    }
  }
}

type BQBModelAttribute = BQBModelDefinition['attributes'][string]

export type StacksModelAttribute = Omit<BQBModelAttribute, 'factory'> & {
  /** Encrypt text, hide it by default, and include it in regulated data controls. */
  sensitive?: boolean
  encrypted?: boolean
  /**
   * Fake value for seeding. Receives the attributes this record's factories
   * have already produced (those declared above it, by attribute name), so a
   * value can depend on another: `(faker, { discountType }) => ...`.
   */
  factory?: (faker: Faker, attributes: Readonly<Record<string, unknown>>) => unknown
  /**
   * Personal data (stacksjs/stacks#365): exported by an access request,
   * anonymized by erasure and retention. See `GdprTraitOptions` for the
   * model-level half.
   */
  personal?: PersonalAttribute
}

export type ApiRouteName = 'index' | 'show' | 'store' | 'update' | 'destroy'

export interface StacksModelDefinition extends Omit<BQBModelDefinition, 'attributes' | 'indexes' | 'traits' | 'dashboard' | 'morphTo' | 'morphToMany' | 'morphedByMany' | 'scopes'> {
  readonly name: string
  readonly table: string
  readonly primaryKey?: string
  readonly audit?: ModelReadAuditOptions
  /** Explicit row-level ownership declaration (`false` for unscoped catalogs/system tables). */
  readonly ownership?: false | ModelOwnership
  /** Generated PostgreSQL prerequisites; SQLite keeps the portable model schema. */
  databaseExtensions?: readonly 'vector'[]
  autoIncrement?: boolean
  /**
   * Parent relations whose `updated_at` timestamp should be touched whenever
   * this child model is created, updated, deleted, or touched.
   */
  touches?: readonly string[]
  /**
   * Polymorphic belongs-to declarations (e.g. `['commentable']` or
   * `{ commentable: { typeColumn: 'commentable_type', idColumn: 'commentable_id' } }`).
   */
  morphTo?: readonly string[] | Readonly<Record<string, boolean | readonly string[] | {
    readonly typeColumn?: string
    readonly idColumn?: string
    readonly morphMap?: Record<string, string>
  }>>
  /** Polymorphic many-to-many declarations (e.g. `['Tag']` or `{ tags: { model: 'Tag', name: 'taggable' } }`). */
  morphToMany?: readonly (string | object)[] | Readonly<Record<string, string | object>>
  /** Inverse polymorphic many-to-many declarations (e.g. `['Post']` or `{ posts: { model: 'Post', name: 'taggable' } }`). */
  morphedByMany?: readonly (string | object)[] | Readonly<Record<string, string | object>>
  /** Has-one-of-many declarations (e.g. `{ latestOrder: { model: 'Order', aggregate: 'max', column: 'id' } }`). */
  hasOneOfMany?: Readonly<Record<string, string | {
    readonly model: string
    readonly aggregate?: 'max' | 'min'
    readonly column?: string
    readonly foreignKey?: string
    readonly localKey?: string
    readonly where?: WithConstraint
  }>>
  /** Shorthand for `hasOneOfMany` with `aggregate: 'max'`. */
  latestOfMany?: Readonly<Record<string, string | {
    readonly model: string
    readonly column?: string
    readonly foreignKey?: string
    readonly localKey?: string
    readonly where?: WithConstraint
  }>>
  /** Shorthand for `hasOneOfMany` with `aggregate: 'min'`. */
  oldestOfMany?: Readonly<Record<string, string | {
    readonly model: string
    readonly column?: string
    readonly foreignKey?: string
    readonly localKey?: string
    readonly where?: WithConstraint
  }>>
  /** Local query scopes (callable via `Model.scope('name', ...args)` or `Model.name(...args)`). */
  scopes?: Readonly<Record<string, OrmScopeCallback>>
  /** Callback invoked for each record before deletion during `prunable()`. */
  pruning?(model: OrmInstanceLike): void | Promise<void>
  /**
   * Generic dashboard exposure and sidebar presentation for this model.
   *
   * `dashboard` is omitted from the bun-query-builder definition above and
   * restated here because that one carries only `enabled` and `highlight`,
   * while model discovery has always read `icon`, `label`, `section` and
   * `roles` as well. A model that set an icon got it at runtime and a type
   * error at the same time.
   */
  dashboard?: DashboardModelOptions
  /**
   * Per-model declarative behaviors. Common entries:
   *   - `observe: true | ['create','update','delete']` — emit
   *     framework events (`<model>:created` etc.) on lifecycle hooks
   *   - `useAudit`, `useSoftDeletes`, `useTimestamps`, etc.
   *   - `broadcastOn(model): string | string[]` — channels to push
   *     model lifecycle events to via `@stacksjs/realtime`. Requires
   *     `broadcastWith` to be set too; only fires when `observe` is
   *     enabled (stacksjs/stacks#1874 F-10).
   *   - `broadcastWith(model): Record<string, unknown>` — payload
   *     shape the realtime subscribers receive. Lets you broadcast
   *     a curated public projection instead of the full row.
   *
   * @example
   * ```ts
   * traits: {
   *   observe: true,
   *   broadcastOn: post => [`user.${post.user_id}`, 'feed'],
   *   broadcastWith: post => ({ id: post.id, title: post.title, author: post.author?.name }),
   * }
   * ```
   */
  /**
   * The local traits below override the query builder's definitions.
   * `useApi.middleware` is widened past bun-query-builder's
   * `readonly string[]` to also accept `{ read, write }`.
   *
   * Stacks defaults BOTH sides of the auto-CRUD surface to `auth`
   * (stacksjs/stacks#2224), which leaves a flat list unable to express the
   * commonest real shape — public catalog reads with authenticated writes —
   * since `middleware: []` opens reads and writes together. The split form
   * says it exactly. Other traits retain the query builder's typing unless
   * Stacks adds to their options.
   */
  traits?: Omit<NonNullable<BQBModelDefinition['traits']>, 'useApi' | 'useSearch' | 'useAudit' | 'useSeeder'> & {
    readonly useAudit?: boolean | AuditOptions
    readonly useSearch?: boolean | SearchableTraitConfig
    readonly useSeeder?: boolean | {
      readonly count: number
      readonly fixtures?: readonly Record<string, unknown>[]
    }
    readonly useApi?: boolean | {
      readonly uri?: string
      readonly prefix?: string
      readonly routes?: readonly ApiRouteName[]
      readonly middleware?: ApiMiddleware
      /** Sensitive attributes authenticated callers may request with `?fields=`. */
      readonly sensitiveFields?: readonly string[]
    }
    /**
     * The traits Stacks adds on top of bun-query-builder's set.
     *
     * Named rather than swept up by an index signature. This used to end
     * `& Record<string, unknown>`, added to clear a TypeScript 7 error over
     * `commentable` - bun-query-builder declares the plural `commentables` -
     * and the cost was that EVERY key typechecked. `traits: { useTimestamp:
     * true }`, one letter short of `useTimestamps`, compiled clean and the
     * model simply had no `created_at`, which is the kind of thing you find
     * from a column that is missing rather than from an error that says so.
     */
    useMessaging?: boolean
    commentable?: boolean | object
    /**
     * Whose data the rows are, what erasure does to them, and how long they
     * are kept (stacksjs/stacks#365). Read by `exportSubjectData`,
     * `eraseSubject`, `pruneRetainedData` and `buddy gdpr:register`.
     */
    gdpr?: GdprTraitOptions
    broadcastOn?(model: OrmInstanceLike): string | string[]
    broadcastWith?(model: OrmInstanceLike): Record<string, unknown>
    /** Optimistic concurrency locking (`traits: { optimisticLocking: true | { column?: 'version' } }`). */
    optimisticLocking?: boolean | OptimisticLockingOptions
    /** Automatic multi-tenancy scoping & auto-fill (`traits: { belongsToTenant: true | { column?: 'tenant_id', required?: boolean } }`). */
    belongsToTenant?: boolean | BelongsToTenantOptions
  }
  readonly indexes?: readonly { readonly name: string, readonly columns: readonly string[], readonly unique?: boolean, readonly where?: string }[]
  readonly casts?: Readonly<Record<string, CastDefinition>>
  /** Declarative state machines keyed by attribute/field name. */
  readonly states?: ModelStatesConfig
  readonly attributes: Readonly<Record<string, StacksModelAttribute>>
}

type ModelDefinition = StacksModelDefinition

type ValidationRuleOf<TAttribute> = TAttribute extends { validation: { rule: infer TRule } } ? TRule : never
type ValidationInferenceRule<TRule> = TRule extends Validator<string>
  ? TRule
  : TRule extends Validator<number>
    ? 'number'
    : TRule
type BQBFaker = Parameters<NonNullable<BQBModelAttribute['factory']>>[0]
type FactoryReturnOf<TAttribute> = TAttribute extends { factory: (...args: never[]) => infer TResult } ? TResult : never
type IsNullOnlyFactory<TAttribute> = [FactoryReturnOf<TAttribute>] extends [never]
  ? false
  : [Exclude<FactoryReturnOf<TAttribute>, null | undefined>] extends [never]
      ? true
      : false
type DefaultTypeToken<TAttribute> = TAttribute extends { default: infer TDefault }
  ? TDefault extends string ? 'string'
    : TDefault extends number ? 'number'
      : TDefault extends boolean ? 'boolean'
        : TDefault extends Date ? 'date'
          : TDefault extends Record<string, unknown> ? 'json'
            : never
  : never
type NormalizeAttributeType<TType> =
  TType extends 'text' | 'email' | 'varchar' | 'char' | 'uuid' | 'url' | 'slug' | 'time'
    ? 'string'
    : TType extends 'integer' | 'int' | 'bigint' | 'float' | 'double' | 'decimal' | 'real'
      ? 'number'
      : TType extends 'bool'
        ? 'boolean'
        : TType extends 'jsonb'
          ? 'json'
          : TType
type InferenceHint<TAttribute> = TAttribute extends { type: infer TType }
  ? { type: NormalizeAttributeType<TType> }
  : TAttribute extends { validation: { rule: { readonly name: 'enum' } } }
    ? { type: ValidationRuleOf<TAttribute> }
    : TAttribute extends { factory: (...args: never[]) => unknown }
      ? IsNullOnlyFactory<TAttribute> extends true
        ? [ValidationRuleOf<TAttribute>] extends [never]
            ? [DefaultTypeToken<TAttribute>] extends [never]
                ? object
                : { type: DefaultTypeToken<TAttribute> }
            : { type: ValidationInferenceRule<ValidationRuleOf<TAttribute>> }
        : object
      : [ValidationRuleOf<TAttribute>] extends [never]
          ? [DefaultTypeToken<TAttribute>] extends [never]
              ? object
              : { type: DefaultTypeToken<TAttribute> }
          : { type: ValidationInferenceRule<ValidationRuleOf<TAttribute>> }
/**
 * `required: false` is what makes the emitted column nullable, so it has to
 * imply `nullable: true` for the inferred value type as well.
 *
 * Without this the two halves of a definition disagree. Value types come from
 * the seed factory's return type, and a factory exists to produce a *useful*
 * sample row, so optional columns are routinely written as
 * `factory: () => new Date().toISOString()`. That inferred a bare `string`,
 * which made `update({ nextPollAt: null })` a type error against a column the
 * migration had already created as nullable. An explicit `nullable` on the
 * attribute still wins, since it is the more specific declaration.
 */
type IsOptionalAttribute<TAttribute> = TAttribute extends { required: false } ? true : false
/** Covers attributes with no factory (or a null-only factory), where the validation rule drives the type. */
type NullabilityOf<TAttribute> = TAttribute extends { nullable: unknown }
  ? object
  : IsOptionalAttribute<TAttribute> extends true
    ? { nullable: true }
    : IsNullOnlyFactory<TAttribute> extends true
      ? { nullable: true }
      : object
/**
 * Covers attributes that do have a factory, whose return type takes precedence
 * over `nullable` when the value type is inferred.
 */
type FactoryValueOf<TAttribute> = IsOptionalAttribute<TAttribute> extends true
  ? FactoryReturnOf<TAttribute> | null
  : FactoryReturnOf<TAttribute>
type QueryAttribute<TAttribute> = Omit<TAttribute, 'factory' | 'type'>
  & InferenceHint<TAttribute>
  & NullabilityOf<TAttribute>
  & ([FactoryReturnOf<TAttribute>] extends [never]
    ? object
    : IsNullOnlyFactory<TAttribute> extends true
      ? object
      : { factory: (faker: BQBFaker) => FactoryValueOf<TAttribute> })
type QueryTraits<TDef extends ModelDefinition> = TDef extends { traits: infer TTraits }
  ? { traits: TTraits & NonNullable<BQBModelDefinition['traits']> }
  : { traits?: BQBModelDefinition['traits'] }
type NormalizeMorphMany<T> = [T] extends [readonly string[]]
  ? T
  : [T] extends [Readonly<Record<string, unknown>>]
      ? readonly (keyof T & string)[]
      : readonly string[] | undefined
type QueryMorphMany<TDef extends ModelDefinition> = (TDef extends { morphToMany: infer M } ? { morphToMany: NormalizeMorphMany<M> } : { morphToMany?: undefined })
  & (TDef extends { morphedByMany: infer M } ? { morphedByMany: NormalizeMorphMany<M> } : { morphedByMany?: undefined })
type QueryDefinition<TDef extends ModelDefinition> = Omit<TDef, 'attributes' | 'morphToMany' | 'morphedByMany' | 'scopes'>
  & QueryMorphMany<TDef>
  & {
    attributes: { [TKey in keyof TDef['attributes']]: QueryAttribute<TDef['attributes'][TKey]> }
  }
  & QueryTraits<TDef>
  & (ModelWritesWait<TDef> extends true ? AsynchronousWrites : unknown)

/** Whether a trait is switched on in a definition's type: declared, and not `false`. */
type TraitIsOn<TDef, TTrait extends string> = TDef extends { traits: infer TTraits }
  ? TTrait extends keyof TTraits
    ? [TTraits[TTrait]] extends [false | null | undefined] ? false : true
    : false
  : false

/** Whether a function type may answer with a promise. */
// eslint-disable-next-line pickier/no-unused-vars
type MayBePromise<TFunction> = TFunction extends (...args: never[]) => infer TReturn
  ? [Extract<TReturn, PromiseLike<unknown>>] extends [never] ? false : true
  : false

/** Whether any member of a bag of functions (`set`, `hooks`) may answer with a promise. */
type HasAsyncMember<TBag> = TBag extends object
  ? true extends { [TKey in keyof TBag]-?: MayBePromise<NonNullable<TBag[TKey]>> }[keyof TBag] ? true : false
  : false

/**
 * `modelWritesWait`, for the type checker: the same declarations, read from
 * the definition's type. True when the model declares a soft-delete, audit or
 * activity trait, an `async` `set:` hook, or an `async` hook of its own. A
 * write on such a model is a promise; on any other it is the value.
 */
export type ModelWritesWait<TDef> = true extends (
  | TraitIsOn<TDef, 'useSoftDeletes'>
  | TraitIsOn<TDef, 'softDeletable'>
  | TraitIsOn<TDef, 'useAudit'>
  | TraitIsOn<TDef, 'useActivityLog'>
  | (TDef extends { set: infer TSetters } ? HasAsyncMember<TSetters> : false)
  | (TDef extends { hooks: infer THooks } ? HasAsyncMember<THooks> : false)
) ? true : false

/** What a write on a model returns: a promise where its writes wait, the value where they do not. */
export type ModelWrite<TDef, TResult> = TDef extends ConditionallyAudited
  ? TResult | Promise<TResult>
  : ModelWritesWait<TDef> extends true ? Promise<TResult> : TResult

/**
 * Tells the query builder's types that this model's writes are promises. The
 * builder types a write as a promise exactly when a lifecycle hook may return
 * one, which is what this declares for a model whose writes wait.
 */
interface AsynchronousWrites {
  hooks: { beforeCreate: (data: Record<string, unknown>) => Promise<void> }
}
type ConditionallyAudited = { traits: { useAudit: { enabled: () => boolean } } }
type ConfigurableWriteMethod = 'create' | 'createMany' | 'firstOrCreate' | 'updateOrCreate' | 'update' | 'delete' | 'destroy' | 'remove'
type WithConfigurableWrites<T> = {
  [TKey in keyof T]: TKey extends ConfigurableWriteMethod
    ? T[TKey] extends (...args: infer TArgs) => PromiseLike<infer TResult>
      // eslint-disable-next-line pickier/no-unused-vars
      ? (...args: TArgs) => TResult | Promise<TResult>
      : T[TKey]
    : T[TKey]
}
type QueryWhereOperator = '=' | '!=' | '<' | '>' | '<=' | '>=' | 'like' | 'not like' | 'ilike' | 'not ilike' | 'in' | 'not in'
type QueryColumnName<QDef extends BQBModelDefinition> = NonNullable<Parameters<OrmModelStatic<QDef>['latest']>[0]>
type QueryColumnValue<QDef extends BQBModelDefinition, K> = K extends keyof ModelAttributes<QDef> ? ModelAttributes<QDef>[K] : unknown
type NumericQueryColumnName<QDef extends BQBModelDefinition> =
  Extract<
    { [K in QueryColumnName<QDef>]: NonNullable<QueryColumnValue<QDef, K>> extends number ? K : never }[QueryColumnName<QDef>],
    string
  > extends infer N extends string
    ? [N] extends [never] ? QueryColumnName<QDef> : N
    : QueryColumnName<QDef>
type PivotNames<TDef> = TDef extends { name: string, table: string, attributes: object, belongsToMany: infer Relations }
  ? Relations extends readonly unknown[]
    ? InferRelationNames<Pick<TDef, 'name' | 'table' | 'attributes' | 'belongsToMany'>> & string
    : keyof Relations & string
  : never
type LiteralStringKeys<T> = {
  [K in Extract<keyof T, string>]: string extends K ? never : K
}[Extract<keyof T, string>]
type ModelRecordReservedKey =
  | 'save' | 'update' | 'delete' | 'forceDelete' | 'restore' | 'trashed'
  | 'get' | 'getAttribute' | 'getAttributes' | 'set' | 'only' | 'except'
  | 'getRelation' | 'setRelation' | 'getLoadedRelations' | 'attributes' | 'id'
  | 'isDirty' | 'isClean' | 'getOriginal' | 'getChanges' | 'fill' | 'forceFill'
  | 'fresh' | 'refresh' | 'replicate' | 'toArray' | 'toJSON'
type ModelCastMap<TDef> = TDef extends { readonly casts: infer TCasts extends Readonly<Record<string, unknown>> }
  ? Exclude<LiteralStringKeys<TCasts>, ModelRecordReservedKey> extends never
    ? {}
    : { [K in Exclude<LiteralStringKeys<TCasts>, ModelRecordReservedKey>]: CastValueOf<TCasts[K]> }
  : {}
type ModelAccessorMap<TDef> = TDef extends { readonly get: infer TGet extends Readonly<Record<string, (...args: never[]) => unknown>> }
  ? Exclude<LiteralStringKeys<TGet>, ModelRecordReservedKey> extends never
    ? {}
    : { readonly [K in Exclude<LiteralStringKeys<TGet>, ModelRecordReservedKey>]: ReturnType<TGet[K]> }
  : {}
type ApplyModelCasts<TDef, TRecord> =
  [Extract<keyof ModelCastMap<TDef>, keyof TRecord>] extends [never]
    ? TRecord
    : Omit<TRecord, Extract<keyof ModelCastMap<TDef>, keyof TRecord>> & {
        [K in Extract<keyof ModelCastMap<TDef>, keyof TRecord>]:
          null extends TRecord[K] ? ModelCastMap<TDef>[K] | null : ModelCastMap<TDef>[K]
      }
type ApplyModelAccessors<TDef, TRecord> =
  [keyof ModelAccessorMap<TDef>] extends [never]
    ? TRecord
    : Omit<TRecord, keyof ModelAccessorMap<TDef>> & ModelAccessorMap<TDef>
type ApplyModelPivot<TDef, TRecord> = [PivotNames<TDef>] extends [never]
  ? TRecord
  : Omit<TRecord, PivotNames<TDef>>
    & { [Key in PivotNames<TDef>]: () => PivotWrites }
    & { pivot: (relation: PivotNames<TDef>) => PivotWrites }
type HasModelStates<TDef> = TDef extends { readonly states: infer TStates extends ModelStatesConfig }
  ? [LiteralStringKeys<TStates>] extends [never] ? false : true
  : false
type ApplyModelStateMachines<TDef, TRecord> =
  TDef extends { readonly states: infer TStates extends ModelStatesConfig }
    ? [LiteralStringKeys<TStates>] extends [never]
        ? TRecord
        : TRecord & ModelStateMachineMethods<TRecord, TStates>
    : TRecord
type HasModelInstanceAugmentations<TDef> = [PivotNames<TDef>] extends [never]
  ? [keyof ModelCastMap<TDef>] extends [never]
      ? [keyof ModelAccessorMap<TDef>] extends [never]
          ? HasModelStates<TDef>
          : true
      : true
  : true
type PivotResult<TDef, TResult> = HasModelInstanceAugmentations<TDef> extends false
  ? TResult
  : TResult extends Promise<infer Value> ? Promise<PivotResult<TDef, Value>>
    : TResult extends ReadonlyArray<infer Value> ? PivotResult<TDef, Value>[]
      : TResult extends { getAttributes: () => object }
        ? ApplyModelStateMachines<TDef, ApplyModelPivot<TDef, ApplyModelAccessors<TDef, ApplyModelCasts<TDef, TResult>>>>
        : TResult
type ApplyNonNull<TRow, TNonNull extends PropertyKey> =
  [Extract<TNonNull, keyof TRow>] extends [never]
    ? TRow
    : TRow & { [K in Extract<TNonNull, keyof TRow>]: NonNullable<TRow[K]> }
type RecordWithExtra<TRow, TExtra, TNonNull extends PropertyKey = never> =
  [keyof TExtra] extends [never]
    ? ApplyNonNull<TRow, TNonNull>
    : ApplyNonNull<TRow, TNonNull> & TExtra
type PivotQueryRecord<
  TDef extends ModelDefinition,
  TSelected extends QueryColumnName<QueryDefinition<TDef>> = QueryColumnName<QueryDefinition<TDef>>,
  TExtra = {},
  TNonNull extends QueryColumnName<QueryDefinition<TDef>> = never,
> = RecordWithExtra<
  PivotResult<TDef, NonNullable<ReturnType<ModelQueryBuilder<QueryDefinition<TDef>, TSelected>['first']>>>,
  TExtra,
  TNonNull
>
type PivotBuilderOverriddenKey =
  | 'withTrashed' | 'onlyTrashed'
  | 'where' | 'orWhere'
  | 'whereIn' | 'orWhereIn' | 'whereNotIn' | 'orWhereNotIn'
  | 'whereNull' | 'orWhereNull' | 'whereNotNull' | 'orWhereNotNull'
  | 'whereLike' | 'orWhereLike' | 'whereILike' | 'orWhereILike' | 'whereNotILike' | 'orWhereNotILike' | 'whereNotLike' | 'orWhereNotLike'
  | 'whereRaw' | 'orWhereRaw' | 'whereGroup' | 'orWhereGroup'
  | 'whereBetween' | 'whereNotBetween' | 'when' | 'unless' | 'tap'
  | 'orderBy' | 'orderByDesc' | 'orderByAsc' | 'latest' | 'oldest'
  | 'limit' | 'take' | 'offset' | 'skip' | 'select' | 'with' | 'pluck'
  | 'get' | 'first' | 'firstOrFail' | 'find' | 'findOrFail' | 'last' | 'sole'
  | 'chunk' | 'paginate' | 'simplePaginate' | 'cursorPaginate'
  | 'scope' | 'withoutGlobalScope' | 'withoutGlobalScopes'
  | 'withCount' | 'withSum' | 'withAvg' | 'withMin' | 'withMax' | 'withExists'
  | 'has' | 'doesntHave' | 'whereHas' | 'whereDoesntHave' | 'orWhereHas' | 'orWhereDoesntHave'
  | 'whereAny' | 'whereAll' | 'whereNone'
  | 'chunkById' | 'eachById' | 'chunkMap' | 'lazy' | 'lazyById'
  | 'onWriteConnection' | 'useReadReplica' | 'lockForUpdate' | 'sharedLock' | 'withoutTenancy'
  | 'value' | 'soleValue' | 'findSole' | 'incrementEach' | 'decrementEach'
type QueryCallbackReturn<
  TDef extends ModelDefinition,
  TSelected extends QueryColumnName<QueryDefinition<TDef>>,
  TExtra,
  TNonNull extends QueryColumnName<QueryDefinition<TDef>>,
> = PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull> | { toSql: () => { sql: string, params: unknown[] } } | void
interface PivotQueryBuilderMethods<
  TDef extends ModelDefinition,
  TSelected extends QueryColumnName<QueryDefinition<TDef>> = QueryColumnName<QueryDefinition<TDef>>,
  TExtra = {},
  TNonNull extends QueryColumnName<QueryDefinition<TDef>> = never,
> {
  withTrashed(): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  onlyTrashed(): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  where<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  where<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  where<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhere<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  orWhere<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  orWhere<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereIn<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, values: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereIn<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, values: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereNotIn<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, values: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereNotIn<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, values: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereNull<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereNull<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereNotNull<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull | K>
  orWhereNotNull<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereLike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string, caseSensitive?: boolean): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereLike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string, caseSensitive?: boolean): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereILike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereILike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereNotILike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereNotILike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereNotLike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string, caseSensitive?: boolean): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereNotLike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string, caseSensitive?: boolean): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereRaw(fragment: string, bindings: readonly unknown[]): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereRaw(fragment: string, ...bindings: unknown[]): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereRaw(fragment: string, ...params: unknown[]): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereRaw(fragment: string, bindings: readonly unknown[]): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  orWhereRaw(fragment: string, ...bindings: unknown[]): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  orWhereRaw(fragment: string, ...params: unknown[]): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereGroup(callback: (builder: PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>) => unknown): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereGroup(callback: (builder: PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>) => unknown): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereBetween<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, range: [min: QueryColumnValue<QueryDefinition<TDef>, K>, max: QueryColumnValue<QueryDefinition<TDef>, K>]): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereNotBetween<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, range: [min: QueryColumnValue<QueryDefinition<TDef>, K>, max: QueryColumnValue<QueryDefinition<TDef>, K>]): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  when<TVal>(
    condition: TVal,
    callback: (builder: PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>, value: NonNullable<TVal>) => QueryCallbackReturn<TDef, TSelected, TExtra, TNonNull>,
    defaultCallback?: (builder: PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>, value: TVal) => QueryCallbackReturn<TDef, TSelected, TExtra, TNonNull>,
  ): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  unless<TVal>(
    condition: TVal,
    callback: (builder: PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>, value: TVal) => QueryCallbackReturn<TDef, TSelected, TExtra, TNonNull>,
    defaultCallback?: (builder: PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>, value: NonNullable<TVal>) => QueryCallbackReturn<TDef, TSelected, TExtra, TNonNull>,
  ): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  tap(callback: (builder: PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>) => void): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orderBy<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, direction?: 'asc' | 'desc'): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orderByDesc<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orderByAsc<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  latest(column?: QueryColumnName<QueryDefinition<TDef>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  oldest(column?: QueryColumnName<QueryDefinition<TDef>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  limit(count: number): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  take(count: number): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  offset(count: number): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  skip(count: number): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  select<K extends QueryColumnName<QueryDefinition<TDef>>>(...columns: K[]): PivotQueryBuilder<TDef, K, TExtra, TNonNull>
  with(...relations: ModelWithSpec<TDef>[]): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  pluck<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): (K extends TNonNull ? NonNullable<QueryColumnValue<QueryDefinition<TDef>, K>> : QueryColumnValue<QueryDefinition<TDef>, K>)[]
  // Stacks query extensions (scopes, aggregates, relation existence, locking, chunking, single-value)
  scope<K extends ModelScopeName<TDef>>(name: K, ...args: ScopeArgs<TDef, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  withoutGlobalScope(name: string): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  withoutGlobalScopes(names?: readonly string[]): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  withCount<const R extends ModelRelationWithArg<TDef>>(...relations: R[]): PivotQueryBuilder<TDef, TSelected, TExtra & AggregateFieldsFor<R, 'count', number>, TNonNull>
  withSum<const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C): PivotQueryBuilder<TDef, TSelected, TExtra & AggregateFieldsFor<R, 'sum', number | null, C>, TNonNull>
  withAvg<const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C): PivotQueryBuilder<TDef, TSelected, TExtra & AggregateFieldsFor<R, 'avg', number | null, C>, TNonNull>
  withMin<const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C): PivotQueryBuilder<TDef, TSelected, TExtra & AggregateFieldsFor<R, 'min', number | null, C>, TNonNull>
  withMax<const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C): PivotQueryBuilder<TDef, TSelected, TExtra & AggregateFieldsFor<R, 'max', number | null, C>, TNonNull>
  withExists<const R extends ModelRelationWithArg<TDef>>(...relations: R[]): PivotQueryBuilder<TDef, TSelected, TExtra & AggregateFieldsFor<R, 'exists', boolean>, TNonNull>
  has(relation: ModelRelationNameOrPath<TDef>, operator?: QueryWhereOperator | number, count?: number): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  doesntHave(relation: ModelRelationNameOrPath<TDef>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereHas(relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint | QueryWhereOperator | number, operator?: QueryWhereOperator | number, count?: number): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereDoesntHave(relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  orWhereHas(relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint | QueryWhereOperator | number, operator?: QueryWhereOperator | number, count?: number): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  orWhereDoesntHave(relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint): PivotQueryBuilder<TDef, TSelected, TExtra, never>
  whereAny<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereAny<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereAny<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereAll<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereAll<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereAll<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereNone<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereNone<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  whereNone<K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  onWriteConnection(): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  useReadReplica(): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  lockForUpdate(): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  sharedLock(): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  withoutTenancy(): PivotQueryBuilder<TDef, TSelected, TExtra, TNonNull>
  chunkById(size: number, callback: (items: PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>[]) => void | boolean | Promise<void | boolean>, column?: QueryColumnName<QueryDefinition<TDef>>): Promise<boolean>
  eachById(count: number, callback: (item: PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>, index: number) => void | boolean | Promise<void | boolean>, column?: QueryColumnName<QueryDefinition<TDef>>): Promise<boolean>
  chunkMap<TResult>(count: number, callback: (item: PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>, index: number) => TResult | Promise<TResult>, column?: QueryColumnName<QueryDefinition<TDef>>): Promise<TResult[]>
  lazy(chunkSize?: number): AsyncIterable<PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>>
  lazyById(chunkSize?: number, column?: QueryColumnName<QueryDefinition<TDef>>): AsyncIterable<PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>>
  value<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): K extends TNonNull ? NonNullable<QueryColumnValue<QueryDefinition<TDef>, K>> | null : QueryColumnValue<QueryDefinition<TDef>, K> | null
  soleValue<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): K extends TNonNull ? NonNullable<QueryColumnValue<QueryDefinition<TDef>, K>> : QueryColumnValue<QueryDefinition<TDef>, K> | null
  findSole(id: number | string): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>
  incrementEach(columns: Partial<Record<NumericQueryColumnName<QueryDefinition<TDef>>, number>>, extra?: Partial<ModelWriteData<TDef>>): Promise<number>
  decrementEach(columns: Partial<Record<NumericQueryColumnName<QueryDefinition<TDef>>, number>>, extra?: Partial<ModelWriteData<TDef>>): Promise<number>
  get(): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>[]
  first(): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull> | undefined
  firstOrFail(): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>
  find(id: number | string): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull> | undefined
  findOrFail(id: number | string): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>
  last(): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull> | undefined
  sole(): PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>
  chunk(size: number, callback: (items: PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>[]) => void | false | Promise<void | false>): void
  paginate(page?: number | PaginateOptions, perPage?: number): {
    data: PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>[]
    total: number
    page: number
    perPage: number
    lastPage: number
    hasMorePages: boolean
    isEmpty: boolean
    from: number | null
    to: number | null
    meta: { perPage: number, page: number, total: number, lastPage: number }
  }
  simplePaginate(perPage?: number | PaginateOptions, page?: number): {
    data: PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>[]
    page: number
    perPage: number
    hasMorePages: boolean
    isEmpty: boolean
    from: number | null
    to: number | null
    meta: { perPage: number, page: number, hasMore: boolean }
  }
  cursorPaginate(perPage?: number, cursor?: unknown, column?: QueryColumnName<QueryDefinition<TDef>> | readonly QueryColumnName<QueryDefinition<TDef>>[], direction?: 'asc' | 'desc'): {
    data: PivotQueryRecord<TDef, TSelected, TExtra, TNonNull>[]
    perPage: number
    hasMorePages: boolean
    isEmpty: boolean
    meta: { perPage: number, nextCursor: string | null, prevCursor: string | null }
  }
}
type StacksQueryBuilderBase<
  TDef extends ModelDefinition,
  TSelected extends QueryColumnName<QueryDefinition<TDef>> = QueryColumnName<QueryDefinition<TDef>>,
  TExtra = {},
  TNonNull extends QueryColumnName<QueryDefinition<TDef>> = never,
> = Omit<ModelQueryBuilder<QueryDefinition<TDef>, TSelected>, PivotBuilderOverriddenKey>
  & PivotQueryBuilderMethods<TDef, TSelected, TExtra, TNonNull>
type PivotQueryBuilder<
  TDef extends ModelDefinition,
  TSelected extends QueryColumnName<QueryDefinition<TDef>> = QueryColumnName<QueryDefinition<TDef>>,
  TExtra = {},
  TNonNull extends QueryColumnName<QueryDefinition<TDef>> = never,
> = StacksQueryBuilderBase<TDef, TSelected, TExtra, TNonNull>
  & DirectScopeMethods<TDef, StacksQueryBuilderBase<TDef, TSelected, TExtra, TNonNull>>
interface PivotStaticBuilderMethods<TDef extends ModelDefinition> {
  where<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef>
  where<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef>
  where<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef>
  orWhere<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef>
  orWhere<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef>
  orWhere<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): PivotQueryBuilder<TDef>
  query(): PivotQueryBuilder<TDef>
  whereIn<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, values: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef>
  whereNotIn<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, values: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): PivotQueryBuilder<TDef>
  whereNull<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef>
  whereNotNull<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef, QueryColumnName<QueryDefinition<TDef>>, {}, K>
  whereLike<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, pattern: string): PivotQueryBuilder<TDef>
  whereBetween<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, range: [min: QueryColumnValue<QueryDefinition<TDef>, K>, max: QueryColumnValue<QueryDefinition<TDef>, K>]): PivotQueryBuilder<TDef>
  whereNotBetween<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, range: [min: QueryColumnValue<QueryDefinition<TDef>, K>, max: QueryColumnValue<QueryDefinition<TDef>, K>]): PivotQueryBuilder<TDef>
  orderBy<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K, direction?: 'asc' | 'desc'): PivotQueryBuilder<TDef>
  orderByDesc<K extends QueryColumnName<QueryDefinition<TDef>>>(column: K): PivotQueryBuilder<TDef>
  select<K extends QueryColumnName<QueryDefinition<TDef>>>(...columns: K[]): PivotQueryBuilder<TDef, K>
  with(...relations: ModelWithSpec<TDef>[]): PivotQueryBuilder<TDef>
  limit(count: number): PivotQueryBuilder<TDef>
  take(count: number): PivotQueryBuilder<TDef>
  skip(count: number): PivotQueryBuilder<TDef>
  withTrashed(): PivotQueryBuilder<TDef>
  onlyTrashed(): PivotQueryBuilder<TDef>
  latest(column?: QueryColumnName<QueryDefinition<TDef>>): PivotQueryBuilder<TDef>
  oldest(column?: QueryColumnName<QueryDefinition<TDef>>): PivotQueryBuilder<TDef>
}
type PivotStaticDynamicWhere<TDef extends ModelDefinition> = {
  [K in AttributeKeys<QueryDefinition<TDef>> as `where${Capitalize<K>}`]: (value: QueryColumnValue<QueryDefinition<TDef>, K>) => PivotQueryBuilder<TDef>
}
type PivotStaticMethod = 'all' | 'create' | 'createMany' | 'find' | 'findOrFail' | 'findMany' | 'first' | 'firstOrFail' | 'firstOrCreate' | 'last' | 'make' | 'updateOrCreate'
type WithPivotAccess<TDef extends ModelDefinition, T> = Omit<
  {
    // eslint-disable-next-line pickier/no-unused-vars
    [Key in keyof T]: Key extends PivotStaticMethod ? T[Key] extends (...args: infer Args) => infer Value
      // eslint-disable-next-line pickier/no-unused-vars
      ? (...args: Args) => PivotResult<TDef, Value>
      : T[Key] : T[Key]
  },
  keyof PivotStaticBuilderMethods<TDef> | keyof PivotStaticDynamicWhere<TDef>
> & PivotStaticBuilderMethods<TDef> & PivotStaticDynamicWhere<TDef>
type QueryModel<TDef extends ModelDefinition> = TDef extends ConditionallyAudited
  ? WithConfigurableWrites<OrmModelStatic<QueryDefinition<TDef>>>
  : OrmModelStatic<QueryDefinition<TDef>>
type ModelWriteData<TDef extends ModelDefinition> = Parameters<QueryModel<TDef>['create']>[0]
type ModelForceWriteData<TDef extends ModelDefinition> = Parameters<ReturnType<QueryModel<TDef>['make']>['forceFill']>[0]
  & Partial<BelongsToForeignKeys<QueryDefinition<TDef>>>
import { createMessagingMethods } from './messaging'
import { createTaggableMethods } from './traits/taggable'
import { createCategorizableMethods } from './traits/categorizable'
import { createCommentableMethods } from './traits/commentable'
import { BILLABLE_INSTANCE_METHODS, createBillableMethods } from './traits/billable'
import { createLikeableMethods } from './traits/likeable'
import { createTwoFactorMethods } from './traits/two-factor'
import { createSoftDeleteMethods, resolveSoftDeleteOptions, cascadeSoftDelete } from './traits/soft-deletes'
import { applyAudit, auditHooks, resolveAuditOptions, type AuditHelpers, type AuditOptions } from './traits/audit'
import { activityLogHooks, applyActivityLog, resolveActivityLogOptions } from './traits/activity-log'
import { sensitiveAttributes, sensitiveColumn, withSensitiveAttributes } from './sensitive-attributes'
import { collectEncryptedAttributes, decryptValueInPlace, encryptValueInPlace, isEncrypted, registerEncryptedTable } from './utils/encrypted'

/**
 * Stacks-enhanced model definition.
 *
 * Wraps bun-query-builder's `createModel()` with:
 * - Event dispatching via `traits.observe`
 * - Trait methods (billable, taggable, categorizable, commentable, likeable, 2FA)
 * - Full backward compatibility with generators (migration, routes, dashboard)
 *
 * ### Relationships
 * Each entry in `belongsTo`, `hasMany`, `hasOne`, `belongsToMany`,
 * `hasOneThrough`, and `hasManyThrough` declares a typed relation
 * usable via `.with('relationName')`:
 *
 * ```ts
 * defineModel({
 *   belongsTo: ['Author'],     // ↪ post.author
 *   hasMany:   ['Comment'],    // ↪ post.comments (lowercase + pluralized)
 *   hasOne:    ['Cover'],      // ↪ post.cover
 * })
 * ```
 *
 * After eager loading the related row(s) are reachable as a property
 * on the instance — `(await Post.with('author').first()).author`.
 *
 * @example
 * ```ts
 * import { defineModel } from '@stacksjs/orm'
 * import { schema } from '@stacksjs/validation'
 *
 * export default defineModel({
 *   name: 'Post',
 *   table: 'posts',
 *   attributes: {
 *     title: { fillable: true, validation: { rule: schema.string() } },
 *     views: { fillable: true, validation: { rule: schema.number() } },
 *   },
 *   belongsTo: ['Author'],
 *   hasMany: ['Tag', 'Category', 'Comment'],
 *   traits: { useTimestamps: true, useUuid: true },
 * })
 *
 * // Result: Post.where('title', 'test') — 'title' narrowed to valid columns
 * // Result: Post.with('author') — 'author' narrowed to valid relations
 * ```
 */
// `update` and `delete` are omitted from the builder's surface because Stacks
// installs its own (see addStaticHelpers). bun-query-builder 0.2.70 declares a
// native static `update` returning a non-optional record; left in the
// intersection its signature came first, so `await Model.update(id, data)` was
// typed as never undefined while the method that actually runs returns
// undefined for a row that is gone.
type SearchProjectedRow<TSearch, TFallback extends object> =
  TSearch extends { readonly shapeMany: (...args: never[]) => infer TRes }
    ? Awaited<TRes> extends readonly (infer TDoc extends object)[] ? TDoc : TFallback
    : TSearch extends { readonly shape: (...args: never[]) => infer TRes }
      ? NonNullable<Awaited<TRes>> extends infer TDoc extends object ? TDoc : TFallback
      : TFallback

type SearchFieldOf<TDef> = TDef extends ModelDefinition ? QueryColumnName<QueryDefinition<TDef>> : string

/** Search statics exist precisely when the model enables the search trait. */
export type ModelSearchStatics<TDef> = TDef extends { traits: { useSearch: infer TSearch } }
  ? TSearch extends false | undefined ? {} : {
    search: (
      query: string,
      params?: SearchEngineSearchParams,
    ) => ModelSearchQueryBuilder<
      SearchProjectedRow<TSearch, ModelRow<{ readonly [MODEL_DEFINITION]: TDef }>>,
      SearchFieldOf<TDef>
    >
    makeAllSearchable: (chunkSize?: number, options?: { index?: string }) => Promise<number>
    removeAllFromSearch: () => Promise<void>
  }
  : {}

/** Static soft-delete policies exist only when a supported trait flag is enabled. */
export type ModelSoftDeleteStatics<TDef> = TDef extends
  { traits: { useSoftDeletes: true | object } } | { traits: { softDeletable: true | object } }
  ? Pick<ReturnType<typeof createSoftDeleteMethods>, 'softDelete' | 'restore' | 'forceDelete'>
  : {}

/** Static audit helpers exist when `traits.useAudit` is enabled. */
export type ModelAuditStatics<TDef> = TDef extends { traits: { useAudit: true | object } }
  ? AuditHelpers
  : {}

type ModelWithPivotAccess<TDef extends ModelDefinition> = WithPivotAccess<TDef, QueryModel<TDef>>

type PaginationRecord<TDef extends ModelDefinition> = PivotQueryRecord<TDef>

type StacksQueryBuilderFor<TDef extends ModelDefinition> = PivotQueryBuilder<TDef>

type ExtraRelationNames<TDef extends ModelDefinition> =
  | (TDef extends { readonly hasOneOfMany: infer R extends Readonly<Record<string, unknown>> } ? LiteralStringKeys<R> : never)
  | (TDef extends { readonly latestOfMany: infer R extends Readonly<Record<string, unknown>> } ? LiteralStringKeys<R> : never)
  | (TDef extends { readonly oldestOfMany: infer R extends Readonly<Record<string, unknown>> } ? LiteralStringKeys<R> : never)
  | (TDef extends { readonly morphTo: infer R }
      ? R extends readonly (infer S extends string)[]
        ? S
        : R extends Readonly<Record<string, unknown>>
          ? LiteralStringKeys<R>
          : never
      : never)

type ModelRelationName<TDef extends ModelDefinition> =
  | InferRelationNames<QueryDefinition<TDef>>
  | ExtraRelationNames<TDef>

type ModelRelationNameOrPath<TDef extends ModelDefinition> =
  [ModelRelationName<TDef>] extends [never]
    ? string
    : ModelRelationName<TDef> | `${ModelRelationName<TDef>}.${string}`

type ModelWithSpec<TDef extends ModelDefinition> =
  | ModelRelationNameOrPath<TDef>
  | ReadonlyArray<ModelRelationNameOrPath<TDef>>
  | Partial<Record<ModelRelationNameOrPath<TDef>, WithConstraint | undefined>>

type ModelRelationWithArg<TDef extends ModelDefinition> =
  | ModelRelationNameOrPath<TDef>
  | `${ModelRelationNameOrPath<TDef>} as ${string}`
  | ReadonlyArray<ModelRelationNameOrPath<TDef> | `${ModelRelationNameOrPath<TDef>} as ${string}`>
  | Partial<Record<ModelRelationNameOrPath<TDef> | `${ModelRelationNameOrPath<TDef>} as ${string}`, WithConstraint | undefined>>

type ModelScopeName<TDef extends ModelDefinition> =
  TDef extends { scopes: infer S extends Readonly<Record<string, unknown>> }
    ? keyof S & string
    : string

type ScopeArgs<TDef extends ModelDefinition, K extends string> =
  TDef extends { scopes: Readonly<Record<K, (query: never, ...args: infer TArgs) => unknown>> }
    ? TArgs
    : unknown[]

type DirectScopeMethods<TDef extends ModelDefinition, TBuilder = StacksQueryBuilderFor<TDef>> =
  TDef extends { scopes: infer S extends Readonly<Record<string, (...args: never[]) => unknown>> }
    ? {
        // eslint-disable-next-line pickier/no-unused-vars
        [K in Extract<keyof S, string>]: S[K] extends (query: never, ...args: infer TArgs) => unknown
          // eslint-disable-next-line pickier/no-unused-vars
          ? (...args: TArgs) => TBuilder
          : never
      }
    : {}

type SnakeCaseIdent<S extends string> = S extends `${infer F}${infer R}`
  ? F extends Lowercase<F>
    ? `${F}${SnakeCaseIdent<R>}`
    : `_${Lowercase<F>}${SnakeCaseIdent<R>}`
  : S

type AggregateAliasFor<Raw extends string, Kind extends AggregateKind, Col extends string = ''> =
  Raw extends `${string} as ${infer Alias}`
    ? Alias
    : Kind extends 'count'
      ? `${SnakeCaseIdent<Raw>}_count`
      : Kind extends 'exists'
        ? `${SnakeCaseIdent<Raw>}_exists`
        : `${SnakeCaseIdent<Raw>}_${Kind}_${SnakeCaseIdent<Col>}`

type AggregateEntryKeys<Arg> =
  Arg extends string
    ? Arg
    : Arg extends readonly (infer Item)[]
      ? Item extends string ? Item : never
      : Arg extends Record<string, unknown>
        ? Extract<keyof Arg, string>
        : never

type AggregateFieldsFor<Arg, Kind extends AggregateKind, TVal, Col extends string = ''> = {
  [K in AggregateEntryKeys<Arg> as AggregateAliasFor<K, Kind, Col>]: TVal
}

export type StacksModelStatic<TDef extends ModelDefinition> = Omit<ModelWithPivotAccess<TDef>, 'update' | 'delete' | 'paginate' | 'simplePaginate' | 'cursorPaginate' | keyof ModelSoftDeleteStatics<TDef>> & TDef & TraitMethods & ModelSearchStatics<TDef> & ModelSoftDeleteStatics<TDef> & ModelAuditStatics<TDef> & DirectScopeMethods<TDef> & {
  readonly [MODEL_DEFINITION]: TDef
  paginate: (perPage?: number, page?: number) => Paginator<PaginationRecord<TDef>>
  /** One page without the COUNT query; only knows whether another page follows. */
  simplePaginate: (perPage?: number, page?: number) => SimplePaginator<PaginationRecord<TDef>>
  /**
   * Keyset pagination. `next_cursor` and `prev_cursor` are opaque strings to hand back as `cursor`;
   * `null` means there is no such page. Pass several columns to break ties (`['created_at', 'id']`).
   */
  cursorPaginate: (perPage?: number, cursor?: string | number | unknown[] | null, column?: QueryColumnName<QueryDefinition<TDef>> | readonly QueryColumnName<QueryDefinition<TDef>>[], direction?: 'asc' | 'desc') => CursorPaginator<PaginationRecord<TDef>>
  update: (id: number | string, data: ModelWriteData<TDef>) => ModelWrite<TDef, PivotResult<TDef, ReturnType<QueryModel<TDef>['find']>>>
  forceUpdate: (id: number | string, data: ModelForceWriteData<TDef>) => ModelWrite<TDef, PivotResult<TDef, ReturnType<QueryModel<TDef>['find']>>>
  forceCreate: (data: ModelForceWriteData<TDef>) => PivotResult<TDef, ReturnType<QueryModel<TDef>['create']>>
  delete: (id: number | string) => ModelWrite<TDef, boolean>
  withoutEvents: <T>(fn: () => T | Promise<T>) => Promise<T>
  /** Run `fn` with declared `validation.rule`s suppressed (bulk imports, backfills). */
  withoutValidation: <T>(fn: () => T | Promise<T>) => Promise<T>
  /** Run `fn` with search-index synchronization suppressed. */
  withoutSyncingToSearch: <T>(fn: () => T | Promise<T>) => Promise<T>
  // Scopes
  scope: <K extends ModelScopeName<TDef>>(name: K, ...args: ScopeArgs<TDef, K>) => StacksQueryBuilderFor<TDef>
  addGlobalScope: (name: string, fn: GlobalScopeFn<StacksQueryBuilderFor<TDef>>) => void
  removeGlobalScope: (name: string) => void
  getGlobalScopes: () => Record<string, GlobalScopeFn>
  withoutGlobalScope: (name: string) => StacksQueryBuilderFor<TDef>
  withoutGlobalScopes: (names?: readonly string[]) => StacksQueryBuilderFor<TDef>
  // Relation aggregates & existence queries
  withCount: <const R extends ModelRelationWithArg<TDef>>(...relations: R[]) => PivotQueryBuilder<TDef, QueryColumnName<QueryDefinition<TDef>>, AggregateFieldsFor<R, 'count', number>>
  withSum: <const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C) => PivotQueryBuilder<TDef, QueryColumnName<QueryDefinition<TDef>>, AggregateFieldsFor<R, 'sum', number | null, C>>
  withAvg: <const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C) => PivotQueryBuilder<TDef, QueryColumnName<QueryDefinition<TDef>>, AggregateFieldsFor<R, 'avg', number | null, C>>
  withMin: <const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C) => PivotQueryBuilder<TDef, QueryColumnName<QueryDefinition<TDef>>, AggregateFieldsFor<R, 'min', number | null, C>>
  withMax: <const R extends ModelRelationWithArg<TDef>, const C extends string>(relation: R, column: C) => PivotQueryBuilder<TDef, QueryColumnName<QueryDefinition<TDef>>, AggregateFieldsFor<R, 'max', number | null, C>>
  withExists: <const R extends ModelRelationWithArg<TDef>>(...relations: R[]) => PivotQueryBuilder<TDef, QueryColumnName<QueryDefinition<TDef>>, AggregateFieldsFor<R, 'exists', boolean>>
  has: (relation: ModelRelationNameOrPath<TDef>, operator?: QueryWhereOperator | number, count?: number) => StacksQueryBuilderFor<TDef>
  doesntHave: (relation: ModelRelationNameOrPath<TDef>) => StacksQueryBuilderFor<TDef>
  whereHas: (relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint | QueryWhereOperator | number, operator?: QueryWhereOperator | number, count?: number) => StacksQueryBuilderFor<TDef>
  whereDoesntHave: (relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint) => StacksQueryBuilderFor<TDef>
  orWhereHas: (relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint | QueryWhereOperator | number, operator?: QueryWhereOperator | number, count?: number) => StacksQueryBuilderFor<TDef>
  orWhereDoesntHave: (relation: ModelRelationNameOrPath<TDef>, callback?: WithConstraint) => StacksQueryBuilderFor<TDef>
  // Multi-column predicates
  whereAny: {
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], value: QueryColumnValue<QueryDefinition<TDef>, K>): StacksQueryBuilderFor<TDef>
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): StacksQueryBuilderFor<TDef>
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): StacksQueryBuilderFor<TDef>
  }
  whereAll: {
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], value: QueryColumnValue<QueryDefinition<TDef>, K>): StacksQueryBuilderFor<TDef>
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): StacksQueryBuilderFor<TDef>
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): StacksQueryBuilderFor<TDef>
  }
  whereNone: {
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], value: QueryColumnValue<QueryDefinition<TDef>, K>): StacksQueryBuilderFor<TDef>
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: 'in' | 'not in', value: ReadonlyArray<QueryColumnValue<QueryDefinition<TDef>, K>>): StacksQueryBuilderFor<TDef>
    <K extends QueryColumnName<QueryDefinition<TDef>>>(columns: readonly K[], operator: Exclude<QueryWhereOperator, 'in' | 'not in'>, value: QueryColumnValue<QueryDefinition<TDef>, K>): StacksQueryBuilderFor<TDef>
  }
  // Chunking, lazy iteration & upsert
  chunkById: (size: number, callback: (items: PaginationRecord<TDef>[]) => void | boolean | Promise<void | boolean>, column?: QueryColumnName<QueryDefinition<TDef>>) => Promise<boolean>
  eachById: (count: number, callback: (item: PaginationRecord<TDef>, index: number) => void | boolean | Promise<void | boolean>, column?: QueryColumnName<QueryDefinition<TDef>>) => Promise<boolean>
  chunkMap: <TResult>(count: number, callback: (item: PaginationRecord<TDef>, index: number) => TResult | Promise<TResult>, column?: QueryColumnName<QueryDefinition<TDef>>) => Promise<TResult[]>
  lazy: (chunkSize?: number) => AsyncIterable<PaginationRecord<TDef>>
  lazyById: (chunkSize?: number, column?: QueryColumnName<QueryDefinition<TDef>>) => AsyncIterable<PaginationRecord<TDef>>
  insertOrIgnore: (rows: ModelWriteData<TDef> | ReadonlyArray<ModelWriteData<TDef>>) => Promise<number>
  upsert: (rows: ReadonlyArray<ModelWriteData<TDef> | ModelForceWriteData<TDef>>, uniqueBy: QueryColumnName<QueryDefinition<TDef>> | readonly QueryColumnName<QueryDefinition<TDef>>[], updateColumns?: readonly QueryColumnName<QueryDefinition<TDef>>[]) => Promise<number>
  // Read-replica / primary routing & locking
  onWriteConnection: () => StacksQueryBuilderFor<TDef>
  useReadReplica: () => StacksQueryBuilderFor<TDef>
  lockForUpdate: () => StacksQueryBuilderFor<TDef>
  sharedLock: () => StacksQueryBuilderFor<TDef>
  // Observers & multi-tenancy
  observe: (observerOrClass: ModelObserverInput<PaginationRecord<TDef>>) => () => void
  withoutTenancy: {
    (): StacksQueryBuilderFor<TDef>
    <T>(fn: () => T): T
  }
  // Conditional query & single-value / atomic-counter delegates
  when: <TVal>(
    condition: TVal,
    callback: (builder: StacksQueryBuilderFor<TDef>, value: NonNullable<TVal>) => QueryCallbackReturn<TDef, QueryColumnName<QueryDefinition<TDef>>, {}, never>,
    defaultCallback?: (builder: StacksQueryBuilderFor<TDef>, value: TVal) => QueryCallbackReturn<TDef, QueryColumnName<QueryDefinition<TDef>>, {}, never>,
  ) => StacksQueryBuilderFor<TDef>
  unless: <TVal>(
    condition: TVal,
    callback: (builder: StacksQueryBuilderFor<TDef>, value: TVal) => QueryCallbackReturn<TDef, QueryColumnName<QueryDefinition<TDef>>, {}, never>,
    defaultCallback?: (builder: StacksQueryBuilderFor<TDef>, value: NonNullable<TVal>) => QueryCallbackReturn<TDef, QueryColumnName<QueryDefinition<TDef>>, {}, never>,
  ) => StacksQueryBuilderFor<TDef>
  tap: (callback: (builder: StacksQueryBuilderFor<TDef>) => void) => StacksQueryBuilderFor<TDef>
  value: <K extends QueryColumnName<QueryDefinition<TDef>>>(column: K) => QueryColumnValue<QueryDefinition<TDef>, K> | null
  soleValue: <K extends QueryColumnName<QueryDefinition<TDef>>>(column: K) => QueryColumnValue<QueryDefinition<TDef>, K> | null
  findSole: (id: number | string) => PaginationRecord<TDef>
  incrementEach: (columns: Partial<Record<NumericQueryColumnName<QueryDefinition<TDef>>, number>>, extra?: Partial<ModelWriteData<TDef>>) => Promise<number>
  decrementEach: (columns: Partial<Record<NumericQueryColumnName<QueryDefinition<TDef>>, number>>, extra?: Partial<ModelWriteData<TDef>>) => Promise<number>
  // Strict mode toggles
  shouldBeStrict: (enabled?: boolean) => void
  preventLazyLoading: (enabled?: boolean) => void
  preventAccessingMissingAttributes: (enabled?: boolean) => void
  preventSilentlyDiscardingAttributes: (enabled?: boolean) => void
  handleLazyLoadingViolationUsing: typeof handleLazyLoadingViolationUsing
  handleMissingAttributeViolationUsing: typeof handleMissingAttributeViolationUsing
}

/**
 * Statics `defineModel` attaches to a model once its query surface exists.
 *
 * `withoutValidation` is the escape hatch for bulk imports carrying rows that
 * predate a rule; `withoutEvents` suppresses lifecycle events for a call.
 */
interface ModelStaticHelpers {
  withoutValidation: <T>(_fn: () => T | Promise<T>) => Promise<T>
  withoutEvents: <T>(_fn: () => T | Promise<T>) => Promise<T>
  withoutSyncingToSearch: <T>(_fn: () => T | Promise<T>) => Promise<T>
}

/**
 * Every trait Stacks reads, as values rather than types.
 *
 * Types are erased, and the type alone cannot catch this anyway: `defineModel`
 * is generic, so TypeScript infers the definition's own shape and then checks it
 * against the constraint - and assignability permits extra properties. So
 * `traits: { useTimestamp: true }`, one letter short of `useTimestamps`,
 * compiled clean, and the model simply had no `created_at`. You find that from
 * a column that is missing, not from anything that says so.
 *
 * Aliases are listed beside their canonical spelling because both are honoured.
 * The list is checked against the framework's own reads rather than against the
 * built-in models: `useAudit`, `prunable` and `sharding` are all implemented and
 * used by none of the 97, so a list validated only against those models warned
 * on three working traits.
 */
const KNOWN_TRAITS: ReadonlySet<string> = new Set([
  'useUuid',
  'useTimestamps',
  'timestampable',
  'useSoftDeletes',
  'softDeletable',
  'useApi',
  'useAuth',
  'authenticatable',
  'useSearch',
  'searchable',
  'useSeeder',
  'seedable',
  'useSocials',
  'billable',
  'observe',
  'useAudit',
  'useActivityLog',
  'prunable',
  'sharding',
  'likeable',
  'taggable',
  'categorizable',
  'useMessaging',
  'commentable',
  'commentables',
  'broadcastOn',
  'broadcastWith',
  'gdpr',
  'optimisticLocking',
  'belongsToTenant',
])

function omitSensitiveSearchDeclarations<T extends ModelDefinition>(model: T): T {
  const useSearch = model.traits?.useSearch
  const sensitive = new Set(sensitiveAttributes(model).map(name => snakeCase(name)))
  if (!sensitive.size || !useSearch || typeof useSearch !== 'object')
    return model

  const base = { ...useSearch }
  const safe = (column: string) => !sensitive.has(snakeCase(column.split('.').at(-1)!))

  // If every explicit field is excluded, the document still uses a field
  // allowlist (id only), rather than reverting to the implicit whole row.
  for (const key of ['displayable', 'searchable', 'filterable', 'sortable'] as const) {
    if (base[key]?.length) {
      const fields = base[key]!.filter(safe)
      base[key] = fields.length ? fields : undefined
    }
  }

  if (declaredSearchFields(useSearch).length && !declaredSearchFields(base).length)
    base.displayable = ['id']

  if (base.schema) {
    base.schema = {
      ...base.schema,
      fields: base.schema.fields.filter(field => safe(field.name)),
      defaultSortingField: base.schema.defaultSortingField && safe(base.schema.defaultSortingField) ? base.schema.defaultSortingField : undefined,
    }
  }

  return { ...model, traits: { ...model.traits, useSearch: base } }
}

export function defineModel<const TDef extends ModelDefinition>(declared: TDef): StacksModelStatic<TDef> {
  const definition = omitSensitiveSearchDeclarations(withSensitiveAttributes(declared))
  log.debug(`[orm] Defining model: ${definition.name} (table: ${definition.table})`)

  // A warning rather than a throw: a package may ship a model declaring a trait
  // this version of the framework does not know, and refusing to define the
  // model would take the whole application down over a feature it is not using.
  // Saying so once, by name, is what the silence cost.
  for (const trait of Object.keys(definition.traits ?? {})) {
    if (!KNOWN_TRAITS.has(trait))
      log.warn(`[orm] Model '${definition.name}' declares an unknown trait '${trait}'. It does nothing. Known traits: ${[...KNOWN_TRAITS].sort().join(', ')}.`)
  }

  // Build event hooks from observer configuration, class observers, search indexing, and parent touches
  const observeHooks = buildEventHooks(definition as unknown as BQBModelDefinition)
  const classObserverHooks = buildClassObserverHooks(definition as unknown as BQBModelDefinition)
  const searchHooks = buildSearchHooks(definition as unknown as BQBModelDefinition)
  const touchesHooks = buildTouchesHooks(definition as unknown as OrmRelationModelDef)

  // The audit and activity trails. The static writes are wrapped further down
  // (applyAudit / applyActivityLog); instance writes fire only the lifecycle
  // hooks, so they are recorded from these.
  const trailHidden = [
    ...hiddenAttributeNames(definition as unknown as BQBModelDefinition),
    ...collectEncryptedAttributes(definition).flatMap(k => [k, snakeCase(k)]),
  ]
  const useAuditDecl = (definition as { traits?: { useAudit?: unknown } }).traits?.useAudit
  const auditOpts = useAuditDecl ? resolveAuditOptions(useAuditDecl) : null
  const activityOptions = resolveActivityLogOptions((definition as { traits?: { useActivityLog?: unknown } }).traits?.useActivityLog)
  const trailPrimaryKey = definition.primaryKey || 'id'
  const auditTrailHooks = auditOpts ? auditHooks(definition.name, trailPrimaryKey, auditOpts, trailHidden) : undefined
  const activityTrailHooks = activityOptions ? activityLogHooks(definition.name, trailPrimaryKey, activityOptions, trailHidden) : undefined

  const userHooks = (definition as unknown as BQBModelDefinition).hooks
  const encryption = encryptionHooks(definition)
  const softDeleteHooks = buildSoftDeleteHooks(definition as unknown as BQBModelDefinition)
  // The lifecycle casts and encrypts what it writes itself, after these.
  const lifecycleHooks = mergeModelHooks(encryption.first, softDeleteHooks, userHooks, classObserverHooks, observeHooks, searchHooks, touchesHooks, auditTrailHooks as BQBModelDefinition['hooks'], activityTrailHooks as BQBModelDefinition['hooks'])
  const hooks = mergeModelHooks(lifecycleHooks, castHooks(definition as unknown as BQBModelDefinition), encryption.last)

  // Build trait methods based on model config. Computed early (before
  // `defWithHooks`/`createModel`) and stamped onto `definition` itself so
  // every `ModelInstance` built from it — including relation-traversed
  // instances of *this* model reached via a different model's `.with()`,
  // which construct with their own model's definition — can find its own
  // trait bag via `_definition.__traitMethods` in `wrapModelInstance`'s
  // proxy `get` trap. See TRAIT_INSTANCE_METHOD_BINDINGS.
  const traitMethods = buildTraitMethods(definition as unknown as BQBModelDefinition)
  ;(definition as unknown as Record<string, unknown>).__traitMethods = traitMethods
  // Decided once, from the declarations, before any hook is merged in: the
  // instance proxy and the query wrappers read it from here.
  // A trail writes its row after the model's own write, so with one an
  // instance write is a promise, as the static writes already are.
  const writesWait = auditOpts?.enabled ? () => modelWritesWait(definition) : modelWritesWait(definition)
  ;(definition as unknown as Record<string, unknown>).__writesWait = writesWait
  // On the definition, so an instance finds it however it was loaded.
  ;(definition as unknown as Record<string, unknown>).__lifecycle = createModelLifecycle(
    definition as unknown as BQBModelDefinition,
    lifecycleHooks,
    () => baseModel as unknown as StaticModelTarget,
    () => buildInstance(),
  )

  // A model that declares `useAuth` can hold personal access tokens, so it gets
  // the relation rather than restating it. That is the whole point of the
  // token table being keyed by `tokenable_type` / `tokenable_id`: before the
  // pair, tokens belonged to `user_id` and only `User` could have them, however
  // plainly another model declared itself authenticatable.
  //
  // An explicit declaration wins - a model may point `tokenable` somewhere else
  // - and the token model itself is skipped, since it is the far side of this
  // relation rather than an owner.
  const authenticatable = (definition as unknown as { traits?: { useAuth?: unknown, authenticatable?: unknown } }).traits

  if ((authenticatable?.useAuth || authenticatable?.authenticatable) && definition.name !== 'PersonalAccessToken') {
    const declared = (definition as unknown as { morphMany?: Record<string, string> }).morphMany

    if (!declared || !('tokenable' in declared)) {
      ;(definition as unknown as { morphMany?: Record<string, string> }).morphMany = {
        ...(declared ?? {}),
        tokenable: 'PersonalAccessToken',
      }
    }
  }

  // Wrap `set:` hooks once with a per-instance WeakSet guard so `createSaveMethod`
  // never has to mutate the shared `def.set` object across concurrent async saves.
  const rawSetters = (definition as { set?: Record<string, (attrs: Record<string, unknown>) => unknown> }).set
  let guardedSetters: Record<string, (attrs: Record<string, unknown>) => unknown> | undefined

  if (rawSetters && Object.keys(rawSetters).length > 0) {
    guardedSetters = {}

    for (const [k, fn] of Object.entries(rawSetters)) {
      if (typeof fn === 'function') {
        guardedSetters[k] = (attrs: Record<string, unknown>) => {
          if (attrs && settersAlreadyApplied.has(attrs)) return attrs[toColumnName(k)]

          return fn(attributesByDeclaredName(attrs))
        }
      }
    }
  }

  // Merge hooks & guarded setters into definition
  const defWithHooks = {
    ...definition,
    ...(hooks ? { hooks } : {}),
    ...(guardedSetters ? { set: guardedSetters } : {}),
  }

  // A model queries bun-query-builder directly, never through `db`, so nothing
  // else hands it the app's connection: without this, a program whose first
  // query is a model's ran it against the library's default database. Opens nothing.
  ensureQueryBuilderBootstrapped()

  // Create the base model from bun-query-builder (provides all typed query methods)
  // Note: createModel's return type is declared as void in .d.ts but actually returns an object at runtime
  const queryDefinition = defWithHooks as unknown as QueryDefinition<TDef>
  const baseModel = createModel(queryDefinition as unknown as BQBModelDefinition) as unknown as QueryModel<TDef> & Record<string, unknown>
  // Before `make` is wrapped below: the instance itself, as the builder's hooks receive it.
  const buildInstance = (baseModel.make as unknown as () => WrappedModelInstance).bind(baseModel)

  // Make ModelInstance attribute access ergonomic: `user.password`,
  // `car.slug`, `{ ...booking }` all do the right thing instead of
  // returning undefined / leaking private fields. Casts (when declared)
  // are applied at the same boundary so `chargesEnabled === true` instead
  // of `"0" === truthy`.
  wrapReadsWithProxy(baseModel, definition.casts, writesWait, definition as unknown as LooseModelDef)

  // Provide Laravel-style static CRUD sugar (update, delete, findOrFail,
  // exists, firstOrCreate, updateOrCreate). Must run before the cast
  // wrapper so it picks up the new `update`/`delete` and applies
  // input/output casting consistently across both APIs.
  addStaticHelpers(baseModel, defWithHooks as BQBModelDefinition)

  // SECURITY: enforce fillable / guarded on every write. Wraps `create`
  // so an unfiltered `req.json()` payload with a guarded field throws
  // `MassAssignmentException` instead of landing in the DB. Static
  // helpers (`update`, `firstOrCreate`, `updateOrCreate`) apply the rule
  // internally; this wrapper covers the bun-query-builder `create` path.
  // Runs before the cast wrapper so the exception fires against the raw
  // user input rather than a cast-coerced view.
  wrapWritesWithMassAssignment(baseModel, defWithHooks as BQBModelDefinition)

  // Write-side casts (e.g. JSON serialization on save) still need the
  // legacy wrapper; reads are handled inside the proxy above.
  if (definition.casts && Object.keys(definition.casts).length > 0) {
    wrapQueryMethodsWithCasts(baseModel, definition.casts)
  }

  // The decrypt wrappers run AFTER the cast wrappers, so the cast layer's
  // `get` is given plaintext. Encryption is not a wrapper: it is the last step
  // of each write (see encryptWritePayload), past the casts and the hooks.
  const encryptedKeys = collectEncryptedAttributes(definition)
  // A value encrypted at rest is not written to a log in plaintext either: the
  // logger redacts these fields wherever a line carries them (#3612). Hidden
  // attributes are not registered: a logged instance already leaves them out,
  // and their names (`file`, `trace`, `subject`) are not secret elsewhere.
  addScrubFields(...encryptedKeys)
  // Every table, encrypted columns or not: encryptRow() refuses a table it has
  // never heard of rather than taking it for one with none (#3359).
  const encrypted = encryptionSource(definition)
  registerEncryptedTable(encrypted.table, definition.name, encryptedKeys, sensitiveAttributes(definition))

  if (encryptedKeys.length > 0) {
    // The model and table name an attribute that fails to decrypt (#3615).
    wrapReadsWithEncryption(baseModel, encryptedKeys, encrypted)
  }

  // Soft-deletes runs *before* trait methods so that the static
  // `delete` it installs survives any later wrapping. We also gate
  // entirely on the trait flag — without it, models keep their
  // existing hard-delete semantics.
  const softDeleteTraits = (definition as { traits?: { useSoftDeletes?: unknown, softDeletable?: unknown } }).traits
  const softDeleteFlag = softDeleteTraits?.useSoftDeletes || softDeleteTraits?.softDeletable

  if (softDeleteFlag) {
    applySoftDeletes(baseModel, defWithHooks as BQBModelDefinition)
  }

  // Audit trait must run AFTER soft-delete wiring so it wraps the final
  // `delete` (which the soft-delete trait may have aliased to softDelete).
  // Wrapping earlier would leave the softDelete shim's writes unaudited.
  //
  // `useAudit: true` keeps the legacy best-effort behavior. To opt
  // into transactional auditing (audit failure rolls back the user
  // write — required for compliance scenarios), declare
  // `traits.useAudit: { transactional: true }` instead
  // (stacksjs/stacks#1876 X-2).
  if (auditOpts) {
    applyAudit(baseModel, definition.name, definition.primaryKey || 'id', { ...auditOpts, table: definition.table }, trailHidden)
  }

  // The activity feed, wrapped the same way and for the same reason: the
  // lifecycle hooks do not fire for the static `update` path. Instance
  // writes are logged by `activityTrailHooks` above.
  if (activityOptions) {
    applyActivityLog(
      baseModel,
      definition.name,
      definition.primaryKey || 'id',
      activityOptions,
      trailHidden,
    )
  }

  // Serialize SQLite model writes behind any open db.transaction() started in
  // another async context (stacksjs/stacks#3757). Installed before
  // wrapWritesWithValidation so invalid payloads still fail immediately without
  // waiting, and before *Quietly so quiet variants inherit serialization too.
  for (const method of ['create', 'createMany', 'firstOrCreate', 'updateOrCreate', 'createOrFirst', 'update', 'forceUpdate', 'forceCreate', 'delete', 'destroy', 'remove', 'forceDelete', 'softDelete', 'restore', 'upsert', 'insertOrIgnore', 'truncate'] as const) {
    const write = (baseModel as Record<string, unknown>)[method]
    if (typeof write !== 'function') continue

    ;(baseModel as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
      const self = this
      return serializeSqliteWrite(() => (write as (...inner: unknown[]) => unknown).apply(self, args))
    }
  }

  // Declared `validation.rule`s, enforced on direct writes (#2233). Applied
  // last of the write wrappers so it is the OUTERMOST one and runs first,
  // against the caller's pre-cast, pre-encryption input — which is what
  // `validateWriteBody` is written for, since the REST path validates a raw
  // JSON body.
  //
  // It has to come BEFORE the `*Quietly` loop below: that loop captures
  // whichever `create`/`update` exists when it runs, so applying validation
  // afterwards would leave `createQuietly` unvalidated. Quiet means "no
  // events", never "no rules".
  wrapWritesWithValidation(baseModel, defWithHooks as BQBModelDefinition)

  // `Model.withoutValidation(fn)` — the escape hatch for bulk imports and
  // backfills carrying rows that predate a rule. Bound to the model for the
  // same discoverability reason as `withoutEvents`.
  /*
   * The statics attached after the query surface is built.
   *
   * Each assignment used to be cast on its own, so a misspelt name or a
   * signature that drifted from what callers expect was written onto the model
   * and checked against nothing. Named once as what is being added, so the two
   * below are checked; the generated `*Quietly` names, whose spellings come
   * from a list at runtime, go through a record view further down.
   */
  const withHelpers = baseModel as typeof baseModel & ModelStaticHelpers

  withHelpers.withoutValidation = function <T>(fn: () => T | Promise<T>): Promise<T> {
    return withoutValidation(fn)
  }

  // Static-level event suppression helpers. `Model.withoutEvents(fn)`
  // runs `fn` with the lifecycle-event ALS scope marked suppressed —
  // equivalent to the module-level `withoutEvents` but bound to the
  // model so it's discoverable via autocomplete.
  //
  // `Model.createQuietly(...)` / `Model.updateQuietly(...)` are sugar:
  // `await User.createQuietly(data)` is exactly `await
  // User.withoutEvents(() => User.create(data))`. The quiet variants
  // exist to spare callers the closure noise on the common case (single
  // bulk write, no surrounding logic).
  withHelpers.withoutEvents = function <T>(fn: () => T | Promise<T>): Promise<T> {
    return withoutEvents(fn)
  }

  withHelpers.withoutSyncingToSearch = function <T>(fn: () => T | Promise<T>): Promise<T> {
    return withoutSyncingToSearch(fn)
  }

  const asDynamicQuery = () => (baseModel.query as unknown as () => DynamicQueryBuilder)()

  // Local scopes: `Model.scope('published', ...args)` + dynamic `Model.published(...args)`
  ;(baseModel as Record<string, unknown>).scope = function (name: string, ...args: unknown[]) {
    return asDynamicQuery().scope(name, ...args)
  }

  if (definition.scopes && typeof definition.scopes === 'object') {
    for (const [scopeName, scopeFn] of Object.entries(definition.scopes)) {
      if (typeof scopeFn !== 'function') continue
      if (scopeName in baseModel) continue

      ;(baseModel as Record<string, unknown>)[scopeName] = function (...args: unknown[]) {
        return asDynamicQuery().scope(scopeName, ...args)
      }
    }
  }

  // Global scopes: `Model.addGlobalScope(name, fn)` / `withoutGlobalScope(name)` / `withoutGlobalScopes(names?)` / `getGlobalScopes()`
  ;(baseModel as Record<string, unknown>).addGlobalScope = function (name: string, fn: GlobalScopeFn) {
    getOrCreateGlobalScopes(definition).set(name, fn)
  }
  ;(baseModel as Record<string, unknown>).removeGlobalScope = function (name: string) {
    modelGlobalScopes.get(definition)?.delete(name)
  }
  ;(baseModel as Record<string, unknown>).getGlobalScopes = function (): Record<string, GlobalScopeFn> {
    const scopes = modelGlobalScopes.get(definition)
    return scopes ? Object.fromEntries(scopes.entries()) : {}
  }
  ;(baseModel as Record<string, unknown>).withoutGlobalScope = function (name: string) {
    return asDynamicQuery().withoutGlobalScope(name)
  }
  ;(baseModel as Record<string, unknown>).withoutGlobalScopes = function (names?: string[]) {
    return asDynamicQuery().withoutGlobalScopes(names)
  }

  // Class/object model observer registration: `Model.observe(observerOrClass)`
  ;(baseModel as Record<string, unknown>).observe = function (observerOrClass: ModelObserverInput) {
    return observe(definition, observerOrClass)
  }

  // Multi-tenancy trait (`traits: { belongsToTenant: true | { column?, required? } }`)
  const tenancyConfig = resolveTenancyConfig((definition as { traits?: Record<string, unknown> }).traits)

  if (tenancyConfig) {
    getOrCreateGlobalScopes(definition).set('tenant', (qb) => {
      if (Tenancy.isSuspended()) return

      const tenantId = Tenancy.current()

      if (tenantId !== null) {
        qb.where(tenancyConfig.column, tenantId)
      }
      else if (tenancyConfig.required) {
        throw new MissingTenantError(definition.name, tenancyConfig.column)
      }
    })
  }

  ;(baseModel as Record<string, unknown>).withoutTenancy = function <T>(fn?: () => T) {
    if (typeof fn === 'function') return Tenancy.withoutTenancy(fn)
    return asDynamicQuery().withoutTenancy()
  }

  // Relation aggregates, existence queries, chunking/lazy iteration, locking, conditional, and value statics
  for (const queryDelegate of [
    'withCount', 'withSum', 'withAvg', 'withMin', 'withMax', 'withExists',
    'has', 'doesntHave', 'whereHas', 'whereDoesntHave', 'orWhereHas', 'orWhereDoesntHave',
    'whereAny', 'whereAll', 'whereNone',
    'chunkById', 'eachById', 'chunkMap', 'lazy', 'lazyById',
    'onWriteConnection', 'useReadReplica',
    'lockForUpdate', 'sharedLock',
    'when', 'unless', 'tap',
    'value', 'soleValue', 'findSole',
    'incrementEach', 'decrementEach',
  ] as const) {
    if (typeof (baseModel as Record<string, unknown>)[queryDelegate] === 'function') continue

    ;(baseModel as Record<string, unknown>)[queryDelegate] = function (...args: unknown[]) {
      const qb = asDynamicQuery()
      return (qb[queryDelegate] as (...inner: unknown[]) => unknown)(...args)
    }
  }

  // Strict mode toggles exposed on every Model static
  ;(baseModel as Record<string, unknown>).shouldBeStrict = shouldBeStrict
  ;(baseModel as Record<string, unknown>).preventLazyLoading = preventLazyLoading
  ;(baseModel as Record<string, unknown>).preventAccessingMissingAttributes = preventAccessingMissingAttributes
  ;(baseModel as Record<string, unknown>).preventSilentlyDiscardingAttributes = preventSilentlyDiscardingAttributes
  ;(baseModel as Record<string, unknown>).handleLazyLoadingViolationUsing = handleLazyLoadingViolationUsing
  ;(baseModel as Record<string, unknown>).handleMissingAttributeViolationUsing = handleMissingAttributeViolationUsing
  ;(baseModel as Record<string, unknown>).handleDiscardedAttributeViolationUsing = handleDiscardedAttributeViolationUsing

  for (const method of ['create', 'createMany', 'update', 'firstOrCreate', 'updateOrCreate', 'forceCreate', 'forceUpdate', 'delete', 'forceDelete', 'softDelete', 'restore'] as const) {
    const orig = (baseModel)[method]
    if (typeof orig !== 'function') continue

    const quietName = `${method}Quietly` as const
    if (typeof (baseModel)[quietName] === 'function') continue

    ;(baseModel as unknown as Record<string, unknown>)[quietName] = function (...args: unknown[]) {
      return withoutEvents(() => orig.apply(baseModel, args))
    }
  }

  // On a model whose writes wait, every static write answers with a promise
  // whatever wrapped it above (see modelWritesWait). On any other model the
  // wrappers hand a value on as a value. `truncate` and the query builder's
  // `update` run no hook and are left as the builder returns them.
  if (writesWait) {
    for (const method of ['create', 'createMany', 'firstOrCreate', 'updateOrCreate', 'update', 'forceUpdate', 'forceCreate', 'delete', 'destroy', 'remove', 'forceDelete'] as const) {
      const write = (baseModel as Record<string, unknown>)[method]
      if (typeof write !== 'function') continue

      ;(baseModel as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
        return writeResult(waitsForWrite(writesWait), () => (write as (...inner: unknown[]) => unknown).apply(this, args))
      }
    }
  }

  // Merge: base model + trait methods + raw definition properties (for generators)
  // Spreading `definition` ensures `.name`, `.table`, `.attributes`, `.traits` etc.
  // remain accessible for migration/route/dashboard generators
  const finalModel = Object.assign(baseModel, traitMethods, {
    // Raw definition access
    ...definition,
    getDefinition: () => definition,
    _isStacksModel: true as const,
  })

  // Register in bun-query-builder's model registry so cross-model lookups
  // (`belongsToMany` resolving `'Athlete'` → Athlete model) succeed at
  // runtime. Without this, every belongsToMany / through-style relation
  // throws `[orm] related model 'X' is not registered` on the first
  // call. We bypass `bun-query-builder.defineModel` (which would also
  // register) because stacks needs to install its own wrappers around
  // the result of `createModel`.
  registerModel(definition.name, finalModel)

  /*
   * The definition it was built from, kept for `extendModel`.
   *
   * A model file exports the *static*, not the object passed in here, so an
   * app that wants to add a column to a framework model has nothing to build
   * on: every field it needs is reachable on the static, but only by reading
   * a Proxy and hoping the shape holds. Stashing the original makes that an
   * agreement rather than a guess. A symbol so it cannot collide with a column.
   */
  Object.defineProperty(finalModel, MODEL_DEFINITION, {
    value: definition,
    enumerable: false,
    configurable: true,
  })

  return finalModel as unknown as StacksModelStatic<TDef>
}

function buildClassObserverHooks(definition: BQBModelDefinition): BQBModelDefinition['hooks'] {
  const optLockEnabled = resolveOptimisticLockingConfig(definition.traits as Record<string, unknown> | undefined) !== null
  const casts = (definition as { casts?: Record<string, CastDefinition> }).casts
  const wrapForObserver = (model: unknown) => (model && typeof model === 'object' ? wrapModelInstance(model, casts) : model)

  return {
    beforeCreate: (model: unknown) => settle(function* () {
      if (getObservers(definition).length === 0) return
      const wrapped = wrapForObserver(model)
      const savingOk = yield* wait(runObserverHook(definition, 'saving', wrapped, eventsAreSuppressed))
      if (!savingOk) throw new ObserverCancelledError(definition.name, 'saving')
      const creatingOk = yield* wait(runObserverHook(definition, 'creating', wrapped, eventsAreSuppressed))
      if (!creatingOk) throw new ObserverCancelledError(definition.name, 'creating')
    }),
    afterCreate: (model: unknown) => settle(function* () {
      if (getObservers(definition).length === 0) return
      const wrapped = wrapForObserver(model)
      yield* wait(runObserverHook(definition, 'created', wrapped, eventsAreSuppressed))
      yield* wait(runObserverHook(definition, 'saved', wrapped, eventsAreSuppressed))
    }),
    beforeUpdate: (model: unknown) => settle(function* () {
      // Optimistic-lock updates run observer hooks directly in executeOptimisticInstanceUpdate.
      if (optLockEnabled || getObservers(definition).length === 0) return
      const wrapped = wrapForObserver(model)
      const savingOk = yield* wait(runObserverHook(definition, 'saving', wrapped, eventsAreSuppressed))
      if (!savingOk) throw new ObserverCancelledError(definition.name, 'saving')
      const updatingOk = yield* wait(runObserverHook(definition, 'updating', wrapped, eventsAreSuppressed))
      if (!updatingOk) throw new ObserverCancelledError(definition.name, 'updating')
    }),
    afterUpdate: (model: unknown) => settle(function* () {
      if (optLockEnabled || getObservers(definition).length === 0) return
      const wrapped = wrapForObserver(model)
      yield* wait(runObserverHook(definition, 'updated', wrapped, eventsAreSuppressed))
      yield* wait(runObserverHook(definition, 'saved', wrapped, eventsAreSuppressed))
    }),
    beforeDelete: (model: unknown) => settle(function* () {
      if (getObservers(definition).length === 0) return
      const wrapped = wrapForObserver(model)
      const deletingOk = yield* wait(runObserverHook(definition, 'deleting', wrapped, eventsAreSuppressed))
      if (!deletingOk) throw new ObserverCancelledError(definition.name, 'deleting')
    }),
    afterDelete: (model: unknown) => settle(function* () {
      if (getObservers(definition).length === 0) return
      const wrapped = wrapForObserver(model)
      yield* wait(runObserverHook(definition, 'deleted', wrapped, eventsAreSuppressed))
    }),
  }
}

/** How a model's `<model>:<verb>` events are dispatched, by its write hooks and by `restore()`. */
function createModelEventDispatcher(definition: BQBModelDefinition) {
  const modelName = definition.name.toLowerCase()

  // Model events deliver a PLAIN attribute object, not the raw
  // bun-query-builder ModelInstance the hooks receive. The instance
  // exposes columns only through `.get()` / `.attributes` (plus an `id`
  // getter) — arbitrary column properties are undefined on it — while
  // every listener registered in app/Events.ts reads
  // `payload.monitor_id`-style snake_case keys straight off the payload.
  // Dispatching the raw instance meant every such listener resolved
  // undefined, found nothing, and silently no-oped: incident:created /
  // incident:updated notifications and checkresult:created webhooks were
  // dead code end-to-end (found wiring statusreportupdate:created in
  // stacksjs/status). `.attributes` is the full snake_case column map
  // (including the primary key after insert), which is exactly the shape
  // listeners expect. Broadcast callbacks (broadcastOn/broadcastWith)
  // keep receiving the instance — they are user-supplied functions with
  // their own contract, not property-reading listeners.
  const toEventPayload = (model: unknown): unknown => {
    const rec = model && typeof model === 'object' ? model as Record<string, unknown> : null
    const attributes = rec?.attributes
    if (!attributes || typeof attributes !== 'object') return model

    const pk = definition.primaryKey || 'id'
    const payload: Record<string, unknown> = { ...(attributes as Record<string, unknown>) }
    if (payload[pk] === undefined && rec![pk] !== undefined) payload[pk] = rec![pk]
    return payload
  }

  // Lazy import to avoid circular dependency. Suppression check is done
  // INSIDE the dispatcher (rather than at the hook caller) so even
  // explicit `dispatchEvent` calls from elsewhere honour the
  // `withoutEvents` ALS scope without each call site having to remember.
  //
  // Re-throw listener errors by default (stacksjs/stacks#1876 O-2).
  // Previously this swallowed every exception and only logged to
  // console.error, which meant a queue dispatch failing inside an
  // `updated` listener looked like a successful save with a missing
  // background job — silent data drift. Now: the model save fails
  // when a listener fails, matching Laravel's semantics. Listeners
  // that are genuinely best-effort (analytics, observability) should
  // catch their own errors. Opt out globally via
  // `STACKS_ORM_EVENT_ERRORS=swallow` for legacy code that hasn't
  // audited its listeners yet.
  const dispatchEvent = (event: string, data: unknown): void | Promise<void> => settle(function* () {
    if (eventsAreSuppressed()) return
    try {
      /*
       * Composed at runtime - `${modelName}:created` - so it cannot be a
       * literal member of the event union here, though every name it produces
       * IS one: `types/model-events.d.ts` derives the union from the same
       * models. Asserted once, at the single point of composition.
       *
       * `dispatch` calls each listener and returns. A listener that answers
       * in place has run by then; an asynchronous one runs on, as it always
       * has. `wait` is for a dispatcher that does return a promise, which a
       * test double may.
       */
      yield* wait(modelEvents.dispatch(event as Parameters<typeof modelEvents.dispatch>[0], data as never) as unknown)
    }
    catch (err) {
      console.error(`[ORM] Event '${event}' handler error:`, err)
      if (process.env.STACKS_ORM_EVENT_ERRORS !== 'swallow') throw err
    }
  })

  // Dispatches a before-event and returns false if the handler cancels
  // the operation. Same re-throw policy as `dispatchEvent` — a broken
  // `before*` listener used to silently allow the operation through
  // because the catch returned `true` (default-allow). Now: the save
  // fails on listener error unless STACKS_ORM_EVENT_ERRORS=swallow.
  /** Said once per event: an asynchronous before-listener turns that model's writes into promises. */
  const warnedAsyncBefore = new Set<string>()
  const dispatchBeforeEvent = (event: string, data: unknown): boolean | Promise<boolean> => settle(function* () {
    if (eventsAreSuppressed()) return true
    try {
      // Collect outcomes because dispatch logs and swallows failures. Explicit
      // cancellation still wins when the swallow opt-out is enabled. The event
      // name is composed from the model at runtime.
      const answer = modelEvents.dispatchAndCollectInPlace(event as Parameters<typeof modelEvents.dispatchAndCollectInPlace>[0], data as never)

      if (answer && typeof (answer as { then?: unknown }).then === 'function' && !warnedAsyncBefore.has(event)) {
        // A listener that can cancel the write has to be heard before the
        // write. An asynchronous one is still waited for, so cancelling keeps
        // working, but the write it belongs to is then a promise.
        warnedAsyncBefore.add(event)
        log.warn(`[orm] '${event}' has an asynchronous listener, so this write waits for it and returns a promise. A listener that answers in place keeps the write in place.`)
      }

      const results = yield* wait(answer)
      if (results.some(result => result.ok && result.value === false)) return false

      const failure = results.find(result => !result.ok)
      if (failure && !failure.ok) throw failure.error
    }
    catch (err) {
      console.error(`[ORM] Before-event '${event}' handler error:`, err)
      if (process.env.STACKS_ORM_EVENT_ERRORS !== 'swallow') throw err
    }
    return true
  })

  return { modelName, toEventPayload, dispatchEvent, dispatchBeforeEvent }
}

function buildEventHooks(definition: BQBModelDefinition): BQBModelDefinition['hooks'] | undefined {
  const observe = definition.traits?.observe
  if (!observe) return undefined

  const { modelName, toEventPayload, dispatchEvent, dispatchBeforeEvent } = createModelEventDispatcher(definition)

  // Model-level broadcasting (stacksjs/stacks#1874 F-10).
  //
  // Opt-in via `traits.broadcastOn` (channels) + `traits.broadcastWith`
  // (payload shape). When both are declared, the post-write hooks
  // dispatch to `@stacksjs/realtime` with the same event name shape
  // (`<model>:<verb>`) as the events bus uses, so subscribers see
  // consistent naming across both channels.
  //
  // Errors are LOGGED-AND-SWALLOWED by default — broadcasting is a
  // notification side-channel, not the source of truth, and a flaky
  // websocket layer must not break model saves. Opt in to throw via
  // `STACKS_ORM_BROADCAST_ERRORS=throw` for tests that want to
  // surface mis-wired broadcasts loudly.
  const broadcastOnFn = (definition as { traits?: { broadcastOn?: (model: OrmInstanceLike) => string | string[] } }).traits?.broadcastOn
  const broadcastWithFn = (definition as { traits?: { broadcastWith?: (model: OrmInstanceLike) => Record<string, unknown> } }).traits?.broadcastWith
  const broadcastingEnabled = typeof broadcastOnFn === 'function' && typeof broadcastWithFn === 'function'

  const dispatchBroadcast = async (event: string, model: unknown): Promise<void> => {
    if (!broadcastingEnabled) return
    if (eventsAreSuppressed()) return

    try {
      const instance = (model && typeof model === 'object' ? model : {}) as OrmInstanceLike
      const channelsRaw = broadcastOnFn!(instance)
      const channels = Array.isArray(channelsRaw) ? channelsRaw : [channelsRaw]
      const payload = broadcastWithFn!(instance)
      const realtime = await loadOptionalPackage('@stacksjs/realtime').catch(() => null) as { broadcast?: (channel: string, event: string, data: unknown) => Promise<void> | void } | null
      const broadcast = realtime?.broadcast
      if (typeof broadcast !== 'function') return

      for (const channel of channels) {
        if (typeof channel !== 'string' || channel.length === 0) continue

        await broadcast(channel, event, payload)
      }
    }
    catch (err) {
      if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'MODULE_NOT_FOUND')
        return

      console.error(`[ORM] Broadcast '${event}' handler error:`, err)
      if (process.env.STACKS_ORM_BROADCAST_ERRORS === 'throw') throw err
    }
  }

  const events = observe === true
    ? ['create', 'update', 'delete']
    : Array.isArray(observe) ? observe : []

  const hooks: { -readonly [K in keyof NonNullable<BQBModelDefinition['hooks']>]: NonNullable<BQBModelDefinition['hooks']>[K] } = {}

  // Each hook is written with settle/wait, so it answers in place when its
  // listeners did, and the write it belongs to stays in place with it. The
  // broadcast is not part of the write: it runs after (see runAfterWrite).
  if (events.includes('create')) {
    hooks.beforeCreate = (model: unknown) => settle(function* () {
      log.debug(`[orm] Create ${modelName}`, model)
      // `saving` fires for every persist (insert OR update), `creating`
      // for inserts only — Eloquent semantics. Either listener can
      // cancel the operation by returning `false`.
      const savingOk = yield* wait(dispatchBeforeEvent(`${modelName}:saving`, model))
      if (!savingOk) throw new ModelEventCancelledError(modelName, 'saving')
      const creatingOk = yield* wait(dispatchBeforeEvent(`${modelName}:creating`, model))
      if (!creatingOk) throw new ModelEventCancelledError(modelName, 'creating')
    })
    hooks.afterCreate = (model: unknown) => settle(function* () {
      // Order: `created` first (specific), then `saved` (general) — same
      // as Eloquent so a `saved` listener can rely on `created` having
      // already fired for the insert path.
      const payload = toEventPayload(model)
      yield* wait(dispatchEvent(`${modelName}:created`, payload))
      yield* wait(dispatchEvent(`${modelName}:saved`, payload))
      // Broadcast AFTER the event dispatch so any event-listener-side
      // mutation of the model is reflected in the broadcast payload.
      if (broadcastingEnabled) runAfterWrite(`Broadcast '${modelName}:created'`, () => dispatchBroadcast(`${modelName}:created`, model))
    })
  }

  if (events.includes('update')) {
    hooks.beforeUpdate = (model: unknown) => settle(function* () {
      log.debug(`[orm] Update ${modelName}#${(model as { id?: unknown } | null | undefined)?.id ?? 'unknown'}`, model)
      const savingOk = yield* wait(dispatchBeforeEvent(`${modelName}:saving`, model))
      if (!savingOk) throw new ModelEventCancelledError(modelName, 'saving')
      const updatingOk = yield* wait(dispatchBeforeEvent(`${modelName}:updating`, model))
      if (!updatingOk) throw new ModelEventCancelledError(modelName, 'updating')
    })
    hooks.afterUpdate = (model: unknown) => settle(function* () {
      const payload = toEventPayload(model)
      yield* wait(dispatchEvent(`${modelName}:updated`, payload))
      yield* wait(dispatchEvent(`${modelName}:saved`, payload))
      if (broadcastingEnabled) runAfterWrite(`Broadcast '${modelName}:updated'`, () => dispatchBroadcast(`${modelName}:updated`, model))
    })
  }

  if (events.includes('delete')) {
    hooks.beforeDelete = (model: unknown) => settle(function* () {
      log.debug(`[orm] Delete ${modelName}#${(model as { id?: unknown } | null | undefined)?.id ?? 'unknown'}`)
      const shouldProceed = yield* wait(dispatchBeforeEvent(`${modelName}:deleting`, model))
      if (!shouldProceed) throw new ModelEventCancelledError(modelName, 'deleting')
    })
    hooks.afterDelete = (model: unknown) => settle(function* () {
      yield* wait(dispatchEvent(`${modelName}:deleted`, toEventPayload(model)))
      if (broadcastingEnabled) runAfterWrite(`Broadcast '${modelName}:deleted'`, () => dispatchBroadcast(`${modelName}:deleted`, model))
    })
  }

  return hooks
}

function mergeModelHooks(
  ...sets: Array<BQBModelDefinition['hooks'] | undefined>
): BQBModelDefinition['hooks'] | undefined {
  const merged: NonNullable<BQBModelDefinition['hooks']> = {}
  const names = new Set<string>()

  for (const set of sets) {
    if (!set) continue

    for (const name of Object.keys(set)) names.add(name)
  }

  for (const name of names) {
    const fns = sets
      .map(s => (s as Record<string, unknown> | undefined)?.[name])
      .filter((fn): fn is (...args: unknown[]) => unknown => typeof fn === 'function')
    if (!fns.length) continue

    // One after the other, in place while each answers in place.
    ;(merged as Record<string, (...args: unknown[]) => unknown>)[name] = (...args: unknown[]) => settle(function* () {
      for (const fn of fns) yield* wait(fn(...args))
    })
  }

  return Object.keys(merged).length ? merged : undefined
}

/**
 * Scout-style search index sync when `traits.useSearch` is set.
 * Indexes on create/update and removes on delete without requiring `observe: true`.
 */
/**
 * Per-model search-trait config (stacksjs/stacks#1891). Accepts
 * either `true` (legacy boolean — uses the model's
 * `toSearchableObject()` if defined) OR a declarative object that
 * spells out index name, document projection, and whether to
 * dispatch the sync via a queued job.
 */
interface SearchableTraitConfig {
  /** Index name. Defaults to the model's table name. */
  index?: string

  /*
   * The four field lists every model already passes.
   *
   * These were missing from the interface while `useSearch` was documented
   * around them and every model in the framework declares them — so reading
   * `searchConfig.searchable`, which is what supplies Typesense's `query_by`,
   * was a type error even though the value is always there. The runtime
   * contract and the type had simply drifted apart.
   *
   * Attribute names in the model's own casing; the trait maps them to columns.
   */

  /**
   * Fields returned on a hit. The indexed document is `id` plus the union of
   * all four lists (stacksjs/stacks#2955).
   */
  displayable?: readonly string[]
  /** Fields matched against the query. Becomes Typesense's `query_by`. */
  searchable?: readonly string[]
  /** Fields a result set may be ordered by. */
  sortable?: readonly string[]
  /** Fields a result set may be narrowed by. */
  filterable?: readonly string[]
  /**
   * The index's schema, declared: field types (`geopoint` included), which
   * fields are facets, which are stored but not indexed, and collection
   * options such as token separators. The index is created from it before the
   * first write instead of being inferred from the documents, and a filterable
   * field is a facet only if declared one here.
   */
  schema?: SearchCollectionSchema
  /**
   * Projection function — what gets indexed. Lets you index a
   * curated subset of fields (or denormalize relations) instead of
   * the declared fields. Falls back to the model's `toSearchableObject()`
   * if both are absent; if neither exists, the declared fields are
   * indexed, or the row minus `hidden` attributes when none are declared.
   */
  shape?(model: OrmInstanceLike): object | null | undefined | Promise<object | null | undefined>
  /**
   * Batch projection, for a document that needs the database.
   *
   * `shape` is called once per row, which is right for a projection that only
   * rearranges columns. It is the wrong shape for the case the comment above
   * promises - "or denormalize relations" - because doing that per row means a
   * query per row, and a rebuild of ten thousand repositories becomes twenty
   * thousand round trips.
   *
   * `shapeMany` receives the whole chunk and returns a document for each, in
   * order, so the owner handles are one query and the topics are one more
   * however large the batch is. It takes precedence over `shape` when both are
   * given, and it is what the indexing paths reach for first.
   *
   * Returning a shorter array than it was given is a programming error and is
   * refused loudly rather than silently indexing the wrong document under the
   * wrong id.
   */
  shapeMany?(models: OrmInstanceLike[]): object[] | Promise<object[]>
  /**
   * Attribute names the model declared `hidden`, resolved by the trait.
   *
   * Not something a caller sets: it is filled in from the model definition so
   * the default projection cannot write a password hash into a search index.
   */
  hidden?: Set<string>
  /** Column names removed from declarations and custom search projections. */
  sensitive?: ReadonlySet<string>
  /**
   * When `true`, the search-sync runs through a queued job
   * (`SyncSearchIndexJob`) instead of inline. Recommended for
   * production where the search backend is on a separate network
   * and a slow upsert shouldn't block the request.
   *
   * Default `false` so tests see the index update immediately and
   * dev environments don't need a worker running.
   */
  queueable?: boolean
  /**
   * Conditional indexing predicate (Laravel Scout's `shouldBeSearchable()`).
   * When this returns `false` on save/update, the model is removed from the
   * search index instead of indexed.
   */
  shouldBeSearchable?(model: OrmInstanceLike): boolean | Promise<boolean>
  /**
   * Keep soft-deleted models in the search index with `__soft_deleted: true`
   * instead of removing them, enabling `.withTrashed()` / `.onlyTrashed()`
   * on `Model.search(...)` and re-indexing automatically on restore.
   */
  softDelete?: boolean
}

function buildTouchesHooks(definition: OrmRelationModelDef): BQBModelDefinition['hooks'] | undefined {
  const touches = definition?.touches
  if (!Array.isArray(touches) || touches.length === 0) return undefined

  return {
    afterCreate: (model: unknown) => touchParents(definition, model as OrmInstanceLike),
    afterUpdate: (model: unknown) => touchParents(definition, model as OrmInstanceLike),
    afterDelete: (model: unknown) => touchParents(definition, model as OrmInstanceLike),
  }
}

function resolveSearchConfig(useSearch: unknown, definition?: BQBModelDefinition): SearchableTraitConfig | null {
  if (!useSearch)
    return null

  const base: SearchableTraitConfig = useSearch === true
    ? {}
    : (typeof useSearch === 'object' ? { ...(useSearch as SearchableTraitConfig) } : null) as SearchableTraitConfig

  if (!base)
    return null

  // Resolved once, here, so both the per-save hook and the bulk path strip the
  // same attributes rather than each deciding for itself.
  if (definition)
    base.hidden = hiddenAttributeNames(definition)

  const sensitive = new Set(sensitiveAttributes(definition).map(name => snakeCase(name)))
  if (sensitive.size)
    base.sensitive = sensitive
  return base
}

function buildSearchHooks(definition: BQBModelDefinition): BQBModelDefinition['hooks'] | undefined {
  const config = resolveSearchConfig(definition.traits?.useSearch, definition)
  if (!config) return undefined

  const searchConfig = config

  const indexName = searchConfig.index ?? definition.table ?? snakeCase(`${definition.name}s`)

  /**
   * Project a model into a searchable document. Resolution order
   * (stacksjs/stacks#1891):
   *   1. trait config's `shape(model)` — explicit per-model
   *      projection, most callers
   *   2. model's `toSearchableObject()` — legacy hook still
   *      supported for back-compat
   *   3. the declared fields (`searchDocumentFromRow`), never the raw row
   */
  async function projectDocument(model: unknown): Promise<Record<string, unknown> | null | undefined> {
    // A single save goes through the batch projector too, as a batch of one, so
    // a model that defines `shapeMany` indexes the same document on save as it
    // does on a rebuild. Two projections for one model is how the index quietly
    // disagrees with itself depending on which path last wrote a row.
    if (typeof searchConfig.shapeMany === 'function') {
      try {
        const [doc] = await projectDocumentsFromTrait([model as OrmInstanceLike], searchConfig)
        return doc
      }
      catch (err) {
        log.warn(`[orm/search] shapeMany() threw for ${definition.name}: ${(err as Error).message}`)
        return undefined
      }
    }

    if (typeof searchConfig.shape === 'function') {
      try { return await projectDocumentFromTrait(model, searchConfig) }
      catch (err) {
        log.warn(`[orm/search] shape() threw for ${definition.name}: ${(err as Error).message}`)
        return undefined
      }
    }

    // The instance hook, or the shared default projection. Never the raw row:
    // that is how hidden columns reached the index (stacksjs/stacks#2955).
    return projectDocumentFromTrait(model && typeof model === 'object' ? wrapModelInstance(model) : model, searchConfig)
  }

  /**
   * Dispatch through the queue when `queueable` is enabled; runs
   * inline otherwise. The queue path is fire-and-forget — failures
   * don't abort the model save (an unreachable Meilisearch shouldn't
   * roll the user write back). When inline runs throw, log a warn
   * for diagnostic visibility.
   */
  const syncDocument = async (model: unknown) => {
    if (eventsAreSuppressed() || searchSyncIsSuppressed()) return

    const wrapped = (model && typeof model === 'object' ? wrapModelInstance(model) : {}) as OrmInstanceLike

    if (typeof searchConfig.shouldBeSearchable === 'function') {
      const searchable = await searchConfig.shouldBeSearchable(wrapped)

      if (!searchable) {
        await removeDocument(model)
        return
      }
    }

    const doc = await projectDocument(model)

    if (!doc) {
      await removeDocument(model)
      return
    }

    if (config.queueable) {
      try {
        const { Jobs } = await loadOptionalPackage<QueueOptionalModule>('@stacksjs/queue')
        await Jobs.dispatch('SyncSearchIndexJob', { index: indexName, op: 'upsert', doc, ...(config.schema ? { schema: config.schema } : {}) })
      }
      catch (err) {
        log.warn(`[orm/search] queue dispatch failed for ${definition.name}; falling back to inline: ${(err as Error).message}`)
        await indexInline(indexName, doc, definition.name, config)
      }

      return
    }

    await indexInline(indexName, doc, definition.name, config)
  }

  const removeDocument = async (model: unknown) => {
    if (eventsAreSuppressed() || searchSyncIsSuppressed()) return

    const pk = definition.primaryKey || 'id'
    const rec = model && typeof model === 'object' ? model as OrmInstanceLike : null
    const rawId = rec?.[pk] ?? rec?._attributes?.[pk] ?? rec?.id ?? rec?._attributes?.id
    if (rawId == null) return

    const docId = normalizeSearchDocumentId(rawId)

    if (config.queueable) {
      try {
        const { Jobs } = await loadOptionalPackage<QueueOptionalModule>('@stacksjs/queue')
        await Jobs.dispatch('SyncSearchIndexJob', { index: indexName, op: 'delete', id: docId })
      }
      catch (err) {
        log.warn(`[orm/search] queue dispatch failed for ${definition.name}#${docId}; falling back to inline: ${(err as Error).message}`)
        await removeInline(indexName, docId, definition.name)
      }

      return
    }

    await removeInline(indexName, docId, definition.name)
  }

  const handleDelete = async (model: unknown) => {
    if (searchConfig.softDelete && wasMarkedDeleted(model)) {
      await syncDocument(model)
      return
    }

    await removeDocument(model)
  }

  // The index is brought up to date after the write, not as part of it: the
  // row is written whether or not the search engine answers, and the caller
  // has its row without waiting for a network call. `modelWorkSettled()`
  // waits for it where the result matters.
  return {
    afterCreate: (model: unknown) => runAfterWrite(`Search index update for ${definition.name}`, () => syncDocument(model)),
    afterUpdate: (model: unknown) => runAfterWrite(`Search index update for ${definition.name}`, () => syncDocument(model)),
    afterDelete: (model: unknown) => runAfterWrite(`Search index removal for ${definition.name}`, () => handleDelete(model)),
  }
}

/**
 * Search indexing fails per document, but its causes are per environment: no
 * search server running, no driver configured, a bad key. Seeding a few
 * hundred rows into a `useSearch` model therefore printed the same warning a
 * few hundred times and buried whatever else the command had to say.
 *
 * The first failure for a model is worth reporting; the rest are the same
 * fact repeated, so they are counted and summarised instead.
 */
const searchFailures = new Map<string, number>()

function warnSearchFailure(key: string, message: string): void {
  const seen = searchFailures.get(key) ?? 0
  searchFailures.set(key, seen + 1)

  if (seen === 0)
    log.warn(`[orm/search] ${message}`)
  else if (seen === 9)
    log.warn(`[orm/search] ${key} is still failing; further identical warnings suppressed for this process.`)
}

/** The most rows a reindex will load at once when the model has no query builder to page with. */
const MAX_UNPAGED_REINDEX_ROWS = 10_000

/**
 * Indexes whose declared schema has been handed to the engine in this
 * process, so each write does not ask again. A failed attempt is forgotten
 * and retried by the next write.
 */
const declaredSearchIndexes = new Map<string, Promise<void>>()

/**
 * Create a model's index from its declared `schema` before anything is
 * written to it. Without this the first write creates the index from the
 * document, inferring every type, and a declared `geopoint` never exists.
 */
export async function ensureSearchIndex(
  engine: Pick<SearchEngineDriver, 'createIndex'>,
  indexName: string,
  config: Pick<SearchableTraitConfig, 'schema'>,
): Promise<void> {
  const schema = config.schema
  if (!schema) return

  let pending = declaredSearchIndexes.get(indexName)

  if (!pending) {
    pending = Promise.resolve(engine.createIndex(indexName, { schema })).then(() => undefined)
    declaredSearchIndexes.set(indexName, pending)
    pending.catch(() => declaredSearchIndexes.delete(indexName))
  }

  await pending
}

/** Forget which declared indexes were created, e.g. after the driver was reset. */
export function resetDeclaredSearchIndexes(): void {
  declaredSearchIndexes.clear()
}

async function indexInline(indexName: string, doc: Record<string, unknown>, modelName: string, config?: SearchableTraitConfig): Promise<void> {
  try {
    const { useSearchEngine } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
    const engine = useSearchEngine()
    if (config) await ensureSearchIndex(engine, indexName, config)
    await engine.addDocument(indexName, doc)
  }
  catch (err) {
    warnSearchFailure(`index:${modelName}`, `Failed to index ${modelName}: ${(err as Error).message}`)
  }
}

/**
 * Preserve non-numeric string / UUID primary keys for search index operations
 * instead of coercing them via `Number(id)` into `NaN`.
 */
export function normalizeSearchDocumentId(id: unknown): string | number {
  if (typeof id === 'number') return id
  if (typeof id === 'bigint') return id.toString()

  const raw = String(id)

  if (/^\d+$/.test(raw)) {
    const asNum = Number(raw)
    if (Number.isSafeInteger(asNum))
      return asNum
  }

  return raw
}

async function removeInline(indexName: string, id: string | number, modelName: string): Promise<void> {
  try {
    const { useSearchEngine } = await loadOptionalPackage<SearchEngineOptionalModule>('@stacksjs/search-engine')
    await useSearchEngine().deleteDocument(indexName, id as number)
  }
  catch (err) {
    warnSearchFailure(`remove:${modelName}`, `Failed to remove ${modelName}#${id}: ${(err as Error).message}`)
  }
}

export interface TraitMethods {
  _messaging?: ReturnType<typeof createMessagingMethods>
  _taggable?: ReturnType<typeof createTaggableMethods>
  _categorizable?: ReturnType<typeof createCategorizableMethods>
  _commentable?: ReturnType<typeof createCommentableMethods>
  _billable?: ReturnType<typeof createBillableMethods>
  _likeable?: ReturnType<typeof createLikeableMethods>
  _twoFactor?: ReturnType<typeof createTwoFactorMethods>
  _softDeletes?: ReturnType<typeof createSoftDeleteMethods>
}

function buildTraitMethods(definition: BQBModelDefinition): TraitMethods {
  const methods: TraitMethods = {}
  const tableName = definition.table
  const traits = definition.traits

  if (!traits) return methods

  if ((traits as StacksModelDefinition['traits'])?.useMessaging)
    methods._messaging = createMessagingMethods(tableName)

  if (traits.taggable) {
    methods._taggable = createTaggableMethods(tableName)
  }

  if (traits.categorizable) {
    methods._categorizable = createCategorizableMethods(tableName)
  }

  if (traits.commentable) {
    methods._commentable = createCommentableMethods(tableName)
  }

  if (traits.billable) {
    methods._billable = createBillableMethods(tableName)
  }

  if (traits.likeable) {
    const likeableOpts = typeof traits.likeable === 'object' ? traits.likeable as { table?: string, foreignKey?: string } : undefined
    methods._likeable = createLikeableMethods(tableName, likeableOpts)
  }

  const useAuth = traits.useAuth || traits.authenticatable

  if (typeof useAuth === 'object' && useAuth && 'useTwoFactor' in useAuth && useAuth.useTwoFactor) {
    methods._twoFactor = createTwoFactorMethods()
  }

  return methods
}

/** The trait's options, or null on a model without soft deletes. */
function softDeleteOptionsOf(definition: BQBModelDefinition): ReturnType<typeof resolveSoftDeleteOptions> | null {
  const traits = (definition as { traits?: { useSoftDeletes?: unknown, softDeletable?: unknown } }).traits
  const flag = traits?.useSoftDeletes || traits?.softDeletable
  return flag ? resolveSoftDeleteOptions(flag) : null
}

/** What `deleted_at` held when a delete of the instance began. */
const deletedAtBefore = new WeakMap<object, unknown>()

function deletedAtOf(model: unknown): unknown {
  const rec = model && typeof model === 'object' ? model as OrmInstanceLike : null
  return (rec?._attributes ?? rec)?.deleted_at ?? null
}

/**
 * Whether the delete that just ran marked this row rather than removing it.
 * `deleted_at` alone cannot say: purging a row that was already in the trash
 * leaves the column set on the instance as well.
 */
function wasMarkedDeleted(model: unknown): boolean {
  const now = deletedAtOf(model)
  const rec = model && typeof model === 'object' ? model as OrmInstanceLike : null
  return now != null && rec != null && rec._exists !== false && now !== deletedAtBefore.get(rec)
}

/**
 * The part of a delete that belongs to the soft-delete trait, as lifecycle
 * hooks. bun-query-builder runs these for `row.delete()` and `query.delete()`
 * too, so a cascade no longer depends on which of them the caller used.
 */
function buildSoftDeleteHooks(definition: BQBModelDefinition): BQBModelDefinition['hooks'] | undefined {
  const options = softDeleteOptionsOf(definition)
  if (!options) return undefined

  const pk = definition.primaryKey || 'id'
  return {
    beforeDelete: (model: unknown) => {
      if (model && typeof model === 'object')
        deletedAtBefore.set(model, deletedAtOf(model))
    },
    ...(options.cascade?.length
      ? {
          afterDelete: (model: unknown) => {
            const rec = model && typeof model === 'object' ? model as OrmInstanceLike : null
            const id = rec?._attributes?.[pk] ?? rec?.[pk]
            if (id == null || !wasMarkedDeleted(model)) return

            return cascadeSoftDelete(definition as unknown as Parameters<typeof cascadeSoftDelete>[0], options, id as number | string, 'softDelete')
          },
        }
      : {}),
  }
}

/**
 * A soft delete that cascades is one transaction, so a child that fails takes
 * the parent's mark back with it (stacksjs/stacks#1876 O-3).
 * `STACKS_ORM_CASCADE_SWALLOW=true` opts out here and in `cascadeChildren`.
 */
function cascadesInTransaction(definition: unknown): boolean {
  return Boolean(definition && softDeleteOptionsOf(definition as BQBModelDefinition)?.cascade?.length)
    && process.env.STACKS_ORM_CASCADE_SWALLOW !== 'true'
}

/**
 * Writes with everything the model attaches to them, for a writer that issues
 * the statement itself: the soft-delete statics, a restored instance, and the
 * generated API routes.
 */
export interface ModelLifecycle {
  /**
   * Run `write` between the create hooks of a new row. `values` is keyed by
   * column and holds what the row stores; the declared defaults it leaves out
   * are added, and the hooks may change it. `write` is given the columns to
   * insert, encrypted, and answers with the stored row. `touched` says that an
   * after-hook changed the instance, so the stored row may have moved on.
   */
  create: <T extends Record<string, unknown>>(
    values: Record<string, unknown>,
    write: (columns: Record<string, unknown>) => T | Promise<T>,
  ) => Promise<{ stored: T, touched: boolean }>
  /**
   * Run `write` between the update hooks of `stored`, a row read outside the
   * model. `changes` is keyed by column and holds what the row is to store.
   * `write` is given the columns to set, with what the hooks changed and
   * encrypted, and answers with every column it set, or `null` when no row
   * matched, which the call then answers with `false`.
   */
  update: (
    stored: Record<string, unknown>,
    changes: Record<string, unknown>,
    write: (columns: Record<string, unknown>) => Promise<Record<string, unknown> | null>,
  ) => Promise<boolean>
  /** Rows read outside the model, as instances its hooks can take. */
  hydrate: (rows: readonly Record<string, unknown>[]) => OrmInstanceLike[]
  /**
   * Run `write` between the delete hooks of `rows`, and answer with how many
   * rows it changed. `write` is given the `deleted_at` to store when marking.
   */
  remove: (rows: readonly OrmInstanceLike[], options: { mark: boolean, at?: string }, write: (at: string) => unknown) => Promise<number>
  /** Run `write` between the restore hooks of `row`. `false` when a listener cancelled it. */
  restore: <T>(row: OrmInstanceLike, write: () => T) => Promise<Awaited<T> | false>
}

function lifecycleOf(definition: unknown): ModelLifecycle {
  return (definition as { __lifecycle: ModelLifecycle }).__lifecycle
}

/**
 * A row read with a query of your own, as the instance `find()` would have
 * answered with: cast, and known to exist, so `save()` updates it.
 * `Model.make(row)` is for a record that is not stored yet, whose `save()`
 * validates every field and inserts it.
 */
export function hydrateRow<TModel extends { find: (..._args: never[]) => unknown, getDefinition: () => unknown }>(
  model: TModel,
  row: Record<string, unknown>,
): NonNullable<Awaited<ReturnType<TModel['find']>>> {
  return lifecycleOf(model.getDefinition()).hydrate([row])[0] as NonNullable<Awaited<ReturnType<TModel['find']>>>
}

function createModelLifecycle(
  definition: BQBModelDefinition,
  hooks: BQBModelDefinition['hooks'] | undefined,
  model: () => StaticModelTarget,
  buildInstance: () => WrappedModelInstance,
): ModelLifecycle {
  const pk = definition.primaryKey || 'id'
  const softDeletes = softDeleteOptionsOf(definition)
  const events = definition.traits?.observe ? createModelEventDispatcher(definition) : null
  const inTransaction = <T>(needed: boolean, run: () => Promise<T>): Promise<T> =>
    needed ? Promise.resolve(db.transaction(run) as T | Promise<T>) : run()

  const syncRestoredDocument = (id: number | string): void => {
    const searchConfig = resolveSearchConfig(definition.traits?.useSearch, definition)
    if (!searchConfig || eventsAreSuppressed() || searchSyncIsSuppressed()) return

    const indexName = searchConfig.index ?? definition.table ?? snakeCase(`${definition.name}s`)
    runAfterWrite(`Search index restore for ${definition.name}#${id}`, async () => {
      const row = await model().query!().withTrashed().where(pk, id).first()
      if (!row) return

      const wanted = typeof searchConfig.shouldBeSearchable !== 'function' || await searchConfig.shouldBeSearchable(row)
      const doc = wanted ? await projectDocumentFromTrait(row, searchConfig) : null
      if (doc) await indexInline(indexName, doc, definition.name, searchConfig)
      else await removeInline(indexName, normalizeSearchDocumentId(id), definition.name)
    })
  }

  const casts = (definition as { casts?: Record<string, CastDefinition> }).casts
  const cast = (row: Record<string, unknown>, direction: 'get' | 'set'): Record<string, unknown> =>
    casts ? castAttributes(row, casts, direction) : row
  const versionColumn = resolveOptimisticLockingConfig(definition.traits as Record<string, unknown> | undefined)?.column
  const encryptedAttributes = collectEncryptedAttributes(definition as { attributes?: Record<string, unknown> })
  const sensitive = new Set(sensitiveAttributes(definition).map(toColumnName))
  const audited = (): boolean => waitsForTransactionalAudit(definition as unknown as MutableModelDefinition)

  /** The values `Model.create()` adds to a new row before its hooks see it. */
  const withCreateDefaults = (values: Record<string, unknown>): Record<string, unknown> => {
    const filled = applyStateDefaultsToPayload((definition as { states?: ModelStatesConfig }).states, withDeclaredDefaults(definition, values))
    const columns = Object.fromEntries(Object.entries(filled).map(([key, value]) => [toColumnName(key), value]))
    if (versionColumn) columns[versionColumn] ??= 1
    return columns
  }

  /** The columns an update stores, once its hooks have run. */
  const columnsAfterHooks = (
    target: WrappedModelInstance,
    changes: Record<string, unknown>,
    data: Record<string, unknown>,
  ): Record<string, unknown> => {
    const columns = { ...changes }
    const asRead = cast({ ...changes }, 'get')

    // On the instance a hook works with the values a read gives, so what it
    // changed there is cast back. What it left alone is stored as it came.
    for (const column of new Set([...Object.keys(changes), ...Object.keys(computeDirtyAttributes(target))])) {
      const value = target._attributes[column]
      if (!isDeepStrictEqual(value, asRead[column]))
        Object.assign(columns, cast({ [column]: value }, 'set'))
    }

    // `data` holds column values and has the last word, as in `save()`.
    for (const [key, value] of Object.entries(data)) {
      const column = toColumnName(key)
      if (value !== changes[column]) columns[column] = value
    }

    return columns
  }

  return {
    create: (values, write) => inTransaction(audited(), async () => {
      const columns = withCreateDefaults(values)
      await hooks?.beforeCreate?.(columns)
      const safe = await encryptWritePayload(definition, columns)
      const stored = await write(safe)
      const row = buildInstance()
      row._attributes = { ...stored, ...safe }
      row._exists = true
      const before = { ...row._attributes }
      await hooks?.afterCreate?.(row as never)
      const touched = Object.entries(row._attributes).some(([column, value]) => value !== before[column])
      row._original = { ...row._attributes }
      return { stored, touched }
    }),

    update: (stored, changes, write) => inTransaction(audited(), async () => {
      const target = buildInstance()
      target._attributes = { ...stored }
      target._exists = true
      await decryptAttrsInPlace(target, encryptedAttributes, encryptionSource(definition))
      // Wrapped here, so it is cast once: the observers would wrap a bare
      // instance again and cast values that were cast already.
      const row = wrapModelInstance(target as WrappedModelInstance & object, casts)
      target._original = { ...target._attributes }
      // Only what differs, so an equal object or date does not count as changed.
      const assign = (values: Record<string, unknown>): string[] => Object.keys(values).filter((column) => {
        if (isDeepStrictEqual(target._attributes[column], values[column])) return false

        target._attributes[column] = values[column]
        return true
      })
      const data = Object.fromEntries(assign(cast({ ...changes }, 'get')).map(column => [column, changes[column]]))
      persistedChangesByTarget.set(target, { ...data })

      // The hooks leave the class observers of a versioned model to the writer.
      const observed = async (...events: Array<'saving' | 'updating' | 'updated' | 'saved'>): Promise<void> => {
        if (!versionColumn) return

        for (const event of events) {
          if (!await runObserverHook(definition, event, row, eventsAreSuppressed))
            throw new ObserverCancelledError(definition.name, event)
        }
      }

      await observed('saving', 'updating')
      await hooks?.beforeUpdate?.(row as never, data)
      const columns = columnsAfterHooks(target, changes, data)
      const written = await write(await encryptWritePayload(definition, columns))
      if (!written) return false

      // The after-hooks read plain text, except where the attribute is
      // `sensitive`, which stays ciphertext here as it does after `save()`.
      const unreadable = Object.fromEntries(Object.entries(written).filter(([column]) => sensitive.has(column)))
      assign({ ...cast({ ...written, ...columns }, 'get'), ...unreadable })
      persistedChangesByTarget.set(target, computeDirtyAttributes(target))
      await observed('updated', 'saved')
      await hooks?.afterUpdate?.(row as never)
      target._original = { ...target._attributes }
      return true
    }),

    hydrate: rows => hydrateRowsForModel(rows.map(row => ({ ...row })), model()),

    remove: (rows, { mark, at = sqlDateTime() }, write) =>
      inTransaction((mark && cascadesInTransaction(definition)) || audited(), async () => {
        // Every beforeDelete runs before anything is written, so one that
        // cancels stops the whole delete, as the builder's own does.
        for (const row of rows) await hooks?.beforeDelete?.(row as never)
        const written = await write(at)
        const changed = typeof written === 'boolean' ? Number(written) : mutationCount(written)
        if (changed === 0) return 0

        for (const row of rows) {
          if (mark && row._attributes) row._attributes.deleted_at = at
          else row._exists = false
          await hooks?.afterDelete?.(row as never)
        }

        return changed
      }),

    restore: async <T>(row: OrmInstanceLike, write: () => T): Promise<Awaited<T> | false> => {
      const id = (row?._attributes?.[pk] ?? row?.[pk]) as number | string
      if (!await runObserverHook(definition, 'restoring', row, eventsAreSuppressed)) return false
      if (events && !await events.dispatchBeforeEvent(`${events.modelName}:restoring`, events.toEventPayload(row))) return false

      const out: Awaited<T> = await inTransaction(cascadesInTransaction(definition), async (): Promise<Awaited<T>> => {
        const written = await write()
        if (softDeletes?.cascade?.length && written !== false)
          await cascadeSoftDelete(definition as unknown as Parameters<typeof cascadeSoftDelete>[0], softDeletes, id, 'restore')
        return written as Awaited<T>
      })
      if (out === false) return false

      if (row?._attributes) row._attributes.deleted_at = null
      await runObserverHook(definition, 'restored', row, eventsAreSuppressed)
      if (events) await events.dispatchEvent(`${events.modelName}:restored`, events.toEventPayload(row))
      syncRestoredDocument(id)
      return out
    },
  }
}

/**
 * Apply the soft-deletes shim to a model's static surface. Called by
 * `defineModel()` when `traits.useSoftDeletes` is set on the definition.
 *
 * Accepts either the legacy `true` or the object form
 * `{ cascade: ['posts', 'comments'] }`. When `cascade` is set, soft-deleting
 * the parent also soft-deletes the named relations, and restoring the parent
 * restores them. See `cascadeSoftDelete` in `traits/soft-deletes.ts` for the
 * fan-out semantics.
 */
function applySoftDeletes(
  baseModel: Record<string, unknown>,
  definition: BQBModelDefinition,
): void {
  // The model is assembled here and gains the query surface `createSoftDeleteMethods`
  // asks for as it goes, so the conversion passes through `unknown`.
  const helpers = createSoftDeleteMethods(baseModel as unknown as Parameters<typeof createSoftDeleteMethods>[0], definition.primaryKey || 'id')
  const pk = definition.primaryKey || 'id'
  const lifecycle = lifecycleOf(definition)

  const trashedRow = (id: number | string) =>
    withoutRetrievedObserver(() => helpers.onlyTrashed().where(pk, id).first())

  // The static writes go through the same lifecycle as `row.delete()` and
  // `query.delete()`: hooks, observers, `<model>:deleting` / `:deleted`,
  // cascade and search. They used to run the class observers alone, so a
  // listener on `user:deleted` heard nothing from `User.delete(id)`, and both
  // answered `true` for an id that matched no row.
  const softDeleteFn = async (id: number | string): Promise<boolean> => {
    const row = await withoutRetrievedObserver(() => (baseModel.query as () => DynamicQueryBuilder)().where(pk, id).first())
    if (!row) return false

    try {
      return await lifecycle.remove([row], { mark: true }, at => helpers.softDelete(id, at)) > 0
    }
    catch (err) {
      if (err instanceof ObserverCancelledError) return false

      throw err
    }
  }

  const restoreFn = async (id: number | string): Promise<boolean> => {
    const row = await trashedRow(id)
    if (!row) return false

    return await lifecycle.restore(row as OrmInstanceLike, () => helpers.restore(id)) !== false
  }

  const forceDeleteFn = async (id: number | string): Promise<boolean> => {
    try {
      return await helpers.forceDelete(id)
    }
    catch (err) {
      if (err instanceof ObserverCancelledError) return false

      throw err
    }
  }

  // Replace `delete` with the soft-delete variant; expose the original
  // as `forceDelete` for the rare case callers want a real DELETE.
  baseModel.softDelete = softDeleteFn
  baseModel.restore = restoreFn
  baseModel.forceDelete = forceDeleteFn
  baseModel.withTrashed = helpers.withTrashed
  baseModel.onlyTrashed = helpers.onlyTrashed
  // Override the static `delete` so the natural call path soft-deletes.
  // Callers that explicitly want a hard delete use `Model.forceDelete(id)`.
  baseModel.delete = softDeleteFn
}

/**
 * Normalize a ModelInstance (or array of them, or already-plain row) into
 * a serialization-ready plain object.
 *
 * Resolves the three shapes a Stacks model query can return:
 *   - ModelInstance (find/first/get)         → calls toJSON() → strips `hidden` attrs
 *   - Bare attribute bag with `_attributes`  → returns _attributes as-is
 *   - Plain row (already normalized)         → returns it unchanged
 *
 * Use `toAttrs(inst)` in actions instead of `inst._attributes ?? inst` —
 * the latter pattern silently leaks `hidden: true` fields (e.g. license_plate,
 * vin, password hashes) into responses.
 */
export function toAttrs(value: null): null
export function toAttrs(value: undefined): undefined
export function toAttrs<T>(value: readonly { toJSON: () => T }[]): T[]
export function toAttrs<T>(value: { toJSON: () => T }): T
export function toAttrs<T extends Record<string, unknown>>(value: readonly { _attributes: T }[]): T[]
export function toAttrs<T extends Record<string, unknown>>(value: { _attributes: T }): T
export function toAttrs<T = unknown>(value: unknown): T

export function toAttrs<T = unknown>(value: unknown): T {
  if (value == null) return value as T
  if (Array.isArray(value)) return value.map(v => toAttrs(v)) as unknown as T
  if (typeof value !== 'object') return value as T

  // Narrowed once, then read: as `any` these three probes were checked against
  // nothing, so a rename of `_attributes` would have gone unnoticed here and
  // leaked hidden fields - the exact failure this function exists to prevent.
  const candidate = value as { toJSON?: unknown, _attributes?: unknown }

  if (typeof candidate.toJSON === 'function') return candidate.toJSON() as T
  if (candidate._attributes && typeof candidate._attributes === 'object') return candidate._attributes as T

  return value as T
}

// Re-export types from bun-query-builder for convenience
export type { ModelDefinition, InferRelationNames, ModelAttributes, InferModelAttributes, SystemFields, ColumnName, AttributeKeys, FillableKeys, HiddenKeys, ModelInstance, ModelQueryBuilder } from '@stacksjs/query-builder'
