/**
 * Telescope-scope execution recording, searchable history, pruning, and HTML inspector.
 *
 * Extends the debugbar beyond HTTP requests to capture queued jobs, scheduled
 * tasks, and CLI commands into the same file-backed record directory, with
 * tags, status classification, full-text search, retention pruning, and a
 * self-contained HTML dashboard ready for `/__telescope` or `/__debugbar/history`.
 */
import type {
  DebugbarEntryStatus,
  DebugbarEntryType,
  DebugbarHttpMethod,
  DebugbarLogLevel,
  DebugbarRecord,
  DebugbarSummary,
  ExceptionEntry,
  LogEntry,
  QueriesSection,
  QueryEntry,
  QueryKind,
} from './types'
import type { DebugbarStore } from './storage'
import { readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { storagePath } from '@stacksjs/path'
import { createRecordId, isRecordId } from './context'
import { redact, redactBindings, redactString } from './redact'
import { debugbarRuntime } from './runtime'
import { analyzeQueries } from './sql'
import { isProductionEnvironment } from './state'
import { createStore } from './storage'

const RECORD_FILE = /^([0-9a-z]{20,32})\.json$/
const DEFAULT_MAX_REQUESTS = 500
const DEFAULT_SLOW_QUERY_MS = 100
const DEFAULT_N_PLUS_ONE = 5
const MAX_CACHED_STORES = 64

const storeCache = new Map<string, DebugbarStore>()

function getCachedStore(directory: string, maxRequests: number): DebugbarStore {
  const key = `${directory}::${maxRequests}`
  const existing = storeCache.get(key)
  if (existing)
    return existing

  if (storeCache.size >= MAX_CACHED_STORES) {
    const oldestKey = storeCache.keys().next().value
    if (oldestKey !== undefined)
      storeCache.delete(oldestKey)
  }

  const store = createStore({ directory, maxRequests })
  storeCache.set(key, store)
  return store
}

export interface ExecutionQueryInput {
  sql: string
  params?: readonly unknown[]
  duration?: number
  durationMs?: number
  rows?: number
  kind?: QueryKind
  source?: string
  error?: string
  start?: number
}

export interface ExecutionLogInput {
  level: DebugbarLogLevel
  message: string
  context?: unknown
  at?: number
}

export interface JobExecutionInput {
  name: string
  queue: string
  connection: string
  payload?: unknown
  status: DebugbarEntryStatus
  durationMs: number
  attempts?: number
  error?: string | Error
  tags?: readonly string[]
  queries?: readonly ExecutionQueryInput[]
  logs?: readonly ExecutionLogInput[]
  startedAt?: string | number | Date
  storageDir?: string
  maxRequests?: number
}

export interface ScheduledTaskInput {
  name: string
  expression?: string
  command?: string
  status: DebugbarEntryStatus
  durationMs: number
  output?: string
  error?: string | Error
  tags?: readonly string[]
  startedAt?: string | number | Date
  storageDir?: string
  maxRequests?: number
}

export interface CommandExecutionInput {
  name: string
  args?: readonly string[]
  exitCode: number
  durationMs: number
  output?: string
  error?: string | Error
  status?: DebugbarEntryStatus
  tags?: readonly string[]
  startedAt?: string | number | Date
  storageDir?: string
  maxRequests?: number
}

export interface ExecutionMeta {
  name: string
  queue?: string
  connection?: string
  payload?: unknown
  attempts?: number
  expression?: string
  command?: string
  args?: readonly string[]
  method?: DebugbarHttpMethod
  url?: string
  path?: string
  tags?: readonly string[]
  queries?: readonly ExecutionQueryInput[]
  logs?: readonly ExecutionLogInput[]
  startedAt?: string | number | Date
  storageDir?: string
  maxRequests?: number
}

export interface DebugbarQueryOptions {
  type?: DebugbarEntryType | readonly DebugbarEntryType[]
  tag?: string | readonly string[]
  status?: DebugbarEntryStatus | readonly DebugbarEntryStatus[]
  hasExceptions?: boolean
  search?: string
  since?: string | number | Date
  until?: string | number | Date
  limit?: number
  offset?: number
  storageDir?: string
}

export interface DebugbarQueryResult {
  entries: DebugbarRecord[]
  total: number
  hasMore: boolean
}

export interface DebugbarPruneOptions {
  maxAgeHours?: number
  keepLatest?: number
  storageDir?: string
  /** Override current clock (ms since epoch) for deterministic testing. */
  now?: number
}

export interface DebugbarPruneResult {
  deleted: number
  remaining: number
}

export type TelescopeDashboardTypeFilter = DebugbarEntryType | 'all' | 'exceptions'
export type TelescopeDashboardStatusFilter = DebugbarEntryStatus | 'all'

export interface TelescopeDashboardFilters {
  type?: TelescopeDashboardTypeFilter
  status?: TelescopeDashboardStatusFilter
  tag?: string
  search?: string
  baseUrl?: string
  detailBaseUrl?: string
  title?: string
  offset?: number
  limit?: number
  hasMore?: boolean
  total?: number
}

function defaultStorageDirectory(): string {
  const active = debugbarRuntime()
  if (active)
    return active.store.directory

  try {
    return storagePath('framework/debugbar')
  }
  catch {
    return join(process.cwd(), 'storage/framework/debugbar')
  }
}

function resolveWriteDirectory(explicit?: string): string | null {
  if (explicit)
    return explicit

  const active = debugbarRuntime()
  if (active)
    return active.store.directory
  if (isProductionEnvironment())
    return null

  return defaultStorageDirectory()
}

function toTimestampMs(value?: string | number | Date): number | undefined {
  if (value === undefined || value === null)
    return undefined
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? undefined : value.getTime()
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined

  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags))
    return []

  const seen = new Set<string>()
  const out: string[] = []

  for (const raw of tags) {
    if (typeof raw !== 'string')
      continue

    const clean = raw.trim()
    if (!clean || seen.has(clean))
      continue

    seen.add(clean)
    out.push(clean.slice(0, 100))
  }

  return out
}

function normalizeError(error?: string | Error): { name: string, message: string, stack?: string } | undefined {
  if (!error)
    return undefined

  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: redactString(error.message || String(error)).slice(0, 2000),
      ...(error.stack ? { stack: redactString(error.stack).slice(0, 4000) } : {}),
    }
  }

  const text = redactString(String(error))
  return { name: 'Error', message: text.slice(0, 2000) }
}

function memoryMb(): number {
  return Math.round(process.memoryUsage().rss / 1048576 * 10) / 10
}

function buildQueriesSection(queries?: readonly ExecutionQueryInput[]): QueriesSection | undefined {
  if (!Array.isArray(queries) || queries.length === 0)
    return undefined

  const statements: QueryEntry[] = queries.map((query, index) => ({
    sql: redactString(query.sql),
    params: redactBindings(query.params),
    start: query.start ?? index,
    duration: Number.isFinite(query.durationMs ?? query.duration) ? Number(query.durationMs ?? query.duration) : 0,
    ...(query.rows !== undefined ? { rows: query.rows } : {}),
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.source ? { source: query.source } : {}),
    ...(query.error ? { error: redactString(query.error) } : {}),
  }))
  return analyzeQueries(statements, {
    slowThresholdMs: DEFAULT_SLOW_QUERY_MS,
    nPlusOneThreshold: DEFAULT_N_PLUS_ONE,
  })
}

function buildLogsSection(logs?: readonly ExecutionLogInput[]): LogEntry[] | undefined {
  if (!Array.isArray(logs) || logs.length === 0)
    return undefined

  return logs.map((entry, index) => ({
    level: entry.level || 'info',
    message: redactString(typeof entry.message === 'string' ? entry.message : String(entry.message)).slice(0, 2000),
    at: entry.at ?? index,
    ...(entry.context !== undefined ? { context: redact(entry.context) } : {}),
  }))
}

async function persistRecord(record: DebugbarRecord, storageDir?: string, maxRequests?: number): Promise<DebugbarRecord | null> {
  const active = debugbarRuntime()

  if (!storageDir && active) {
    await active.store.write(record)
    return record
  }

  const directory = resolveWriteDirectory(storageDir)
  if (!directory)
    return null

  const resolvedMax = maxRequests ?? active?.config.storage.maxRequests ?? DEFAULT_MAX_REQUESTS
  const store = getCachedStore(directory, resolvedMax)
  await store.write(record)
  return record
}

/** Record a queued job execution into Telescope/Debugbar storage. */
export async function recordJobExecution(input: JobExecutionInput): Promise<DebugbarRecord | null> {
  const startedAtMs = toTimestampMs(input.startedAt) ?? Date.now()
  const tags = normalizeTags(input.tags)
  const err = normalizeError(input.error)
  const queriesSection = buildQueriesSection(input.queries)
  const logsSection = buildLogsSection(input.logs)
  const duration = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
  const exceptions: ExceptionEntry[] = err
    ? [{ name: err.name, message: err.message, at: duration, frames: [] }]
    : []

  const collectors: Record<string, unknown> = {
    job: {
      name: input.name,
      queue: input.queue,
      connection: input.connection,
      status: input.status,
      durationMs: duration,
      attempts: input.attempts ?? 1,
      ...(input.payload !== undefined ? { payload: redact(input.payload) } : {}),
      ...(err ? { error: err } : {}),
    },
    ...(queriesSection ? { queries: queriesSection } : {}),
    ...(logsSection ? { logs: logsSection } : {}),
    ...(exceptions.length > 0 ? { exceptions } : {}),
  }

  const path = `/${input.queue}/${input.name}`
  const summary: DebugbarSummary = {
    method: 'JOB',
    url: `job://${input.queue}/${input.name}`,
    path,
    status: input.status === 'ok' ? 200 : 500,
    kind: 'api',
    process: 'api',
    duration,
    memory: memoryMb(),
    queries: queriesSection?.count ?? 0,
    queryDuration: queriesSection?.duration ?? 0,
    logs: logsSection?.length ?? 0,
    exceptions: exceptions.length,
    type: 'job',
    entryStatus: input.status,
    name: input.name,
    ...(tags.length > 0 ? { tags } : {}),
    ...(err ? { error: err.message } : {}),
  }

  const record: DebugbarRecord = {
    id: createRecordId(startedAtMs),
    version: 1,
    startedAt: new Date(startedAtMs).toISOString(),
    type: 'job',
    status: input.status,
    name: input.name,
    ...(tags.length > 0 ? { tags } : {}),
    ...(err ? { error: err.message } : {}),
    summary,
    collectors,
  }

  return persistRecord(record, input.storageDir, input.maxRequests)
}

/** Record a scheduled task run into Telescope/Debugbar storage. */
export async function recordScheduledTask(input: ScheduledTaskInput): Promise<DebugbarRecord | null> {
  const startedAtMs = toTimestampMs(input.startedAt) ?? Date.now()
  const tags = normalizeTags(input.tags)
  const err = normalizeError(input.error)
  const duration = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
  const exceptions: ExceptionEntry[] = err
    ? [{ name: err.name, message: err.message, at: duration, frames: [] }]
    : []

  const collectors: Record<string, unknown> = {
    schedule: {
      name: input.name,
      ...(input.expression ? { expression: input.expression } : {}),
      ...(input.command ? { command: input.command } : {}),
      status: input.status,
      durationMs: duration,
      ...(input.output !== undefined ? { output: redact(input.output, { maxString: 8000 }) } : {}),
      ...(err ? { error: err } : {}),
    },
    ...(exceptions.length > 0 ? { exceptions } : {}),
  }

  const summary: DebugbarSummary = {
    method: 'SCHEDULE',
    url: `schedule://${input.name}`,
    path: `/${input.name}`,
    status: input.status === 'ok' ? 200 : 500,
    kind: 'api',
    process: 'api',
    duration,
    memory: memoryMb(),
    queries: 0,
    queryDuration: 0,
    logs: 0,
    exceptions: exceptions.length,
    type: 'schedule',
    entryStatus: input.status,
    name: input.name,
    ...(tags.length > 0 ? { tags } : {}),
    ...(err ? { error: err.message } : {}),
  }

  const record: DebugbarRecord = {
    id: createRecordId(startedAtMs),
    version: 1,
    startedAt: new Date(startedAtMs).toISOString(),
    type: 'schedule',
    status: input.status,
    name: input.name,
    ...(tags.length > 0 ? { tags } : {}),
    ...(err ? { error: err.message } : {}),
    summary,
    collectors,
  }

  return persistRecord(record, input.storageDir, input.maxRequests)
}

/** Record a CLI/Buddy command execution into Telescope/Debugbar storage. */
export async function recordCommandExecution(input: CommandExecutionInput): Promise<DebugbarRecord | null> {
  const startedAtMs = toTimestampMs(input.startedAt) ?? Date.now()
  const tags = normalizeTags(input.tags)
  const err = normalizeError(input.error)
  const status: DebugbarEntryStatus = input.status ?? (err ? 'error' : input.exitCode !== 0 ? 'failed' : 'ok')
  const duration = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
  const exceptions: ExceptionEntry[] = err
    ? [{ name: err.name, message: err.message, at: duration, frames: [] }]
    : []

  const collectors: Record<string, unknown> = {
    command: {
      name: input.name,
      args: Array.isArray(input.args) ? input.args.map(arg => redact(arg, { maxString: 500 })) : [],
      exitCode: input.exitCode,
      status,
      durationMs: duration,
      ...(input.output !== undefined ? { output: redact(input.output, { maxString: 8000 }) } : {}),
      ...(err ? { error: err } : {}),
    },
    ...(exceptions.length > 0 ? { exceptions } : {}),
  }

  const summary: DebugbarSummary = {
    method: 'CMD',
    url: `command://${input.name}`,
    path: `/${input.name}`,
    status: input.exitCode,
    kind: 'api',
    process: 'api',
    duration,
    memory: memoryMb(),
    queries: 0,
    queryDuration: 0,
    logs: 0,
    exceptions: exceptions.length,
    type: 'command',
    entryStatus: status,
    name: input.name,
    ...(tags.length > 0 ? { tags } : {}),
    ...(err ? { error: err.message } : {}),
  }

  const record: DebugbarRecord = {
    id: createRecordId(startedAtMs),
    version: 1,
    startedAt: new Date(startedAtMs).toISOString(),
    type: 'command',
    status,
    name: input.name,
    ...(tags.length > 0 ? { tags } : {}),
    ...(err ? { error: err.message } : {}),
    summary,
    collectors,
  }

  return persistRecord(record, input.storageDir, input.maxRequests)
}

async function recordGenericRequest(
  meta: ExecutionMeta,
  status: DebugbarEntryStatus,
  durationMs: number,
  startedAtMs: number,
  error?: string | Error,
): Promise<DebugbarRecord | null> {
  const tags = normalizeTags(meta.tags)
  const err = normalizeError(error)
  const queriesSection = buildQueriesSection(meta.queries)
  const logsSection = buildLogsSection(meta.logs)
  const exceptions: ExceptionEntry[] = err
    ? [{ name: err.name, message: err.message, at: durationMs, frames: [] }]
    : []
  const method = meta.method ?? 'GET'
  const path = meta.path ?? (meta.url ? safePath(meta.url) : `/${meta.name}`)
  const url = meta.url ?? path

  const record: DebugbarRecord = {
    id: createRecordId(startedAtMs),
    version: 1,
    startedAt: new Date(startedAtMs).toISOString(),
    type: 'request',
    status,
    name: meta.name,
    ...(tags.length > 0 ? { tags } : {}),
    ...(err ? { error: err.message } : {}),
    summary: {
      method,
      url,
      path,
      status: status === 'ok' ? 200 : 500,
      kind: 'api',
      process: 'api',
      duration: durationMs,
      memory: memoryMb(),
      queries: queriesSection?.count ?? 0,
      queryDuration: queriesSection?.duration ?? 0,
      logs: logsSection?.length ?? 0,
      exceptions: exceptions.length,
      type: 'request',
      entryStatus: status,
      name: meta.name,
      ...(tags.length > 0 ? { tags } : {}),
      ...(err ? { error: err.message } : {}),
    },
    collectors: {
      ...(queriesSection ? { queries: queriesSection } : {}),
      ...(logsSection ? { logs: logsSection } : {}),
      ...(exceptions.length > 0 ? { exceptions } : {}),
    },
  }

  return persistRecord(record, meta.storageDir, meta.maxRequests)
}

function safePath(url: string): string {
  try {
    return new URL(url, 'http://localhost').pathname
  }
  catch {
    return url
  }
}

/**
 * Execute `fn`, time it automatically, capture any thrown error, and write a
 * Telescope/Debugbar record for the given execution `type`.
 */
export async function withExecutionRecording<T>(
  type: DebugbarEntryType,
  meta: ExecutionMeta,
  fn: () => T | Promise<T>,
): Promise<T> {
  const startedAtMs = toTimestampMs(meta.startedAt) ?? Date.now()
  const startedPerf = performance.now()

  const save = async (status: DebugbarEntryStatus, durationMs: number, result?: unknown, thrown?: unknown): Promise<void> => {
    const errorVal = thrown instanceof Error ? thrown : thrown !== undefined ? String(thrown) : undefined

    try {
      if (type === 'job') {
        await recordJobExecution({
          name: meta.name,
          queue: meta.queue ?? 'default',
          connection: meta.connection ?? 'default',
          payload: meta.payload,
          status,
          durationMs,
          attempts: meta.attempts,
          error: errorVal,
          tags: meta.tags,
          queries: meta.queries,
          logs: meta.logs,
          startedAt: startedAtMs,
          storageDir: meta.storageDir,
          maxRequests: meta.maxRequests,
        })
      }
      else if (type === 'schedule') {
        const output = typeof result === 'string'
          ? result
          : (result && typeof result === 'object' && 'output' in result && typeof (result as { output?: unknown }).output === 'string')
              ? (result as { output: string }).output
              : undefined
        await recordScheduledTask({
          name: meta.name,
          expression: meta.expression,
          command: meta.command,
          status,
          durationMs,
          output,
          error: errorVal,
          tags: meta.tags,
          startedAt: startedAtMs,
          storageDir: meta.storageDir,
          maxRequests: meta.maxRequests,
        })
      }
      else if (type === 'command') {
        const resultObj = result && typeof result === 'object' ? result as { exitCode?: unknown, output?: unknown } : undefined
        const exitCode = thrown !== undefined
          ? 1
          : typeof resultObj?.exitCode === 'number'
            ? resultObj.exitCode
            : typeof result === 'number'
              ? result
              : 0
        const output = typeof result === 'string'
          ? result
          : typeof resultObj?.output === 'string'
            ? resultObj.output
            : undefined
        await recordCommandExecution({
          name: meta.name,
          args: meta.args,
          exitCode,
          durationMs,
          output,
          error: errorVal,
          status: thrown !== undefined ? 'error' : exitCode !== 0 ? 'failed' : 'ok',
          tags: meta.tags,
          startedAt: startedAtMs,
          storageDir: meta.storageDir,
          maxRequests: meta.maxRequests,
        })
      }
      else {
        await recordGenericRequest(meta, status, durationMs, startedAtMs, errorVal)
      }
    }
    catch {
      // Recording failures must never interfere with application execution.
    }
  }

  try {
    const result = await fn()
    const durationMs = performance.now() - startedPerf
    await save('ok', durationMs, result)
    return result
  }
  catch (error) {
    const durationMs = performance.now() - startedPerf
    await save('error', durationMs, undefined, error)
    throw error
  }
}

/** Resolve the effective entry type of a record (backward-compatible with legacy records). */
export function resolveEntryType(record: DebugbarRecord): DebugbarEntryType {
  return record.type ?? record.summary?.type ?? 'request'
}

/** Resolve the effective outcome status of a record. */
export function resolveEntryStatus(record: DebugbarRecord): DebugbarEntryStatus {
  if (record.status)
    return record.status
  if (record.summary?.entryStatus)
    return record.summary.entryStatus
  if ((record.summary?.exceptions ?? 0) > 0 || (record.summary?.status ?? 200) >= 500)
    return 'error'
  if ((record.summary?.status ?? 200) >= 400)
    return 'failed'

  return 'ok'
}

/** Resolve tags attached to a record. */
export function resolveEntryTags(record: DebugbarRecord): string[] {
  return record.tags ?? record.summary?.tags ?? []
}

function recordSearchHaystack(record: DebugbarRecord): string {
  const parts: string[] = []
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value)
      parts.push(value)
  }

  push(record.id)
  push(record.name)
  push(record.error)
  push(record.summary?.url)
  push(record.summary?.path)
  push(record.summary?.method)
  push(record.summary?.route)
  push(record.summary?.name)
  push(record.summary?.error)

  for (const tag of resolveEntryTags(record))
    push(tag)

  const collectors = record.collectors ?? {}

  const queries = collectors.queries as QueriesSection | undefined

  if (queries && Array.isArray(queries.statements)) {
    for (const stmt of queries.statements) {
      push(stmt.sql)
      push(stmt.error)
      push(stmt.source)
    }
  }

  const exceptions = collectors.exceptions as ExceptionEntry[] | undefined

  if (Array.isArray(exceptions)) {
    for (const ex of exceptions) {
      push(ex.name)
      push(ex.message)
    }
  }

  const logs = collectors.logs as LogEntry[] | undefined

  if (Array.isArray(logs)) {
    for (const entry of logs)
      push(entry.message)
  }

  const messages = collectors.messages as Array<{ message?: string, label?: string }> | undefined

  if (Array.isArray(messages)) {
    for (const entry of messages) {
      push(entry.message)
      push(entry.label)
    }
  }

  const job = collectors.job as { name?: string, queue?: string, connection?: string, error?: { message?: string } | string } | undefined

  if (job) {
    push(job.name)
    push(job.queue)
    push(job.connection)
    push(typeof job.error === 'string' ? job.error : job.error?.message)
  }

  const schedule = collectors.schedule as { name?: string, expression?: string, command?: string, output?: string, error?: { message?: string } | string } | undefined

  if (schedule) {
    push(schedule.name)
    push(schedule.expression)
    push(schedule.command)
    push(schedule.output)
    push(typeof schedule.error === 'string' ? schedule.error : schedule.error?.message)
  }

  const command = collectors.command as { name?: string, args?: unknown[], output?: string, error?: { message?: string } | string } | undefined

  if (command) {
    push(command.name)

    if (Array.isArray(command.args)) {
      for (const arg of command.args)
        push(String(arg))
    }

    push(command.output)
    push(typeof command.error === 'string' ? command.error : command.error?.message)
  }

  return parts.join('\n').toLowerCase()
}

async function listRecordIds(directory: string): Promise<string[]> {
  try {
    const names = await readdir(directory)
    const ids: string[] = []

    for (const name of names) {
      const match = RECORD_FILE.exec(name)
      if (match)
        ids.push(match[1]!)
    }

    return ids.sort()
  }
  catch {
    return []
  }
}

/** Read a single Telescope/Debugbar entry by its record id. */
export async function getDebugbarEntry(id: string, storageDir?: string): Promise<DebugbarRecord | null> {
  if (!isRecordId(id))
    return null

  const directory = storageDir ?? defaultStorageDirectory()

  try {
    const raw = await readFile(join(directory, `${id}.json`), 'utf8')
    const parsed = JSON.parse(raw) as DebugbarRecord
    return parsed && parsed.id === id ? parsed : null
  }
  catch {
    return null
  }
}

/**
 * Query and filter Telescope/Debugbar entries on disk with full-text search
 * across URL, name, error, tags, queries, logs, and execution metadata.
 */
export async function queryDebugbarEntries(options: DebugbarQueryOptions = {}): Promise<DebugbarQueryResult> {
  const directory = options.storageDir ?? defaultStorageDirectory()
  const ids = (await listRecordIds(directory)).reverse()

  const types = options.type
    ? new Set(Array.isArray(options.type) ? options.type : [options.type])
    : undefined
  const statuses = options.status
    ? new Set(Array.isArray(options.status) ? options.status : [options.status])
    : undefined
  const wantedTags = options.tag
    ? (Array.isArray(options.tag) ? options.tag : [options.tag]).map(t => t.trim().toLowerCase()).filter(Boolean)
    : undefined
  const search = options.search?.trim().toLowerCase() || undefined
  const hasExceptionsOnly = options.hasExceptions === true
  const sinceMs = toTimestampMs(options.since)
  const untilMs = toTimestampMs(options.until)
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 50)))
  const targetMatches = offset + limit + 1

  const unfiltered = !types
    && !statuses
    && (!wantedTags || wantedTags.length === 0)
    && !search
    && !hasExceptionsOnly
    && sinceMs === undefined
    && untilMs === undefined

  if (unfiltered) {
    // Fast path: IDs are already newest-first; only open files for the requested slice.
    const sliceIds = ids.slice(offset, offset + limit + 1)
    const loaded: DebugbarRecord[] = []

    for (const id of sliceIds) {
      const record = await getDebugbarEntry(id, directory)
      if (!record)
        continue

      loaded.push({
        ...record,
        type: resolveEntryType(record),
        status: resolveEntryStatus(record),
        tags: resolveEntryTags(record),
      })
    }

    const entries = loaded.slice(0, limit)
    const hasMore = loaded.length > limit || (offset + sliceIds.length < ids.length)
    return { entries, total: ids.length, hasMore }
  }

  const matched: DebugbarRecord[] = []

  for (const id of ids) {
    // Cheap timestamp pre-filter using fixed-width base-36 ID prefix before reading disk.
    if (sinceMs !== undefined || untilMs !== undefined) {
      const idTs = parseIdTimestamp(id)

      if (idTs > 0) {
        if (untilMs !== undefined && idTs > untilMs)
          continue
        if (sinceMs !== undefined && idTs < sinceMs)
          break
      }
    }

    const record = await getDebugbarEntry(id, directory)
    if (!record)
      continue

    const entryType = resolveEntryType(record)
    if (types && !types.has(entryType))
      continue

    const entryStatus = resolveEntryStatus(record)
    if (statuses && !statuses.has(entryStatus))
      continue

    if (hasExceptionsOnly) {
      const exCount = record.summary?.exceptions ?? (Array.isArray(record.collectors?.exceptions) ? (record.collectors.exceptions as unknown[]).length : 0)
      if (exCount === 0 && entryStatus !== 'error')
        continue
    }

    if (wantedTags && wantedTags.length > 0) {
      const recordTags = resolveEntryTags(record).map(t => t.toLowerCase())
      if (!wantedTags.some(wanted => recordTags.includes(wanted)))
        continue
    }

    if (sinceMs !== undefined || untilMs !== undefined) {
      const ts = toTimestampMs(record.startedAt) ?? parseIdTimestamp(record.id)
      if (sinceMs !== undefined && ts < sinceMs)
        continue
      if (untilMs !== undefined && ts > untilMs)
        continue
    }

    if (search && !recordSearchHaystack(record).includes(search))
      continue

    // Normalize type/status/tags on returned entries for consistent callers
    matched.push({
      ...record,
      type: entryType,
      status: entryStatus,
      tags: resolveEntryTags(record),
    })

    // Short-circuit disk scan once we have enough matches to fill this page and detect `hasMore`.
    if (matched.length >= targetMatches)
      break
  }

  const hasMore = matched.length > offset + limit
  const entries = matched.slice(offset, offset + limit)
  const total = hasMore ? matched.length : matched.length

  return { entries, total, hasMore }
}

function parseIdTimestamp(id: string): number {
  const parsed = Number.parseInt(id.slice(0, 9), 36)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Prune stored Telescope/Debugbar records by age (`maxAgeHours`) and/or count (`keepLatest`).
 */
export async function pruneDebugbarEntries(options: DebugbarPruneOptions = {}): Promise<DebugbarPruneResult> {
  const directory = options.storageDir ?? defaultStorageDirectory()
  const now = options.now ?? Date.now()
  const ids = await listRecordIds(directory) // oldest -> newest
  const toDelete = new Set<string>()

  if (options.maxAgeHours !== undefined && Number.isFinite(options.maxAgeHours)) {
    const cutoff = now - Math.max(0, options.maxAgeHours) * 3_600_000

    for (const id of ids) {
      // Derive timestamp directly from the fixed-width base-36 ID prefix without reading every file.
      let ts = parseIdTimestamp(id)

      if (ts <= 0) {
        const record = await getDebugbarEntry(id, directory)
        ts = record ? (toTimestampMs(record.startedAt) ?? 0) : 0
      }

      if (ts < cutoff)
        toDelete.add(id)
    }
  }

  const survivors = ids.filter(id => !toDelete.has(id))

  if (options.keepLatest !== undefined && Number.isFinite(options.keepLatest)) {
    const keep = Math.max(0, Math.floor(options.keepLatest))

    if (survivors.length > keep) {
      const excess = survivors.slice(0, survivors.length - keep)
      for (const id of excess)
        toDelete.add(id)
    }
  }

  let deleted = 0
  await Promise.all([...toDelete].map(async (id) => {
    try {
      await unlink(join(directory, `${id}.json`))
      deleted++
    }
    catch {
      // Already deleted concurrently.
    }
  }))

  const remaining = Math.max(0, ids.length - deleted)
  return { deleted, remaining }
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function entryDisplayName(entry: DebugbarRecord): string {
  const type = resolveEntryType(entry)
  if (type === 'request')
    return `${entry.summary?.method ?? 'GET'} ${entry.summary?.url ?? entry.summary?.path ?? '/'}`

  return entry.name ?? entry.summary?.name ?? entry.summary?.url ?? entry.id
}

/**
 * Render a clean, self-contained HTML Telescope dashboard with filterable tabs
 * (`All`, `Requests`, `Jobs`, `Schedule`, `Commands`, `Exceptions`) and entry details.
 */
export function renderTelescopeDashboardHtml(
  entries: DebugbarRecord[],
  filters: TelescopeDashboardFilters = {},
): string {
  const activeTab = filters.type ?? 'all'
  const activeStatus = filters.status ?? 'all'
  const searchQuery = filters.search ?? ''
  const activeTag = filters.tag ?? ''
  const title = filters.title ?? 'Stacks Telescope'
  const baseUrl = filters.baseUrl ?? ''
  const detailBaseUrl = filters.detailBaseUrl ?? '/__debugbar/requests'
  const offset = Math.max(0, Math.floor(filters.offset ?? 0))
  const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 50)))
  const hasMore = filters.hasMore === true

  const counts = {
    all: entries.length,
    request: 0,
    job: 0,
    schedule: 0,
    command: 0,
    exceptions: 0,
  }

  for (const entry of entries) {
    const type = resolveEntryType(entry)
    counts[type]++
    const exCount = entry.summary?.exceptions ?? (Array.isArray(entry.collectors?.exceptions) ? (entry.collectors.exceptions as unknown[]).length : 0)
    if (exCount > 0 || resolveEntryStatus(entry) === 'error')
      counts.exceptions++
  }

  const visibleEntries = entries.filter((entry) => {
    if (activeTab === 'exceptions') {
      const exCount = entry.summary?.exceptions ?? (Array.isArray(entry.collectors?.exceptions) ? (entry.collectors.exceptions as unknown[]).length : 0)
      if (exCount === 0 && resolveEntryStatus(entry) !== 'error')
        return false
    }
    else if (activeTab !== 'all' && resolveEntryType(entry) !== activeTab) {
      return false
    }

    if (activeStatus !== 'all' && resolveEntryStatus(entry) !== activeStatus)
      return false

    if (activeTag) {
      const tags = resolveEntryTags(entry).map(t => t.toLowerCase())
      if (!tags.includes(activeTag.toLowerCase()))
        return false
    }

    if (searchQuery && !recordSearchHaystack(entry).includes(searchQuery.toLowerCase()))
      return false

    return true
  })

  const tabLink = (key: string, label: string, count: number): string => {
    const params = new URLSearchParams()
    if (key !== 'all')
      params.set('type', key)
    if (searchQuery)
      params.set('search', searchQuery)
    if (activeStatus !== 'all')
      params.set('status', activeStatus)
    if (activeTag)
      params.set('tag', activeTag)
    const qs = params.toString()
    const href = qs ? `${baseUrl}?${qs}` : (baseUrl || '?')
    const isActive = activeTab === key
    return `<a class="tab${isActive ? ' active' : ''}" data-tab="${escapeHtml(key)}" href="${escapeHtml(href)}">${escapeHtml(label)} <span class="badge">${count}</span></a>`
  }

  const buildPageHref = (nextOffset: number): string => {
    const params = new URLSearchParams()
    if (activeTab !== 'all')
      params.set('type', activeTab)
    if (searchQuery)
      params.set('search', searchQuery)
    if (activeStatus !== 'all')
      params.set('status', activeStatus)
    if (activeTag)
      params.set('tag', activeTag)
    if (limit !== 50)
      params.set('limit', String(limit))
    if (nextOffset > 0)
      params.set('offset', String(nextOffset))
    const qs = params.toString()
    return qs ? `${baseUrl}?${qs}` : (baseUrl || '?')
  }

  const rowsHtml = visibleEntries.length === 0
    ? '<div class="empty">No entries match the current filters.</div>'
    : visibleEntries.map((entry) => {
        const type = resolveEntryType(entry)
        const status = resolveEntryStatus(entry)
        const tags = resolveEntryTags(entry)
        const display = entryDisplayName(entry)
        const duration = `${(Number(entry.summary?.duration) || 0).toFixed(1)} ms`
        const errorText = entry.error ?? entry.summary?.error
        const queries = entry.collectors?.queries as QueriesSection | undefined
        const qCount = Number(queries?.count) || 0
        const qDuration = (Number(queries?.duration) || 0).toFixed(1)
        const qSlow = Number(queries?.slow) || 0
        const qDuplicates = Number(queries?.duplicates) || 0
        const tagsHtml = tags.map(t => `<span class="tag">${escapeHtml(t)}</span>`).join('')
        const collectorKeys = Object.keys(entry.collectors ?? {})
        const sectionsSummary = collectorKeys.length > 0
          ? `<div class="meta-line"><strong>Collectors:</strong> ${collectorKeys.map(k => `<code>${escapeHtml(k)}</code>`).join(' ')}</div>`
          : ''
        const detailHref = `${detailBaseUrl}/${encodeURIComponent(entry.id)}`
        return `<details class="entry" data-type="${escapeHtml(type)}" data-status="${escapeHtml(status)}">
  <summary class="entry-row">
    <span class="pill type-${escapeHtml(type)}">${escapeHtml(type)}</span>
    <span class="pill status-${escapeHtml(status)}">${escapeHtml(status)}</span>
    <span class="entry-name">${escapeHtml(display)}</span>
    <span class="entry-tags">${tagsHtml}</span>
    <span class="entry-meta">${escapeHtml(duration)}</span>
    <span class="entry-time">${escapeHtml(entry.startedAt)}</span>
  </summary>
  <div class="entry-detail">
    ${errorText ? `<div class="error-box"><strong>Error:</strong> ${escapeHtml(errorText)}</div>` : ''}
    ${qCount > 0 ? `<div class="meta-line"><strong>Queries:</strong> ${escapeHtml(qCount)} (${escapeHtml(qDuration)} ms, ${escapeHtml(qSlow)} slow, ${escapeHtml(qDuplicates)} dup)</div>` : ''}
    ${sectionsSummary}
    <div class="meta-line"><strong>ID:</strong> <code>${escapeHtml(entry.id)}</code> &middot; <strong>Memory:</strong> ${escapeHtml(Number(entry.summary?.memory) || 0)} MB &middot; <a class="inspect-link" href="${escapeHtml(detailHref)}">Inspect full JSON</a></div>
  </div>
</details>`
      }).join('\n')

  const showPagination = offset > 0 || hasMore
  const prevOffset = Math.max(0, offset - limit)
  const nextOffset = offset + limit
  const paginationHtml = showPagination
    ? `<nav class="pagination" aria-label="Pagination">
      ${offset > 0 ? `<a class="page-link" rel="prev" href="${escapeHtml(buildPageHref(prevOffset))}">&larr; Prev</a>` : '<span class="disabled page-link">&larr; Prev</span>'}
      <span class="page-info">Showing ${escapeHtml(offset + 1)}&ndash;${escapeHtml(offset + visibleEntries.length)}</span>
      ${hasMore ? `<a class="page-link" rel="next" href="${escapeHtml(buildPageHref(nextOffset))}">Next &rarr;</a>` : '<span class="disabled page-link">Next &rarr;</span>'}
    </nav>`
    : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: dark; --bg: #0f172a; --panel: #1e293b; --border: #334155; --text: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8; --ok: #22c55e; --err: #ef4444; --warn: #f59e0b; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 1rem; padding: 1rem 1.5rem; border-bottom: 1px solid var(--border); background: var(--panel); }
    h1 { margin: 0; font-size: 1.125rem; font-weight: 600; }
    .search-form { display: flex; gap: 0.5rem; align-items: center; }
    .search-form input, .search-form select { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 0.4rem 0.7rem; font-size: 0.875rem; }
    .search-form button { background: var(--accent); color: #0f172a; border: 0; border-radius: 6px; padding: 0.45rem 0.9rem; font-weight: 600; cursor: pointer; }
    nav.tabs { display: flex; flex-wrap: wrap; gap: 0.5rem; padding: 0.75rem 1.5rem; border-bottom: 1px solid var(--border); }
    .tab { text-decoration: none; color: var(--muted); padding: 0.4rem 0.75rem; border-radius: 6px; font-size: 0.875rem; display: inline-flex; align-items: center; gap: 0.4rem; }
    .tab:hover { background: var(--panel); color: var(--text); }
    .tab.active { background: var(--accent); color: #0f172a; font-weight: 600; }
    .badge { font-size: 0.75rem; padding: 0.05rem 0.4rem; border-radius: 999px; background: rgba(15, 23, 42, 0.35); }
    main { padding: 1rem 1.5rem; max-width: 1400px; margin: 0 auto; }
    .entry { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; margin-bottom: 0.5rem; }
    .entry-row { list-style: none; cursor: pointer; display: grid; grid-template-columns: 90px 76px 1fr auto 90px 210px; gap: 0.75rem; align-items: center; padding: 0.65rem 1rem; font-size: 0.875rem; }
    .entry-row::-webkit-details-marker { display: none; }
    .entry-name { font-family: ui-monospace, SFMono-Regular, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .entry-meta, .entry-time { color: var(--muted); font-size: 0.8rem; text-align: right; font-variant-numeric: tabular-nums; }
    .pill { display: inline-block; text-align: center; font-size: 0.72rem; font-weight: 600; text-transform: uppercase; padding: 0.15rem 0.45rem; border-radius: 4px; }
    .type-request { background: #1d4ed8; color: #dbeafe; }
    .type-job { background: #6d28d9; color: #ede9fe; }
    .type-schedule { background: #0f766e; color: #ccfbf1; }
    .type-command { background: #b45309; color: #fef3c7; }
    .status-ok { background: rgba(34, 197, 94, 0.2); color: var(--ok); }
    .status-failed { background: rgba(245, 158, 11, 0.2); color: var(--warn); }
    .status-error { background: rgba(239, 68, 68, 0.2); color: var(--err); }
    .tag { display: inline-block; font-size: 0.72rem; padding: 0.1rem 0.45rem; margin-left: 0.25rem; border-radius: 999px; background: #334155; color: var(--text); }
    .entry-detail { padding: 0.75rem 1rem 1rem; border-top: 1px solid var(--border); background: #0b1220; border-radius: 0 0 8px 8px; }
    .error-box { background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.4); color: #fecaca; padding: 0.5rem 0.75rem; border-radius: 6px; margin-bottom: 0.5rem; font-size: 0.85rem; }
    .meta-line { font-size: 0.8rem; color: var(--muted); margin-bottom: 0.5rem; }
    .inspect-link { color: var(--accent); text-decoration: none; font-weight: 600; }
    .inspect-link:hover { text-decoration: underline; }
    .pagination { display: flex; justify-content: space-between; align-items: center; margin-top: 1rem; padding-top: 0.75rem; border-top: 1px solid var(--border); font-size: 0.85rem; }
    .page-link { color: var(--accent); text-decoration: none; padding: 0.35rem 0.75rem; border: 1px solid var(--border); border-radius: 6px; }
    .page-link.disabled { color: var(--muted); opacity: 0.5; pointer-events: none; }
    .page-info { color: var(--muted); }
    .empty { text-align: center; color: var(--muted); padding: 3rem 1rem; border: 1px dashed var(--border); border-radius: 8px; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <form class="search-form" method="GET" action="${escapeHtml(baseUrl || '')}">
      ${activeTab !== 'all' ? `<input type="hidden" name="type" value="${escapeHtml(activeTab)}" />` : ''}
      <input type="search" name="search" value="${escapeHtml(searchQuery)}" placeholder="Search URL, name, SQL, tags, error..." />
      <select name="status">
        <option value="all"${activeStatus === 'all' ? ' selected' : ''}>All statuses</option>
        <option value="ok"${activeStatus === 'ok' ? ' selected' : ''}>OK</option>
        <option value="failed"${activeStatus === 'failed' ? ' selected' : ''}>Failed</option>
        <option value="error"${activeStatus === 'error' ? ' selected' : ''}>Error</option>
      </select>
      <button type="submit">Filter</button>
    </form>
  </header>
  <nav class="tabs" aria-label="Entry Types">
    ${tabLink('all', 'All', counts.all)}
    ${tabLink('request', 'Requests', counts.request)}
    ${tabLink('job', 'Jobs', counts.job)}
    ${tabLink('schedule', 'Schedule', counts.schedule)}
    ${tabLink('command', 'Commands', counts.command)}
    ${tabLink('exceptions', 'Exceptions', counts.exceptions)}
  </nav>
  <main>
    ${rowsHtml}
    ${paginationHtml}
  </main>
</body>
</html>`
}
