import type { SerializeOptions, TinkerErrorValue, TinkerModelRelation, TinkerValue } from './serialize'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { instrumentMagicComments } from './magic'
import { relationsOf, serialize, serializeThrown, TinkerPreview } from './serialize'
import { settleTopLevel, unsettleText } from './settle'

/**
 * A tinker session: one booted app, many evaluations, state kept between them.
 *
 * The old tinker wrote the snippet to a file in the project and ran a fresh
 * `bun` on it, so nothing survived from one run to the next, a snippet with
 * two statements was a syntax error, and the caller learned only an exit code.
 * A session evaluates in its own process instead. Declarations are hoisted to
 * globals by Bun's REPL transform, so `const user = await User.find(1)` in one
 * run is still `user` in the next, and each run reports what happened as
 * frames: output, logs, queries, dumps, then a typed result or an error.
 *
 * A promise at the top level of a snippet is waited for (see settle.ts), so
 * `const user = User.find(1)` binds the row as well: a query reads the way it
 * does in every other tinker tool, and `await` is only needed inside a
 * function.
 */

// eslint-disable-next-line ts/no-empty-object-type
export type TinkerLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'log' | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
export type TinkerQueryKind = 'select' | 'insert' | 'update' | 'delete' | 'ddl' | 'transaction' | 'other' | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
export type TinkerRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'ANY' | (string & {})

export type TinkerExplainDialect = 'sqlite' | 'postgres' | 'mysql' | 'unknown'

export type TinkerFeatureSource = 'override' | 'config' | 'env' | 'runtime' | 'database'

export type TinkerFrame =
  | { type: 'stdout' | 'stderr', id: string, text: string }
  | { type: 'log', id: string, level: TinkerLogLevel, message: string, timestamp: string, context?: TinkerValue }
  | { type: 'query', id: string, sql: string, params?: TinkerValue, kind?: TinkerQueryKind, durationMs?: number, rowCount?: number, error?: string }
  | { type: 'dump', id: string, value: TinkerValue }
  /** A magic comment's answer: the value at that line, or the milliseconds the run had taken when it got there. */
  | { type: 'probe', id: string, line: number, kind: 'value', value: TinkerValue }
  | { type: 'probe', id: string, line: number, kind: 'time', ms: number }
  | { type: 'result', id: string, value: TinkerValue, durationMs: number, sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }
  | { type: 'error', id: string, error: TinkerErrorValue, phase: 'parse' | 'run', diagnostics?: TinkerDiagnostic[], durationMs: number, sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }
  | { type: 'cancelled', id: string }
  | { type: 'done', id: string, ok: boolean, sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }

export interface TinkerDiagnostic {
  message: string
  line?: number
  column?: number
  lineText?: string
}

export interface TinkerPanelSection {
  title?: string
  rows: Array<[string, string]>
}

export interface TinkerPanel {
  title: string
  sections: TinkerPanelSection[]
}

export interface TinkerDriver {
  name?: string
  boot?: () => Promise<void> | void
  globals?: () => Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined
  panels?: () => Promise<TinkerPanel[] | null | undefined> | TinkerPanel[] | null | undefined
}

export interface TinkerDriverInfo {
  name: string
  hasPanels: boolean
  path: string
}

export interface TinkerRouteInfo {
  method: TinkerRouteMethod
  path: string
  name?: string
  middleware?: string[]
}

export interface TinkerTableColumn {
  name: string
  type: string
  nullable?: boolean
  primaryKey?: boolean
  defaultValue?: unknown
}

export interface TinkerTableSchema {
  name: string
  columns: TinkerTableColumn[]
  rowCount?: number
}

export type TinkerCompletionKind = 'global' | 'model' | 'method' | 'property' | 'variable' | 'keyword'

export interface TinkerCompletionItem {
  label: string
  kind: TinkerCompletionKind
  detail?: string
}

export interface TinkerSqlOptions {
  /** Wrap execution in a database transaction that ALWAYS rolls back on completion or error. */
  sandbox?: boolean
  /** Reject non-read SQL statements and enable read-only database mode where supported. */
  readOnly?: boolean
}

export interface TinkerSqlResult {
  rows: Record<string, unknown>[]
  columns: string[]
  durationMs: number
  sandboxed?: boolean
  rolledBack?: boolean
  readOnly?: boolean
}

export interface TinkerExplainResult {
  dialect: TinkerExplainDialect
  query: string
  plan: Record<string, unknown>[]
  durationMs: number
}

export interface TinkerFailedJob {
  id: string | number
  queue?: string
  name?: string
  payload?: unknown
  error?: string
  failedAt?: string
}

export interface TinkerQueueStatus {
  driver: string
  pending: number
  processing?: number
  delayed?: number
  failed: number
  deadLetter?: number
  queues: Array<{ name: string, pending: number, failed?: number }>
  recentFailed: TinkerFailedJob[]
}

export interface TinkerCacheEntry {
  key: string
  value?: unknown
  ttl?: number | null
  redacted?: boolean
}

export interface TinkerCacheOptions {
  key?: string
  prefix?: string
  limit?: number
}

export interface TinkerCacheInspection {
  driver: string
  key?: string
  prefix?: string
  found?: boolean
  entries: TinkerCacheEntry[]
  truncated?: boolean
}

export interface TinkerFeatureFlag {
  name: string
  enabled: boolean
  source: TinkerFeatureSource
  value?: unknown
  description?: string
}

export const DEFAULT_MAX_OUTPUT_BYTES: number = 2 * 1024 * 1024

export interface TinkerSessionInfo {
  cwd: string
  /** Whether the Stacks app context (config overrides, models, framework globals) was booted. */
  booted: boolean
  bun: string
  /** What could not be loaded during boot. A session still starts without them. */
  warnings: string[]
}

export interface TinkerSessionOptions extends SerializeOptions {
  /** The project to run in. The process changes into it. Default: the current directory. */
  cwd?: string
  /**
   * Boot the Stacks app before the first evaluation: config overrides, then
   * models, jobs and framework helpers as globals. `false` gives a bare Bun
   * session (the sandbox). A function replaces the boot entirely, which is how
   * a driver for another kind of project plugs in. Default `true`.
   */
  boot?: boolean | (() => Promise<void> | void)
  /** Extra names to put on `globalThis` for the session. */
  globals?: Record<string, unknown>
  /** Turn magic comments into probe frames (see magic.ts). Default `true`. */
  magic?: boolean
  /**
   * Wait for promises at the top level of a snippet (see settle.ts), so a
   * query needs no `await` there. `false` leaves a promise a promise, as plain
   * JavaScript would. Default `true`.
   */
  settle?: boolean
  /** Receives every frame as it happens, for streaming. `evaluate` also returns them. */
  onFrame?: (frame: TinkerFrame) => void
  /** Optional database handle for `sql()` and `schema()` (overrides global/default DB). */
  db?: unknown
  /** Optional config object for `config()` and `panels()` (overrides global/default config). */
  config?: Record<string, unknown>
  /** Optional route provider for `routes()` (overrides `@stacksjs/router`). */
  routes?: TinkerRouteInfo[] | (() => Promise<TinkerRouteInfo[]> | TinkerRouteInfo[])
  /** Optional queue provider for `queue()` introspection. */
  queue?: TinkerQueueStatus | ((limit?: number) => Promise<TinkerQueueStatus> | TinkerQueueStatus)
  /** Optional cache store or provider for `cache()` introspection. */
  cache?: Record<string, unknown> | ((options?: TinkerCacheOptions) => Promise<TinkerCacheInspection> | TinkerCacheInspection)
  /** Optional feature flag provider for `features()` introspection. */
  features?: TinkerFeatureFlag[] | (() => Promise<TinkerFeatureFlag[]> | TinkerFeatureFlag[])
  /** Per-run byte cap for captured stdout/stderr before emitting `[output truncated]`. Default: 2 MiB. */
  maxOutputBytes?: number
}

export interface TinkerEvaluationBase {
  id: string
  /** Whether the run executed inside sandbox (always-rollback) mode. */
  sandboxed?: boolean
  /** Whether the sandbox transaction was rolled back. */
  rolledBack?: boolean
  /** Whether the run executed with read-only database enforcement. */
  readOnly?: boolean
  frames: TinkerFrame[]
  durationMs: number
}

export type TinkerEvaluation =
  | (TinkerEvaluationBase & {
    ok: true
    /** Always false or omitted when evaluation succeeded. */
    cancelled?: false
    /** The value of the last expression, when the run succeeded. Not serialized. */
    value?: unknown
    thrown?: undefined
  })
  | (TinkerEvaluationBase & {
    ok: false
    /** Whether the run ended because `cancel()` aborted it. */
    cancelled?: boolean
    value?: undefined
    /** What was thrown, when it did not. */
    thrown?: unknown
  })

/** One model the app knows, as a relation graph and a completion list need it. */
export interface TinkerModelSummary {
  name: string
  table?: string
  primaryKey?: string
  attributes: string[]
  relations: TinkerModelRelation[]
}

/**
 * The models reachable as globals in this process. After a Stacks boot that
 * is every model the app loaded; in a bare session it is none.
 */
export function listModels(): TinkerModelSummary[] {
  const models: TinkerModelSummary[] = []
  const seen = new Set<string>()

  for (const name of Object.getOwnPropertyNames(globalThis)) {
    let candidate: unknown

    try {
      candidate = (globalThis as Record<string, unknown>)[name]
    }
    catch {
      continue
    }

    if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function'))
      continue

    const getDefinition = (candidate as { getDefinition?: unknown }).getDefinition
    if (typeof getDefinition !== 'function')
      continue

    let definition: Record<string, unknown> | undefined

    try {
      definition = getDefinition.call(candidate) as Record<string, unknown>
    }
    catch {
      continue
    }

    if (!definition || typeof definition.name !== 'string' || seen.has(definition.name))
      continue

    seen.add(definition.name)
    models.push({
      name: definition.name,
      ...(typeof definition.table === 'string' ? { table: definition.table } : {}),
      ...(typeof definition.primaryKey === 'string' ? { primaryKey: definition.primaryKey } : {}),
      attributes: definition.attributes && typeof definition.attributes === 'object' ? Object.keys(definition.attributes) : [],
      relations: relationsOf(definition),
    })
  }

  return models.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * The `preview` global: turn a mail or markup into a value the result panel
 * shows as a rendered page.
 */
function previewHelpers(): Record<string, (...args: never[]) => unknown> {
  return {
    /** Show a string of HTML as a page. */
    html(html: string, title?: string): TinkerPreview {
      return new TinkerPreview('html', String(html), title)
    },
    /** Render a mail template from resources/emails by name, with its variables. */
    async mail(name: string, variables: Record<string, unknown> = {}): Promise<TinkerPreview> {
      const emailModule = '@stacksjs/email'
      const { templateByName } = await import(emailModule)
      const rendered = await templateByName(name, { variables }) as { html?: string, text?: string }
      if (!rendered?.html)
        throw new Error(`No mail template named "${name}" rendered. Templates live in resources/emails.`)

      return new TinkerPreview('mail', rendered.html, name, rendered.text)
    },
  } as Record<string, (...args: never[]) => unknown>
}

export interface TinkerEvaluateOptions {
  id?: string
  /** Overrides the session's `settle` for this run. */
  settle?: boolean
  /** Wrap execution in a database transaction that always rolls back on completion/error. */
  sandbox?: boolean
  /** Enable read-only database enforcement for this run. */
  readOnly?: boolean
}

export interface TinkerSession {
  info: TinkerSessionInfo
  /** The models this session can see. */
  models: () => TinkerModelSummary[]
  evaluate: (code: string, options?: TinkerEvaluateOptions) => Promise<TinkerEvaluation>
  /** Discover and boot `.tinkerbelle/driver.{ts,js}` in the session directory. */
  loadDriver: (options?: { reload?: boolean }) => Promise<TinkerDriverInfo | null>
  /** Build native Stacks App/Services/Runtime panels plus any panels from the booted driver. */
  panels: () => Promise<TinkerPanel[]>
  /** Introspect registered routes from `@stacksjs/router` if available. */
  routes: () => Promise<TinkerRouteInfo[]>
  /** Introspect live database tables, columns, and row counts. */
  schema: (table?: string) => Promise<TinkerTableSchema[]>
  /** Return a secret-redacted config snapshot or dot-path section. */
  config: (section?: string) => Promise<unknown>
  /** Return autocompletion items at `cursor` (default end of `code`). */
  complete: (code: string, cursor?: number) => TinkerCompletionItem[]
  /** Reset user-declared session variables without restarting the process. */
  reset: () => void
  /** Execute raw SQL against the active database. */
  sql: (query: string, params?: unknown[], options?: TinkerSqlOptions) => Promise<TinkerSqlResult>
  /** Run EXPLAIN QUERY PLAN (SQLite) or EXPLAIN (Postgres/MySQL) for a read-only SQL query. */
  explain: (query: string, params?: unknown[]) => Promise<TinkerExplainResult>
  /** Inspect queue status: pending/failed/DLQ counts and recent failed jobs. */
  queue: (limit?: number) => Promise<TinkerQueueStatus>
  /** Inspect cache keys/values with secret redaction. */
  cache: (options?: TinkerCacheOptions) => Promise<TinkerCacheInspection>
  /** List active feature flags and overrides. */
  features: () => Promise<TinkerFeatureFlag[]>
  /** Cancel an in-flight evaluation via AbortController. Returns true if an evaluation was cancelled. */
  cancel: (id?: string) => boolean
  /** Detach the console, log and query capture. Globals the snippets declared stay. */
  dispose: () => void
}

/** Thrown by `dd()` to stop a run after dumping. It ends the run cleanly, not the process. */
class TinkerHalt extends Error {
  constructor() {
    super('dd')
    this.name = 'TinkerHalt'
  }
}

/** Thrown internally when an evaluation is cancelled via `session.cancel()`. */
class TinkerCancelled extends Error {
  constructor() {
    super('Evaluation cancelled')
    this.name = 'TinkerCancelled'
  }
}

const RELATIVE_IMPORT = /\bimport\((["'])(\.{1,2}\/[^"']*)\1\)/g

/**
 * Compile a snippet into JavaScript that, evaluated at global scope, runs it
 * and yields `{ value }` for its last expression.
 *
 * Evaluated code has no file, so a relative `import('./app/Actions/Foo')`
 * would resolve against this package instead of the project. Those specifiers
 * are made absolute against the session's directory.
 *
 * With `settle`, promises at the snippet's top level are waited for. The
 * compiled code then calls `__tinkerPending` and `__tinkerTake`, which a
 * session provides.
 */
export function compileSnippet(code: string, cwd: string, sourceName = 'tinker', options: { settle?: boolean } = {}): string {
  const transpiler = new Bun.Transpiler({ loader: 'ts', replMode: true } as ConstructorParameters<typeof Bun.Transpiler>[0])
  const transform = (source: string): string => transpiler.transformSync(source)
    .replace(RELATIVE_IMPORT, (_match, quote: string, specifier: string) => `import(${quote}${resolve(cwd, specifier)}${quote})`)

  let compiled: string | undefined

  if (options.settle) {
    const settled = settleTopLevel(code)

    if (settled.edits.length) {
      try {
        compiled = transform(settled.code)
      }
      catch {
        // Whatever is wrong is reported against the code as it was written,
        // which is what the compile below does.
      }
    }
  }

  return `${compiled ?? transform(code)}\n//# sourceURL=${sourceName}.ts`
}

/** An engine quotes the code it was running in its message. Show the code as it was written. */
function restoreMessage(thrown: unknown): void {
  if (!(thrown instanceof Error))
    return

  try {
    // Leave custom accessors to the serializer. Engine errors use data properties.
    const message = Object.getOwnPropertyDescriptor(thrown, 'message')?.value
    if (typeof message !== 'string' || !message.includes('__tinkerPending('))
      return

    thrown.message = unsettleText(message)
    const stack = Object.getOwnPropertyDescriptor(thrown, 'stack')?.value
    if (typeof stack === 'string')
      thrown.stack = unsettleText(stack)
  }
  catch {
    // A frozen error keeps its message.
  }
}

function parseDiagnostics(thrown: unknown): TinkerDiagnostic[] {
  const list = thrown instanceof AggregateError
    ? thrown.errors
    : [thrown]
  const diagnostics: TinkerDiagnostic[] = []

  for (const item of list) {
    if (!item || typeof item !== 'object')
      continue

    const message = (item as { message?: unknown }).message
    const position = (item as { position?: { line?: number, column?: number, lineText?: string } | null }).position
    diagnostics.push({
      message: typeof message === 'string' ? message : String(item),
      ...(position?.line !== undefined ? { line: position.line } : {}),
      ...(position?.column !== undefined ? { column: position.column } : {}),
      ...(position?.lineText ? { lineText: position.lineText } : {}),
    })
  }

  return diagnostics
}

async function bootStacks(warnings: string[]): Promise<boolean> {
  // Specifiers are held in variables so a bundler leaves them for the app's
  // own install to resolve: this package declares no framework dependency.
  const configModule = '@stacksjs/config'
  const serverModule = '@stacksjs/server'
  let booted = true

  try {
    const { overridesReady } = await import(configModule)
    await overridesReady
  }
  catch (error) {
    booted = false
    warnings.push(`config not loaded: ${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    const { injectGlobalAutoImports } = await import(serverModule)
    await injectGlobalAutoImports()
  }
  catch (error) {
    booted = false
    warnings.push(`models and framework globals not injected: ${error instanceof Error ? error.message : String(error)}`)
  }

  return booted
}

// ============================================================================
// Introspection helpers (panels, config redaction, routes, schema, sql, complete)
// ============================================================================

const CONFIG_REDACTED = '[REDACTED]'
const NON_SECRET_KEY_NAMES = new Set([
  'primarykey',
  'foreignkey',
  'publickey',
  'sortkey',
  'partitionkey',
  'cachekey',
  'routekey',
  'keyprefix',
  'hotkey',
])

function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase()
  if (NON_SECRET_KEY_NAMES.has(lower.replace(/[_-]/g, '')))
    return false
  if (lower === 'key' || lower === 'auth' || lower === 'secret' || lower === 'password' || lower === 'passwd' || lower === 'pwd' || lower === 'token' || lower === 'dsn')
    return true

  return /(?:secret|password|passwd|pwd|token|apikey|api_key|access_key|accesskey|private_key|privatekey|private|credential|signing_key|signingkey|encryption_key|encryptionkey|dsn|connection_string|connectionstring|bearer|jwt|cert|webhook_secret|passphrase)/i.test(key)
    || /(?:^|[_-])key$/i.test(key)
    || /[a-z]Key$/.test(key)
}

function redactUrlCredentials(value: string): string {
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, `$1${CONFIG_REDACTED}$3`)
}

export function redactConfigValue(value: unknown, seen: WeakSet<object> = new WeakSet<object>(), depth = 0): unknown {
  if (depth > 16)
    return '[MaxDepth]'
  if (value === null || value === undefined)
    return value
  if (typeof value === 'string')
    return redactUrlCredentials(value)
  if (typeof value === 'number' || typeof value === 'boolean')
    return value
  if (typeof value === 'bigint')
    return value.toString()
  if (typeof value === 'function')
    return `[Function: ${value.name || 'anonymous'}]`
  if (typeof value !== 'object')
    return String(value)

  if (seen.has(value))
    return '[Circular]'
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (value instanceof RegExp)
    return value.toString()

  seen.add(value)

  try {
    if (Array.isArray(value))
      return value.map(item => redactConfigValue(item, seen, depth + 1))

    const out: Record<string, unknown> = {}

    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (isSecretKey(key)) {
        out[key] = CONFIG_REDACTED
        continue
      }

      let child: unknown

      try {
        child = (value as Record<string, unknown>)[key]
      }
      catch {
        continue
      }

      out[key] = redactConfigValue(child, seen, depth + 1)
    }

    return out
  }
  finally {
    seen.delete(value)
  }
}

function panelText(value: unknown): string {
  if (value === undefined || value === null || value === '')
    return 'not set'

  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    }
    catch {
      return String(value)
    }
  }

  return String(value)
}

function sanitizePanels(raw: unknown): TinkerPanel[] {
  if (!Array.isArray(raw))
    return []

  const panels: TinkerPanel[] = []

  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object' || typeof (item as TinkerPanel).title !== 'string' || !Array.isArray((item as TinkerPanel).sections))
      continue

    panels.push({
      title: panelText((item as TinkerPanel).title).slice(0, 80),
      sections: (item as TinkerPanel).sections.slice(0, 20).map(section => ({
        ...(typeof section?.title === 'string' && section.title ? { title: panelText(section.title).slice(0, 80) } : {}),
        rows: (Array.isArray(section?.rows) ? section.rows : []).slice(0, 200)
          .filter(row => Array.isArray(row) && row.length >= 2)
          .map(row => [panelText(row[0]).slice(0, 120), panelText(row[1]).slice(0, 2000)] as [string, string]),
      })),
    })
  }

  return panels
}

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function lookupConfigPath(root: Record<string, unknown>, section: string): { found: boolean, value: unknown, segments: string[] } {
  const segments = section.trim().replace(/^config\./, '').split('.').filter(Boolean)
  let current: unknown = root

  for (const segment of segments) {
    if (FORBIDDEN_PATH_KEYS.has(segment))
      return { found: false, value: undefined, segments }
    if (!current || typeof current !== 'object' || !(segment in (current as Record<string, unknown>)))
      return { found: false, value: undefined, segments }

    current = (current as Record<string, unknown>)[segment]
  }

  return { found: true, value: current, segments }
}

async function resolveConfigObject(override?: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  if (override)
    return override

  const globalCfg = (globalThis as Record<string, unknown>).config
  if (globalCfg && typeof globalCfg === 'object')
    return globalCfg as Record<string, unknown>

  try {
    const configModule = '@stacksjs/config'
    const mod = await import(configModule) as { config?: Record<string, unknown>, overridesReady?: Promise<unknown> }
    if (mod.overridesReady)
      await mod.overridesReady
    if (mod.config && typeof mod.config === 'object')
      return mod.config
  }
  catch {
    // Config package unavailable in bare sessions.
  }

  return null
}

async function resolveDbHandle(override?: unknown): Promise<unknown> {
  if (override)
    return override

  const globalDb = (globalThis as Record<string, unknown>).db
  if (globalDb)
    return globalDb

  try {
    const dbModule = '@stacksjs/database'
    const mod = await import(dbModule) as { db?: unknown }
    if (mod.db)
      return mod.db
  }
  catch {
    // Database package unavailable in bare sessions.
  }

  return null
}

async function runRawSql(handle: unknown, query: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  if (!handle || (typeof handle !== 'object' && typeof handle !== 'function'))
    throw new Error('No active database connection is available in this tinker session.')

  const candidate = handle as {
    unsafe?: (sql: string, values?: unknown[]) => unknown
    query?: (sql: string) => { all?: (...args: unknown[]) => unknown, run?: (...args: unknown[]) => unknown }
    execute?: (sql: string, values?: unknown[]) => unknown
  }

  let raw: unknown

  if (typeof candidate.unsafe === 'function') {
    const stmt = candidate.unsafe(query, params)

    if (stmt && typeof stmt === 'object' && typeof (stmt as { execute?: unknown }).execute === 'function' && !(stmt instanceof Promise)) {
      raw = await (stmt as { execute: () => Promise<unknown> | unknown }).execute()
    }
    else {
      raw = await stmt
    }
  }
  else if (typeof candidate.query === 'function') {
    const stmt = candidate.query(query)

    if (stmt && typeof stmt === 'object' && typeof stmt.all === 'function') {
      try {
        raw = stmt.all(...params)
      }
      catch (allError) {
        const msg = allError instanceof Error ? allError.message : String(allError)
        // Only fall back to `stmt.run` when `stmt.all` rejected a non-row-returning statement,
        // never on constraint/runtime errors (which would double-execute DML statements).
        if (typeof stmt.run === 'function' && /does not return|no rows|not a query|use run/i.test(msg)) {
          stmt.run(...params)
          raw = []
        }
        else {
          throw allError
        }
      }
    }
    else {
      raw = await stmt
    }
  }
  else if (typeof candidate.execute === 'function') {
    raw = await candidate.execute(query, params)
  }
  else {
    throw new Error('Active database handle does not support raw SQL execution.')
  }

  if (Array.isArray(raw))
    return raw.map(row => (row && typeof row === 'object' ? row as Record<string, unknown> : { value: row }))
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown }).rows))
    return ((raw as { rows: unknown[] }).rows).map(row => (row && typeof row === 'object' ? row as Record<string, unknown> : { value: row }))

  return []
}

async function execControlSql(handle: unknown, sql: string): Promise<void> {
  if (!handle || (typeof handle !== 'object' && typeof handle !== 'function'))
    return

  const candidate = handle as { exec?: (sql: string) => unknown }

  if (typeof candidate.exec === 'function') {
    await candidate.exec(sql)
    return
  }

  await runRawSql(handle, sql)
}

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

const READ_ONLY_LEADING_VERBS = new Set([
  'SELECT',
  'WITH',
  'EXPLAIN',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'VALUES',
  'TABLE',
  'PRAGMA',
])

const SQL_WRITE_VERBS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'MERGE',
  'UPSERT',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'COPY',
  'CALL',
  'EXEC',
  'EXECUTE',
  'LOCK',
  'UNLOCK',
  'COMMIT',
  'ROLLBACK',
  'BEGIN',
  'SAVEPOINT',
  'RELEASE',
])

const SAFE_READ_ONLY_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'TABLE_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'FOREIGN_KEY_CHECK',
  'DATABASE_LIST',
  'COLLATION_LIST',
  'FUNCTION_LIST',
  'MODULE_LIST',
  'PRAGMA_LIST',
  'COMPILE_OPTIONS',
  'INTEGRITY_CHECK',
  'QUICK_CHECK',
  'STATS',
  'FREELIST_COUNT',
  'PAGE_COUNT',
  'PAGE_SIZE',
  'SCHEMA_VERSION',
  'DATA_VERSION',
  'USER_VERSION',
  'APPLICATION_ID',
  'JOURNAL_MODE',
  'SYNCHRONOUS',
  'FOREIGN_KEYS',
  'BUSY_TIMEOUT',
  'CACHE_SIZE',
  'WAL_AUTOCHECKPOINT',
  'QUERY_ONLY',
  'ENCODING',
])

const PRAGMAS_ALLOWING_ARG = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'TABLE_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'FOREIGN_KEY_CHECK',
  'INTEGRITY_CHECK',
  'QUICK_CHECK',
])

const MUTATING_SQL_FUNCTIONS = new Set([
  'PG_ADVISORY_LOCK',
  'PG_ADVISORY_LOCK_SHARED',
  'PG_ADVISORY_XACT_LOCK',
  'PG_ADVISORY_XACT_LOCK_SHARED',
  'PG_TRY_ADVISORY_LOCK',
  'PG_TRY_ADVISORY_LOCK_SHARED',
  'PG_TRY_ADVISORY_XACT_LOCK',
  'PG_TRY_ADVISORY_XACT_LOCK_SHARED',
  'PG_ADVISORY_UNLOCK',
  'PG_ADVISORY_UNLOCK_ALL',
  'PG_ADVISORY_UNLOCK_SHARED',
  'GET_LOCK',
  'RELEASE_LOCK',
  'RELEASE_ALL_LOCKS',
  'SETVAL',
  'NEXTVAL',
  'PG_TERMINATE_BACKEND',
  'PG_CANCEL_BACKEND',
  'LO_IMPORT',
  'LO_EXPORT',
  'LO_UNLINK',
  'PG_RELOAD_CONF',
  'PG_ROTATE_LOGFILE',
])

const TINKER_DOLLAR_TAG_RE = /\$(?:[A-Za-z_]\w*)?\$/y

/**
 * Strip SQL comments (`--`, `#`, `/* ... *\/`) and string/identifier/dollar-quoted
 * literals into a flat token stream so read-only validation cannot be bypassed
 * via comments, quotes, dollar-quoting, backslash escapes, or stacked queries.
 */
function tokenizeSqlForGuard(
  sql: string,
  allowBackslashEscape = false,
): { tokens: string[], hasMultipleStatements: boolean, hasAssignment: boolean } {
  const tokens: string[] = []
  let hasMultipleStatements = false
  let hasAssignment = false
  let seenSemicolon = false
  let i = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]!
    const next = sql[i + 1]

    // Whitespace
    if (/\s/.test(ch)) {
      i++
      continue
    }
    // Line comment -- ... or MySQL # ...
    if ((ch === '-' && next === '-') || ch === '#') {
      i += ch === '#' ? 1 : 2
      while (i < len && sql[i] !== '\n') i++
      continue
    }
    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      continue
    }
    // Semicolon statement terminator
    if (ch === ';') {
      seenSemicolon = true
      i++
      continue
    }

    if (seenSemicolon)
      hasMultipleStatements = true

    // Postgres dollar-quoted string $$...$$ or $tag$...$tag$
    if (ch === '$') {
      TINKER_DOLLAR_TAG_RE.lastIndex = i
      const dollar = TINKER_DOLLAR_TAG_RE.exec(sql)

      if (dollar) {
        const tag = dollar[0]
        const closeIdx = sql.indexOf(tag, i + tag.length)
        i = closeIdx === -1 ? len : closeIdx + tag.length
        tokens.push('__STR__')
        continue
      }
    }

    // Single-quoted string literal (including Postgres E'...' escape strings)
    if (ch === '\'') {
      const prev = i > 0 ? sql[i - 1] : ''
      const beforePrev = i > 1 ? sql[i - 2] : ''
      const isPgEscape = (prev === 'E' || prev === 'e') && !/[\w$]/.test(beforePrev ?? '')
      const useBackslash = allowBackslashEscape || isPgEscape
      i++

      while (i < len) {
        if (useBackslash && sql[i] === '\\' && i + 1 < len) {
          i += 2
          continue
        }

        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2
          continue
        }

        if (sql[i] === '\'') {
          i++
          break
        }

        i++
      }

      tokens.push('__STR__')
      continue
    }
    // Double-quoted or backtick identifier (or MySQL double-quoted string literal)
    if (ch === '"' || ch === '`') {
      const quote = ch
      const useBackslash = allowBackslashEscape && quote === '"'
      i++
      let rawIdent = ''

      while (i < len) {
        if (useBackslash && sql[i] === '\\' && i + 1 < len) {
          rawIdent += sql[i + 1]!
          i += 2
          continue
        }

        if (sql[i] === quote && sql[i + 1] === quote) {
          rawIdent += quote
          i += 2
          continue
        }

        if (sql[i] === quote) {
          i++
          break
        }

        rawIdent += sql[i]!
        i++
      }

      tokens.push(useBackslash ? '__STR__' : `__IDENT__:${rawIdent.toUpperCase()}`)
      continue
    }
    // Assignment / equals sign (used by PRAGMA x = y)
    if (ch === '=') {
      hasAssignment = true
      tokens.push('=')
      i++
      continue
    }
    // Word token
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      while (i < len && /[\w$]/.test(sql[i]!)) i++
      tokens.push(sql.slice(start, i).toUpperCase())
      continue
    }

    tokens.push(ch)
    i++
  }

  return { tokens, hasMultipleStatements, hasAssignment }
}

function validateTokenStreamReadOnly(
  tokens: string[],
  hasMultipleStatements: boolean,
  hasAssignment: boolean,
): void {
  if (!tokens.length)
    throw new Error('Read-only mode requires a non-empty SQL query.')
  if (hasMultipleStatements)
    throw new Error('Read-only mode rejects multi-statement SQL queries.')

  // Skip leading opening parentheses such as `(SELECT 1)`
  let firstIdx = 0
  while (firstIdx < tokens.length && tokens[firstIdx] === '(') firstIdx++
  const leading = tokens[firstIdx]
  if (!leading || !READ_ONLY_LEADING_VERBS.has(leading))
    throw new Error(`Read-only mode rejects non-read SQL statement: ${leading ?? 'UNKNOWN'}`)

  if (leading === 'PRAGMA') {
    if (hasAssignment)
      throw new Error('Read-only mode rejects mutating PRAGMA statement with assignment.')
    // Support optional `schema.pragma_name` prefix, and enforce strict read-only allowlist.
    let nameIdx = firstIdx + 1
    if (tokens[nameIdx + 1] === '.')
      nameIdx += 2
    const pragmaName = tokens[nameIdx]
    if (!pragmaName || !SAFE_READ_ONLY_PRAGMAS.has(pragmaName))
      throw new Error(`Read-only mode rejects mutating PRAGMA statement: ${pragmaName ?? ''}`.trim())

    const nextTok = tokens[nameIdx + 1]
    if (nextTok === '(' && !PRAGMAS_ALLOWING_ARG.has(pragmaName))
      throw new Error(`Read-only mode rejects mutating PRAGMA call: ${pragmaName}`)
    if (nextTok !== undefined && nextTok !== '(')
      throw new Error(`Read-only mode rejects mutating PRAGMA syntax: ${pragmaName}`)

    return
  }

  // Reject any embedded write verb, locking clause, mutating function, writable CTE, or EXPLAIN ANALYZE
  for (let i = firstIdx; i < tokens.length; i++) {
    const tok = tokens[i]!
    const identName = tok.startsWith('__IDENT__:') ? tok.slice('__IDENT__:'.length) : tok
    if (SQL_WRITE_VERBS.has(tok))
      throw new Error(`Read-only mode rejects mutating SQL verb: ${tok}`)
    if (MUTATING_SQL_FUNCTIONS.has(identName) && tokens[i + 1] === '(')
      throw new Error(`Read-only mode rejects mutating SQL function: ${identName}`)
    if (leading === 'EXPLAIN' && tok === 'ANALYZE')
      throw new Error('Read-only mode rejects EXPLAIN ANALYZE because it executes the statement.')
    if (tok === 'FOR' && (tokens[i + 1] === 'UPDATE' || tokens[i + 1] === 'SHARE' || tokens[i + 1] === 'NO' || tokens[i + 1] === 'KEY'))
      throw new Error('Read-only mode rejects row-locking FOR UPDATE/SHARE clauses.')
    if (tok === 'LOCK' && tokens[i + 1] === 'IN' && tokens[i + 2] === 'SHARE')
      throw new Error('Read-only mode rejects LOCK IN SHARE MODE clauses.')

    if (tok === 'INTO' && i > firstIdx && tokens[i - 1] !== 'INSERT') {
      // Block `SELECT ... INTO new_table` table creation in Postgres/MSSQL
      throw new Error('Read-only mode rejects SELECT ... INTO statements.')
    }
  }
}

/**
 * Validate that a SQL statement is strictly read-only.
 * Checks both standard-SQL and MySQL-backslash-escape lexing so dialect-specific
 * escaping cannot smuggle stacked statements or write verbs past the guard.
 */
export function assertReadOnlySql(query: string): void {
  const std = tokenizeSqlForGuard(query, false)
  validateTokenStreamReadOnly(std.tokens, std.hasMultipleStatements, std.hasAssignment)

  if (query.includes('\\')) {
    const mysql = tokenizeSqlForGuard(query, true)
    validateTokenStreamReadOnly(mysql.tokens, mysql.hasMultipleStatements, mysql.hasAssignment)
  }
}

interface DbGuardHandle {
  handle: unknown
  sandboxed: boolean
  rolledBack: boolean
  readOnly: boolean
  cleanup: () => Promise<void>
}

async function enterDbGuards(handle: unknown, opts: { sandbox?: boolean, readOnly?: boolean }): Promise<DbGuardHandle> {
  const sandbox = opts.sandbox === true
  const readOnly = opts.readOnly === true
  const state: DbGuardHandle = {
    handle,
    sandboxed: sandbox,
    rolledBack: false,
    readOnly,
    cleanup: async () => {},
  }

  if (!sandbox && !readOnly)
    return state

  if (!handle) {
    if (sandbox)
      state.rolledBack = true
    return state
  }

  // Reserve a dedicated connection from a pool when supported so BEGIN / SET TRANSACTION READ ONLY / ROLLBACK
  // all execute on the exact same physical connection.
  let activeHandle: unknown = handle
  let releaseReserved: (() => void | Promise<void>) | undefined
  const poolCandidate = handle as { reserve?: () => Promise<unknown>, connect?: () => Promise<unknown> }

  if (typeof poolCandidate.reserve === 'function') {
    const reserved = await poolCandidate.reserve() as { release?: () => void | Promise<void> }
    if (!reserved)
      throw new Error('Could not reserve a dedicated database connection for guarded execution.')

    activeHandle = reserved
    releaseReserved = typeof reserved.release === 'function' ? () => reserved.release!() : undefined
  }

  state.handle = activeHandle

  let usedSavepoint = false
  let txStarted = false
  let sqliteQueryOnlyPrev: number | null = null
  let setSqliteQueryOnly = false
  let txReadOnlyApplied = false
  let isSqlite = false

  if (readOnly) {
    try {
      const prevRows = await runRawSql(activeHandle, 'PRAGMA query_only')
      const prevVal = prevRows[0] ? Number(Object.values(prevRows[0])[0] ?? 0) : 0
      sqliteQueryOnlyPrev = Number.isFinite(prevVal) ? prevVal : 0
      isSqlite = true
    }
    catch {
      isSqlite = false
    }
  }

  // Start BEGIN/SAVEPOINT BEFORE enabling SQLite PRAGMA query_only = ON so sandbox+readOnly works cleanly.
  if (sandbox || (readOnly && !isSqlite)) {
    try {
      await execControlSql(activeHandle, 'BEGIN')
      txStarted = true
    }
    catch (error) {
      const msg = error instanceof Error ? error.message : String(error)

      if (/transaction/i.test(msg)) {
        try {
          await execControlSql(activeHandle, 'SAVEPOINT __tinker_sandbox')
          usedSavepoint = true
          txStarted = true
        }
        catch {
          // Handle does not support transactions/savepoints.
        }
      }
    }

    if (readOnly && !isSqlite && txStarted) {
      try {
        await execControlSql(activeHandle, 'SET TRANSACTION READ ONLY')
        txReadOnlyApplied = true
      }
      catch {
        // Dialect does not support SET TRANSACTION READ ONLY.
      }
    }
  }

  if (readOnly && isSqlite) {
    try {
      await execControlSql(activeHandle, 'PRAGMA query_only = ON')
      setSqliteQueryOnly = true
    }
    catch {
      setSqliteQueryOnly = false
    }
  }

  // Fail closed if the requested DB guard could not be activated on a live handle,
  // rather than allowing permanent writes while claiming sandboxed/readOnly success.
  if (sandbox && !txStarted) {
    if (setSqliteQueryOnly) {
      try {
        await execControlSql(activeHandle, sqliteQueryOnlyPrev ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF')
      }
      catch {}
    }

    if (releaseReserved) {
      try { await releaseReserved() } catch {}
    }

    throw new Error('Sandbox mode failed to start a rollback transaction/savepoint on the database handle.')
  }

  if (readOnly && !setSqliteQueryOnly && !txReadOnlyApplied) {
    if (txStarted) {
      try {
        await execControlSql(activeHandle, usedSavepoint ? 'ROLLBACK TO SAVEPOINT __tinker_sandbox' : 'ROLLBACK')
      }
      catch {}
    }

    if (releaseReserved) {
      try { await releaseReserved() } catch {}
    }

    throw new Error('Read-only mode failed to activate database-level read-only enforcement on this handle.')
  }

  state.cleanup = async () => {
    // Restore PRAGMA query_only BEFORE rolling back so SQLite rollback/release never hits query_only restrictions.
    if (setSqliteQueryOnly) {
      try {
        await execControlSql(activeHandle, sqliteQueryOnlyPrev ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF')
      }
      catch {
        // Best-effort restore.
      }
    }

    if (txStarted) {
      try {
        if (usedSavepoint) {
          await execControlSql(activeHandle, 'ROLLBACK TO SAVEPOINT __tinker_sandbox')
          await execControlSql(activeHandle, 'RELEASE SAVEPOINT __tinker_sandbox')
        }
        else {
          await execControlSql(activeHandle, 'ROLLBACK')
        }

        if (sandbox)
          state.rolledBack = true
      }
      catch {
        // Rollback failed; do not falsely claim `rolledBack: true`.
      }
    }

    if (releaseReserved) {
      try {
        await releaseReserved()
      }
      catch {
        // Best-effort release.
      }
    }
  }

  return state
}

function isSecretCacheKey(key: string): boolean {
  if (isSecretKey(key))
    return true

  const parts = key.split(/[:./\-_\s]+/).filter(Boolean)

  for (const part of parts) {
    if (isSecretKey(part))
      return true
    if (/^(?:session|sessions|cookie|cookies|otp|mfa|totp|oauth|refresh)$/i.test(part))
      return true
  }

  return false
}

const MODEL_STATIC_METHODS = [
  'all',
  'find',
  'findOrFail',
  'findMany',
  'first',
  'firstOrFail',
  'where',
  'whereIn',
  'create',
  'update',
  'delete',
  'count',
  'exists',
  'paginate',
  'orderBy',
  'latest',
  'oldest',
  'limit',
  'with',
  'pluck',
] as const

const JS_KEYWORDS = [
  'await',
  'async',
  'const',
  'let',
  'var',
  'function',
  'class',
  'return',
  'import',
  'new',
  'typeof',
  'instanceof',
  'true',
  'false',
  'null',
  'undefined',
  'try',
  'catch',
  'finally',
  'throw',
  'if',
  'else',
  'for',
  'while',
  'switch',
] as const

function isModelLike(value: unknown): boolean {
  if (!value || (typeof value !== 'object' && typeof value !== 'function'))
    return false

  return typeof (value as { getDefinition?: unknown }).getDefinition === 'function'
}

function collectPropertyCompletions(target: unknown, memberPrefix: string): TinkerCompletionItem[] {
  if (target === null || target === undefined)
    return []

  const boxed = Object(target) as Record<string, unknown>
  const items = new Map<string, TinkerCompletionItem>()
  const lowerPrefix = memberPrefix.toLowerCase()

  const addKey = (key: string, kind: 'method' | 'property', detail?: string): void => {
    if (key.startsWith('__tinker') || key === '__proto__' || key === 'constructor' || items.has(key))
      return
    if (memberPrefix && !key.toLowerCase().startsWith(lowerPrefix))
      return

    items.set(key, { label: key, kind, ...(detail ? { detail } : {}) })
  }

  // Own enumerable & non-enumerable properties on the target
  let current: object | null = boxed
  let depth = 0

  while (current && current !== Object.prototype && depth < 6) {
    for (const key of Object.getOwnPropertyNames(current)) {
      if (/^\d+$/.test(key))
        continue

      const desc = Object.getOwnPropertyDescriptor(current, key)
      if (!desc)
        continue

      let kind: 'method' | 'property' = 'property'
      let detail: string | undefined

      if ('value' in desc) {
        if (typeof desc.value === 'function') {
          kind = 'method'
          detail = 'method'
        }
        else {
          detail = typeof desc.value
        }
      }
      else if (desc.get) {
        detail = 'getter'
      }

      addKey(key, kind, detail)
    }

    current = Object.getPrototypeOf(current)
    depth++
  }

  // Augment Stacks ORM model constructors with standard static query methods
  if (isModelLike(target)) {
    for (const method of MODEL_STATIC_METHODS)
      addKey(method, 'method', 'model query')
  }

  return [...items.values()].sort((a, b) => {
    const aExact = memberPrefix ? (a.label.startsWith(memberPrefix) ? 0 : 1) : 0
    const bExact = memberPrefix ? (b.label.startsWith(memberPrefix) ? 0 : 1) : 0
    return (aExact - bExact) || a.label.localeCompare(b.label)
  })
}

function resolveSafeChain(segments: string[], root: Record<string, unknown>): unknown {
  let current: unknown = root

  for (const segment of segments) {
    if (current === null || current === undefined)
      return undefined
    if (FORBIDDEN_PATH_KEYS.has(segment))
      return undefined

    try {
      const obj = Object(current) as Record<string, unknown>
      current = Reflect.get(obj, segment)
    }
    catch {
      return undefined
    }
  }

  return current
}

/** How long a snippet waits for work its model writes left running. */
const MODEL_WORK_LIMIT_MS = 5000
const CONSOLE_STDOUT = ['log', 'info', 'debug', 'dir', 'table'] as const
const CONSOLE_STDERR = ['warn', 'error', 'trace'] as const

export async function createTinkerSession(options: TinkerSessionOptions = {}): Promise<TinkerSession> {
  const cwd = options.cwd ? (isAbsolute(options.cwd) ? options.cwd : resolve(process.cwd(), options.cwd)) : process.cwd()
  const previousCwd = process.cwd()
  if (cwd !== previousCwd)
    process.chdir(cwd)

  const serializeOptions: SerializeOptions = { limits: options.limits, describers: options.describers }
  const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)
  const warnings: string[] = []
  const detach: Array<() => void> = []
  detach.push(() => process.chdir(previousCwd))

  interface RunContext {
    id: string
    sink: TinkerFrame[]
    started: number
    outputBytes: number
    outputTruncated: boolean
  }

  const runStorage = new AsyncLocalStorage<RunContext>()
  let currentId = 'boot'
  let sink: TinkerFrame[] | undefined
  let runStarted = performance.now()

  const activeId = (): string => runStorage.getStore()?.id ?? currentId
  const activeStarted = (): number => runStorage.getStore()?.started ?? runStarted

  const emit = (frame: TinkerFrame): void => {
    const ctx = runStorage.getStore()
    if (ctx && 'id' in frame && frame.id === ctx.id)
      ctx.sink.push(frame)
    else if (!ctx)
      sink?.push(frame)

    try {
      options.onFrame?.(frame)
    }
    catch {
      // A listener that throws must not take the evaluation down with it.
    }
  }

  const emitOutput = (type: 'stdout' | 'stderr', text: string): void => {
    const ctx = runStorage.getStore()

    if (ctx) {
      if (ctx.outputTruncated)
        return

      const byteLen = Buffer.byteLength(text, 'utf8')

      if (ctx.outputBytes + byteLen > maxOutputBytes) {
        const remaining = Math.max(0, maxOutputBytes - ctx.outputBytes)
        const clipped = remaining > 0
          ? Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8').replace(/\uFFFD+$/, '')
          : ''
        ctx.outputBytes = maxOutputBytes
        ctx.outputTruncated = true
        emit({ type, id: ctx.id, text: `${clipped}${clipped && !clipped.endsWith('\n') ? '\n' : ''}[output truncated]\n` })
        return
      }

      ctx.outputBytes += byteLen
      emit({ type, id: ctx.id, text })
      return
    }

    emit({ type, id: currentId, text })
  }

  // Console and stream capture. Installed for the life of the session rather
  // than per run, with per-eval AsyncLocalStorage scoping so late async
  // timers/promises from an earlier/cancelled run retain their original run ID
  // and never stamp a subsequent run's ID.
  const consoleObject = console as unknown as Record<string, (...args: unknown[]) => void>
  const format = (args: unknown[]): string => args
    .map(arg => typeof arg === 'string' ? arg : Bun.inspect(arg, { depth: 6 }))
    .join(' ')

  for (const [methods, type] of [[CONSOLE_STDOUT, 'stdout'], [CONSOLE_STDERR, 'stderr']] as const) {
    for (const method of methods) {
      const original = consoleObject[method] as (...args: unknown[]) => void
      consoleObject[method] = (...args: unknown[]) => emitOutput(type, `${format(args)}\n`)
      detach.push(() => {
        consoleObject[method] = original
      })
    }
  }

  for (const [stream, type] of [[process.stdout, 'stdout'], [process.stderr, 'stderr']] as const) {
    const original = stream.write
    stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
      emitOutput(type, typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
      const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined
      callback?.()
      return true
    }) as typeof stream.write
    detach.push(() => {
      stream.write = original
    })
  }

  const globals = globalThis as Record<string, unknown>

  function preserveGlobals(keys: string[]): () => void {
    const originals = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globals, key)]))
    return () => {
      for (const [key, descriptor] of originals) {
        if (descriptor)
          Reflect.defineProperty(globals, key, descriptor)
        else
          Reflect.deleteProperty(globals, key)
      }
    }
  }

  detach.push(preserveGlobals([
    'dump', 'dd', 'preview', '__tinkerProbe', '__tinkerPending', '__tinkerTake', '__tinkerTime',
    ...Object.keys(options.globals ?? {}),
  ]))
  globals.dump = (...args: unknown[]): void => {
    const id = activeId()
    for (const arg of args)
      emit({ type: 'dump', id, value: serialize(arg, serializeOptions) })
  }
  globals.dd = (...args: unknown[]): never => {
    (globals.dump as (...inner: unknown[]) => void)(...args)
    throw new TinkerHalt()
  }
  globals.preview = previewHelpers()

  // What magic comments are rewritten into. A probe hands its value straight
  // back, so wrapping an expression in one changes nothing about the code.
  globals.__tinkerProbe = (line: number, value: unknown, pick?: (value: unknown) => unknown): unknown => {
    const id = activeId()
    const report = (shown: unknown): void => emit({ type: 'probe', id, line, kind: 'value', value: serialize(shown, serializeOptions) })

    if (!pick) {
      report(value)
      return value
    }

    try {
      const picked = pick(value)
      if (picked instanceof Promise)
        picked.then(report, error => report(error))
      else
        report(picked)
    }
    catch (error) {
      report(error)
    }

    return value
  }
  // What settle.ts rewrites a top-level expression into: keep the value, say
  // whether it is a promise, hand it back. The value is held only between the
  // two calls, which sit side by side in one expression.
  let held: unknown
  globals.__tinkerPending = (value: unknown): boolean => {
    held = value
    return value instanceof Promise
  }
  globals.__tinkerTake = (): unknown => {
    const value = held
    held = undefined
    return value
  }
  globals.__tinkerTime = (line: number, value?: unknown): unknown => {
    emit({ type: 'probe', id: activeId(), line, kind: 'time', ms: Math.round((performance.now() - activeStarted()) * 100) / 100 })
    return value
  }
  if (options.globals)
    Object.assign(globals, options.globals)

  let booted = false

  if (typeof options.boot === 'function') {
    try {
      await options.boot()
      booted = true
    }
    catch (error) {
      warnings.push(`boot failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  else if (options.boot !== false) {
    booted = await bootStacks(warnings)
  }

  if (booted && options.boot !== false && typeof options.boot !== 'function') {
    // Boot puts the framework's own dump/dd on globalThis. The session's
    // versions report through frames and must not exit the process, so they
    // are put back after it.
    const sessionDump = (...args: unknown[]): void => {
      const id = activeId()
      for (const arg of args)
        emit({ type: 'dump', id, value: serialize(arg, serializeOptions) })
    }
    globals.dump = sessionDump
    globals.dd = (...args: unknown[]): never => {
      sessionDump(...args)
      throw new TinkerHalt()
    }

    const loggingModule = '@stacksjs/logging'
    const queryModule = '@stacksjs/query-builder'

    try {
      const { registerTransport } = await import(loggingModule)
      detach.push(registerTransport({
        name: 'tinker',
        log(record: { level: string, message: string, timestamp: string, context?: unknown }) {
          emit({
            type: 'log',
            id: activeId(),
            level: record.level,
            message: record.message,
            timestamp: record.timestamp,
            ...(record.context ? { context: serialize(record.context, serializeOptions) } : {}),
          })
        },
      }))
    }
    catch (error) {
      warnings.push(`log capture unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }

    try {
      const { registerPersistentQueryHooks } = await import(queryModule)
      detach.push(registerPersistentQueryHooks({
        onQueryEnd(event: { sql: string, params?: unknown[], kind?: string, durationMs: number, rowCount?: number }) {
          emit({
            type: 'query',
            id: activeId(),
            sql: event.sql,
            ...(event.params?.length ? { params: serialize(event.params, serializeOptions) } : {}),
            ...(event.kind ? { kind: event.kind } : {}),
            durationMs: event.durationMs,
            ...(event.rowCount !== undefined ? { rowCount: event.rowCount } : {}),
          })
        },
        onQueryError(event: { sql: string, params?: unknown[], kind?: string, durationMs: number, error: unknown }) {
          emit({
            type: 'query',
            id: activeId(),
            sql: event.sql,
            ...(event.params?.length ? { params: serialize(event.params, serializeOptions) } : {}),
            ...(event.kind ? { kind: event.kind } : {}),
            durationMs: event.durationMs,
            error: event.error instanceof Error ? event.error.message : String(event.error),
          })
        },
      }))
    }
    catch (error) {
      warnings.push(`query capture unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Baseline global keys after boot & initial globals; anything added during
  // evaluations is tracked as a user session variable and cleared on `reset()`.
  const baselineGlobals = new Set<string>(Object.getOwnPropertyNames(globalThis))
  const driverGlobals = new Set<string>()
  let restoreDriver: (() => void) | undefined

  function unloadDriver(): void {
    restoreDriver?.()
    restoreDriver = undefined
    driverGlobals.clear()
    cachedDriver = null
  }

  detach.push(unloadDriver)
  const sessionVariables = new Set<string>()
  let cachedDriver: { driver: TinkerDriver, info: TinkerDriverInfo } | null | undefined

  // Indirect eval runs at global scope, which is what makes the hoisted
  // `var` declarations of one snippet visible to the next.
  const globalEval = eval
  let counter = 0
  let queue: Promise<unknown> = Promise.resolve()
  let activeEval: { id: string, controller: AbortController } | null = null

  /**
   * A model write answers before its search-index update and broadcast have
   * finished. A snippet is done when they are, so what they print belongs to
   * the snippet that caused them and a one-shot run does not exit under them.
   * The time is not the snippet's: `durationMs` is taken first. A failure was
   * logged where it happened, and an index that never answers must not hold
   * the session, hence the limit.
   */
  async function modelWorkSettled(): Promise<void> {
    const settled = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('stacks.orm.modelWorkSettled')]
    if (typeof settled !== 'function') return

    let limit: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      (settled as () => Promise<void>)().catch(() => {}),
      new Promise<void>((resolve) => { limit = setTimeout(resolve, MODEL_WORK_LIMIT_MS) }),
    ])
    clearTimeout(limit)
  }

  function recordNewSessionVariables(before: Set<string>): void {
    for (const key of Object.getOwnPropertyNames(globalThis)) {
      if (before.has(key) || baselineGlobals.has(key) || driverGlobals.has(key) || key.startsWith('__tinker'))
        continue

      sessionVariables.add(key)
    }
  }

  async function run(
    code: string,
    id: string,
    settle: boolean,
    runOptions: { sandbox?: boolean, readOnly?: boolean } = {},
  ): Promise<TinkerEvaluation> {
    const frames: TinkerFrame[] = []
    const started = performance.now()
    const ctx: RunContext = { id, sink: frames, started, outputBytes: 0, outputTruncated: false }
    sink = frames
    currentId = id
    runStarted = started
    const elapsed = (): number => Math.round((performance.now() - started) * 100) / 100
    const sandbox = runOptions.sandbox === true
    const readOnly = runOptions.readOnly === true

    return runStorage.run(ctx, async () => {
      let compiled: string

      try {
        compiled = compileSnippet(options.magic === false ? code : instrumentMagicComments(code).code, cwd, `tinker-${id}`, { settle })
      }
      catch (thrown) {
        const durationMs = elapsed()
        const meta = {
          ...(sandbox ? { sandboxed: true, rolledBack: true } : {}),
          ...(readOnly ? { readOnly: true } : {}),
        }
        emit({ type: 'error', id, phase: 'parse', error: serializeThrown(thrown, serializeOptions), diagnostics: parseDiagnostics(thrown), durationMs, ...meta })
        emit({ type: 'done', id, ok: false, ...meta })
        sink = undefined
        return { id, ok: false, thrown, frames, durationMs, ...meta }
      }

      const controller = new AbortController()
      activeEval = { id, controller }
      globals.__tinkerAbortSignal = controller.signal
      if (sandbox)
        globals.__tinkerSandbox = true
      if (readOnly)
        globals.__tinkerReadOnly = true
      const beforeKeys = new Set<string>(Object.getOwnPropertyNames(globalThis))

      const handle = (sandbox || readOnly) ? await resolveDbHandle(options.db) : null
      let dbGuard: DbGuardHandle = {
        handle,
        sandboxed: false,
        rolledBack: false,
        readOnly: false,
        cleanup: async () => {},
      }

      let removeAbortListener: (() => void) | undefined
      const abortPromise = new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => {
          reject(new TinkerCancelled())
        }
        if (controller.signal.aborted) {
          onAbort()
          return
        }

        controller.signal.addEventListener('abort', onAbort, { once: true })
        removeAbortListener = () => controller.signal.removeEventListener('abort', onAbort)
      })

      try {
        dbGuard = await enterDbGuards(handle, { sandbox, readOnly })
        const evalPromise = Promise.resolve().then(() => globalEval(compiled) as Promise<{ value?: unknown } | undefined> | { value?: unknown } | undefined)
        // Prevent unhandled rejection if the eval promise rejects after cancellation.
        evalPromise.catch(() => {})
        const outcome = await Promise.race([evalPromise, abortPromise])
        recordNewSessionVariables(beforeKeys)
        const value = outcome?.value
        const durationMs = elapsed()
        await modelWorkSettled()
        await dbGuard.cleanup()
        const meta = {
          ...(dbGuard.sandboxed ? { sandboxed: true, rolledBack: dbGuard.rolledBack } : {}),
          ...(dbGuard.readOnly ? { readOnly: true } : {}),
        }
        emit({ type: 'result', id, value: serialize(value, serializeOptions), durationMs, ...meta })
        emit({ type: 'done', id, ok: true, ...meta })
        return { id, ok: true, value, frames, durationMs, ...meta }
      }
      catch (thrown) {
        recordNewSessionVariables(beforeKeys)
        const durationMs = elapsed()
        held = undefined
        await dbGuard.cleanup()
        const meta = {
          ...(dbGuard.sandboxed ? { sandboxed: true, rolledBack: dbGuard.rolledBack } : {}),
          ...(dbGuard.readOnly ? { readOnly: true } : {}),
        }

        if (thrown instanceof TinkerCancelled || controller.signal.aborted) {
          emit({ type: 'cancelled', id })
          emit({ type: 'done', id, ok: false, ...meta })
          return { id, ok: false, cancelled: true, frames, durationMs, ...meta }
        }

        if (thrown instanceof TinkerHalt) {
          emit({ type: 'result', id, value: { t: 'undefined' }, durationMs, ...meta })
          emit({ type: 'done', id, ok: true, ...meta })
          return { id, ok: true, frames, durationMs, ...meta }
        }

        restoreMessage(thrown)
        emit({ type: 'error', id, phase: 'run', error: serializeThrown(thrown, serializeOptions), durationMs, ...meta })
        emit({ type: 'done', id, ok: false, ...meta })
        return { id, ok: false, thrown, frames, durationMs, ...meta }
      }
      finally {
        removeAbortListener?.()
        if (activeEval?.id === id)
          activeEval = null
        delete globals.__tinkerAbortSignal
        delete globals.__tinkerSandbox
        delete globals.__tinkerReadOnly
        sink = undefined
      }
    })
  }

  async function loadDriver(driverOptions: { reload?: boolean } = {}): Promise<TinkerDriverInfo | null> {
    if (!driverOptions.reload && cachedDriver !== undefined)
      return cachedDriver ? cachedDriver.info : null

    const candidates = ['.tinkerbelle/driver.ts', '.tinkerbelle/driver.js']
      .map(rel => join(cwd, rel))
    const filePath = candidates.find(candidate => existsSync(candidate))

    if (!filePath) {
      unloadDriver()
      return null
    }

    if (driverOptions.reload) {
      try {
        const req = createRequire(filePath)
        delete req.cache[filePath]
      }
      catch {
        // Ignore cache invalidation errors on non-standard module loaders.
      }
    }

    const specifier = driverOptions.reload
      ? `${pathToFileURL(filePath).href}?t=${Date.now()}`
      : pathToFileURL(filePath).href
    const loaded = await import(specifier) as { default?: TinkerDriver } & TinkerDriver
    const driver = (loaded.default ?? loaded) as TinkerDriver

    if (typeof driver.boot === 'function')
      await driver.boot()

    const provided = await driver.globals?.()
    const entries = provided && typeof provided === 'object' ? Object.entries(provided) : []
    // Keep the working driver in place until its replacement has booted.
    unloadDriver()
    restoreDriver = preserveGlobals(['__tinkerbelleDriver', ...entries.map(([key]) => key)])

    for (const [key, value] of entries) {
      globals[key] = value
      driverGlobals.add(key)
    }

    globals.__tinkerbelleDriver = driver

    const info: TinkerDriverInfo = {
      name: typeof driver.name === 'string' ? driver.name : '',
      hasPanels: typeof driver.panels === 'function',
      path: filePath,
    }
    cachedDriver = { driver, info }
    return info
  }

  async function panels(): Promise<TinkerPanel[]> {
    const result: TinkerPanel[] = []
    const cfg = await resolveConfigObject(options.config)
    const app = cfg?.app as Record<string, unknown> | undefined

    if (app && typeof app === 'object') {
      const appRows: Array<[string, unknown]> = [
        ['Name', app.name],
        ['Environment', app.env],
        ['URL', app.url],
        ['Debug', app.debug],
        ['Timezone', app.timezone],
      ]
      const dbCfg = cfg?.database as Record<string, unknown> | undefined
      const cacheCfg = cfg?.cache as Record<string, unknown> | undefined
      const queueCfg = cfg?.queue as Record<string, unknown> | undefined
      const emailCfg = cfg?.email as Record<string, unknown> | undefined
      const searchCfg = cfg?.searchEngine as Record<string, unknown> | undefined
      const storageCfg = cfg?.storage as Record<string, unknown> | undefined
      const filesystemsCfg = cfg?.filesystems as Record<string, unknown> | undefined

      const services: Array<[string, unknown]> = [
        ['Database', dbCfg?.default],
        ['Cache', cacheCfg?.driver ?? cacheCfg?.default],
        ['Queue', queueCfg?.default ?? queueCfg?.driver],
        ['Mail', emailCfg?.default ?? emailCfg?.driver],
        ['Search', searchCfg?.driver],
        ['Storage', storageCfg?.driver ?? filesystemsCfg?.default],
      ].filter(row => row[1] !== undefined) as Array<[string, unknown]>

      const sections: TinkerPanelSection[] = [{
        title: 'Application',
        rows: appRows
          .filter(row => row[1] !== undefined)
          .map(row => [row[0], panelText(row[1])] as [string, string]),
      }]

      if (services.length > 0) {
        sections.push({
          title: 'Services',
          rows: services.map(row => [row[0], panelText(row[1])] as [string, string]),
        })
      }

      result.push({ title: 'App', sections })
    }

    result.push({
      title: 'Runtime',
      sections: [{
        rows: [
          ['Bun', Bun.version],
          ['Platform', `${process.platform} ${process.arch}`],
          ['Directory', cwd],
          ['Process', String(process.pid)],
        ],
      }],
    })

    const driver = cachedDriver?.driver ?? (globals.__tinkerbelleDriver as TinkerDriver | undefined)

    if (driver && typeof driver.panels === 'function') {
      const driverPanels = await driver.panels()
      for (const panel of sanitizePanels(driverPanels))
        result.push(panel)
    }

    return result
  }

  async function routes(): Promise<TinkerRouteInfo[]> {
    if (options.routes) {
      return typeof options.routes === 'function' ? await options.routes() : options.routes
    }

    let rawRoutes: unknown[] | undefined
    const globalRoute = globals.route as { routes?: unknown[], getRoutes?: () => unknown[] } | undefined

    if (globalRoute && Array.isArray(globalRoute.routes)) {
      rawRoutes = globalRoute.routes
    }
    else if (globalRoute && typeof globalRoute.getRoutes === 'function') {
      rawRoutes = globalRoute.getRoutes()
    }
    else {
      try {
        const routerModule = '@stacksjs/router'
        const mod = await import(routerModule) as { route?: { routes?: unknown[], getRoutes?: () => unknown[] } }
        if (mod.route && Array.isArray(mod.route.routes))
          rawRoutes = mod.route.routes
        else if (mod.route && typeof mod.route.getRoutes === 'function')
          rawRoutes = mod.route.getRoutes()
      }
      catch {
        return []
      }
    }

    if (!Array.isArray(rawRoutes))
      return []

    const normalized: TinkerRouteInfo[] = []

    for (const entry of rawRoutes) {
      if (!entry || typeof entry !== 'object')
        continue

      const record = entry as Record<string, unknown>
      const method = typeof record.method === 'string'
        ? record.method.toUpperCase()
        : Array.isArray(record.methods)
          ? record.methods.map(m => String(m).toUpperCase()).join('|')
          : 'GET'
      const path = typeof record.path === 'string'
        ? record.path
        : typeof record.url === 'string'
          ? record.url
          : ''
      if (!path)
        continue

      const name = typeof record.name === 'string' && record.name ? record.name : undefined
      const rawMw = record.middleware
      const middleware = Array.isArray(rawMw)
        ? rawMw.map(m => typeof m === 'string' ? m : (typeof m === 'function' ? (m.name || 'anonymous') : String(m))).filter(Boolean)
        : undefined
      normalized.push({
        method,
        path,
        ...(name ? { name } : {}),
        ...(middleware && middleware.length ? { middleware } : {}),
      })
    }

    return normalized
  }

  async function schema(tableFilter?: string): Promise<TinkerTableSchema[]> {
    const handle = await resolveDbHandle(options.db)
    if (!handle)
      return []

    const tables: TinkerTableSchema[] = []

    try {
      // Try SQLite catalog first (Stacks default local DB)
      const tableRows = await runRawSql(
        handle,
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      const tableNames = tableRows
        .map(row => String(row.name ?? ''))
        .filter(name => Boolean(name) && (!tableFilter || name === tableFilter))

      // Avoid expensive serial full-table COUNT(*) scans across large schemas when
      // listing all tables; batch counts in a single UNION ALL for small schemas
      // (or when inspecting a single filtered table).
      const rowCounts = new Map<string, number>()

      if (tableNames.length > 0 && (tableFilter || tableNames.length <= 20)) {
        try {
          const unionSql = tableNames
            .map(n => `SELECT '${n.replace(/'/g, '\'\'')}' AS tbl, COUNT(*) AS cnt FROM ${quoteSqliteIdent(n)}`)
            .join(' UNION ALL ')
          const countRows = await runRawSql(handle, unionSql)

          for (const cr of countRows) {
            const tbl = String(cr.tbl ?? '')
            const cnt = Number(cr.cnt)
            if (tbl && Number.isFinite(cnt))
              rowCounts.set(tbl, cnt)
          }
        }
        catch {
          // Fall back silently if any table is virtual/unreadable.
        }
      }

      for (const name of tableNames) {
        const quoted = quoteSqliteIdent(name)
        const pragmaRows = await runRawSql(handle, `PRAGMA table_info(${quoted})`)
        const columns: TinkerTableColumn[] = pragmaRows.map(col => ({
          name: String(col.name ?? ''),
          type: String(col.type ?? 'TEXT'),
          nullable: Number(col.notnull ?? 0) === 0,
          primaryKey: Number(col.pk ?? 0) > 0,
          ...(col.dflt_value !== undefined && col.dflt_value !== null ? { defaultValue: col.dflt_value } : {}),
        }))
        const rowCount = rowCounts.get(name)
        tables.push({
          name,
          columns,
          ...(rowCount !== undefined ? { rowCount } : {}),
        })
      }

      return tables
    }
    catch {
      // Fall back to ANSI information_schema (Postgres / MySQL) in ONE portable
      // query without dialect-incompatible `?` placeholders or N+1 per-table loops.
      try {
        const tableRows = await runRawSql(
          handle,
          `SELECT table_name AS name FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_name`,
        )
        const tableNames = tableRows
          .map(row => String(row.name ?? row.TABLE_NAME ?? ''))
          .filter(name => Boolean(name) && (!tableFilter || name === tableFilter))
        if (tableNames.length === 0)
          return []

        const allowedTables = new Set(tableNames)
        const colRows = await runRawSql(
          handle,
          `SELECT table_name AS tbl, column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt FROM information_schema.columns WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_name, ordinal_position`,
        )
        const colsByTable = new Map<string, TinkerTableColumn[]>()

        for (const col of colRows) {
          const tbl = String(col.tbl ?? col.TABLE_NAME ?? col.table_name ?? '')
          if (!allowedTables.has(tbl))
            continue

          let list = colsByTable.get(tbl)

          if (!list) {
            list = []
            colsByTable.set(tbl, list)
          }

          list.push({
            name: String(col.name ?? col.COLUMN_NAME ?? ''),
            type: String(col.type ?? col.DATA_TYPE ?? ''),
            nullable: String(col.nullable ?? col.IS_NULLABLE ?? 'YES').toUpperCase() === 'YES',
            ...(col.dflt !== undefined && col.dflt !== null ? { defaultValue: col.dflt } : {}),
          })
        }

        for (const name of tableNames) {
          tables.push({ name, columns: colsByTable.get(name) ?? [] })
        }

        return tables
      }
      catch {
        return []
      }
    }
  }

  async function config(section?: string): Promise<unknown> {
    const cfg = await resolveConfigObject(options.config)
    if (!cfg)
      return section ? undefined : {}
    if (!section || !section.trim())
      return redactConfigValue(cfg)

    const lookup = lookupConfigPath(cfg, section)
    if (!lookup.found)
      return undefined
    if (lookup.segments.some(isSecretKey))
      return CONFIG_REDACTED

    return redactConfigValue(lookup.value)
  }

  function complete(code: string, cursor?: number): TinkerCompletionItem[] {
    const end = cursor === undefined ? code.length : Math.max(0, Math.min(code.length, cursor))
    const before = code.slice(0, end)

    // Match trailing identifier or dotted member chain: e.g. `foo.bar.ba`, `User.`, `myV`
    const chainMatch = /([A-Z_$][\w$]*(?:\.[A-Z_$][\w$]*)*)\.([A-Z_$][\w$]*)?$/i.exec(before)

    if (chainMatch) {
      const baseSegments = chainMatch[1]!.split('.')
      const memberPrefix = chainMatch[2] ?? ''
      const target = resolveSafeChain(baseSegments, globals)
      return collectPropertyCompletions(target, memberPrefix)
    }

    const identMatch = /([A-Z_$][\w$]*)$/i.exec(before)
    const prefix = identMatch ? identMatch[1]! : ''
    const lowerPrefix = prefix.toLowerCase()

    const items = new Map<string, TinkerCompletionItem>()
    const add = (label: string, kind: TinkerCompletionItem['kind'], detail?: string): void => {
      if (label.startsWith('__tinker') || items.has(label))
        return
      if (prefix && !label.toLowerCase().startsWith(lowerPrefix))
        return

      items.set(label, { label, kind, ...(detail ? { detail } : {}) })
    }

    // 1. Models (highest signal)
    for (const model of listModels())
      add(model.name, 'model', model.table ? `model (${model.table})` : 'model')

    // 2. User session variables
    for (const variable of sessionVariables) {
      let detail: string | undefined

      try {
        detail = typeof globals[variable]
      }
      catch {
        detail = undefined
      }

      add(variable, 'variable', detail)
    }

    // 3. Globals
    for (const name of Object.getOwnPropertyNames(globalThis)) {
      if (name.startsWith('__tinker') || items.has(name))
        continue

      let detail: string | undefined

      try {
        const val = globals[name]
        detail = typeof val === 'function' ? 'function' : typeof val
      }
      catch {
        continue
      }

      add(name, 'global', detail)
    }

    // 4. Language keywords
    for (const keyword of JS_KEYWORDS)
      add(keyword, 'keyword')

    const kindRank: Record<TinkerCompletionKind, number> = {
      model: 0,
      variable: 1,
      global: 2,
      method: 3,
      property: 4,
      keyword: 5,
    }

    return [...items.values()].sort((a, b) => {
      const aExact = prefix ? (a.label.startsWith(prefix) ? 0 : 1) : 0
      const bExact = prefix ? (b.label.startsWith(prefix) ? 0 : 1) : 0
      return (aExact - bExact) || (kindRank[a.kind] - kindRank[b.kind]) || a.label.localeCompare(b.label)
    })
  }

  function reset(): void {
    const keysToDelete = new Set([...sessionVariables].filter(key => !driverGlobals.has(key)))

    for (const key of Object.getOwnPropertyNames(globalThis)) {
      if (!baselineGlobals.has(key) && !driverGlobals.has(key) && !key.startsWith('__tinker'))
        keysToDelete.add(key)
    }

    for (const key of keysToDelete) {
      try {
        delete globals[key]
      }
      catch {
        // Ignore non-configurable properties.
      }
    }

    sessionVariables.clear()
    held = undefined
  }

  async function sql(query: string, params: unknown[] = [], sqlOptions: TinkerSqlOptions = {}): Promise<TinkerSqlResult> {
    if (sqlOptions.readOnly)
      assertReadOnlySql(query)
    const handle = await resolveDbHandle(options.db)
    const dbGuard = await enterDbGuards(handle, sqlOptions)
    const started = performance.now()

    try {
      const rows = await runRawSql(dbGuard.handle, query, params)
      const durationMs = Math.round((performance.now() - started) * 100) / 100
      const columnSet = new Set<string>()

      for (const row of rows) {
        for (const key of Object.keys(row))
          columnSet.add(key)
      }

      await dbGuard.cleanup()
      return {
        rows,
        columns: [...columnSet],
        durationMs,
        ...(dbGuard.sandboxed ? { sandboxed: true, rolledBack: dbGuard.rolledBack } : {}),
        ...(dbGuard.readOnly ? { readOnly: true } : {}),
      }
    }
    catch (error) {
      await dbGuard.cleanup()
      throw error
    }
  }

  async function explain(query: string, params: unknown[] = []): Promise<TinkerExplainResult> {
    const stripped = query.trim().replace(/^EXPLAIN(?:\s+QUERY\s+PLAN)?\s+/i, '').trim()
    assertReadOnlySql(stripped)
    const handle = await resolveDbHandle(options.db)
    const dbGuard = await enterDbGuards(handle, { readOnly: true })
    const started = performance.now()

    try {
      let dialect: TinkerExplainResult['dialect'] = 'unknown'
      let plan: Record<string, unknown>[]

      try {
        plan = await runRawSql(dbGuard.handle, `EXPLAIN QUERY PLAN ${stripped}`, params)
        dialect = 'sqlite'
      }
      catch {
        plan = await runRawSql(dbGuard.handle, `EXPLAIN ${stripped}`, params)
        const sample = plan[0] ?? {}
        if ('QUERY PLAN' in sample || 'query plan' in sample)
          dialect = 'postgres'
        else if ('select_type' in sample || 'access_type' in sample || 'possible_keys' in sample)
          dialect = 'mysql'
      }

      const durationMs = Math.round((performance.now() - started) * 100) / 100
      await dbGuard.cleanup()
      return { dialect, query: stripped, plan, durationMs }
    }
    catch (error) {
      await dbGuard.cleanup()
      throw error
    }
  }

  async function inspectQueue(limit = 20): Promise<TinkerQueueStatus> {
    const safeLimit = Math.min(Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 20), 200)
    if (options.queue)
      return typeof options.queue === 'function' ? await options.queue(safeLimit) : options.queue

    const cfg = await resolveConfigObject(options.config)
    const queueCfg = cfg?.queue as Record<string, unknown> | undefined
    const driver = String(queueCfg?.default ?? queueCfg?.driver ?? 'unknown')

    // Check runtime queue object or @stacksjs/queue
    let runtimeQueue = globals.queue as Record<string, unknown> | undefined

    if (!runtimeQueue) {
      try {
        const queueModule = '@stacksjs/queue'
        const mod = await import(queueModule) as { queue?: Record<string, unknown>, Queue?: Record<string, unknown> }
        runtimeQueue = mod.queue ?? mod.Queue
      }
      catch {
        // Queue package unavailable.
      }
    }

    if (runtimeQueue && typeof runtimeQueue.status === 'function') {
      const stats = await (runtimeQueue.status as (n?: number) => Promise<TinkerQueueStatus> | TinkerQueueStatus)(safeLimit)

      if (stats && typeof stats === 'object') {
        return {
          driver: stats.driver || driver,
          pending: Number(stats.pending ?? 0),
          ...(stats.processing !== undefined ? { processing: Number(stats.processing) } : {}),
          ...(stats.delayed !== undefined ? { delayed: Number(stats.delayed) } : {}),
          failed: Number(stats.failed ?? 0),
          ...(stats.deadLetter !== undefined ? { deadLetter: Number(stats.deadLetter) } : {}),
          queues: Array.isArray(stats.queues) ? stats.queues : [],
          recentFailed: Array.isArray(stats.recentFailed)
            ? stats.recentFailed.slice(0, safeLimit).map(item => ({
                ...item,
                ...(item.payload !== undefined ? { payload: redactConfigValue(item.payload) } : {}),
              }))
            : [],
        }
      }
    }

    const status: TinkerQueueStatus = {
      driver,
      pending: 0,
      failed: 0,
      deadLetter: 0,
      queues: [],
      recentFailed: [],
    }

    const handle = await resolveDbHandle(options.db)
    if (!handle)
      return status

    const queuesMap = new Map<string, { name: string, pending: number, failed: number }>()
    const ensureQueue = (name: string) => {
      const key = name || 'default'
      let item = queuesMap.get(key)

      if (!item) {
        item = { name: key, pending: 0, failed: 0 }
        queuesMap.set(key, item)
      }

      return item
    }

    try {
      const grouped = await runRawSql(handle, 'SELECT queue, COUNT(*) AS count FROM jobs GROUP BY queue')

      for (const row of grouped) {
        const count = Number(row.count ?? 0)
        status.pending += count
        ensureQueue(String(row.queue ?? 'default')).pending += count
      }
    }
    catch {
      try {
        const countRows = await runRawSql(handle, 'SELECT COUNT(*) AS count FROM jobs')
        status.pending = Number(countRows[0]?.count ?? 0)
      }
      catch {
        // No jobs table.
      }
    }

    try {
      const failedGrouped = await runRawSql(handle, 'SELECT queue, COUNT(*) AS count FROM failed_jobs GROUP BY queue')

      for (const row of failedGrouped) {
        const count = Number(row.count ?? 0)
        status.failed += count
        ensureQueue(String(row.queue ?? 'default')).failed += count
      }
    }
    catch {
      try {
        const countRows = await runRawSql(handle, 'SELECT COUNT(*) AS count FROM failed_jobs')
        status.failed = Number(countRows[0]?.count ?? 0)
      }
      catch {
        // No failed_jobs table.
      }
    }

    try {
      const recentRows = await runRawSql(
        handle,
        `SELECT * FROM failed_jobs ORDER BY id DESC LIMIT ${safeLimit}`,
      )

      for (const row of recentRows) {
        let payload: unknown = row.payload

        if (typeof payload === 'string') {
          try {
            payload = JSON.parse(payload)
          }
          catch {
            // Keep as raw string.
          }
        }

        status.recentFailed.push({
          id: (row.id as string | number) ?? '',
          ...(row.queue !== undefined ? { queue: String(row.queue) } : {}),
          ...(row.name !== undefined ? { name: String(row.name) } : {}),
          ...(payload !== undefined ? { payload: redactConfigValue(payload) } : {}),
          ...(row.exception !== undefined ? { error: String(row.exception).slice(0, 1000) } : row.error !== undefined ? { error: String(row.error).slice(0, 1000) } : {}),
          ...(row.failed_at !== undefined ? { failedAt: String(row.failed_at) } : {}),
        })
      }
    }
    catch {
      // No failed_jobs table or incompatible schema.
    }

    for (const dlqTable of ['dead_letter_jobs', 'dlq_jobs']) {
      try {
        const dlqRows = await runRawSql(handle, `SELECT COUNT(*) AS count FROM ${dlqTable}`)
        status.deadLetter = Number(dlqRows[0]?.count ?? 0)
        break
      }
      catch {
        // Table not present.
      }
    }

    status.queues = [...queuesMap.values()].sort((a, b) => a.name.localeCompare(b.name))
    return status
  }

  async function inspectCache(cacheOptions: TinkerCacheOptions = {}): Promise<TinkerCacheInspection> {
    const safeLimit = Math.min(Math.max(1, Number.isFinite(cacheOptions.limit) ? Math.floor(cacheOptions.limit!) : 50), 200)
    const redactEntry = (key: string, value: unknown, ttl?: number | null): TinkerCacheEntry => {
      if (isSecretCacheKey(key))
        return { key, value: CONFIG_REDACTED, ...(ttl !== undefined ? { ttl } : {}), redacted: true }

      return { key, value: redactConfigValue(value), ...(ttl !== undefined ? { ttl } : {}) }
    }

    if (typeof options.cache === 'function') {
      const res = await options.cache({ ...cacheOptions, limit: safeLimit })
      return {
        ...res,
        entries: (res.entries ?? []).map(entry => redactEntry(entry.key, entry.value, entry.ttl)),
      }
    }

    const cfg = await resolveConfigObject(options.config)
    const cacheCfg = cfg?.cache as Record<string, unknown> | undefined
    const driver = String(cacheCfg?.driver ?? cacheCfg?.default ?? 'memory')

    let storeObj: Record<string, unknown> | undefined = options.cache ?? (globals.cache as Record<string, unknown> | undefined)

    if (!storeObj) {
      try {
        const cacheModule = '@stacksjs/cache'
        const mod = await import(cacheModule) as { cache?: Record<string, unknown>, default?: Record<string, unknown> }
        storeObj = mod.cache ?? mod.default
      }
      catch {
        // Cache package unavailable.
      }
    }

    const exactKey = cacheOptions.key?.trim() || undefined
    const prefix = cacheOptions.prefix ?? ''

    if (storeObj) {
      if (exactKey) {
        let val: unknown
        let found = false

        if (storeObj instanceof Map) {
          found = storeObj.has(exactKey)
          val = storeObj.get(exactKey)
        }
        else if (typeof storeObj.get === 'function') {
          val = await (storeObj.get as (k: string) => unknown)(exactKey)
          found = val !== undefined && val !== null
          if (!found && typeof storeObj.has === 'function')
            found = Boolean(await (storeObj.has as (k: string) => unknown)(exactKey))
        }
        else if (exactKey in storeObj) {
          found = true
          val = storeObj[exactKey]
        }

        return {
          driver,
          key: exactKey,
          found,
          entries: found ? [redactEntry(exactKey, val)] : [],
        }
      }

      // Prefix scan / key listing
      let keys: string[] = []

      if (storeObj instanceof Map) {
        keys = [...storeObj.keys()].map(String)
      }
      else if (typeof storeObj.keys === 'function') {
        const rawKeys = await (storeObj.keys as (pattern?: string) => unknown)(prefix ? `${prefix}*` : '*')
        keys = Array.isArray(rawKeys) ? rawKeys.map(String) : []
      }
      else if (storeObj.store instanceof Map) {
        keys = [...(storeObj.store as Map<unknown, unknown>).keys()].map(String)
      }
      else if (typeof storeObj.get !== 'function') {
        keys = Object.keys(storeObj)
      }

      const matched = keys.filter(k => !prefix || k.startsWith(prefix)).sort()
      const truncated = matched.length > safeLimit
      const entries: TinkerCacheEntry[] = []

      for (const k of matched.slice(0, safeLimit)) {
        let val: unknown
        if (storeObj instanceof Map)
          val = storeObj.get(k)
        else if (typeof storeObj.get === 'function')
          val = await (storeObj.get as (key: string) => unknown)(k)
        else if (storeObj.store instanceof Map)
          val = (storeObj.store as Map<unknown, unknown>).get(k)
        else
          val = storeObj[k]
        entries.push(redactEntry(k, val))
      }

      return {
        driver,
        ...(prefix ? { prefix } : {}),
        entries,
        ...(truncated ? { truncated: true } : {}),
      }
    }

    // Fallback: inspect DB `cache` table if present
    const handle = await resolveDbHandle(options.db)

    if (handle) {
      try {
        if (exactKey) {
          const rows = await runRawSql(handle, 'SELECT key, value, expiration FROM cache WHERE key = ? LIMIT 1', [exactKey])
          if (!rows.length)
            return { driver: 'database', key: exactKey, found: false, entries: [] }

          const row = rows[0]!
          let val: unknown = row.value

          if (typeof val === 'string') {
            try { val = JSON.parse(val) } catch { /* keep raw */ }
          }

          const ttl = typeof row.expiration === 'number' ? Math.max(0, row.expiration - Math.floor(Date.now() / 1000)) : null
          return { driver: 'database', key: exactKey, found: true, entries: [redactEntry(String(row.key), val, ttl)] }
        }

        const escapedPrefix = prefix.replace(/[\\%_]/g, ch => `\\${ch}`)
        const rows = prefix
          ? await runRawSql(handle, `SELECT key, value, expiration FROM cache WHERE key LIKE ? ESCAPE '\\' ORDER BY key LIMIT ${safeLimit + 1}`, [`${escapedPrefix}%`])
          : await runRawSql(handle, `SELECT key, value, expiration FROM cache ORDER BY key LIMIT ${safeLimit + 1}`)
        const truncated = rows.length > safeLimit
        const entries = rows.slice(0, safeLimit).map((row) => {
          let val: unknown = row.value

          if (typeof val === 'string') {
            try { val = JSON.parse(val) } catch { /* keep raw */ }
          }

          const ttl = typeof row.expiration === 'number' ? Math.max(0, row.expiration - Math.floor(Date.now() / 1000)) : null
          return redactEntry(String(row.key ?? ''), val, ttl)
        })
        return { driver: 'database', ...(prefix ? { prefix } : {}), entries, ...(truncated ? { truncated: true } : {}) }
      }
      catch {
        // No cache table.
      }
    }

    return {
      driver,
      ...(exactKey ? { key: exactKey, found: false } : {}),
      ...(prefix ? { prefix } : {}),
      entries: [],
    }
  }

  async function inspectFeatures(): Promise<TinkerFeatureFlag[]> {
    if (options.features)
      return typeof options.features === 'function' ? await options.features() : options.features

    const flags = new Map<string, TinkerFeatureFlag>()
    const setFlag = (flag: TinkerFeatureFlag): void => {
      flags.set(flag.name, flag)
    }

    // 1. Environment variables (FEATURE_* / FLAG_*)
    for (const [envKey, rawVal] of Object.entries(process.env)) {
      if (!/^(?:FEATURE|FLAG)_/.test(envKey) || rawVal === undefined)
        continue

      const name = envKey.replace(/^(?:FEATURE|FLAG)_/, '').toLowerCase().replace(/_/g, '-')
      const normalized = rawVal.trim().toLowerCase()
      const enabled = normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
      setFlag({ name, enabled, source: 'env', value: rawVal })
    }

    // 2. Config features
    const cfg = await resolveConfigObject(options.config)
    const cfgFeatures = (cfg?.features ?? (cfg?.app as Record<string, unknown> | undefined)?.features) as Record<string, unknown> | undefined

    if (cfgFeatures && typeof cfgFeatures === 'object' && !Array.isArray(cfgFeatures)) {
      for (const [name, raw] of Object.entries(cfgFeatures)) {
        if (typeof raw === 'boolean') {
          setFlag({ name, enabled: raw, source: 'config' })
        }
        else if (raw && typeof raw === 'object') {
          const rec = raw as Record<string, unknown>
          setFlag({
            name,
            enabled: Boolean(rec.enabled ?? rec.active ?? rec.value),
            source: 'config',
            ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
            ...(rec.value !== undefined ? { value: redactConfigValue(rec.value) } : {}),
          })
        }
      }
    }

    // 3. Database feature_flags / features table
    const handle = await resolveDbHandle(options.db)

    if (handle) {
      for (const table of ['feature_flags', 'features']) {
        try {
          const rows = await runRawSql(handle, `SELECT * FROM ${table} ORDER BY name`)

          for (const row of rows) {
            const name = String(row.name ?? row.key ?? '').trim()
            if (!name)
              continue

            const rawEnabled = row.enabled ?? row.active ?? row.value
            const enabled = typeof rawEnabled === 'boolean'
              ? rawEnabled
              : typeof rawEnabled === 'number'
                ? rawEnabled !== 0
                : String(rawEnabled ?? '').toLowerCase() === 'true' || String(rawEnabled ?? '') === '1'
            setFlag({
              name,
              enabled,
              source: 'database',
              ...(row.description ? { description: String(row.description) } : {}),
              ...(row.value !== undefined ? { value: redactConfigValue(row.value) } : {}),
            })
          }
          break
        }
        catch {
          // Table not present.
        }
      }
    }

    // 4. Runtime feature manager / overrides (`globalThis.features` / `globalThis.featureFlags` / `globalThis.Feature`)
    const runtime = (globals.features ?? globals.featureFlags ?? globals.Feature) as Record<string, unknown> | undefined

    if (runtime && typeof runtime === 'object') {
      if (typeof runtime.all === 'function') {
        const all = await (runtime.all as () => unknown)()

        if (Array.isArray(all)) {
          for (const item of all) {
            if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
              const rec = item as Record<string, unknown>
              setFlag({
                name: String(rec.name),
                enabled: Boolean(rec.enabled ?? rec.active ?? rec.value),
                source: rec.source === 'override' ? 'override' : 'runtime',
                ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
                ...(rec.value !== undefined ? { value: redactConfigValue(rec.value) } : {}),
              })
            }
          }
        }
        else if (all && typeof all === 'object') {
          for (const [name, val] of Object.entries(all as Record<string, unknown>))
            setFlag({ name, enabled: Boolean(val), source: 'runtime', ...(typeof val !== 'boolean' ? { value: redactConfigValue(val) } : {}) })
        }
      }

      if (typeof runtime.overrides === 'function') {
        const overrides = await (runtime.overrides as () => unknown)()

        if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
          for (const [name, val] of Object.entries(overrides as Record<string, unknown>))
            setFlag({ name, enabled: Boolean(val), source: 'override', ...(typeof val !== 'boolean' ? { value: redactConfigValue(val) } : {}) })
        }
      }
      else if (runtime.overrides && typeof runtime.overrides === 'object' && !Array.isArray(runtime.overrides)) {
        for (const [name, val] of Object.entries(runtime.overrides as Record<string, unknown>))
          setFlag({ name, enabled: Boolean(val), source: 'override', ...(typeof val !== 'boolean' ? { value: redactConfigValue(val) } : {}) })
      }
      else if (typeof runtime.all !== 'function') {
        for (const [name, val] of Object.entries(runtime)) {
          if (typeof val === 'function')
            continue

          setFlag({ name, enabled: Boolean(val), source: 'override', ...(typeof val !== 'boolean' ? { value: redactConfigValue(val) } : {}) })
        }
      }
    }

    return [...flags.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  function cancel(id?: string): boolean {
    if (!activeEval)
      return false
    if (id !== undefined && activeEval.id !== id)
      return false

    activeEval.controller.abort(new TinkerCancelled())
    return true
  }

  return {
    info: { cwd, booted, bun: Bun.version, warnings },
    models: listModels,
    evaluate(code, evaluateOptions = {}) {
      const id = evaluateOptions.id ?? String(++counter)
      // One at a time: runs share globals and the capture's notion of "current".
      const next = queue.then(() => run(code, id, evaluateOptions.settle ?? options.settle !== false, {
        sandbox: evaluateOptions.sandbox,
        readOnly: evaluateOptions.readOnly,
      }))
      queue = next.catch(() => {})
      return next
    },
    loadDriver,
    panels,
    routes,
    schema,
    config,
    complete,
    reset,
    sql,
    explain,
    queue: inspectQueue,
    cache: inspectCache,
    features: inspectFeatures,
    cancel,
    dispose() {
      while (detach.length)
        detach.pop()?.()
    },
  }
}
