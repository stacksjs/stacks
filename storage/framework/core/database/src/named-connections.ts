/**
 * Named database connections.
 *
 * `config/database.ts` keys its built-in connections by driver (`sqlite`,
 * `postgres`, ...) and `default` picks the one the app runs on. Any OTHER key
 * whose value names a `driver` is a named connection: a second database the
 * app can query explicitly, without it ever becoming the default.
 *
 * ```ts
 * connections: {
 *   sqlite: { database: 'database/stacks.sqlite' },
 *   addresses: {
 *     driver: 'sqlite',
 *     database: 'storage/data/addresses.sqlite',
 *     readonly: true,
 *     pragmas: { mmap_size: 268_435_456 },
 *   },
 * }
 *
 * await db.connection('addresses').selectFrom('streets').where('id', '=', 7).first()
 * ```
 *
 * Named connections are never migrated, seeded or dropped: the migration
 * runner, seeders and `buddy migrate:fresh` only ever address the default
 * connection. A read-only connection additionally refuses every write with a
 * {@link ReadOnlyConnectionError} before the statement reaches the driver, and
 * opens the file read-only underneath so SQLite refuses it too.
 *
 * The connection behind a name can be swapped at runtime with
 * {@link reopenConnection} (a new data-file release, say): the new handle is
 * opened and checked first, queries issued afterwards go to it, and the old
 * handle is closed only once the queries already running on it have settled.
 */

import type { SQLQueryBindings, Statement } from 'bun:sqlite'
import { constants as sqliteConstants, Database as SqliteDatabase } from 'bun:sqlite'
import { SQL } from 'bun'
import type { createQueryBuilder } from '@stacksjs/query-builder'
import { loadQueryBuilder } from './query-builder-lazy'

export type NamedConnectionDriver = 'sqlite' | 'postgres' | 'mysql'

/** A PRAGMA value as written in config: `mmap_size: 268435456`, `query_only: true`. */
export type PragmaValue = string | number | boolean

export interface NamedConnectionOptions {
  /** The driver this connection speaks. */
  driver: NamedConnectionDriver
  /** SQLite: the file path. Postgres/MySQL: the database name. */
  database?: string
  /** Alias for `database`, for SQLite data files. */
  path?: string
  /** Postgres/MySQL: a full connection URL (overrides host/port/credentials). */
  url?: string
  host?: string
  port?: number
  username?: string
  password?: string
  /**
   * Refuse every write. SQLite files are also opened read-only and with
   * `query_only` on, so the engine refuses a write the guard did not see.
   */
  readonly?: boolean
  /**
   * SQLite only: open with `immutable=1`, telling SQLite the file cannot
   * change while it is open, so it skips locking and change detection.
   * Only correct for files nothing writes to; implies `readonly`.
   *
   * Applies to the handles `openSqliteFile()` opens. The query-builder
   * connection (`db.connection(name)`) goes through Bun SQL, which cannot pass
   * SQLite URI parameters, so it opens the file read-only with `query_only`.
   */
  immutable?: boolean
  /** SQLite only: PRAGMAs applied to every handle opened for this connection. */
  pragmas?: Record<string, PragmaValue>
}

/** A named connection after validation: the SQLite path resolved, `immutable` implying `readonly`. */
export interface ResolvedNamedConnection extends NamedConnectionOptions {
  name: string
  readonly: boolean
}

/** Raised for any write attempted through a read-only connection, before it reaches the driver. */
export class ReadOnlyConnectionError extends Error {
  override readonly name = 'ReadOnlyConnectionError'
  readonly connection: string
  readonly statement: string

  constructor(connection: string, statement: string) {
    super(`[database] Connection "${connection}" is read-only; refused: ${statement.trim().slice(0, 120)}`)
    this.connection = connection
    this.statement = statement
  }
}

/** Raised for a connection name that `config/database.ts` does not define, or defines incorrectly. */
export class NamedConnectionError extends Error {
  override readonly name = 'NamedConnectionError'
}

/** The built-in, driver-keyed connections. Never treated as named connections. */
const BUILTIN_CONNECTIONS = new Set(['sqlite', 'mysql', 'singlestore', 'vitess', 'postgres', 'turso', 'libsql', 'dynamodb'])
const DRIVERS = new Set<NamedConnectionDriver>(['sqlite', 'postgres', 'mysql'])

interface NamedConnectionSource {
  connections: () => Record<string, unknown> | undefined
  /** The SQL dialect the process-wide query builder renders. */
  dialect: () => string
}

let source: NamedConnectionSource | undefined

/**
 * Where named connections are read from. Supplied by `./utils` with the
 * resolved application config, so this module does not import it back.
 */
export function setNamedConnectionSource(next: NamedConnectionSource): void {
  source = next
}

function isNamedConnectionEntry(name: string, value: unknown): value is NamedConnectionOptions {
  return !BUILTIN_CONNECTIONS.has(name)
    && typeof value === 'object'
    && value !== null
    && typeof (value as { driver?: unknown }).driver === 'string'
}

/** Validate one named connection's config, resolving its SQLite path. */
export function resolveNamedConnection(name: string, options: NamedConnectionOptions): ResolvedNamedConnection {
  if (!DRIVERS.has(options.driver))
    throw new NamedConnectionError(`[database] Connection "${name}" has driver "${String(options.driver)}"; named connections support: ${[...DRIVERS].join(', ')}.`)

  const database = options.database ?? options.path

  if (options.driver === 'sqlite') {
    if (!database)
      throw new NamedConnectionError(`[database] SQLite connection "${name}" needs a \`database\` (file path).`)
    if (options.immutable && database === ':memory:')
      throw new NamedConnectionError(`[database] Connection "${name}" cannot be immutable: it is in memory.`)
  }
  else if (options.immutable || options.pragmas) {
    throw new NamedConnectionError(`[database] Connection "${name}": \`immutable\` and \`pragmas\` apply to SQLite only.`)
  }
  else if (!options.url && !database) {
    throw new NamedConnectionError(`[database] Connection "${name}" needs a \`url\` or a \`database\`.`)
  }

  return { ...options, name, database, readonly: Boolean(options.readonly || options.immutable) }
}

/** Every named connection declared in `config/database.ts`, validated. */
export function namedConnections(): Record<string, ResolvedNamedConnection> {
  const entries = source?.connections() ?? {}
  const named: Record<string, ResolvedNamedConnection> = {}

  for (const [name, value] of Object.entries(entries)) {
    if (isNamedConnectionEntry(name, value))
      named[name] = resolveNamedConnection(name, value)
  }

  return named
}

/** One named connection's validated config. Throws for an unknown name. */
export function namedConnectionConfig(name: string): ResolvedNamedConnection {
  const value = source?.connections()?.[name]

  if (!isNamedConnectionEntry(name, value)) {
    const known = Object.keys(namedConnections())
    throw new NamedConnectionError(
      BUILTIN_CONNECTIONS.has(name)
        ? `[database] "${name}" is a built-in connection; query the default connection through \`db\` directly.`
        : `[database] No named connection "${name}" in config/database.ts${known.length ? ` (defined: ${known.join(', ')})` : ''}.`,
    )
  }

  return resolveNamedConnection(name, value)
}

/** Whether `name` is a named connection that refuses writes. */
export function isReadOnlyConnection(name: string): boolean {
  try {
    return namedConnectionConfig(name).readonly
  }
  catch {
    return false
  }
}

/* -------------------------------------------------------------------------- */
/* Statement classification                                                    */
/* -------------------------------------------------------------------------- */

const LEADING_NOISE = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/
/** Words that make a WITH, EXPLAIN-less statement a write wherever they appear outside literals. */
const WRITE_KEYWORD = /\b(?:INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX|GRANT|REVOKE|MERGE|COPY|CALL|DO|SET|LOCK|EXECUTE)\b/i
const TRANSACTION_CONTROL = /^(?:BEGIN(?:\s+(?:DEFERRED|TRANSACTION|WORK))?|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|START\s+TRANSACTION)\b/i
const MUTATING_PRAGMA = /\b(?:wal_checkpoint|incremental_vacuum|optimize|shrink_memory)\b/i

function stripLiterals(statement: string): string {
  let out = ''
  let i = 0
  const len = statement.length

  while (i < len) {
    const ch = statement[i]!
    const next = statement[i + 1]

    // Line comment: -- ...\n
    if (ch === '-' && next === '-') {
      const nl = statement.indexOf('\n', i + 2)
      out += ' '
      if (nl === -1)
        break

      i = nl + 1
      continue
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      const end = statement.indexOf('*/', i + 2)
      out += ' '
      if (end === -1)
        break

      i = end + 2
      continue
    }

    // Single-quoted string literal (handles '' and \' escapes)
    if (ch === '\'') {
      out += '\'\''
      i += 1

      while (i < len) {
        const c = statement[i]!

        if (c === '\\' && i + 1 < len) {
          i += 2
          continue
        }

        if (c === '\'') {
          if (statement[i + 1] === '\'') {
            i += 2
            continue
          }

          i += 1
          break
        }

        i += 1
      }
      continue
    }

    // Double-quoted identifier (handles "" escapes)
    if (ch === '"') {
      out += '""'
      i += 1

      while (i < len) {
        const c = statement[i]!

        if (c === '"') {
          if (statement[i + 1] === '"') {
            i += 2
            continue
          }

          i += 1
          break
        }

        i += 1
      }
      continue
    }

    // Backtick-quoted identifier (handles `` escapes)
    if (ch === '`') {
      out += '``'
      i += 1

      while (i < len) {
        const c = statement[i]!

        if (c === '`') {
          if (statement[i + 1] === '`') {
            i += 2
            continue
          }

          i += 1
          break
        }

        i += 1
      }
      continue
    }

    // PostgreSQL dollar-quoted literal: $tag$...$tag$
    if (ch === '$') {
      const match = /^\$[A-Za-z_0-9]*\$/.exec(statement.slice(i))

      if (match) {
        const tag = match[0]
        const close = statement.indexOf(tag, i + tag.length)
        out += '\'\''
        if (close === -1)
          break

        i = close + tag.length
        continue
      }
    }

    out += ch
    i += 1
  }

  return out
}

/**
 * Whether a statement only reads. Conservative: anything it cannot show to be
 * a read counts as a write, so an unfamiliar statement is refused on a
 * read-only connection rather than let through on a guess.
 */
export function isReadOnlyStatement(statement: string): boolean {
  const text = stripLiterals(statement.replace(LEADING_NOISE, '')).trim().replace(/;+\s*$/, '').trim()
  if (text === '')
    return true
  if (text.includes(';'))
    return false

  const keyword = /^[a-z]+/i.exec(text)?.[0]?.toUpperCase()

  switch (keyword) {
    case 'SELECT':
    case 'VALUES':
    case 'WITH':
    case 'EXPLAIN':
    case 'SHOW':
    case 'DESCRIBE':
      return !WRITE_KEYWORD.test(text)
    case 'PRAGMA':
      // `PRAGMA x` and `PRAGMA x(arg)` read; `PRAGMA x = y` and maintenance pragmas mutate.
      return !text.includes('=') && !MUTATING_PRAGMA.test(text)
    default:
      return TRANSACTION_CONTROL.test(text) && !/\b(?:IMMEDIATE|EXCLUSIVE)\b/i.test(text) && !WRITE_KEYWORD.test(text)
  }
}

/* -------------------------------------------------------------------------- */
/* Opening                                                                     */
/* -------------------------------------------------------------------------- */

const PRAGMA_NAME = /^[a-z_][a-z0-9_]*$/i

/** The PRAGMA statements a connection's config asks for, in order. */
export function pragmaStatements(connection: Pick<NamedConnectionOptions, 'pragmas' | 'readonly' | 'immutable'>): string[] {
  const statements: string[] = []
  const pragmas = { ...(connection.pragmas ?? {}) }
  if ((connection.readonly || connection.immutable) && !('query_only' in pragmas))
    pragmas.query_only = true

  for (const [name, value] of Object.entries(pragmas)) {
    if (!PRAGMA_NAME.test(name))
      throw new NamedConnectionError(`[database] Invalid PRAGMA name "${name}".`)

    const rendered = typeof value === 'boolean'
      ? (value ? 'ON' : 'OFF')
      : typeof value === 'number'
        ? String(Math.trunc(value))
        : /^[a-z0-9_.-]+$/i.test(value) ? value : `'${value.replace(/'/g, '\'\'')}'`
    statements.push(`PRAGMA ${name} = ${rendered}`)
  }

  return statements
}

/** The filename SQLite is opened with: a `file:` URI when `immutable` is asked for. */
export function sqliteFilename(database: string, immutable?: boolean): string {
  // `encodeURI` leaves `?` and `#` alone, and in a URI they would end the path.
  return immutable ? `file:${encodeURI(database).replace(/[?#]/g, encodeURIComponent)}?immutable=1` : database
}

/**
 * Open a SQLite file synchronously with a named connection's options.
 *
 * For code that wants `bun:sqlite` itself rather than the query builder: a
 * worker thread holding prepared statements over a large read-only data
 * file, so synchronous reads under load never block the main event loop.
 *
 * ```ts
 * // address-store.worker.ts
 * import config from '~/config/database'
 * import { openSqliteFile } from '@stacksjs/database'
 *
 * const store = openSqliteFile(config.connections.addresses)
 * const byStreet = store.query('SELECT entries FROM streets WHERE id = ?')
 * ```
 */
export function openSqliteFile(options: Omit<NamedConnectionOptions, 'driver'> & { driver?: 'sqlite' }): SqliteDatabase {
  const resolved = resolveNamedConnection('sqlite-file', { ...options, driver: 'sqlite' })
  // `SQLITE_OPEN_URI`, so `immutable=1` is read wherever SQLite was built
  // without URI filenames on by default (Bun's own build on Linux).
  const database = resolved.immutable
    ? new SqliteDatabase(sqliteFilename(resolved.database!, true), sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI)
    : new SqliteDatabase(resolved.database!, resolved.readonly ? { readonly: true } : { create: true, readwrite: true })

  try {
    if (!resolved.readonly && !resolved.immutable) {
      const explicitKeys = new Set(Object.keys(resolved.pragmas ?? {}).map(k => k.toLowerCase()))
      if (!explicitKeys.has('foreign_keys'))
        database.run('PRAGMA foreign_keys = ON;')
      if (!explicitKeys.has('busy_timeout'))
        database.run('PRAGMA busy_timeout = 5000;')
    }

    for (const statement of pragmaStatements(resolved))
      database.run(statement)
  }
  catch (error) {
    database.close()
    throw error
  }

  return database
}

function networkUrl(connection: ResolvedNamedConnection): string {
  if (connection.url)
    return connection.url

  const scheme = connection.driver === 'mysql' ? 'mysql' : 'postgres'
  const auth = connection.username
    ? `${encodeURIComponent(connection.username)}:${encodeURIComponent(connection.password ?? '')}@`
    : ''
  const port = connection.port ?? (connection.driver === 'mysql' ? 3306 : 5432)
  const rawHost = connection.host ?? '127.0.0.1'
  const authority = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost
  return `${scheme}://${auth}${authority}:${port}/${encodeURIComponent(connection.database ?? '')}`
}

/**
 * The database a network connection names, from its own field or its URL's
 * path. Passed to Bun SQL beside the URL, because Bun lets PGDATABASE and
 * MYSQL_DATABASE in the environment override the database a URL names.
 */
export function networkDatabase(connection: ResolvedNamedConnection): string | undefined {
  if (connection.database)
    return connection.database
  if (!connection.url)
    return undefined

  const path = decodeURIComponent(new URL(connection.url).pathname.slice(1))
  return path || undefined
}

/**
 * Open a driver handle for a connection. Construction is synchronous (Bun SQL
 * connects lazily); `ready` settles once the PRAGMAs have run and the handle
 * has answered, and every statement routed to the handle waits for it.
 */
function openHandle(connection: ResolvedNamedConnection): Handle {
  const sql = connection.driver === 'sqlite'
    ? new SQL({
        adapter: 'sqlite',
        // A plain path: Bun SQL reads a `?` in the filename as its own query
        // string, so `immutable=1` cannot reach SQLite on this path.
        filename: connection.database!,
        readonly: connection.readonly,
        create: !connection.readonly,
      } as ConstructorParameters<typeof SQL>[0])
    // Bun's PGDATABASE/MYSQL_DATABASE defaults otherwise override the URL path.
    // On Postgres read-only pools, pass pool-wide `default_transaction_read_only: 'on'`
    // so EVERY pooled socket enforces read-only, not just the one socket that ran `ready`.
    : new SQL({
        url: networkUrl(connection),
        database: networkDatabase(connection),
        ...(connection.driver === 'postgres' && connection.readonly
          ? { connection: { default_transaction_read_only: 'on' } }
          : {}),
        ...(connection.driver === 'mysql' && connection.readonly
          ? {
              onconnect: (conn: { unsafe?: (s: string) => Promise<unknown> }) => {
                void conn?.unsafe?.('SET SESSION TRANSACTION READ ONLY')?.catch?.(() => {})
              },
            }
          : {}),
      } as ConstructorParameters<typeof SQL>[0])
  const ready = (async () => {
    if (connection.driver === 'sqlite') {
      for (const statement of pragmaStatements(connection))
        await sql.unsafe(statement)
    }
    else if (connection.readonly) {
      await sql.unsafe(
        connection.driver === 'mysql'
          ? 'SET SESSION TRANSACTION READ ONLY'
          : 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY',
      )
    }
    // Prove the handle answers before anything relies on it.
    await sql.unsafe('SELECT 1')
  })()
  ready.catch(() => {})
  return { sql, ready, inflight: 0 }
}

/* -------------------------------------------------------------------------- */
/* Registry                                                                    */
/* -------------------------------------------------------------------------- */

interface Handle {
  sql: SQL
  ready: Promise<void>
  inflight: number
  drained?: () => void
}

interface ConnectionState {
  config: ResolvedNamedConnection
  signature: string
  current: Handle | undefined
  builder: ReturnType<typeof createQueryBuilder>
  /** Swaps queue behind one another so two reopens cannot interleave. */
  swapping: Promise<void>
  /** The synchronous `bun:sqlite` handle prepared statements run on, opened on first `prepare`. */
  syncDb?: SqliteDatabase
  /** Bumped by every reopen, so prepared statements know to re-prepare on the new file. */
  generation: number
}

const states = new Map<string, ConnectionState>()

function signatureOf(connection: ResolvedNamedConnection): string {
  return JSON.stringify(connection)
}

/**
 * Close a synchronous handle. `close(false)` defers until the statements
 * prepared on it are finalized, so one held across a reopen is not cut off.
 */
function retireSync(state: ConnectionState): void {
  const previous = state.syncDb
  state.syncDb = undefined
  state.generation++
  previous?.close(false)
}

async function retire(handle: Handle): Promise<void> {
  await handle.ready.catch(() => {})
  if (handle.inflight > 0)
    await new Promise<void>((resolve) => { handle.drained = resolve })
  await handle.sql.close()
}

function track<T>(handle: Handle, query: T): T {
  if (!query || (typeof query !== 'object' && typeof query !== 'function'))
    return query

  const settle = () => {
    handle.inflight--
    if (handle.inflight === 0)
      handle.drained?.()
  }
  // Bun SQL queries run when first awaited (or `.execute()`d), so that is when
  // the handle is in use; count from there until the result settles.
  let counted = false
  const begin = <R>(run: () => Promise<R>): Promise<R> => {
    if (!counted) {
      counted = true
      handle.inflight++
      return handle.ready.then(run).finally(settle)
    }

    return handle.ready.then(run)
  }
  return new Proxy(query as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop === 'then' && typeof value === 'function') {
        return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          begin(() => Promise.resolve({ then: (value as (...a: unknown[]) => unknown).bind(target) } as PromiseLike<unknown>)).then(onFulfilled, onRejected)
      }

      if (prop === 'execute' && typeof value === 'function')
        return (...args: unknown[]) => begin(() => Promise.resolve((value as (...a: unknown[]) => unknown).apply(target, args)))

      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as T
}

/**
 * The driver connection the builder holds. It forwards every statement to
 * whichever handle is current when the statement is issued, so swapping the
 * handle never requires a new builder, and refuses writes on a read-only
 * connection before they reach the driver.
 */
function connectionFacade(state: ConnectionState): unknown {
  const guard = (statement: string) => {
    if (state.config.readonly && !isReadOnlyStatement(statement))
      throw new ReadOnlyConnectionError(state.config.name, statement)
  }
  type SqlCallable = ((_strings: unknown, ..._values: unknown[]) => unknown) & {
    unsafe: (_text: string, _params?: unknown[]) => unknown
  }
  type Target = () => { sql: SqlCallable, handle?: Handle }
  const wrap = (target: Target): unknown => {
    const call = (strings: unknown, ...values: unknown[]) => {
      if (Array.isArray(strings) && 'raw' in (strings as object))
        guard((strings as unknown as string[]).join('?'))
      const { sql, handle } = target()
      const query = sql(strings, ...values)
      return handle ? track(handle, query) : query
    }
    return new Proxy(call, {
      get(_target, prop) {
        if (prop === 'unsafe') {
          return (text: string, params?: unknown[]) => {
            guard(text)
            const { sql, handle } = target()
            const query = sql.unsafe(text, params)
            return handle ? track(handle, query) : query
          }
        }
        // The builder's own lifetime calls must not close a handle shared
        // with the registry; `closeNamedConnections()` owns that.
        if (prop === 'close' || prop === 'end')
          return async () => {}

        const { sql } = target()
        const value = Reflect.get(sql, prop)
        if (typeof value !== 'function')
          return value

        if (prop === 'begin' || prop === 'transaction') {
          // Statements inside a transaction run on the transaction's own
          // connection; guard it the same way and enforce read-only on MySQL.
          return (...args: unknown[]) => {
            const callback = args.findIndex(arg => typeof arg === 'function')

            if (callback >= 0) {
              const original = args[callback] as (tx: unknown) => unknown
              args[callback] = async (tx: unknown) => {
                if (state.config.readonly && state.config.driver === 'mysql') {
                  try {
                    await (tx as { unsafe?: (s: string) => Promise<unknown> }).unsafe?.('SET TRANSACTION READ ONLY')
                  }
                  catch { /* MySQL may disallow changing mode after BEGIN; statement guard still enforces read-only */ }
                }

                return await original(wrap(() => ({ sql: tx as SqlCallable })))
              }
            }

            return (value as (...a: unknown[]) => unknown).apply(sql, args)
          }
        }

        return (value as (...a: unknown[]) => unknown).bind(sql)
      },
    })
  }
  return wrap(() => {
    const handle = ensureOpen(state)
    return { sql: handle.sql, handle }
  })
}

/** Builder entry points that only ever write. Refused up front on a read-only connection. */
const WRITE_BUILDER_METHODS = new Set([
  'insertInto',
  'updateTable',
  'deleteFrom',
  'create',
  'createMany',
  'insertOrIgnore',
  'insertGetId',
  'updateOrInsert',
  'upsert',
  'save',
  'remove',
])

function guardBuilder(state: ConnectionState, builder: ReturnType<typeof createQueryBuilder>): ReturnType<typeof createQueryBuilder> {
  if (!state.config.readonly)
    return builder

  return new Proxy(builder as object, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && WRITE_BUILDER_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          throw new ReadOnlyConnectionError(state.config.name, `${prop}(${typeof args[0] === 'string' ? args[0] : ''})`)
        }
      }

      return Reflect.get(target, prop, receiver)
    },
  }) as ReturnType<typeof createQueryBuilder>
}

function assertDialect(connection: ResolvedNamedConnection): void {
  const dialect = source?.dialect() ?? 'sqlite'
  if (dialect !== connection.driver) {
    throw new NamedConnectionError(
      `[database] Connection "${connection.name}" uses ${connection.driver}, but the query builder renders ${dialect} SQL for the default connection. `
      + 'A named connection must currently speak the default connection\'s SQL dialect.',
    )
  }
}

function stateFor(name: string): ConnectionState {
  const config = namedConnectionConfig(name)
  const signature = signatureOf(config)
  const existing = states.get(name)
  if (existing && existing.signature === signature)
    return existing

  assertDialect(config)

  if (existing?.current) {
    // The config changed under a live connection: retire the old handle once
    // its queries have settled; the next access opens the new one.
    void retire(existing.current).catch(error => console.error(`[database] Failed to close connection "${name}": ${(error as Error).message}`))
  }

  if (existing)
    retireSync(existing)

  const state = createState(config)
  states.set(name, state)
  return state
}

function createState(config: ResolvedNamedConnection): ConnectionState {
  const state = {
    config,
    signature: signatureOf(config),
    current: undefined,
    swapping: Promise.resolve(),
    generation: 0,
  } as unknown as ConnectionState
  state.builder = guardBuilder(state, loadQueryBuilder().createQueryBuilder({ sql: connectionFacade(state) as never }))
  return state
}

function ensureOpen(state: ConnectionState): Handle {
  if (!state.current) {
    const handle = openHandle(state.config)
    state.current = handle
    // A handle that never became ready is dropped, so the next statement
    // tries again instead of failing forever on, say, a file not yet there.
    handle.ready.catch(() => {
      if (state.current === handle)
        state.current = undefined
      void Promise.resolve(handle.sql.close()).catch(() => {})
    })
  }

  return state.current
}

/**
 * Open a named connection, applying its PRAGMAs, and resolve once it answers.
 * Call it at boot for each connection the app relies on, so a missing data
 * file fails the start rather than the first request.
 */
export async function openConnection(name: string): Promise<void> {
  await ensureOpen(stateFor(name)).ready
}

/**
 * The query builder bound to a named connection: `db.connection('addresses')`.
 *
 * The handle opens on first use if {@link openConnection} has not already
 * opened it, and statements wait for its PRAGMAs. On a read-only connection
 * every write entry point, and every raw statement that is not a read, throws
 * {@link ReadOnlyConnectionError} without reaching the driver.
 */
export function namedConnection(name: string): ReturnType<typeof createQueryBuilder> {
  return stateFor(name).builder
}

/**
 * Swap the database behind a named connection: a new data-file release, say.
 *
 * The replacement is opened, given its PRAGMAs and checked before anything is
 * routed to it. Statements issued after this resolves run on the new handle;
 * statements already running on the old one finish there, and the old handle
 * closes once the last of them settles, so no query fails across the swap.
 *
 * `database` replaces the configured path for this process; omit it to reopen
 * the same file (after replacing it on disk atomically, for instance).
 */
export async function reopenConnection(name: string, overrides: { database?: string } = {}): Promise<void> {
  await reopenState(stateFor(name), overrides)
}

async function reopenState(state: ConnectionState, overrides: { database?: string }): Promise<void> {
  const swap = state.swapping.then(async () => {
    const next: ResolvedNamedConnection = overrides.database
      ? { ...state.config, database: overrides.database, path: undefined }
      : state.config
    const handle = openHandle(next)

    try {
      await handle.ready
    }
    catch (error) {
      await Promise.resolve(handle.sql.close()).catch(() => {})
      throw error
    }

    const previous = state.current
    state.config = next
    state.current = handle
    // Prepared statements re-prepare on the new file at their next call.
    retireSync(state)
    if (previous)
      await retire(previous)
  })
  state.swapping = swap.catch(() => {})
  await swap
}

async function closeState(state: ConnectionState): Promise<void> {
  await state.swapping
  const handle = state.current
  state.current = undefined
  retireSync(state)
  if (handle)
    await retire(handle)
}

/* -------------------------------------------------------------------------- */
/* Prepared statements                                                         */
/* -------------------------------------------------------------------------- */

export interface PreparedStatementOptions {
  /**
   * Answer INTEGER columns as `bigint`, so 64-bit ids round-trip exactly.
   * Without it SQLite integers above 2^53 lose precision as JavaScript numbers.
   */
  safeIntegers?: boolean
}

/**
 * A statement prepared once on a SQLite connection and run synchronously:
 * the path for hot lookups, where the query builder's per-call work would
 * dominate (stacksjs/stacks#3630). Parameters bind positionally (`?`) or by
 * name (`$id`), as in `bun:sqlite`.
 *
 * After the connection is reopened (a new data-file release), the next call
 * re-prepares on the new file; nothing has to be prepared again by hand.
 */
export interface SqlitePreparedStatement<Row = Record<string, unknown>> {
  readonly sql: string
  /** The first row, or `null`. */
  get: (...params: SQLQueryBindings[]) => Row | null
  /** Every row. */
  all: (...params: SQLQueryBindings[]) => Row[]
  /** Every row as an array of column values, in select order. */
  values: (...params: SQLQueryBindings[]) => unknown[][]
  /** Rows one at a time, for large results. */
  iterate: (...params: SQLQueryBindings[]) => IterableIterator<Row>
  /** Run a write. Refused at prepare time on a read-only connection. */
  run: (...params: SQLQueryBindings[]) => { changes: number, lastInsertRowid: number | bigint }
  /** Release the statement now rather than when it is garbage collected. */
  finalize: () => void
}

function syncHandle(state: ConnectionState): SqliteDatabase {
  const { driver, ...config } = state.config
  if (driver !== 'sqlite')
    throw new NamedConnectionError(`[database] Connection "${config.name}" uses ${driver}; prepared statements run on SQLite connections only. Use the query builder.`)

  state.syncDb ??= openSqliteFile(config)
  return state.syncDb
}

function prepareOn<Row>(state: ConnectionState, sql: string, options: PreparedStatementOptions = {}): SqlitePreparedStatement<Row> {
  // Refused before it reaches SQLite, with the connection's name, like the
  // builder's writes; `query_only` refuses it in the engine as well.
  if (state.config.readonly && !isReadOnlyStatement(sql))
    throw new ReadOnlyConnectionError(state.config.name, sql)

  let statement: Statement<Row, SQLQueryBindings[]> | undefined
  let generation = -1
  const current = (): Statement<Row, SQLQueryBindings[]> => {
    if (!statement || generation !== state.generation) {
      statement = syncHandle(state).prepare<Row, SQLQueryBindings[]>(sql)
      if (options.safeIntegers)
        statement.safeIntegers(true)
      generation = state.generation
    }

    return statement
  }
  // Prepared now, so a typo fails where it is written rather than at first use.
  current()
  return {
    sql,
    get: (...params) => current().get(...params),
    all: (...params) => current().all(...params),
    values: (...params) => current().values(...params) as unknown[][],
    iterate: (...params) => current().iterate(...params),
    run: (...params) => current().run(...params),
    finalize: () => {
      statement?.finalize()
      statement = undefined
    },
  }
}

/**
 * Prepare a statement on a named SQLite connection, to run synchronously:
 *
 * ```ts
 * const byId = prepareStatement<{ hn: Uint8Array }>('addresses', 'SELECT hn FROM street WHERE id = ?', { safeIntegers: true })
 * const row = byId.get(id) // no await
 * ```
 *
 * On a read-only connection, a statement that writes throws
 * {@link ReadOnlyConnectionError}. Statements survive {@link reopenConnection}.
 */
export function prepareStatement<Row = Record<string, unknown>>(name: string, sql: string, options?: PreparedStatementOptions): SqlitePreparedStatement<Row> {
  return prepareOn<Row>(stateFor(name), sql, options)
}

/** A connection owned by its creator rather than the `config/database.ts` registry. */
export interface StandaloneConnection {
  /** The query builder bound to this connection, guarded when read-only. */
  readonly builder: ReturnType<typeof createQueryBuilder>
  /** Resolves once the handle is open, its PRAGMAs applied. */
  ready: () => Promise<void>
  /** Swap the file or database behind the builder; see {@link reopenConnection}. */
  reopen: (overrides?: { database?: string }) => Promise<void>
  /** A synchronous prepared statement on this connection (SQLite only); see {@link prepareStatement}. */
  prepare: <Row = Record<string, unknown>>(sql: string, options?: PreparedStatementOptions) => SqlitePreparedStatement<Row>
  /** Close the handle once running queries settle. */
  close: () => Promise<void>
}

/**
 * Open a connection from options rather than from `config/database.ts`, with
 * the same read-only guard, PRAGMAs and atomic reopen as a named connection.
 * Behind `createSqliteDatabase(path, { connection: { readonly: true } })`.
 */
export function createConnection(name: string, options: NamedConnectionOptions): StandaloneConnection {
  const config = resolveNamedConnection(name, options)
  assertDialect(config)
  const state = createState(config)
  return {
    builder: state.builder,
    ready: async () => { await ensureOpen(state).ready },
    reopen: (overrides = {}) => reopenState(state, overrides),
    prepare: (sql, options) => prepareOn(state, sql, options),
    close: () => closeState(state),
  }
}

/** Close every named connection, waiting for running queries to settle. */
export async function closeNamedConnections(): Promise<void> {
  const open = [...states.values()]
  states.clear()
  const results = await Promise.allSettled(open.map(closeState))
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => r.reason)
  if (errors.length)
    throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Failed to close named connections')
}
