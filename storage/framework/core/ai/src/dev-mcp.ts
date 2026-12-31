/**
 * Laravel Boost–style Local Development MCP Server for Stacks.
 *
 * Exposes live Stacks runtime introspection tools for AI coding agents
 * (launched via `buddy mcp` over `stdio` or mounted over HTTP in local dev).
 * Every tool accepts optional dependency injection in `createDevMCPServer(options)`
 * for deterministic testing while defaulting to live Stacks runtime inspection.
 */
import type { MCPServerInstance, MCPServerOptions, MCPServerTool } from './mcp-server'
import { existsSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { createMCPServer, mcpTextResult } from './mcp-server'

export const CONFIG_REDACTED = '[REDACTED]'

export interface DevMCPRouteInfo {
  method: string
  path: string
  name?: string
  handler?: string
  middleware?: string[]
}

export interface DevMCPModelEntry {
  name: string
  file: string
  source: 'app' | 'default'
  overridesDefault?: boolean
}

export interface DevMCPModelSchema {
  name: string
  source: 'app' | 'default'
  file?: string
  table: string
  primaryKey: string
  autoIncrement: boolean
  attributes: Record<string, Record<string, unknown>>
  fillable: string[]
  guarded: string[]
  hidden: string[]
  casts: Record<string, string>
  relationships: Record<string, string[]>
  traits: string[]
  scopes: string[]
}

export interface DevMCPTableColumn {
  name: string
  type: string
  nullable: boolean
  defaultValue: unknown
  primaryKey: boolean
}

export interface DevMCPTableIndex {
  name: string
  columns: string[]
  unique: boolean
}

export interface DevMCPTableSchema {
  name: string
  columns: DevMCPTableColumn[]
  primaryKeys: string[]
  indexes: DevMCPTableIndex[]
  rowCount?: number
}

export interface DevMCPQueryRunner {
  driver?: string
  query: (sql: string) => Promise<Record<string, unknown>[]>
  /**
   * Optional isolated read-only execution hook (e.g. a dedicated `{ readonly: true }`
   * SQLite connection or a single pooled Postgres/MySQL `db.transaction` with
   * `SET TRANSACTION READ ONLY`). Preferred over mutating connection-wide PRAGMAs.
   */
  queryReadOnly?: (sql: string) => Promise<Record<string, unknown>[]>
  close?: () => void | Promise<void>
}

export interface DevMCPEvalResult {
  result: unknown
  logs: string[]
  durationMs: number
}

export interface DevMCPDebugbarQueryParams {
  type?: 'request' | 'job' | 'schedule' | 'command'
  status?: 'ok' | 'error' | 'failed'
  tag?: string
  search?: string
  limit?: number
  offset?: number
  storageDir?: string
}

export interface DevMCPLogsResult {
  file: string | null
  totalLines: number
  matchedLines: number
  lines: string[]
}

export interface DevMCPDocsHit {
  path: string
  source: 'docs' | 'skills'
  title: string
  score: number
  snippet: string
}

export interface DevMCPDocsSearchResult {
  query: string
  totalMatches: number
  results: DevMCPDocsHit[]
}

export interface DevMCPServerOptions {
  name?: string
  version?: string
  instructions?: string
  projectRoot?: string
  appModelsDir?: string
  defaultModelsDir?: string
  docsDir?: string
  skillsDir?: string
  logsDir?: string
  debugbarDir?: string
  env?: Record<string, string | undefined>
  authenticate?: MCPServerOptions<unknown>['authenticate']
  allowedOrigins?: readonly string[]
  onError?: MCPServerOptions<unknown>['onError']
  getConfig?: () => Record<string, unknown> | Promise<Record<string, unknown>>
  getRoutes?: () => DevMCPRouteInfo[] | Promise<DevMCPRouteInfo[]>
  listModels?: () => DevMCPModelEntry[] | Promise<DevMCPModelEntry[]>
  getModelSchema?: (name: string) => DevMCPModelSchema | null | Promise<DevMCPModelSchema | null>
  queryRunner?: DevMCPQueryRunner
  getDatabaseSchema?: (table?: string, includeRowCounts?: boolean) => Promise<{ driver: string, tables: DevMCPTableSchema[] }>
  evaluate?: (code: string, options: { timeoutMs: number, context: Record<string, unknown> }) => Promise<DevMCPEvalResult> | DevMCPEvalResult
  tinkerContext?: Record<string, unknown>
  /**
   * Use `@stacksjs/tinker`'s `createTinkerSession` for `tinker_eval` instead of
   * the lightweight fallback evaluator. Pass `{ boot: false }` to use the full
   * TypeScript tinker session without booting the full Stacks app (ideal for tests),
   * or `false` to force the lightweight evaluator.
   */
  tinkerSession?: boolean | { boot?: boolean, cwd?: string }
  queryDebugbarEntries?: (params: DevMCPDebugbarQueryParams) => Promise<{ entries: unknown[], total: number, hasMore: boolean }>
  readLogs?: (params: { lines: number, level?: string, search?: string, file?: string }) => Promise<DevMCPLogsResult>
  searchDocs?: (params: { query: string, scope: 'all' | 'docs' | 'skills', limit: number }) => Promise<DevMCPDocsSearchResult>
  extraTools?: readonly MCPServerTool<unknown>[]
}

// ============================================================================
// Read-Only SQL Guard
// ============================================================================

const ALLOWED_READONLY_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'database_list',
  'compile_options',
  'collation_list',
  'pragma_list',
  'integrity_check',
  'quick_check',
  'journal_mode',
  'page_count',
  'page_size',
  'freelist_count',
  'schema_version',
  'user_version',
  'encoding',
  'table_list',
])

const FORBIDDEN_SQL_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'REPLACE',
  'TRUNCATE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'GRANT',
  'REVOKE',
  'MERGE',
  'CALL',
  'EXEC',
  'EXECUTE',
  'COPY',
  'LOAD',
  'IMPORT',
  'INTO',
  'SET',
  'LOCK',
  'UNLOCK',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'ANALYZE',
])

interface SqlStripAnalysis {
  stripped: string
  hasBackslashEscapeInLiteral: boolean
  hasUnclosedLiteralOrComment: boolean
}

const DOLLAR_QUOTE_TAG_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/

/**
 * Strip SQL comments and replace string/quoted literals with placeholders so
 * structural validation never gets tricked by comments or string contents.
 * Handles standard SQL `''` escapes, backslash-escaped quotes (`\'` inside
 * `'...'` and PostgreSQL `E'...'`), and PostgreSQL `$$...$$` / `$tag$...$tag$`
 * dollar-quoted literals.
 */
function analyzeAndStripSql(sql: string): SqlStripAnalysis {
  let out = ''
  let i = 0
  const len = sql.length
  let hasBackslashEscapeInLiteral = false
  let hasUnclosedLiteralOrComment = false

  while (i < len) {
    const ch = sql[i]!
    const next = sql[i + 1]

    // Line comment -- ...
    // Line comment -- ... or MySQL # ...
    if ((ch === '-' && next === '-') || ch === '#') {
      i += ch === '#' ? 1 : 2
      while (i < len && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    // Block comment /* ... */ (reject MySQL conditional /*! ... */ and hint /*+ ... */ comments)
    if (ch === '/' && next === '*') {
      if (sql[i + 2] === '!' || sql[i + 2] === '+') {
        hasUnclosedLiteralOrComment = true
        break
      }

      i += 2
      let depth = 1

      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          if (sql[i + 2] === '!' || sql[i + 2] === '+') {
            hasUnclosedLiteralOrComment = true
            break
          }

          depth++
          i += 2
          continue
        }

        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--
          i += 2
          continue
        }

        i++
      }

      if (depth > 0)
        hasUnclosedLiteralOrComment = true
      out += ' '
      continue
    }
    // PostgreSQL escape string literal E'...' / e'...'
    if ((ch === 'E' || ch === 'e') && next === '\'' && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]!))) {
      i += 2
      let closed = false

      while (i < len) {
        if (sql[i] === '\\') {
          hasBackslashEscapeInLiteral = true
          i += i + 1 < len ? 2 : 1
          continue
        }

        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2
          continue
        }

        if (sql[i] === '\'') {
          i++
          closed = true
          break
        }

        i++
      }

      if (!closed)
        hasUnclosedLiteralOrComment = true
      out += ' \'\' '
      continue
    }
    // Single-quoted string literal '...'
    if (ch === '\'') {
      i++
      let closed = false

      while (i < len) {
        if (sql[i] === '\\') {
          hasBackslashEscapeInLiteral = true
          i += i + 1 < len ? 2 : 1
          continue
        }

        if (sql[i] === '\'' && sql[i + 1] === '\'') {
          i += 2
          continue
        }

        if (sql[i] === '\'') {
          i++
          closed = true
          break
        }

        i++
      }

      if (!closed)
        hasUnclosedLiteralOrComment = true
      out += ' \'\' '
      continue
    }
    // PostgreSQL dollar-quoted literal $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tagMatch = DOLLAR_QUOTE_TAG_RE.exec(sql.slice(i))

      if (tagMatch) {
        const tag = tagMatch[0]
        i += tag.length
        const closeIdx = sql.indexOf(tag, i)

        if (closeIdx === -1) {
          hasUnclosedLiteralOrComment = true
          i = len
        }
        else {
          i = closeIdx + tag.length
        }

        out += ' \'\' '
        continue
      }
    }
    // Double-quoted identifier / MySQL string "..."
    if (ch === '"') {
      i++
      let closed = false

      while (i < len) {
        if (sql[i] === '\\') {
          hasBackslashEscapeInLiteral = true
          i += i + 1 < len ? 2 : 1
          continue
        }

        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2
          continue
        }

        if (sql[i] === '"') {
          i++
          closed = true
          break
        }

        i++
      }

      if (!closed)
        hasUnclosedLiteralOrComment = true
      out += ' "" '
      continue
    }
    // Backtick-quoted identifier `...`
    if (ch === '`') {
      i++
      let closed = false

      while (i < len) {
        if (sql[i] === '`' && sql[i + 1] === '`') {
          i += 2
          continue
        }

        if (sql[i] === '`') {
          i++
          closed = true
          break
        }

        i++
      }

      if (!closed)
        hasUnclosedLiteralOrComment = true
      out += ' `` '
      continue
    }

    out += ch
    i++
  }

  return {
    stripped: out,
    hasBackslashEscapeInLiteral,
    hasUnclosedLiteralOrComment,
  }
}

export type ReadOnlySqlValidation =
  | { ok: true, normalized: string }
  | { ok: false, reason: string }

/**
 * Strictly validate that a SQL statement is read-only (`SELECT`, `EXPLAIN`,
 * read-only `PRAGMA`, `SHOW`, or `WITH ... SELECT`) with no multi-statement
 * injection or write/DDL keywords.
 */
export function validateReadOnlySql(sql: string): ReadOnlySqlValidation {
  if (typeof sql !== 'string' || !sql.trim())
    return { ok: false, reason: 'SQL query must be a non-empty string.' }

  const analysis = analyzeAndStripSql(sql)
  if (analysis.hasUnclosedLiteralOrComment)
    return { ok: false, reason: 'SQL query contains an unclosed string literal, identifier, or comment.' }
  if (analysis.hasBackslashEscapeInLiteral)
    return { ok: false, reason: 'Backslash escape sequences inside SQL literals are not allowed in read-only mode.' }

  const stripped = analysis.stripped.trim()
  if (!stripped)
    return { ok: false, reason: 'SQL query contains no executable statement.' }

  // Allow at most a single trailing semicolon; reject any interior semicolon (multi-statement injection).
  const withoutTrailingSemi = stripped.endsWith(';') ? stripped.slice(0, -1).trim() : stripped
  if (withoutTrailingSemi.includes(';'))
    return { ok: false, reason: 'Multi-statement SQL queries are forbidden.' }

  const upper = withoutTrailingSemi.toUpperCase()
  const tokens: string[] = upper.match(/\b[A-Z_][A-Z0-9_]*\b/g) ?? []
  const first = tokens[0]
  if (!first)
    return { ok: false, reason: 'Unable to parse SQL statement.' }

  if (!['SELECT', 'EXPLAIN', 'PRAGMA', 'SHOW', 'WITH'].includes(first))
    return { ok: false, reason: `Only read-only SELECT, EXPLAIN, PRAGMA, SHOW, or WITH queries are permitted (got ${first}).` }

  // Scan all SQL tokens outside literals/comments for any write/DDL/transaction keyword.
  for (const token of tokens) {
    if (FORBIDDEN_SQL_KEYWORDS.has(token))
      return { ok: false, reason: `Write or administrative SQL keyword "${token}" is not allowed in read-only mode.` }
  }

  if (first === 'PRAGMA') {
    if (withoutTrailingSemi.includes('='))
      return { ok: false, reason: 'Mutating PRAGMA assignments are not allowed.' }

    const pragmaMatch = /^PRAGMA\s+(?:[A-Z0-9_]+\.)?([A-Z0-9_]+)/i.exec(withoutTrailingSemi)
    const pragmaName = pragmaMatch?.[1]?.toLowerCase()
    if (!pragmaName || !ALLOWED_READONLY_PRAGMAS.has(pragmaName))
      return { ok: false, reason: `PRAGMA "${pragmaName ?? 'unknown'}" is not in the read-only allowlist.` }
  }

  if (first === 'WITH' && !tokens.includes('SELECT'))
    return { ok: false, reason: 'WITH queries must execute a read-only SELECT statement.' }

  if (first === 'EXPLAIN') {
    // Reject EXPLAIN of non-SELECT queries (tokens scan above already caught writes, verify SELECT/WITH present).
    if (!tokens.includes('SELECT') && !tokens.includes('WITH'))
      return { ok: false, reason: 'EXPLAIN is only allowed for SELECT queries.' }
  }

  const normalized = sql.trim().replace(/;+\s*$/, '')
  return { ok: true, normalized }
}

/**
 * Execute a validated SQL query with database-engine read-only enforcement
 * where supported (`PRAGMA query_only = ON` on SQLite with restoration in
 * `finally`; `BEGIN READ ONLY` / `START TRANSACTION READ ONLY` on Postgres/MySQL).
 */
const sqliteReadOnlyLocks = new WeakMap<object, Promise<unknown>>()

async function runSerializedForRunner<T>(runner: object, fn: () => Promise<T>): Promise<T> {
  const prev = sqliteReadOnlyLocks.get(runner) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.then(() => undefined, () => undefined)
  sqliteReadOnlyLocks.set(runner, tail)

  try {
    return await next
  }
  finally {
    if (sqliteReadOnlyLocks.get(runner) === tail)
      sqliteReadOnlyLocks.delete(runner)
  }
}

async function executeReadOnlyQuery(
  runner: DevMCPQueryRunner,
  sql: string,
): Promise<Record<string, unknown>[]> {
  if (typeof runner.queryReadOnly === 'function')
    return await runner.queryReadOnly(sql)

  const driver = (runner.driver ?? '').toLowerCase()

  if (driver === 'sqlite' || driver === 'sqlite3') {
    return await runSerializedForRunner(runner, async () => {
      let priorQueryOnly: number | null = null

      try {
        const priorRows = await runner.query('PRAGMA query_only')
        const rawVal = priorRows[0] ? Object.values(priorRows[0])[0] : undefined
        if (rawVal !== undefined)
          priorQueryOnly = Number(rawVal)
      }
      catch {
        // Ignore if runner does not support inspecting PRAGMA query_only.
      }

      let enabledQueryOnly = false

      try {
        await runner.query('PRAGMA query_only = ON')
        enabledQueryOnly = true
      }
      catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (!/readonly|read-only/i.test(msg))
          throw error
      }

      try {
        return await runner.query(sql)
      }
      finally {
        if (enabledQueryOnly && priorQueryOnly !== 1) {
          try {
            await runner.query('PRAGMA query_only = OFF')
          }
          catch {
            // Ignore restoration failures on closed or read-only connections.
          }
        }
      }
    })
  }

  if (driver === 'postgres' || driver === 'postgresql') {
    await runner.query('BEGIN READ ONLY')

    try {
      const rows = await runner.query(sql)
      await runner.query('COMMIT').catch(() => {})
      return rows
    }
    catch (error) {
      await runner.query('ROLLBACK').catch(() => {})
      throw error
    }
  }

  if (driver === 'mysql' || driver === 'mariadb') {
    await runner.query('START TRANSACTION READ ONLY')

    try {
      const rows = await runner.query(sql)
      await runner.query('COMMIT').catch(() => {})
      return rows
    }
    catch (error) {
      await runner.query('ROLLBACK').catch(() => {})
      throw error
    }
  }

  return await runner.query(sql)
}

// ============================================================================
// Secret Redaction for `get_config`
// ============================================================================

const SECRET_WORDS = new Set([
  'key',
  'keys',
  'secret',
  'secrets',
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'token',
  'tokens',
  'dsn',
  'credential',
  'credentials',
  'private',
  'auth',
  'authorization',
  'apikey',
  'signature',
  'cookie',
  'cookies',
  'jwt',
  'bearer',
])

export function isSecretConfigKey(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (words.some(word => SECRET_WORDS.has(word)))
    return true

  return /password|secret|token|apikey|credential|private/i.test(name)
}

function redactInlineStringSecret(value: string): string {
  // Mask embedded URL credentials like postgres://user:pass@host/db
  const maskedUrl = value.replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, `$1${CONFIG_REDACTED}$3`)
  if (/^eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*$/.test(maskedUrl))
    return CONFIG_REDACTED
  if (/^(?:sk|pk|rk|whsec|ghp|gho|xox[abp]|AKIA)[-_]?[\w-]{12,}$/.test(maskedUrl))
    return CONFIG_REDACTED

  return maskedUrl
}

/** Recursively redact sensitive keys and credential-shaped strings from config objects. */
export function redactConfigSecrets(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet<object>()): unknown {
  if (value === null || value === undefined)
    return value
  if (typeof value === 'string')
    return redactInlineStringSecret(value)
  if (typeof value === 'number' || typeof value === 'boolean')
    return value
  if (typeof value === 'bigint')
    return `${value}n`
  if (typeof value === 'function')
    return `[Function ${value.name || 'anonymous'}]`
  if (typeof value !== 'object')
    return String(value)

  if (seen.has(value))
    return '[Circular]'
  if (depth >= 8)
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]'
  if (value instanceof Date)
    return value.toISOString()
  if (value instanceof RegExp)
    return value.toString()

  seen.add(value)

  try {
    if (Array.isArray(value))
      return value.slice(0, 100).map(item => redactConfigSecrets(item, depth + 1, seen))

    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretConfigKey(k)) {
        out[k] = CONFIG_REDACTED
      }
      else {
        out[k] = redactConfigSecrets(v, depth + 1, seen)
      }
    }

    return out
  }
  finally {
    seen.delete(value)
  }
}

// ============================================================================
// Safe Serialization for `tinker_eval`
// ============================================================================

function safeSerialize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined)
    return value ?? null
  if (typeof value === 'string')
    return value.length > 4000 ? `${value.slice(0, 4000)}... (${value.length} chars)` : value
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'boolean')
    return value
  if (typeof value === 'bigint')
    return `${value}n`
  if (typeof value === 'symbol')
    return value.toString()
  if (typeof value === 'function')
    return `[Function ${value.name || 'anonymous'}]`

  const obj = value as object
  if (seen.has(obj))
    return '[Circular]'
  if (depth >= 6)
    return Array.isArray(obj) ? `[Array(${obj.length})]` : '[Object]'
  if (obj instanceof Date)
    return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString()
  if (obj instanceof Error)
    return { name: obj.name, message: obj.message }
  if (obj instanceof RegExp)
    return obj.toString()

  seen.add(obj)

  try {
    if (Array.isArray(obj))
      return obj.slice(0, 100).map(item => safeSerialize(item, depth + 1, seen))
    if (obj instanceof Map)
      return Object.fromEntries([...obj.entries()].slice(0, 50).map(([k, v]) => [String(k), safeSerialize(v, depth + 1, seen)]))
    if (obj instanceof Set)
      return [...obj].slice(0, 100).map(v => safeSerialize(v, depth + 1, seen))

    const out: Record<string, unknown> = {}
    let count = 0

    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (count++ >= 100) {
        out['...'] = 'truncated'
        break
      }

      out[k] = safeSerialize(v, depth + 1, seen)
    }

    return out
  }
  finally {
    seen.delete(obj)
  }
}

function formatLogArg(arg: unknown): string {
  if (typeof arg === 'string')
    return arg

  try {
    return JSON.stringify(safeSerialize(arg))
  }
  catch {
    return String(arg)
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<unknown>

async function defaultEvaluate(
  code: string,
  options: { timeoutMs: number, context: Record<string, unknown> },
): Promise<DevMCPEvalResult> {
  const logs: string[] = []
  const capturedConsole = {
    log: (...args: unknown[]) => logs.push(args.map(formatLogArg).join(' ')),
    info: (...args: unknown[]) => logs.push(`[info] ${args.map(formatLogArg).join(' ')}`),
    warn: (...args: unknown[]) => logs.push(`[warn] ${args.map(formatLogArg).join(' ')}`),
    error: (...args: unknown[]) => logs.push(`[error] ${args.map(formatLogArg).join(' ')}`),
    debug: (...args: unknown[]) => logs.push(`[debug] ${args.map(formatLogArg).join(' ')}`),
  }

  const contextEntries = Object.entries(options.context)
    .filter(([k]) => /^[A-Z_$][A-Z0-9_$]*$/i.test(k) && k !== 'console')
  const paramNames = ['console', ...contextEntries.map(([k]) => k)]
  const paramValues: unknown[] = [capturedConsole, ...contextEntries.map(([, v]) => v)]

  let fn: (...values: unknown[]) => Promise<unknown>

  try {
    fn = new AsyncFunction(...paramNames, `'use strict';\nreturn (${code})`)
  }
  catch {
    fn = new AsyncFunction(...paramNames, `'use strict';\n${code}`)
  }

  const start = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    const result = await Promise.race([
      Promise.resolve().then(() => fn(...paramValues)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Evaluation timed out after ${options.timeoutMs}ms`)), options.timeoutMs)
      }),
    ])
    return {
      result: safeSerialize(result),
      logs,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
    }
  }
  finally {
    if (timer !== undefined)
      clearTimeout(timer)
  }
}

interface TinkerSessionLike {
  evaluate: (code: string, options?: { id?: string }) => Promise<{
    ok: boolean
    cancelled?: boolean
    value?: unknown
    thrown?: unknown
    frames: Array<{ type: string, text?: string, value?: unknown }>
    durationMs: number
  }>
  cancel?: (id?: string) => boolean
  dispose: () => void
}

async function evaluateWithTinkerSession(
  code: string,
  options: { timeoutMs: number, context: Record<string, unknown>, boot: boolean, cwd?: string },
): Promise<DevMCPEvalResult | null> {
  const tinkerModule = '@stacksjs/tinker'
  let createTinkerSessionFn: ((opts: Record<string, unknown>) => Promise<TinkerSessionLike>) | undefined

  try {
    const mod = await import(tinkerModule) as { createTinkerSession?: (opts: Record<string, unknown>) => Promise<TinkerSessionLike> }
    createTinkerSessionFn = mod.createTinkerSession
  }
  catch {
    return null
  }

  if (typeof createTinkerSessionFn !== 'function')
    return null

  const session = await createTinkerSessionFn({
    boot: options.boot,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    globals: options.context,
  })

  const evalId = `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false

  try {
    const evalPromise = session.evaluate(code, { id: evalId })
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        session.cancel?.(evalId)
        reject(new Error(`Evaluation timed out after ${options.timeoutMs}ms`))
      }, options.timeoutMs)
    })

    const evaluation = await Promise.race([evalPromise, timeoutPromise])
    if (timedOut || evaluation.cancelled)
      throw new Error(`Evaluation timed out after ${options.timeoutMs}ms`)

    if (!evaluation.ok) {
      const thrown = evaluation.thrown
      throw thrown instanceof Error ? thrown : new Error(String(thrown ?? 'Tinker evaluation failed'))
    }

    const logs: string[] = []

    for (const frame of evaluation.frames) {
      if (frame.type === 'stdout' && typeof frame.text === 'string') {
        const cleaned = frame.text.replace(/\n$/, '')
        if (cleaned) logs.push(cleaned)
      }
      else if (frame.type === 'stderr' && typeof frame.text === 'string') {
        const cleaned = frame.text.replace(/\n$/, '')
        if (cleaned) logs.push(`[stderr] ${cleaned}`)
      }
      else if (frame.type === 'dump') {
        logs.push(formatLogArg(frame.value))
      }
    }

    return {
      result: safeSerialize(evaluation.value),
      logs,
      durationMs: evaluation.durationMs,
    }
  }
  finally {
    if (timer !== undefined)
      clearTimeout(timer)
    // Detach console/stdout hooks immediately so stdio MCP framing stays intact;
    // any globals declared by the snippet remain on globalThis for future calls.
    session.dispose()
  }
}

// ============================================================================
// Model Discovery & Schema Inspection
// ============================================================================

async function walkFiles(dir: string, predicate: (filePath: string) => boolean): Promise<string[]> {
  if (!existsSync(dir))
    return []

  const out: string[] = []

  async function walk(current: string): Promise<void> {
    let entries

    try {
      entries = await readdir(current, { withFileTypes: true })
    }
    catch {
      return
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules')
        continue

      const full = join(current, entry.name)

      if (entry.isDirectory()) {
        await walk(full)
      }
      else if (entry.isFile() && predicate(full)) {
        out.push(full)
      }
    }
  }

  await walk(dir)
  return out.sort()
}

async function discoverModels(appDir: string, defaultsDir: string, projectRoot: string): Promise<DevMCPModelEntry[]> {
  const defaultFiles = await walkFiles(defaultsDir, f => f.endsWith('.ts') && !f.endsWith('.d.ts') && !f.endsWith('.test.ts'))
  const appFiles = await walkFiles(appDir, f => f.endsWith('.ts') && !f.endsWith('.d.ts') && !f.endsWith('.test.ts'))

  const byName = new Map<string, DevMCPModelEntry>()

  for (const file of defaultFiles) {
    const name = basename(file, '.ts')
    byName.set(name, {
      name,
      file: relative(projectRoot, file) || file,
      source: 'default',
    })
  }

  for (const file of appFiles) {
    const name = basename(file, '.ts')
    const hadDefault = byName.has(name)
    byName.set(name, {
      name,
      file: relative(projectRoot, file) || file,
      source: 'app',
      ...(hadDefault ? { overridesDefault: true } : {}),
    })
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function pluralizeSimple(name: string): string {
  const snake = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  if (snake.endsWith('y') && !/[aeiou]y$/.test(snake))
    return `${snake.slice(0, -1)}ies`
  if (snake.endsWith('s') || snake.endsWith('x') || snake.endsWith('ch') || snake.endsWith('sh'))
    return `${snake}es`

  return `${snake}s`
}

function normalizeRelationList(raw: unknown): string[] {
  if (!raw)
    return []
  if (typeof raw === 'string')
    return [raw]

  if (Array.isArray(raw)) {
    return raw.map((item) => {
      if (typeof item === 'string')
        return item
      if (item && typeof item === 'object' && 'model' in item)
        return String((item as { model: unknown }).model)

      return JSON.stringify(item)
    })
  }

  return []
}

function extractModelSchemaFromDefinition(
  def: Record<string, unknown>,
  fallbackName: string,
  source: 'app' | 'default',
  filePath: string,
): DevMCPModelSchema {
  const name = typeof def.name === 'string' && def.name ? def.name : fallbackName
  const table = typeof def.table === 'string' && def.table ? def.table : pluralizeSimple(name)
  const primaryKey = typeof def.primaryKey === 'string' && def.primaryKey ? def.primaryKey : 'id'
  const autoIncrement = def.autoIncrement !== false

  const attributes: Record<string, Record<string, unknown>> = {}
  const fillable = new Set<string>(Array.isArray(def.fillable) ? def.fillable.map(String) : [])
  const guarded = new Set<string>(Array.isArray(def.guarded) ? def.guarded.map(String) : [])
  const hidden = new Set<string>(Array.isArray(def.hidden) ? def.hidden.map(String) : [])
  const casts: Record<string, string> = {}

  if (def.casts && typeof def.casts === 'object') {
    for (const [k, v] of Object.entries(def.casts as Record<string, unknown>))
      casts[k] = String(v)
  }

  if (def.attributes && typeof def.attributes === 'object') {
    for (const [attrName, rawAttr] of Object.entries(def.attributes as Record<string, unknown>)) {
      if (!rawAttr || typeof rawAttr !== 'object')
        continue

      const attr = rawAttr as Record<string, unknown>
      const info: Record<string, unknown> = {}

      if (attr.type !== undefined)
        info.type = String(attr.type)
      else if (attr.validation && typeof attr.validation === 'object') {
        const rule = (attr.validation as { rule?: { _type?: string, type?: string, name?: string } }).rule
        const ruleType = rule?._type ?? rule?.type ?? rule?.name
        if (typeof ruleType === 'string')
          info.type = ruleType
      }

      if (attr.fillable === true) {
        fillable.add(attrName)
        info.fillable = true
      }

      if (attr.guarded === true) {
        guarded.add(attrName)
        info.guarded = true
      }

      if (attr.hidden === true) {
        hidden.add(attrName)
        info.hidden = true
      }

      if (attr.unique === true)
        info.unique = true
      if (attr.nullable === true)
        info.nullable = true
      if (attr.default !== undefined && typeof attr.default !== 'function')
        info.default = attr.default

      if (attr.cast !== undefined) {
        casts[attrName] = String(attr.cast)
        info.cast = String(attr.cast)
      }

      attributes[attrName] = info
    }
  }

  const relationships: Record<string, string[]> = {}
  const relKeys = ['hasOne', 'hasMany', 'belongsTo', 'belongsToMany', 'hasOneThrough', 'hasManyThrough', 'morphOne', 'morphMany', 'morphTo', 'morphToMany']

  for (const rel of relKeys) {
    const list = normalizeRelationList(def[rel])
    if (list.length > 0)
      relationships[rel] = list
  }

  const traits: string[] = []

  if (def.traits && typeof def.traits === 'object') {
    for (const [traitName, traitVal] of Object.entries(def.traits as Record<string, unknown>)) {
      if (traitVal !== false && traitVal !== undefined && traitVal !== null)
        traits.push(traitName)
    }
  }

  const scopes: string[] = []
  if (def.scopes && typeof def.scopes === 'object')
    scopes.push(...Object.keys(def.scopes as Record<string, unknown>))

  return {
    name,
    source,
    file: filePath,
    table,
    primaryKey,
    autoIncrement,
    attributes,
    fillable: [...fillable],
    guarded: [...guarded],
    hidden: [...hidden],
    casts,
    relationships,
    traits,
    scopes,
  }
}

function parseModelSchemaStatically(content: string, fallbackName: string, source: 'app' | 'default', filePath: string): DevMCPModelSchema {
  const stringField = (key: string): string | undefined => {
    const match = new RegExp(`\\b${key}\\s*:\\s*['"\`]([^'"\`]+)['"\`]`).exec(content)
    return match?.[1]
  }
  const name = stringField('name') ?? fallbackName
  const table = stringField('table') ?? pluralizeSimple(name)
  const primaryKey = stringField('primaryKey') ?? 'id'
  const autoIncrement = !/\bautoIncrement\s*:\s*false\b/.test(content)

  const relationships: Record<string, string[]> = {}

  for (const rel of ['hasOne', 'hasMany', 'belongsTo', 'belongsToMany', 'hasOneThrough', 'hasManyThrough']) {
    const arrMatch = new RegExp(`\\b${rel}\\s*:\\s*\\[([^\\]]*)\\]`, 's').exec(content)

    if (arrMatch) {
      const items = [...arrMatch[1]!.matchAll(/['"`]([^'"`]+)['"`]/g)].map(m => m[1]!)
      if (items.length > 0)
        relationships[rel] = items
    }
  }

  const traits: string[] = []
  const traitsBlock = /\btraits\s*:\s*\{([\s\S]*?)\n\s{2}\}/.exec(content)?.[1]

  if (traitsBlock) {
    for (const match of traitsBlock.matchAll(/^\s{4}(\w+)\s*:\s*([^\n,]+)/gm)) {
      if (match[2]!.trim() !== 'false')
        traits.push(match[1]!)
    }
  }

  const attributes: Record<string, Record<string, unknown>> = {}
  const fillable: string[] = []
  const hidden: string[] = []
  const attrSection = /\battributes\s*:\s*\{([\s\S]*)/.exec(content)?.[1] ?? ''

  for (const match of attrSection.matchAll(/^\s{4}([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*\{/gm)) {
    const attrName = match[1]!
    attributes[attrName] = {}
  }

  if (/\bfillable\s*:\s*true\b/.test(attrSection)) {
    for (const attrName of Object.keys(attributes)) {
      const snippet = new RegExp(`${attrName}\\s*:\\s*\\{[\\s\\S]{0,400}`).exec(attrSection)?.[0] ?? ''

      if (/\bfillable\s*:\s*true\b/.test(snippet)) {
        fillable.push(attrName)
        attributes[attrName]!.fillable = true
      }

      if (/\bhidden\s*:\s*true\b/.test(snippet)) {
        hidden.push(attrName)
        attributes[attrName]!.hidden = true
      }
    }
  }

  return {
    name,
    source,
    file: filePath,
    table,
    primaryKey,
    autoIncrement,
    attributes,
    fillable,
    guarded: [],
    hidden,
    casts: {},
    relationships,
    traits,
    scopes: [],
  }
}

async function inspectModelFile(
  entry: DevMCPModelEntry,
  projectRoot: string,
): Promise<DevMCPModelSchema> {
  const fullPath = resolve(projectRoot, entry.file)

  try {
    const mod = await import(fullPath)
    const exported = mod?.default ?? mod?.[entry.name]

    if (exported && typeof exported === 'object') {
      const def = (exported as { _definition?: Record<string, unknown>, definition?: Record<string, unknown> })._definition
        ?? (exported as { definition?: Record<string, unknown> }).definition
        ?? (exported as Record<string, unknown>)
      return extractModelSchemaFromDefinition(def, entry.name, entry.source, entry.file)
    }
  }
  catch {
    // Fall back to static parsing if the model has unresolved runtime imports.
  }

  const content = await readFile(fullPath, 'utf8')
  return parseModelSchemaStatically(content, entry.name, entry.source, entry.file)
}

// ============================================================================
// Database Introspection & Querying
// ============================================================================

function normalizeQueryRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result))
    return result as Record<string, unknown>[]
  if (result && typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown[] }).rows))
    return (result as { rows: Record<string, unknown>[] }).rows

  return []
}

async function createDefaultQueryRunner(projectRoot: string, env: Record<string, string | undefined>): Promise<DevMCPQueryRunner | null> {
  const sqliteFile = env.DB_DATABASE && existsSync(resolve(projectRoot, env.DB_DATABASE))
    ? resolve(projectRoot, env.DB_DATABASE)
    : join(projectRoot, 'database/stacks.sqlite')

  try {
    const dbMod = await import('@stacksjs/database') as unknown as {
      db?: {
        raw?: (sql: string) => Promise<unknown>
        unsafe?: (sql: string) => Promise<unknown>
        transaction?: <T>(fn: (tx: { raw?: (sql: string) => Promise<unknown>, unsafe?: (sql: string) => Promise<unknown> }) => Promise<T>) => Promise<T>
      }
      detectDriver?: () => string
    }
    const driver = (typeof dbMod.detectDriver === 'function' ? dbMod.detectDriver() : (env.DB_CONNECTION ?? 'sqlite')).toLowerCase()

    // For SQLite, use a dedicated `{ readonly: true }` connection opened and closed
    // per query so we never mutate `PRAGMA query_only` on the shared write pool
    // and never leak an unclosed file descriptor.
    if ((driver === 'sqlite' || driver === 'sqlite3') && existsSync(sqliteFile)) {
      const { Database } = await import('bun:sqlite')
      const runIsolatedReadOnly = async (sql: string): Promise<Record<string, unknown>[]> => {
        const sqlite = new Database(sqliteFile, { readonly: true })

        try {
          return sqlite.query(sql).all() as Record<string, unknown>[]
        }
        finally {
          sqlite.close()
        }
      }
      return {
        driver: 'sqlite',
        query: runIsolatedReadOnly,
        queryReadOnly: runIsolatedReadOnly,
      }
    }

    const rawFn = dbMod.db?.unsafe ?? dbMod.db?.raw

    if (typeof rawFn === 'function') {
      const txFn = dbMod.db?.transaction
      const queryReadOnly = (typeof txFn === 'function' && (driver === 'postgres' || driver === 'postgresql' || driver === 'mysql' || driver === 'mariadb'))
        ? async (sql: string): Promise<Record<string, unknown>[]> => {
          return await txFn.call(dbMod.db, async (tx) => {
            const txExec = tx.unsafe ?? tx.raw
            if (typeof txExec !== 'function')
              return normalizeQueryRows(await rawFn.call(dbMod.db, sql))

            await txExec.call(tx, 'SET TRANSACTION READ ONLY')
            return normalizeQueryRows(await txExec.call(tx, sql))
          }) as Record<string, unknown>[]
        }
        : undefined

      return {
        driver,
        async query(sql: string) {
          return normalizeQueryRows(await rawFn.call(dbMod.db, sql))
        },
        queryReadOnly,
      }
    }
  }
  catch {
    // Fallback to direct SQLite file if configured.
  }

  if (existsSync(sqliteFile)) {
    const { Database } = await import('bun:sqlite')
    const runIsolatedReadOnly = async (sql: string): Promise<Record<string, unknown>[]> => {
      const sqlite = new Database(sqliteFile, { readonly: true })

      try {
        return sqlite.query(sql).all() as Record<string, unknown>[]
      }
      finally {
        sqlite.close()
      }
    }
    return {
      driver: 'sqlite',
      query: runIsolatedReadOnly,
      queryReadOnly: runIsolatedReadOnly,
    }
  }

  return null
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

async function introspectDatabaseSchema(
  runner: DevMCPQueryRunner,
  tableFilter?: string,
  includeRowCounts = true,
): Promise<{ driver: string, tables: DevMCPTableSchema[] }> {
  const driver = (runner.driver ?? 'sqlite').toLowerCase()

  if (driver === 'postgres' || driver === 'postgresql') {
    const tableRows = await runner.query(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    )
    const tables: DevMCPTableSchema[] = []

    for (const row of tableRows) {
      const name = String(row.name ?? row.table_name ?? '')
      if (!name || (tableFilter && name.toLowerCase() !== tableFilter.toLowerCase()))
        continue

      const escaped = name.replace(/'/g, '\'\'')
      const colRows = await runner.query(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${escaped}' ORDER BY ordinal_position`,
      )
      const pkRows = await runner.query(
        `SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_name = '${escaped}'`,
      ).catch(() => [])
      const pkSet = new Set(pkRows.map(r => String(r.column_name)))
      const columns: DevMCPTableColumn[] = colRows.map(c => ({
        name: String(c.column_name),
        type: String(c.data_type),
        nullable: String(c.is_nullable).toUpperCase() === 'YES',
        defaultValue: c.column_default ?? null,
        primaryKey: pkSet.has(String(c.column_name)),
      }))
      const idxRows = await runner.query(
        `SELECT indexname AS name, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = '${escaped}'`,
      ).catch(() => [])
      const indexes: DevMCPTableIndex[] = idxRows.map(idx => ({
        name: String(idx.name),
        columns: [],
        unique: /UNIQUE/i.test(String(idx.indexdef ?? '')),
      }))
      let rowCount: number | undefined

      if (includeRowCounts) {
        const countRows = await runner.query(`SELECT COUNT(*) AS count FROM ${quoteIdent(name)}`).catch(() => [])
        if (countRows[0]?.count !== undefined)
          rowCount = Number(countRows[0].count)
      }

      tables.push({ name, columns, primaryKeys: [...pkSet], indexes, ...(rowCount !== undefined ? { rowCount } : {}) })
    }

    return { driver, tables }
  }

  if (driver === 'mysql' || driver === 'mariadb') {
    const tableRows = await runner.query(`SHOW TABLES`)
    const tables: DevMCPTableSchema[] = []

    for (const row of tableRows) {
      const name = String(Object.values(row)[0] ?? '')
      if (!name || (tableFilter && name.toLowerCase() !== tableFilter.toLowerCase()))
        continue

      const escaped = name.replace(/'/g, '\'\'')
      const colRows = await runner.query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_KEY AS col_key FROM information_schema.columns WHERE table_name = '${escaped}' ORDER BY ORDINAL_POSITION`,
      )
      const primaryKeys: string[] = []
      const columns: DevMCPTableColumn[] = colRows.map((c) => {
        const isPk = String(c.col_key ?? '').toUpperCase() === 'PRI'
        if (isPk)
          primaryKeys.push(String(c.name))
        return {
          name: String(c.name),
          type: String(c.type),
          nullable: String(c.nullable).toUpperCase() === 'YES',
          defaultValue: c.dflt ?? null,
          primaryKey: isPk,
        }
      })
      let rowCount: number | undefined

      if (includeRowCounts) {
        const countRows = await runner.query(`SELECT COUNT(*) AS count FROM \`${name.replace(/`/g, '``')}\``).catch(() => [])
        if (countRows[0]?.count !== undefined)
          rowCount = Number(countRows[0].count)
      }

      tables.push({ name, columns, primaryKeys, indexes: [], ...(rowCount !== undefined ? { rowCount } : {}) })
    }

    return { driver, tables }
  }

  // Default: SQLite introspection
  const tableRows = await runner.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  )
  const tables: DevMCPTableSchema[] = []
  for (const row of tableRows) {
    const name = String(row.name ?? '')
    if (!name || (tableFilter && name.toLowerCase() !== tableFilter.toLowerCase()))
      continue

    const colRows = await runner.query(`PRAGMA table_info(${quoteIdent(name)})`)
    const primaryKeys: string[] = []
    const columns: DevMCPTableColumn[] = colRows.map((c) => {
      const isPk = Number(c.pk ?? 0) > 0
      if (isPk)
        primaryKeys.push(String(c.name))
      return {
        name: String(c.name),
        type: String(c.type || 'ANY'),
        nullable: Number(c.notnull ?? 0) === 0,
        defaultValue: c.dflt_value ?? null,
        primaryKey: isPk,
      }
    })

    const idxList = await runner.query(`PRAGMA index_list(${quoteIdent(name)})`).catch(() => [])
    const indexes: DevMCPTableIndex[] = []

    for (const idx of idxList) {
      const idxName = String(idx.name ?? '')
      if (!idxName)
        continue

      const idxInfo = await runner.query(`PRAGMA index_info(${quoteIdent(idxName)})`).catch(() => [])
      indexes.push({
        name: idxName,
        columns: idxInfo.map(col => String(col.name ?? '')).filter(Boolean),
        unique: Number(idx.unique ?? 0) === 1,
      })
    }

    let rowCount: number | undefined

    if (includeRowCounts) {
      const countRows = await runner.query(`SELECT COUNT(*) AS count FROM ${quoteIdent(name)}`).catch(() => [])
      if (countRows[0]?.count !== undefined)
        rowCount = Number(countRows[0].count)
    }

    tables.push({
      name,
      columns,
      primaryKeys,
      indexes,
      ...(rowCount !== undefined ? { rowCount } : {}),
    })
  }

  return { driver, tables }
}

// ============================================================================
// Log Reader & Docs Search
// ============================================================================

async function defaultReadLogs(
  logsDir: string,
  params: { lines: number, level?: string, search?: string, file?: string },
): Promise<DevMCPLogsResult> {
  if (!existsSync(logsDir))
    return { file: null, totalLines: 0, matchedLines: 0, lines: [] }

  let targetFile: string | null = null

  if (params.file) {
    const safeName = basename(params.file)
    if (safeName !== params.file || safeName.startsWith('.'))
      throw new Error('Invalid log filename.')

    const candidate = join(logsDir, safeName)
    if (existsSync(candidate))
      targetFile = candidate
  }
  else {
    const entries = await readdir(logsDir).catch(() => [])
    const logFiles = entries
      .filter(name => (name.endsWith('.log') || name.endsWith('.txt')) && !name.startsWith('.'))
      .map(name => ({ name, path: join(logsDir, name), mtime: statSync(join(logsDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    targetFile = logFiles[0]?.path ?? null
  }

  if (!targetFile)
    return { file: null, totalLines: 0, matchedLines: 0, lines: [] }

  // Bound log reads to the trailing 2 MiB so huge production log files cannot OOM the process.
  const MAX_LOG_READ_BYTES = 2 * 1024 * 1024
  const fileInfo = statSync(targetFile)
  const raw = fileInfo.size > MAX_LOG_READ_BYTES
    ? await Bun.file(targetFile).slice(fileInfo.size - MAX_LOG_READ_BYTES).text()
    : await readFile(targetFile, 'utf8')
  const allLines = raw.split(/\r?\n/).filter(line => line.length > 0)

  const levelFilter = params.level?.trim().toLowerCase()
  const searchFilter = params.search?.trim().toLowerCase()

  const filtered = allLines.filter((line) => {
    const lower = line.toLowerCase()
    if (levelFilter && !lower.includes(levelFilter))
      return false
    if (searchFilter && !lower.includes(searchFilter))
      return false

    return true
  })

  const cap = Math.max(1, Math.min(500, params.lines))
  const tail = filtered.slice(-cap)

  return {
    file: basename(targetFile),
    totalLines: allLines.length,
    matchedLines: filtered.length,
    lines: tail,
  }
}

function extractTitle(content: string, fallbackPath: string): string {
  const h1 = /^#\s+(.+)$/m.exec(content)
  if (h1?.[1])
    return h1[1].trim()

  const fmTitle = /^title:\s*['"]?([^'"\n]+)['"]?$/m.exec(content)
  if (fmTitle?.[1])
    return fmTitle[1].trim()

  return fallbackPath
}

function extractSnippet(content: string, tokens: string[], phrase: string): string {
  const lower = content.toLowerCase()
  let pos = lower.indexOf(phrase)

  if (pos === -1) {
    for (const token of tokens) {
      const idx = lower.indexOf(token)

      if (idx !== -1) {
        pos = idx
        break
      }
    }
  }

  if (pos === -1)
    pos = 0
  const start = Math.max(0, pos - 90)
  const end = Math.min(content.length, pos + 210)
  const snippet = content.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '...' : ''}${snippet}${end < content.length ? '...' : ''}`
}

async function discoverSkillRoots(projectRoot: string, explicitSkillsDir?: string): Promise<string[]> {
  if (explicitSkillsDir)
    return [explicitSkillsDir]

  const roots: string[] = [join(projectRoot, 'app/Skills')]

  for (const parent of [join(projectRoot, 'storage/framework/core'), join(projectRoot, 'node_modules/@stacksjs')]) {
    if (!existsSync(parent))
      continue

    let entries: string[]

    try {
      entries = (await readdir(parent)).sort()
    }
    catch {
      continue
    }

    for (const entry of entries) {
      if (entry === 'defaults')
        continue

      const skillsDir = join(parent, entry, 'skills')

      try {
        if (statSync(skillsDir).isDirectory())
          roots.push(skillsDir)
      }
      catch {
        // Ignore broken symlinks or unreadable entries.
      }
    }
  }

  roots.push(join(projectRoot, 'storage/framework/defaults/ai/skills'))
  return roots
}

async function collectDeduplicatedSkillFiles(roots: readonly string[]): Promise<string[]> {
  const seenSkills = new Set<string>()
  const files: string[] = []

  for (const root of roots) {
    if (!existsSync(root))
      continue

    let entries: string[]

    try {
      entries = (await readdir(root)).sort()
    }
    catch {
      continue
    }

    for (const entry of entries) {
      if (seenSkills.has(entry))
        continue

      const skillDir = join(root, entry)

      try {
        if (!statSync(skillDir).isDirectory() || !statSync(join(skillDir, 'SKILL.md')).isFile())
          continue
      }
      catch {
        continue
      }

      seenSkills.add(entry)
      const skillFiles = await walkFiles(skillDir, f => f.endsWith('.md') || f.endsWith('.mdx'))
      files.push(...skillFiles)
    }
  }

  return files
}

async function defaultSearchDocs(
  docsDir: string,
  explicitSkillsDir: string | undefined,
  projectRoot: string,
  params: { query: string, scope: 'all' | 'docs' | 'skills', limit: number },
): Promise<DevMCPDocsSearchResult> {
  const phrase = params.query.trim().toLowerCase()
  const tokens = phrase.split(/[^a-z0-9_-]+/).filter(t => t.length >= 2)
  const effectiveTokens = tokens.length > 0 ? tokens : [phrase]

  const targets: Array<{ file: string, source: 'docs' | 'skills' }> = []

  if (params.scope === 'all' || params.scope === 'docs') {
    const docFiles = await walkFiles(docsDir, f => f.endsWith('.md') || f.endsWith('.mdx'))
    for (const file of docFiles)
      targets.push({ file, source: 'docs' })
  }

  if (params.scope === 'all' || params.scope === 'skills') {
    const skillRoots = await discoverSkillRoots(projectRoot, explicitSkillsDir)
    const skillFiles = await collectDeduplicatedSkillFiles(skillRoots)
    for (const file of skillFiles)
      targets.push({ file, source: 'skills' })
  }

  const hits: DevMCPDocsHit[] = []

  for (const target of targets) {
    let content: string

    try {
      content = await readFile(target.file, 'utf8')
    }
    catch {
      continue
    }

    const relPath = relative(projectRoot, target.file) || target.file
    const lowerPath = relPath.toLowerCase()
    const lowerContent = content.toLowerCase()
    const title = extractTitle(content, relPath)
    const lowerTitle = title.toLowerCase()

    let score = 0
    if (lowerTitle.includes(phrase))
      score += 15
    if (lowerPath.includes(phrase))
      score += 10
    if (lowerContent.includes(phrase))
      score += 8

    let matchedTokens = 0

    for (const token of effectiveTokens) {
      let tokenHit = false

      if (lowerTitle.includes(token)) {
        score += 6
        tokenHit = true
      }

      if (lowerPath.includes(token)) {
        score += 4
        tokenHit = true
      }

      if (lowerContent.includes(token)) {
        // Count up to 5 occurrences to reward denser relevance without runaway scores
        let count = 0
        let idx = lowerContent.indexOf(token)

        while (idx !== -1 && count < 5) {
          count++
          idx = lowerContent.indexOf(token, idx + token.length)
        }

        score += count
        tokenHit = true
      }

      if (tokenHit)
        matchedTokens++
    }

    if (score === 0)
      continue
    // Bonus when every token matched
    if (matchedTokens === effectiveTokens.length && effectiveTokens.length > 1)
      score += 5

    hits.push({
      path: relPath,
      source: target.source,
      title,
      score,
      snippet: extractSnippet(content, effectiveTokens, phrase),
    })
  }

  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  const cap = Math.max(1, Math.min(50, params.limit))
  return {
    query: params.query,
    totalMatches: hits.length,
    results: hits.slice(0, cap),
  }
}

// ============================================================================
// Default Runtime Resolvers
// ============================================================================

async function loadDefaultConfig(): Promise<Record<string, unknown>> {
  try {
    const mod = await import('@stacksjs/config') as unknown as { config?: Record<string, unknown> }
    return (mod.config ?? {}) as Record<string, unknown>
  }
  catch {
    return {}
  }
}

async function loadDefaultRoutes(): Promise<DevMCPRouteInfo[]> {
  try {
    const mod = await import('@stacksjs/router/runtime') as unknown as { route?: { routes?: Array<Record<string, unknown>> } }
    const routes = mod.route?.routes ?? []
    return routes.map(r => ({
      method: String(r.method ?? 'GET').toUpperCase(),
      path: String(r.path ?? '/'),
      ...(typeof r.name === 'string' && r.name ? { name: r.name } : {}),
      ...(typeof r.handler === 'string' ? { handler: r.handler } : typeof r.handler === 'function' ? { handler: (r.handler as { name?: string }).name || 'closure' } : {}),
      middleware: Array.isArray(r.middleware) ? r.middleware.map(m => typeof m === 'string' ? m : (m as { name?: string })?.name ?? 'middleware') : [],
    }))
  }
  catch {
    return []
  }
}

async function readStacksVersion(projectRoot: string): Promise<string> {
  for (const candidate of [join(projectRoot, 'package.json'), join(projectRoot, 'storage/framework/core/ai/package.json')]) {
    try {
      if (!existsSync(candidate))
        continue

      const pkg = JSON.parse(await readFile(candidate, 'utf8')) as { version?: string }
      if (pkg.version)
        return pkg.version
    }
    catch { /* continue */ }
  }

  return '0.0.0'
}

async function listCorePackages(projectRoot: string): Promise<string[]> {
  const coreDir = join(projectRoot, 'storage/framework/core')

  if (existsSync(coreDir)) {
    try {
      const entries = await readdir(coreDir, { withFileTypes: true })
      return entries
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => `@stacksjs/${e.name}`)
        .sort()
    }
    catch { /* fallback below */ }
  }

  try {
    const pkg = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    return [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
      .filter(name => name.startsWith('@stacksjs/'))
      .sort()
  }
  catch {
    return []
  }
}

async function defaultQueryDebugbarEntries(
  params: DevMCPDebugbarQueryParams,
  debugbarDir: string,
): Promise<{ entries: unknown[], total: number, hasMore: boolean }> {
  try {
    const mod = await import('@stacksjs/debugbar') as {
      queryDebugbarEntries?: (opts: DevMCPDebugbarQueryParams) => Promise<{ entries: unknown[], total: number, hasMore: boolean }>
    }
    if (typeof mod.queryDebugbarEntries === 'function')
      return await mod.queryDebugbarEntries({ ...params, storageDir: params.storageDir ?? debugbarDir })
  }
  catch {
    // Fallback if @stacksjs/debugbar is unavailable.
  }
  return { entries: [], total: 0, hasMore: false }
}

function getByPath(obj: Record<string, unknown>, rawPath: string): { found: boolean, value: unknown, lastKey: string } {
  const trimmed = rawPath.trim().replace(/^config\./, '')
  if (!trimmed)
    return { found: true, value: obj, lastKey: '' }

  const segments = trimmed.split('.').filter(Boolean)
  let current: unknown = obj

  for (const segment of segments) {
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype')
      return { found: false, value: undefined, lastKey: segment }
    if (current === null || current === undefined || typeof current !== 'object')
      return { found: false, value: undefined, lastKey: segment }
    if (!Object.hasOwn(current as object, segment))
      return { found: false, value: undefined, lastKey: segment }

    current = (current as Record<string, unknown>)[segment]
  }

  return { found: true, value: current, lastKey: segments.at(-1) ?? '' }
}

function readDriver(cfg: Record<string, unknown>, env: Record<string, string | undefined>, paths: string[], envKeys: string[], fallback = 'unknown'): string {
  for (const path of paths) {
    const hit = getByPath(cfg, path)
    if (hit.found && typeof hit.value === 'string' && hit.value.trim())
      return hit.value.trim()
  }

  for (const key of envKeys) {
    const val = env[key]
    if (typeof val === 'string' && val.trim())
      return val.trim()
  }

  return fallback
}

// ============================================================================
// createDevMCPServer
// ============================================================================

/**
 * Create the Stacks Local Development MCP Server exposing 11 live runtime
 * introspection tools for AI coding agents.
 */
export function createDevMCPServer(options: DevMCPServerOptions = {}): MCPServerInstance {
  const projectRoot = options.projectRoot ?? process.cwd()
  const appModelsDir = options.appModelsDir ?? join(projectRoot, 'app/Models')
  const defaultModelsDir = options.defaultModelsDir ?? join(projectRoot, 'storage/framework/defaults/app/Models')
  const docsDir = options.docsDir ?? join(projectRoot, 'docs')
  const explicitSkillsDir = options.skillsDir
  const logsDir = options.logsDir ?? join(projectRoot, 'storage/logs')
  const debugbarDir = options.debugbarDir ?? join(projectRoot, 'storage/framework/debugbar')
  const env = options.env ?? process.env

  const resolveConfig = () => options.getConfig ? Promise.resolve(options.getConfig()) : loadDefaultConfig()
  const resolveRoutes = () => options.getRoutes ? Promise.resolve(options.getRoutes()) : loadDefaultRoutes()
  const resolveModels = () => options.listModels ? Promise.resolve(options.listModels()) : discoverModels(appModelsDir, defaultModelsDir, projectRoot)

  let cachedRunner: DevMCPQueryRunner | null | undefined
  const resolveRunner = async (): Promise<DevMCPQueryRunner | null> => {
    if (options.queryRunner)
      return options.queryRunner

    if (cachedRunner === undefined)
      cachedRunner = await createDefaultQueryRunner(projectRoot, env)
    return cachedRunner
  }

  const tools: MCPServerTool<unknown>[] = [
    // 1. application_info
    {
      name: 'application_info',
      title: 'Application Info',
      description: 'Inspect Stacks version, Bun runtime, Node compatibility, environment, active drivers (database, cache, queue, mail, storage, search, realtime), model/route counts, and installed core packages.',
      inputSchema: { type: 'object', additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute() {
        const [stacksVersion, cfg, routes, models, corePackages] = await Promise.all([
          readStacksVersion(projectRoot),
          resolveConfig(),
          resolveRoutes(),
          resolveModels(),
          listCorePackages(projectRoot),
        ])

        const info = {
          stacksVersion,
          bunVersion: typeof Bun !== 'undefined' ? Bun.version : process.version,
          nodeCompat: process.versions.node ?? 'unknown',
          appEnv: readDriver(cfg, env, ['app.env'], ['APP_ENV', 'NODE_ENV'], 'development'),
          drivers: {
            database: readDriver(cfg, env, ['database.default'], ['DB_CONNECTION'], 'sqlite'),
            cache: readDriver(cfg, env, ['cache.driver', 'cache.default'], ['CACHE_DRIVER'], 'memory'),
            queue: readDriver(cfg, env, ['queue.default', 'queue.driver'], ['QUEUE_DRIVER', 'QUEUE_CONNECTION'], 'sync'),
            mail: readDriver(cfg, env, ['email.default', 'mail.driver', 'email.driver'], ['MAIL_MAILER', 'MAIL_DRIVER'], 'log'),
            storage: readDriver(cfg, env, ['storage.driver', 'filesystems.default'], ['FILESYSTEM_DRIVER', 'STORAGE_DRIVER'], 'local'),
            search: readDriver(cfg, env, ['searchEngine.driver', 'search.driver'], ['SEARCH_ENGINE_DRIVER', 'SEARCH_DRIVER'], 'meilisearch'),
            realtime: readDriver(cfg, env, ['realtime.driver'], ['REALTIME_DRIVER', 'BROADCAST_DRIVER'], 'socket'),
          },
          modelCount: models.length,
          routeCount: routes.length,
          corePackages,
        }
        return mcpTextResult(info)
      },
    },

    // 2. list_routes
    {
      name: 'list_routes',
      title: 'List Routes',
      description: 'List live registered application routes with optional filtering by HTTP method, path substring, or middleware.',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', description: 'Filter by HTTP method (e.g. GET, POST).' },
          pathContains: { type: 'string', description: 'Case-insensitive substring match against route path.' },
          middleware: { type: 'string', description: 'Filter routes that include a matching middleware name.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const all = await resolveRoutes()
        const methodFilter = typeof args.method === 'string' && args.method.trim() ? args.method.trim().toUpperCase() : undefined
        const pathFilter = typeof args.pathContains === 'string' && args.pathContains.trim() ? args.pathContains.trim().toLowerCase() : undefined
        const mwFilter = typeof args.middleware === 'string' && args.middleware.trim() ? args.middleware.trim().toLowerCase() : undefined

        const routes = all.filter((route) => {
          if (methodFilter && route.method.toUpperCase() !== methodFilter)
            return false
          if (pathFilter && !route.path.toLowerCase().includes(pathFilter))
            return false
          if (mwFilter && !(route.middleware ?? []).some(m => m.toLowerCase().includes(mwFilter)))
            return false

          return true
        })

        return mcpTextResult({ count: routes.length, routes })
      },
    },

    // 3. list_models
    {
      name: 'list_models',
      title: 'List Models',
      description: 'Discover Stacks models from app/Models/ and storage/framework/defaults/app/Models/ with their source (app vs default).',
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['all', 'app', 'default'], description: 'Filter by model source.' },
          search: { type: 'string', description: 'Case-insensitive substring match on model name.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const all = await resolveModels()
        const source = typeof args.source === 'string' ? args.source : 'all'
        const search = typeof args.search === 'string' && args.search.trim() ? args.search.trim().toLowerCase() : undefined

        const models = all.filter((m) => {
          if (source !== 'all' && m.source !== source)
            return false
          if (search && !m.name.toLowerCase().includes(search))
            return false

          return true
        })

        return mcpTextResult({ count: models.length, models })
      },
    },

    // 4. model_schema
    {
      name: 'model_schema',
      title: 'Model Schema',
      description: 'Inspect a specific Stacks model table, attributes, types, fillable/guarded/hidden fields, casts, relationships, traits, and scopes.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, description: 'Model name (e.g. User, Post).' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const wanted = String(args.name).trim()

        if (options.getModelSchema) {
          const schema = await options.getModelSchema(wanted)
          if (!schema)
            return mcpTextResult({ error: `Model "${wanted}" not found.` }, true)

          return mcpTextResult(schema as unknown as Record<string, unknown>)
        }

        const models = await resolveModels()
        const match = models.find(m => m.name.toLowerCase() === wanted.toLowerCase())
        if (!match)
          return mcpTextResult({ error: `Model "${wanted}" not found.` }, true)

        const schema = await inspectModelFile(match, projectRoot)
        return mcpTextResult(schema as unknown as Record<string, unknown>)
      },
    },

    // 5. database_schema
    {
      name: 'database_schema',
      title: 'Database Schema',
      description: 'Inspect live database tables, columns, primary keys, indexes, and row counts.',
      inputSchema: {
        type: 'object',
        properties: {
          table: { type: 'string', description: 'Optional single table name to inspect.' },
          includeRowCounts: { type: 'boolean', description: 'Whether to include row counts per table (default true).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const table = typeof args.table === 'string' && args.table.trim() ? args.table.trim() : undefined
        const includeRowCounts = args.includeRowCounts !== false

        if (options.getDatabaseSchema) {
          const result = await options.getDatabaseSchema(table, includeRowCounts)
          return mcpTextResult({ ...result, tableCount: result.tables.length })
        }

        const runner = await resolveRunner()
        if (!runner)
          return mcpTextResult({ error: 'No database connection available.' }, true)

        const result = await introspectDatabaseSchema(runner, table, includeRowCounts)
        return mcpTextResult({ ...result, tableCount: result.tables.length })
      },
    },

    // 6. database_query (strictly read-only!)
    {
      name: 'database_query',
      title: 'Database Query (Read-Only)',
      description: 'Execute a strictly read-only SQL query (SELECT, EXPLAIN, read-only PRAGMA, SHOW, or WITH ... SELECT). Rejects all writes, DDL, and multi-statement queries.',
      inputSchema: {
        type: 'object',
        properties: {
          sql: { type: 'string', minLength: 1, description: 'Read-only SQL query.' },
          limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum rows to return (default 100).' },
        },
        required: ['sql'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const sql = String(args.sql)
        const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(1000, Math.floor(args.limit))) : 100
        const validation = validateReadOnlySql(sql)
        if (!validation.ok)
          return mcpTextResult({ error: validation.reason }, true)

        const runner = await resolveRunner()
        if (!runner)
          return mcpTextResult({ error: 'No database connection available.' }, true)

        try {
          const allRows = await executeReadOnlyQuery(runner, validation.normalized)
          const truncated = allRows.length > limit
          const rows = truncated ? allRows.slice(0, limit) : allRows
          return mcpTextResult({
            rows,
            rowCount: rows.length,
            totalRowsReturned: allRows.length,
            truncated,
            limit,
          })
        }
        catch (error) {
          return mcpTextResult({ error: error instanceof Error ? error.message : String(error) }, true)
        }
      },
    },

    // 7. tinker_eval
    {
      name: 'tinker_eval',
      title: 'Tinker Eval',
      description: 'Evaluate a TypeScript/JavaScript expression or snippet in a controlled context with timeout and captured console output.',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', minLength: 1, description: 'JavaScript/TypeScript expression or statements to evaluate.' },
          timeoutMs: { type: 'integer', minimum: 50, maximum: 30000, description: 'Execution timeout in milliseconds (default 5000).' },
        },
        required: ['code'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async execute(args) {
        const isProd = (process.env.APP_ENV || process.env.NODE_ENV || '').toLowerCase() === 'production'
        if (isProd && !(options as { allowTinkerInProduction?: boolean }).allowTinkerInProduction) {
          return mcpTextResult({ error: 'tinker_eval is disabled in production environments.' }, true)
        }

        const code = String(args.code)
        const timeoutMs = typeof args.timeoutMs === 'number' ? Math.max(50, Math.min(30000, Math.floor(args.timeoutMs))) : 5000
        const context = options.tinkerContext ?? {}

        try {
          let evalResult: DevMCPEvalResult

          if (options.evaluate) {
            evalResult = await options.evaluate(code, { timeoutMs, context })
          }
          else {
            const explicitTinker = options.tinkerSession
            const isTestEnv = process.env.BUN_ENV === 'test' || process.env.NODE_ENV === 'test'
            const shouldUseTinker = explicitTinker === true
              || (typeof explicitTinker === 'object' && explicitTinker !== null)
              || (explicitTinker === undefined && options.tinkerContext === undefined && !isTestEnv)

            let tinkerResult: DevMCPEvalResult | null = null

            if (shouldUseTinker) {
              const boot = typeof explicitTinker === 'object' && explicitTinker !== null
                ? (explicitTinker.boot ?? true)
                : true
              const cwd = typeof explicitTinker === 'object' && explicitTinker !== null
                ? (explicitTinker.cwd ?? options.projectRoot)
                : options.projectRoot
              tinkerResult = await evaluateWithTinkerSession(code, { timeoutMs, context, boot, cwd })
            }

            evalResult = tinkerResult ?? await defaultEvaluate(code, { timeoutMs, context })
          }

          return mcpTextResult({
            result: safeSerialize(evalResult.result),
            logs: evalResult.logs,
            durationMs: evalResult.durationMs,
          })
        }
        catch (error) {
          return mcpTextResult({
            error: error instanceof Error ? error.message : String(error),
          }, true)
        }
      },
    },

    // 8. get_config
    {
      name: 'get_config',
      title: 'Get Config',
      description: 'Read application configuration by dot-path (e.g. database.default or config.database.default) with automatic secret redaction.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional dot-path into config (omit for top-level config summary).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const cfg = await resolveConfig()
        const rawPath = typeof args.path === 'string' ? args.path : ''
        const lookup = getByPath(cfg, rawPath)
        if (!lookup.found)
          return mcpTextResult({ path: rawPath, found: false, value: null })

        // If any path segment is a secret key name, mask the returned value outright.
        const segments = rawPath.trim().replace(/^config\./, '').split('.').filter(Boolean)
        const redactedValue = segments.some(isSecretConfigKey)
          ? CONFIG_REDACTED
          : redactConfigSecrets(lookup.value)

        return mcpTextResult({
          path: segments.join('.') || 'config',
          found: true,
          value: redactedValue,
        })
      },
    },

    // 9. read_logs
    {
      name: 'read_logs',
      title: 'Read Logs',
      description: 'Tail recent application log lines from storage/logs with optional level and search filters.',
      inputSchema: {
        type: 'object',
        properties: {
          lines: { type: 'integer', minimum: 1, maximum: 500, description: 'Number of tail lines to return (default 50).' },
          level: { type: 'string', description: 'Optional log level filter (e.g. error, warn, info, debug).' },
          search: { type: 'string', description: 'Optional case-insensitive substring search.' },
          file: { type: 'string', description: 'Optional specific log filename inside storage/logs.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const params = {
          lines: typeof args.lines === 'number' ? Math.max(1, Math.min(500, Math.floor(args.lines))) : 50,
          ...(typeof args.level === 'string' && args.level.trim() ? { level: args.level.trim() } : {}),
          ...(typeof args.search === 'string' && args.search.trim() ? { search: args.search.trim() } : {}),
          ...(typeof args.file === 'string' && args.file.trim() ? { file: args.file.trim() } : {}),
        }

        try {
          const result = options.readLogs
            ? await options.readLogs(params)
            : await defaultReadLogs(logsDir, params)
          return mcpTextResult(result as unknown as Record<string, unknown>)
        }
        catch (error) {
          return mcpTextResult({ error: error instanceof Error ? error.message : String(error) }, true)
        }
      },
    },

    // 10. debugbar_entries
    {
      name: 'debugbar_entries',
      title: 'Debugbar Entries',
      description: 'Query recent Telescope/Debugbar entries (requests, jobs, scheduled tasks, commands) by type, status, tag, or full-text search.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['request', 'job', 'schedule', 'command'], description: 'Entry type filter.' },
          status: { type: 'string', enum: ['ok', 'error', 'failed'], description: 'Outcome status filter.' },
          tag: { type: 'string', description: 'Tag filter.' },
          search: { type: 'string', description: 'Full-text search across URL, name, error, tags, and queries.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum entries to return (default 25).' },
          offset: { type: 'integer', minimum: 0, description: 'Pagination offset (default 0).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const params: DevMCPDebugbarQueryParams = {
          ...(typeof args.type === 'string' ? { type: args.type as DevMCPDebugbarQueryParams['type'] } : {}),
          ...(typeof args.status === 'string' ? { status: args.status as DevMCPDebugbarQueryParams['status'] } : {}),
          ...(typeof args.tag === 'string' && args.tag.trim() ? { tag: args.tag.trim() } : {}),
          ...(typeof args.search === 'string' && args.search.trim() ? { search: args.search.trim() } : {}),
          limit: typeof args.limit === 'number' ? Math.max(1, Math.min(200, Math.floor(args.limit))) : 25,
          offset: typeof args.offset === 'number' ? Math.max(0, Math.floor(args.offset)) : 0,
          storageDir: debugbarDir,
        }
        const result = options.queryDebugbarEntries
          ? await options.queryDebugbarEntries(params)
          : await defaultQueryDebugbarEntries(params, debugbarDir)
        return mcpTextResult(result as unknown as Record<string, unknown>)
      },
    },

    // 11. search_docs
    {
      name: 'search_docs',
      title: 'Search Docs',
      description: 'Full-text keyword search across local Stacks documentation (docs/) and resolved AI skills (app, installed @stacksjs/* packages, core packages, and bundled defaults).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, description: 'Search keywords or phrase.' },
          scope: { type: 'string', enum: ['all', 'docs', 'skills'], description: 'Restrict search to docs, skills, or all (default all).' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum results to return (default 10).' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(args) {
        const params = {
          query: String(args.query).trim(),
          scope: (typeof args.scope === 'string' ? args.scope : 'all') as 'all' | 'docs' | 'skills',
          limit: typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 10,
        }
        const result = options.searchDocs
          ? await options.searchDocs(params)
          : await defaultSearchDocs(docsDir, explicitSkillsDir, projectRoot, params)
        return mcpTextResult(result as unknown as Record<string, unknown>)
      },
    },

    ...(options.extraTools ?? []),
  ]

  return createMCPServer({
    name: options.name ?? 'stacks-dev',
    version: options.version ?? '1.0.0',
    instructions: options.instructions ?? 'Stacks local development MCP server providing live runtime introspection for routes, models, database schema, read-only SQL queries, tinker evaluation, redacted config, logs, debugbar/telescope entries, and documentation search.',
    authenticate: options.authenticate ?? (() => ({ local: true })),
    allowedOrigins: options.allowedOrigins,
    onError: options.onError,
    tools,
  })
}
