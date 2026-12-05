import type { SerializeOptions, TinkerErrorValue, TinkerValue } from './serialize'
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

export type TinkerFrame =
  | { type: 'stdout' | 'stderr', id: string, text: string }
  | { type: 'log', id: string, level: string, message: string, timestamp: string, context?: TinkerValue }
  | { type: 'query', id: string, sql: string, params?: TinkerValue, kind?: string, durationMs?: number, rowCount?: number, error?: string }
  | { type: 'dump', id: string, value: TinkerValue }
  /** A magic comment's answer: the value at that line, or the milliseconds the run had taken when it got there. */
  | { type: 'probe', id: string, line: number, kind: 'value', value: TinkerValue }
  | { type: 'probe', id: string, line: number, kind: 'time', ms: number }
  | { type: 'result', id: string, value: TinkerValue, durationMs: number }
  | { type: 'error', id: string, error: TinkerErrorValue, phase: 'parse' | 'run', diagnostics?: TinkerDiagnostic[], durationMs: number }
  | { type: 'cancelled', id: string }
  | { type: 'done', id: string, ok: boolean }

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
  method: string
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

export interface TinkerSqlResult {
  rows: Record<string, unknown>[]
  columns: string[]
  durationMs: number
}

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
}

export interface TinkerEvaluation {
  id: string
  ok: boolean
  /** Whether the run ended because `cancel()` aborted it. */
  cancelled?: boolean
  /** The value of the last expression, when the run succeeded. Not serialized. */
  value?: unknown
  /** What was thrown, when it did not. */
  thrown?: unknown
  frames: TinkerFrame[]
  durationMs: number
}

/** One model the app knows, as a relation graph and a completion list need it. */
export interface TinkerModelSummary {
  name: string
  table?: string
  primaryKey?: string
  attributes: string[]
  relations: Array<{ kind: string, model: string, name?: string }>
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
  sql: (query: string, params?: unknown[]) => Promise<TinkerSqlResult>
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
  if (!(thrown instanceof Error) || !thrown.message.includes('__tinkerPending('))
    return
  try {
    thrown.message = unsettleText(thrown.message)
    if (typeof thrown.stack === 'string')
      thrown.stack = unsettleText(thrown.stack)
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
      catch {
        raw = typeof stmt.run === 'function' ? (stmt.run(...params), []) : []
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

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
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
  if (cwd !== process.cwd())
    process.chdir(cwd)

  const serializeOptions: SerializeOptions = { limits: options.limits, describers: options.describers }
  const warnings: string[] = []
  const detach: Array<() => void> = []

  let currentId = 'boot'
  let sink: TinkerFrame[] | undefined
  const emit = (frame: TinkerFrame): void => {
    sink?.push(frame)
    try {
      options.onFrame?.(frame)
    }
    catch {
      // A listener that throws must not take the evaluation down with it.
    }
  }

  // Console and stream capture. Installed for the life of the session rather
  // than per run, so output from a timer or an unawaited promise that fires
  // after a run returned is still attributed (to the latest run) instead of
  // landing raw in the protocol stream.
  const consoleObject = console as unknown as Record<string, (...args: unknown[]) => void>
  const format = (args: unknown[]): string => args
    .map(arg => typeof arg === 'string' ? arg : Bun.inspect(arg, { depth: 6 }))
    .join(' ')
  for (const [methods, type] of [[CONSOLE_STDOUT, 'stdout'], [CONSOLE_STDERR, 'stderr']] as const) {
    for (const method of methods) {
      const original = consoleObject[method] as (...args: unknown[]) => void
      consoleObject[method] = (...args: unknown[]) => emit({ type, id: currentId, text: `${format(args)}\n` })
      detach.push(() => {
        consoleObject[method] = original
      })
    }
  }
  for (const [stream, type] of [[process.stdout, 'stdout'], [process.stderr, 'stderr']] as const) {
    const original = stream.write
    stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
      emit({ type, id: currentId, text: typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8') })
      const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined
      callback?.()
      return true
    }) as typeof stream.write
    detach.push(() => {
      stream.write = original
    })
  }

  const globals = globalThis as Record<string, unknown>
  globals.dump = (...args: unknown[]): void => {
    for (const arg of args)
      emit({ type: 'dump', id: currentId, value: serialize(arg, serializeOptions) })
  }
  globals.dd = (...args: unknown[]): never => {
    (globals.dump as (...inner: unknown[]) => void)(...args)
    throw new TinkerHalt()
  }
  globals.preview = previewHelpers()

  // What magic comments are rewritten into. A probe hands its value straight
  // back, so wrapping an expression in one changes nothing about the code.
  let runStarted = performance.now()
  globals.__tinkerProbe = (line: number, value: unknown, pick?: (value: unknown) => unknown): unknown => {
    const id = currentId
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
    emit({ type: 'probe', id: currentId, line, kind: 'time', ms: Math.round((performance.now() - runStarted) * 100) / 100 })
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
      for (const arg of args)
        emit({ type: 'dump', id: currentId, value: serialize(arg, serializeOptions) })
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
            id: currentId,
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
            id: currentId,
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
            id: currentId,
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

  async function run(code: string, id: string, settle: boolean): Promise<TinkerEvaluation> {
    const frames: TinkerFrame[] = []
    sink = frames
    currentId = id
    const started = performance.now()
    runStarted = started
    const elapsed = (): number => Math.round((performance.now() - started) * 100) / 100

    let compiled: string
    try {
      compiled = compileSnippet(options.magic === false ? code : instrumentMagicComments(code).code, cwd, `tinker-${id}`, { settle })
    }
    catch (thrown) {
      const durationMs = elapsed()
      emit({ type: 'error', id, phase: 'parse', error: serializeThrown(thrown, serializeOptions), diagnostics: parseDiagnostics(thrown), durationMs })
      emit({ type: 'done', id, ok: false })
      sink = undefined
      return { id, ok: false, thrown, frames, durationMs }
    }

    const controller = new AbortController()
    activeEval = { id, controller }
    globals.__tinkerAbortSignal = controller.signal
    const beforeKeys = new Set<string>(Object.getOwnPropertyNames(globalThis))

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
      const evalPromise = Promise.resolve().then(() => globalEval(compiled) as Promise<{ value?: unknown } | undefined> | { value?: unknown } | undefined)
      // Prevent unhandled rejection if the eval promise rejects after cancellation.
      evalPromise.catch(() => {})
      const outcome = await Promise.race([evalPromise, abortPromise])
      recordNewSessionVariables(beforeKeys)
      const value = outcome?.value
      const durationMs = elapsed()
      await modelWorkSettled()
      emit({ type: 'result', id, value: serialize(value, serializeOptions), durationMs })
      emit({ type: 'done', id, ok: true })
      return { id, ok: true, value, frames, durationMs }
    }
    catch (thrown) {
      recordNewSessionVariables(beforeKeys)
      const durationMs = elapsed()
      held = undefined
      if (thrown instanceof TinkerCancelled || controller.signal.aborted) {
        emit({ type: 'cancelled', id })
        emit({ type: 'done', id, ok: false })
        return { id, ok: false, cancelled: true, frames, durationMs }
      }
      if (thrown instanceof TinkerHalt) {
        emit({ type: 'result', id, value: { t: 'undefined' }, durationMs })
        emit({ type: 'done', id, ok: true })
        return { id, ok: true, frames, durationMs }
      }
      restoreMessage(thrown)
      emit({ type: 'error', id, phase: 'run', error: serializeThrown(thrown, serializeOptions), durationMs })
      emit({ type: 'done', id, ok: false })
      return { id, ok: false, thrown, frames, durationMs }
    }
    finally {
      removeAbortListener?.()
      if (activeEval?.id === id)
        activeEval = null
      delete globals.__tinkerAbortSignal
      sink = undefined
    }
  }

  async function loadDriver(driverOptions: { reload?: boolean } = {}): Promise<TinkerDriverInfo | null> {
    if (!driverOptions.reload && cachedDriver !== undefined)
      return cachedDriver ? cachedDriver.info : null

    const candidates = ['.tinkerbelle/driver.ts', '.tinkerbelle/driver.js']
      .map(rel => join(cwd, rel))
    const filePath = candidates.find(candidate => existsSync(candidate))
    if (!filePath) {
      cachedDriver = null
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

    if (typeof driver.globals === 'function') {
      const provided = await driver.globals()
      if (provided && typeof provided === 'object') {
        for (const [key, value] of Object.entries(provided)) {
          globals[key] = value
          driverGlobals.add(key)
          baselineGlobals.add(key)
        }
      }
    }

    globals.__tinkerbelleDriver = driver
    baselineGlobals.add('__tinkerbelleDriver')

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
        let rowCount: number | undefined
        try {
          const countRows = await runRawSql(handle, `SELECT COUNT(*) AS count FROM ${quoted}`)
          const rawCount = countRows[0]?.count ?? Object.values(countRows[0] ?? {})[0]
          if (rawCount !== undefined)
            rowCount = Number(rawCount)
        }
        catch {
          // Ignore count failure for virtual/restricted tables.
        }
        tables.push({
          name,
          columns,
          ...(rowCount !== undefined && Number.isFinite(rowCount) ? { rowCount } : {}),
        })
      }
      return tables
    }
    catch {
      // Fall back to ANSI information_schema (Postgres / MySQL)
      try {
        const tableRows = await runRawSql(
          handle,
          `SELECT table_name AS name FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_name`,
        )
        const tableNames = tableRows
          .map(row => String(row.name ?? row.TABLE_NAME ?? ''))
          .filter(name => Boolean(name) && (!tableFilter || name === tableFilter))

        for (const name of tableNames) {
          const colRows = await runRawSql(
            handle,
            `SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt FROM information_schema.columns WHERE table_name = ? ORDER BY ordinal_position`,
            [name],
          )
          const columns: TinkerTableColumn[] = colRows.map(col => ({
            name: String(col.name ?? col.COLUMN_NAME ?? ''),
            type: String(col.type ?? col.DATA_TYPE ?? ''),
            nullable: String(col.nullable ?? col.IS_NULLABLE ?? 'YES').toUpperCase() === 'YES',
            ...(col.dflt !== undefined && col.dflt !== null ? { defaultValue: col.dflt } : {}),
          }))
          tables.push({ name, columns })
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
    const keysToDelete = new Set<string>(sessionVariables)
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

  async function sql(query: string, params: unknown[] = []): Promise<TinkerSqlResult> {
    const handle = await resolveDbHandle(options.db)
    const started = performance.now()
    const rows = await runRawSql(handle, query, params)
    const durationMs = Math.round((performance.now() - started) * 100) / 100
    const columnSet = new Set<string>()
    for (const row of rows) {
      for (const key of Object.keys(row))
        columnSet.add(key)
    }
    return {
      rows,
      columns: [...columnSet],
      durationMs,
    }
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
      const next = queue.then(() => run(code, id, evaluateOptions.settle ?? options.settle !== false))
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
    cancel,
    dispose() {
      while (detach.length)
        detach.pop()?.()
    },
  }
}
