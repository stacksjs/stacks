import { realpathSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { setConfig as setBunQueryBuilderConfig } from 'bun-query-builder'
import { ensureModelQueryObservation, noteModelDatabase, setModelDatabaseResolver } from './model-queries'
import { attachWithExistsToQueryBuilder } from './with-exists'
/**
 * @stacksjs/query-builder
 *
 * Stacks-side wrapper around `bun-query-builder`. The bulk of the
 * surface is a transparent re-export; this file adds defense-in-depth
 * helpers that consumers should reach for whenever they're about to
 * interpolate untrusted input into SQL identifiers (column names,
 * table names, ORDER BY targets).
 *
 * The vendored runtime has several known SQL-injection vectors when
 * identifiers come from user input — see stacksjs/stacks#1858. The
 * underlying fixes need to land upstream; until they do, the helpers
 * exported below give Stacks code a single chokepoint to validate at.
 */

import type { AnyDatabaseSchema } from 'bun-query-builder'
import * as bunQueryBuilder from 'bun-query-builder'
import { config as bunQbConfig, createQueryBuilder as createBunQueryBuilder } from 'bun-query-builder'

// Re-export everything from bun-query-builder
export * from 'bun-query-builder'
export { saveMigrationSnapshot } from 'bun-query-builder'
/**
 * Dialects Stacks accepts in `config/database.ts`.
 *
 * A superset of what bun-query-builder renders for: `vitess` speaks MySQL's
 * wire protocol and identical DML, so it collapses onto the `mysql` renderer
 * (see `toQueryBuilderDialect` in @stacksjs/database) and diverges only in
 * DDL and transaction semantics, which the framework handles itself.
 * `turso` is SQLite's SQL over a libSQL server: it renders as `sqlite`, and
 * bun-query-builder picks the network transport from its libSQL URL.
 */
export type StacksDialect = import('bun-query-builder').SupportedDialect | 'singlestore' | 'vitess' | 'turso'

type QueryHooks = import('bun-query-builder').QueryHooks
type QueryBuilderConfig = Parameters<typeof setBunQueryBuilderConfig>[0] & {
  /** Directory containing the active SQL migration corpus. */
  migrationDir?: string
  /** Vitess topology controls forwarded to bun-query-builder's DDL driver. */
  vitess?: { sharded: boolean }
}

export { ensureModelQueryObservation, MODEL_QUERY_CHANNEL, observeModelQueries } from './model-queries'
export type { ModelQuery } from './model-queries'

const persistentQueryHooks = new Set<QueryHooks>()
let configuredQueryHooks: QueryHooks | undefined

function hasConfiguredQueryHooks(hooks?: QueryHooks): boolean {
  return Boolean(hooks && Object.values(hooks).some(value => value !== undefined))
}

function callQueryHooks<K extends 'onQueryStart' | 'onQueryEnd' | 'onQueryError' | 'onSlowQuery' | 'onModelHydrate'>(
  hook: K,
  event: Parameters<NonNullable<QueryHooks[K]>>[0],
  configuredHooks?: QueryHooks,
): void {
  for (const hooks of persistentQueryHooks) {
    try {
      // eslint-disable-next-line
      const listener = hooks[hook] as ((value: typeof event) => void) | undefined
      listener?.(event)
    }
    catch {
      // Framework diagnostics must never change the query result.
    }
  }

  try {
    // eslint-disable-next-line
    const listener = configuredHooks?.[hook] as ((value: typeof event) => void) | undefined
    listener?.(event)
  }
  catch {
    // User diagnostics receive the same fail-safe behavior as upstream hooks.
  }
}

const DISPATCHED_QUERY_HOOKS = ['onQueryStart', 'onQueryEnd', 'onQueryError', 'onSlowQuery', 'onModelHydrate'] as const

function hasListener(kind: typeof DISPATCHED_QUERY_HOOKS[number], configuredHooks?: QueryHooks): boolean {
  if (configuredHooks?.[kind] !== undefined)
    return true

  for (const hooks of persistentQueryHooks) {
    if (hooks[kind] !== undefined)
      return true
  }

  return false
}

/**
 * A dispatcher for each hook kind that a registered or configured hook set
 * defines, and none for the others.
 *
 * bun-query-builder 0.2.70 calls `onQueryStart` and `onQueryEnd` on every
 * successful query whenever they are set, so a dispatcher with no listener
 * behind it would still run once per query. Which kinds exist is decided each
 * time a hook set is registered or removed or `setConfig` runs, so a key added
 * to a hook object in between is not dispatched until then.
 */
function withPersistentQueryHooks(configuredHooks?: QueryHooks): QueryHooks {
  const hooks: Record<string, unknown> = { ...configuredHooks }

  for (const kind of DISPATCHED_QUERY_HOOKS) {
    if (hasListener(kind, configuredHooks))
      hooks[kind] = (event: Parameters<NonNullable<QueryHooks[typeof kind]>>[0]) => callQueryHooks(kind, event, configuredHooks)
  }

  return hooks as QueryHooks
}

function activeQueryHooks(): QueryHooks | undefined {
  return persistentQueryHooks.size > 0 || hasConfiguredQueryHooks(configuredQueryHooks)
    ? withPersistentQueryHooks(configuredQueryHooks)
    : undefined
}

/**
 * Make `hooks` the whole of bun-query-builder's hook config.
 *
 * Its `setConfig` deep-merges plain objects into the current config, so a hook
 * set with fewer kinds than the one it replaces would keep the dispatchers it
 * leaves out. `undefined` replaces rather than merges, so clear first.
 */
function replaceQueryHooks(hooks: QueryHooks | undefined): void {
  setBunQueryBuilderConfig({ hooks: undefined })
  if (hooks)
    setBunQueryBuilderConfig({ hooks })
}

function applyQueryHooks(): void {
  replaceQueryHooks(activeQueryHooks())
}

export function registerPersistentQueryHooks(hooks: QueryHooks): () => void {
  persistentQueryHooks.add(hooks)
  applyQueryHooks()
  return () => {
    if (persistentQueryHooks.delete(hooks))
      applyQueryHooks()
  }
}

export function setConfig(config: QueryBuilderConfig): void {
  const changingConnection = Object.prototype.hasOwnProperty.call(config, 'dialect') || Object.prototype.hasOwnProperty.call(config, 'database')
  if (changingConnection)
    releaseSharedOrmBinding()
  if (Object.prototype.hasOwnProperty.call(config, 'hooks'))
    configuredQueryHooks = config.hooks
  const { hooks: _hooks, ...rest } = config
  setBunQueryBuilderConfig(rest)
  replaceQueryHooks(activeQueryHooks())

  if (changingConnection) {
    connectionConfigured = true
    lastAppliedQbPragmaSig = null
    // A new connection is a new executor handle for an observer to follow.
    ensureModelQueryObservation()
  }
}

/**
 * Whether the application's connection has reached bun-query-builder. Until
 * it has, the model executor's handle is its default database and is left
 * alone: see `setModelDatabaseResolver`.
 */
let connectionConfigured = false

/**
 * Whether `setConfig` has already received a `dialect` or `database` setting
 * in this process. `@stacksjs/database/runtime` checks this on lazy bootstrap
 * so it never overwrites a connection a caller configured directly through
 * `@stacksjs/query-builder`.
 */
export function isConnectionConfigured(): boolean {
  return connectionConfigured
}

setModelDatabaseResolver(() => {
  if (!connectionConfigured || bunQbConfig.dialect !== 'sqlite' || bunQueryBuilder.resolveLibSQLTarget())
    return undefined

  return (bunQueryBuilder as { getDatabase?: () => unknown }).getDatabase?.()
})

/**
 * Per-connection SQLite bootstrap pragmas (stacksjs/stacks#1951).
 * `foreign_keys` does not persist in the database file — SQLite ships with
 * enforcement OFF on every new connection — so the inline
 * `REFERENCES … ON DELETE CASCADE` emitted by migrations (#1916) is inert
 * unless the connection bootstrap turns it on. bun-query-builder delegates
 * this to the consumer, and it opens sqlite connections in TWO independent
 * layers — both are bootstrapped here:
 *
 *  1. The query-builder connection (`getOrCreateBunSql` → `SQLiteWrapper`,
 *     which only sets `journal_mode = WAL`): covered by the wrapped
 *     `createQueryBuilder` below.
 *  2. The MODEL-EXECUTOR connection (`configureOrm`/`getExecutor` → a raw
 *     `bun:sqlite` `Database` with NO pragmas at all) — the connection every
 *     `Model.create()/save()/delete()` actually writes through: covered by
 *     the wrapped `configureOrm` + `bootstrapModelExecutorPragmas` below.
 *     Pre-fix, production model writes ran with `foreign_keys = OFF` while
 *     the (idle) query-builder connection was correctly bootstrapped —
 *     confirmed on a live deploy via lsof (two connections) and WAL frames
 *     from ORM inserts never auto-checkpointing.
 */
export const SQLITE_BOOTSTRAP_PRAGMAS = [
  // WAL is also set by bun-query-builder's SQLiteWrapper at connect time;
  // re-applying is a cheap no-op that guards against upstream drift.
  'PRAGMA journal_mode = WAL',
  // Official SQLite recommendation for WAL mode: crash-safe without triggering
  // a full disk fsync on every single commit (5-10x faster writes on macOS APFS).
  'PRAGMA synchronous = NORMAL',
  'PRAGMA foreign_keys = ON',
  'PRAGMA busy_timeout = 5000',
  // Keep temporary B-trees (ORDER BY / GROUP BY / DISTINCT) in RAM and give
  // SQLite a 16 MB page cache instead of the 2 MB default.
  'PRAGMA temp_store = MEMORY',
  'PRAGMA cache_size = -16000',
  // Checkpoint after 100 WAL pages (about 400KB with SQLite's usual page
  // size). This keeps the sidecar far below bun:sqlite's 1000-page default
  // without forcing a checkpoint after every write transaction. Applications
  // with sustained writes can still raise this through `sqlite.pragmas`.
  'PRAGMA wal_autocheckpoint = 100',
] as const

/** Application pragmas override the framework defaults in declaration order. */
function sqliteBootstrapPragmas(): readonly string[] {
  return [...SQLITE_BOOTSTRAP_PRAGMAS, ...(bunQbConfig.sqlite?.pragmas ?? [])]
}

/** A raw statement: awaitable, and `execute()` is its rows where the connection answers in place. */
type UnsafeReturn<TResult = unknown> = Promise<TResult> & { execute: () => TResult | Promise<TResult> }
type SqlitePragmaExecutor = {
  unsafe: (query: string, params?: readonly unknown[]) => UnsafeReturn
}

/**
 * Apply the bootstrap pragmas to the connection of the CURRENT process-wide
 * config. bun-query-builder's `qb.unsafe()` routes through its global
 * lazily-resolved connection — NOT the instance's captured one — so this
 * only targets `instance`'s connection when called in the same synchronous
 * tick as `createQueryBuilder()`, before any intervening `setConfig()` can
 * swap the signature-keyed singleton. The wrapped `createQueryBuilder`
 * below guarantees that ordering structurally; standalone callers must
 * preserve it themselves.
 */
export function applySqlitePragmas(instance: SqlitePragmaExecutor): void {
  for (const pragma of sqliteBootstrapPragmas()) {
    try {
      // bun:sqlite executes inside `.execute()`, so every pragma is in effect
      // before this function returns: the first user query can never race
      // ahead of `foreign_keys = ON`. A failure is thrown here and caught
      // below; failing open matches pre-#1951 behavior. A connection that
      // answers later hands back a promise, whose rejection is swallowed for
      // the same reason.
      const applied: unknown = (instance.unsafe(pragma) as UnsafeReturn).execute()
      if (applied && typeof (applied as PromiseLike<unknown>).then === 'function')
        void (applied as Promise<unknown>).catch(() => {})
    }
    catch {
      // `unsafe()` itself threw — same fail-open rationale as above.
    }
  }
}

/**
 * Raw `bun:sqlite` `Database` handles that have already been bootstrapped.
 * The model executor can keep its Database when only pragmas change. Remember
 * the applied list so repeated bootstrap calls stay cheap, while a changed
 * configuration is applied to the existing connection too.
 */
const bootstrappedRawDbs = new WeakMap<object, string>()
let lastAppliedQbPragmaSig: string | null = null

/**
 * Bootstrap the MODEL-EXECUTOR connection — the raw `bun:sqlite` `Database`
 * that `Model.create()/save()/delete()` (createModel → getExecutor) write
 * through. Upstream creates it with `new Database(path)` and applies no
 * pragmas whatsoever, so without this the ORM write path runs with
 * `foreign_keys = OFF` (silent orphan rows) and default WAL checkpointing
 * regardless of what the query-builder connection was bootstrapped with.
 *
 * `getDatabase()` returns the executor's live handle for the sqlite dialect
 * (creating the executor if needed) and throws for mysql/postgres — where
 * there is nothing to bootstrap, hence the silent catch. Safe to call
 * repeatedly: the WeakMap makes it a no-op while the connection and pragma
 * list remain unchanged. A new handle or changed list is bootstrapped on
 * the next call.
 */
export function bootstrapModelExecutorPragmas(): void {
  try {
    const raw = (bunQueryBuilder as { getDatabase?: () => { run: (sql: string) => unknown } }).getDatabase?.()
    if (!raw || typeof raw.run !== 'function')
      return
    // The one place this package holds the executor's handle. Lets an
    // observer of model statements find it, now or when it attaches.
    noteModelDatabase(raw)
    const pragmas = sqliteBootstrapPragmas()
    const signature = JSON.stringify(pragmas)
    if (bootstrappedRawDbs.get(raw) === signature)
      return

    for (const pragma of pragmas) {
      try {
        raw.run(pragma)
      }
      catch {
        // Fail open per-pragma — same rationale as `applySqlitePragmas`.
      }
    }

    bootstrappedRawDbs.set(raw, signature)
  }
  catch {
    // Non-sqlite dialect (`getDatabase()` throws) — nothing to bootstrap.
  }
}

interface RawSqliteDatabase {
  filename?: string
  run: (sql: string) => unknown
  query: (sql: string) => unknown
}

let ormBoundToQbDatabase: RawSqliteDatabase | null = null
let activeQbSqliteDb: RawSqliteDatabase | null = null

function normalizeSqliteFilePath(filename: unknown): string | null {
  if (typeof filename !== 'string' || !filename || filename === ':memory:' || filename.startsWith('file::memory:'))
    return null

  try {
    return realpathSync(filename)
  }
  catch {
    return resolvePath(filename)
  }
}

function isOpenSqliteHandle(handle: RawSqliteDatabase | null): handle is RawSqliteDatabase {
  if (!handle)
    return false

  try {
    handle.query('SELECT 1')
    return true
  }
  catch {
    return false
  }
}

function releaseSharedOrmBinding(): void {
  activeQbSqliteDb = null
  if (!ormBoundToQbDatabase)
    return

  const bound = ormBoundToQbDatabase
  ormBoundToQbDatabase = null

  try {
    const current = (bunQueryBuilder as { getDatabase?: () => unknown }).getDatabase?.()
    if (current === bound)
      bunQueryBuilder.releaseOrm()
  }
  catch {
    // Non-sqlite dialect or already released.
  }
}

/**
 * Share the query builder's file-backed SQLite `Database` handle with
 * bun-query-builder's model executor when both target the same file
 * (stacksjs/stacks#3757). Sharing one handle eliminates dual-connection
 * `SQLITE_BUSY` / `SQLITE_BUSY_SNAPSHOT` conflicts within a process while
 * leaving explicit `:memory:` or separate-file `configureOrm()` overrides intact.
 */
function shareQueryBuilderSqliteHandle(qb: unknown): void {
  const raw = (qb as { sql?: { _wrapper?: { database?: RawSqliteDatabase } } })?.sql?._wrapper?.database
  if (!raw || typeof raw.run !== 'function' || typeof raw.query !== 'function')
    return

  activeQbSqliteDb = raw
  const qbPath = normalizeSqliteFilePath(raw.filename)
  if (!qbPath || ormBoundToQbDatabase === raw)
    return

  try {
    const current = (bunQueryBuilder as { getDatabase?: () => RawSqliteDatabase }).getDatabase?.()

    if (current === raw) {
      ormBoundToQbDatabase = raw
      return
    }

    if (current && normalizeSqliteFilePath(current.filename) === qbPath) {
      bunQueryBuilder.configureOrm({ database: raw as unknown as Parameters<typeof bunQueryBuilder.configureOrm>[0]['database'] })
      ormBoundToQbDatabase = raw
    }
  }
  catch {
    // Non-sqlite dialect or getDatabase unavailable.
  }
}

/**
 * Drop-in replacement for bun-query-builder's `configureOrm` that
 * bootstraps the model-executor connection it (re)creates.
 *
 * Explicitly configuring an executor opens its raw Database immediately.
 * Default model configuration instead uses setConfig and acquires the
 * connection on first use, so metadata imports need no application database.
 */
export function configureOrm(options: Parameters<typeof bunQueryBuilder.configureOrm>[0]): void {
  const targetPath = typeof options?.database === 'string' ? normalizeSqliteFilePath(options.database) : null

  if (targetPath && isOpenSqliteHandle(activeQbSqliteDb) && normalizeSqliteFilePath(activeQbSqliteDb.filename) === targetPath) {
    bunQueryBuilder.configureOrm({
      ...options,
      database: activeQbSqliteDb as unknown as Parameters<typeof bunQueryBuilder.configureOrm>[0]['database'],
    })
    ormBoundToQbDatabase = activeQbSqliteDb
  }
  else {
    if (activeQbSqliteDb && !isOpenSqliteHandle(activeQbSqliteDb))
      activeQbSqliteDb = null
    ormBoundToQbDatabase = null
    bunQueryBuilder.configureOrm(options)
  }

  connectionConfigured = true
  lastAppliedQbPragmaSig = null
  bootstrapModelExecutorPragmas()
}

/**
 * Drop-in replacement for bun-query-builder's `releaseOrm` that also clears
 * Stacks' auto-shared query-builder handle binding.
 */
export function releaseOrm(): void {
  ormBoundToQbDatabase = null
  bunQueryBuilder.releaseOrm()
}

/**
 * Drop-in replacement for bun-query-builder's `resetConnection` that clears
 * the query-builder pragma signature cache too. Without this, reopening the
 * same SQLite file after a reset skips Stacks' extra bootstrap pragmas
 * (`synchronous = NORMAL`, `temp_store = MEMORY`, `cache_size`,
 * `wal_autocheckpoint`) because the target path and pragma list did not change.
 */
export function resetConnection(): void {
  releaseSharedOrmBinding()
  lastAppliedQbPragmaSig = null
  bunQueryBuilder.resetConnection()
}

/**
 * Drop-in replacement for bun-query-builder's `createQueryBuilder` that
 * bootstraps every fresh SQLite connection with the pragmas above.
 *
 * The upstream builder captures its connection eagerly at creation
 * (`state?.sql ?? getOrCreateBunSql()`) and its `SQLiteWrapper` only sets
 * `journal_mode = WAL` — never `foreign_keys` — so any instance created
 * outside this wrapper runs with FK enforcement off. Applying in the same
 * synchronous tick as creation pins the pragmas to the exact connection the
 * instance captured (see `applySqlitePragmas`). Skipped when the caller
 * supplies its own `state.sql` (reserved/transaction connections derive
 * from an already-bootstrapped parent).
 *
 * Also re-asserts the model-executor bootstrap: framework entry points run
 * through here on boot and on config reloads, so an executor Database that
 * was lazily (re)created from a config change gets its pragmas without any
 * caller having to know the two-connection topology.
 */
export function createQueryBuilder<DB extends AnyDatabaseSchema = AnyDatabaseSchema>(
  state?: Parameters<typeof createBunQueryBuilder>[0],
): ReturnType<typeof createBunQueryBuilder<DB>> {
  const qb = createBunQueryBuilder<DB>(state)
  // A libSQL server (Turso) keeps the sqlite dialect but is not a local
  // connection: it enforces foreign keys itself, refuses the WAL and
  // busy-timeout pragmas, and each pragma here would be a network request.
  if (!state?.sql && bunQbConfig.dialect === 'sqlite' && !bunQueryBuilder.resolveLibSQLTarget()) {
    const dbTarget = String((bunQbConfig as { database?: { database?: unknown } }).database?.database ?? '')
    const pragmaSig = `${dbTarget}:${JSON.stringify(sqliteBootstrapPragmas())}`

    if (lastAppliedQbPragmaSig !== pragmaSig) {
      applySqlitePragmas(qb as unknown as SqlitePragmaExecutor)
      lastAppliedQbPragmaSig = pragmaSig
    }

    shareQueryBuilderSqliteHandle(qb)
    bootstrapModelExecutorPragmas()
  }

  return attachWithExistsToQueryBuilder(qb)
}

// For backwards compatibility, export QueryBuilder as an alias
export { createQueryBuilder as QueryBuilder }

const stacksModelRegistry = new Map<string, unknown>()

/**
 * Register a model with bun-query-builder when the installed version
 * exposes that hook, or fall back to `defineModel()` for older releases.
 */
export function registerModel<TModel>(name: string, model: TModel): TModel {
  const upstreamRegisterModel = (bunQueryBuilder as { registerModel?: (name: string, model: unknown) => unknown }).registerModel
  if (typeof upstreamRegisterModel === 'function')
    return upstreamRegisterModel(name, model) as TModel

  stacksModelRegistry.set(name, model)

  const definition = typeof (model as { getDefinition?: () => unknown })?.getDefinition === 'function'
    ? (model as { getDefinition: () => unknown }).getDefinition()
    : (model as { definition?: unknown })?.definition

  if (definition && typeof definition === 'object')
    bunQueryBuilder.defineModel(definition as Parameters<typeof bunQueryBuilder.defineModel>[0])

  return model
}

/**
 * Strict identifier pattern: SQL-safe identifiers start with a letter
 * or underscore, then any mix of letters/digits/underscores. No dots
 * (table-qualified identifiers should be split + validated piece by
 * piece), no quotes, no spaces, no special characters.
 *
 * Tighter than the vendored `bun-query-builder` `validateIdentifier`
 * regex (`/^[A-Z_][\w.]*$/i`) which permits unlimited dots and
 * matches `__proto__` / other suspicious shapes.
 */
const SAFE_IDENTIFIER = /^[A-Z_][A-Z0-9_]*$/i
const RESERVED_JS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Discriminated return value of `validateIdentifier` / `assertSafeIdentifier`.
 */
export type IdentifierValidation
  = | { readonly valid: true }
    | { readonly valid: false, readonly reason: 'invalid-shape' | 'not-in-allowlist' | 'empty' | 'too-long' }

/**
 * Validate a single SQL identifier (column, table, or alias name).
 *
 * - Must match `SAFE_IDENTIFIER` (letters/digits/underscores; must
 *   start with letter or underscore).
 * - Rejects JavaScript prototype-poisoning keys (`__proto__`, `constructor`, `prototype`).
 * - Must be ≤ 64 characters (matches MySQL's identifier limit; the
 *   shortest cap across supported dialects).
 * - When `allowlist` is provided, the value must appear in it. Use
 *   this with a model's known column names (`Object.keys(definition.attributes)`)
 *   so a query that builds column names from `req.query.sortBy` etc.
 *   can't smuggle anything past the schema.
 *
 * @example
 * ```ts
 * import { assertSafeIdentifier } from '@stacksjs/query-builder'
 *
 * const sortBy = req.query.sortBy as string
 * assertSafeIdentifier(sortBy, { allowlist: ['name', 'email', 'created_at'] })
 * Model.orderBy(sortBy as keyof Model)
 * ```
 */
export function validateIdentifier(value: unknown, opts: { allowlist?: readonly string[] } = {}): IdentifierValidation {
  if (typeof value !== 'string' || value.length === 0)
    return { valid: false, reason: 'empty' }
  if (value.length > 64)
    return { valid: false, reason: 'too-long' }
  if (!SAFE_IDENTIFIER.test(value) || RESERVED_JS_KEYS.has(value))
    return { valid: false, reason: 'invalid-shape' }
  if (opts.allowlist && !opts.allowlist.includes(value))
    return { valid: false, reason: 'not-in-allowlist' }

  return { valid: true }
}

/**
 * Throwing variant of {@link validateIdentifier}. Use at the boundary
 * where user input meets SQL identifier interpolation.
 *
 * @throws {Error} when the value isn't a safe identifier.
 */
export function assertSafeIdentifier<const TAllowed extends string>(
  value: unknown,
  opts: { allowlist: readonly TAllowed[], context?: string },
): asserts value is TAllowed
export function assertSafeIdentifier(
  value: unknown,
  opts?: { allowlist?: readonly string[], context?: string },
): asserts value is string
export function assertSafeIdentifier(
  value: unknown,
  opts: { allowlist?: readonly string[], context?: string } = {},
): asserts value is string {
  const result = validateIdentifier(value, opts)
  if (result.valid) return

  const ctx = opts.context ? ` in ${opts.context}` : ''
  throw new Error(`[query-builder] Refusing to use ${JSON.stringify(value)} as a SQL identifier${ctx} - ${result.reason}`)
}

/**
 * Validate an SQL operator. Returns `true` only for the documented
 * `WhereOperator` union; everything else is rejected. The vendored
 * runtime interpolates the operator string raw at several call sites
 * (`whereColumn`, `whereJsonPath`, `where(string, op, value)`), so
 * applying this at the boundary prevents an attacker who controls the
 * `op` parameter from injecting `OR 1=1` etc. See stacksjs/stacks#1858
 * Q-4 / Q-5 / Q-6.
 */
export type SafeOperator =
  | '=' | '!=' | '<>' | '<' | '<=' | '>' | '>='
  | 'like' | 'not like' | 'ilike' | 'not ilike'
  | 'in' | 'not in' | 'is' | 'is not' | 'between' | 'not between'

const SAFE_OPERATORS = new Set<string>([
  '=', '!=', '<>', '<', '<=', '>', '>=',
  'like', 'not like', 'ilike', 'not ilike',
  'in', 'not in', 'is', 'is not', 'between', 'not between',
])

export function isSafeOperator(op: unknown): op is SafeOperator {
  return typeof op === 'string' && SAFE_OPERATORS.has(op.toLowerCase())
}

export function assertSafeOperator(op: unknown, context?: string): asserts op is SafeOperator {
  if (isSafeOperator(op)) return

  const ctx = context ? ` in ${context}` : ''
  throw new Error(`[query-builder] Refusing to use ${JSON.stringify(op)} as a SQL operator${ctx} - not in the allowed set (${[...SAFE_OPERATORS].join(', ')})`)
}

// Apply the framework's snapshot location at module load.
//
// bun-query-builder writes the model snapshot to `.qb` at the project root
// unless told otherwise, and `setConfig` replaces the config wholesale, so the
// value only holds if it is set before anything reaches the write path. Entry
// points differ: `buddy migrate` never imports @stacksjs/database, so the
// load-time hook there never ran and the snapshot landed in `.qb` no matter
// how many call sites carried the right value.
//
// Setting it here removes the ordering requirement: every path into the query
// builder goes through this module, so no future entry point can reach a write
// before the location is known.
setConfig({ snapshotDir: 'storage/framework/database' })

export { InvalidCursorError, keysetPage } from './keyset-pagination'
export type { KeysetOrder, KeysetPage, KeysetValue } from './keyset-pagination'
export { attachWithExistsToQueryBuilder, buildExistsSqlExpression } from './with-exists'
export type { WithExistsConstraint, WithExistsInput } from './with-exists'
