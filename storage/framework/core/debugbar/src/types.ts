import type { DebugbarConfig, DebugbarUser } from '@stacksjs/types'

export type { DebugbarCollectorName, DebugbarConfig, DebugbarQueriesConfig, DebugbarSignInAsConfig, DebugbarUser } from '@stacksjs/types'

/** Which server produced a record: the one that renders pages or the API. */
export type DebugbarProcess = 'views' | 'api'

/** `page` is a full document, `fragment` an stx router navigation, `api` everything else. */
export type DebugbarRequestKind = 'page' | 'fragment' | 'api'

/** Execution category for Telescope-scope debugbar entries. */
export type DebugbarEntryType = 'request' | 'job' | 'schedule' | 'command'

/** Outcome status for Telescope-scope debugbar entries. */
export type DebugbarEntryStatus = 'ok' | 'error' | 'failed'

export type MessageLevel = 'debug' | 'info' | 'warning' | 'error'

// eslint-disable-next-line ts/no-empty-object-type
export type MeasureGroup = 'measure' | 'middleware' | 'render' | 'handler' | (string & {})

export type QueryKind =
  | 'select'
  | 'insert'
  | 'update'
  | 'delete'
  | 'transaction'
  | 'ddl'
  | 'pragma'
  | 'other'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export type CacheEventType = 'hit' | 'miss' | 'write' | 'forget'

export type DebugbarLogLevel =
  | 'trace'
  | 'debug'
  | 'info'
  | 'warn'
  | 'warning'
  | 'error'
  | 'fatal'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export type DebugbarJobEvent =
  | 'dispatched'
  | 'processing'
  | 'processed'
  | 'failed'
  | 'retrying'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export type DebugbarHttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface MessageEntry {
  level: MessageLevel
  /** A short tag that groups related messages, as Laravel's label does. */
  label?: string
  message: string
  /** Structured data passed beside the message, redacted. */
  context?: unknown
  /** Milliseconds after the request began. */
  at: number
}

export interface MeasureEntry {
  label: string
  /** Milliseconds after the request began. */
  start: number
  duration: number
  /** What produced it: `measure`, `middleware`, `render`, `handler`. */
  group: MeasureGroup
}

export interface QueryEntry {
  sql: string
  /** Bound values, with secret-looking ones replaced. */
  params: unknown[]
  /** Milliseconds after the request began. */
  start: number
  duration: number
  rows?: number
  kind?: QueryKind
  /** `app/Actions/CarIndexAction.ts:14`, when a frame inside the app was found. */
  source?: string
  error?: string
  /** How many statements in this request are identical to this one, bindings included. */
  duplicates?: number
  /** How many statements in this request share this one's shape. */
  similar?: number
  slow?: boolean
}

export interface QueriesSection {
  count: number
  duration: number
  /** Statements beyond `queries.maxQueries`, counted and not kept. */
  dropped: number
  /** Statements that repeat an earlier one exactly. */
  duplicates: number
  slow: number
  failed: number
  slowThresholdMs: number
  nPlusOne: Array<{ shape: string, count: number, sample: string, source?: string }>
  statements: QueryEntry[]
}

export interface ModelCountEntry {
  model: string
  table?: string
  count: number
}

export interface ModelsSection {
  /** Total hydrated model instances during this request. */
  total: number
  /** Per-model hydration counts, highest count first. */
  models: ModelCountEntry[]
}

export interface LogEntry {
  level: DebugbarLogLevel
  message: string
  at: number
  context?: unknown
}

export interface StackFrame {
  function?: string
  file: string
  line?: number
  column?: number
  /** True for a frame inside the application, not the framework or a dependency. */
  app: boolean
}

export interface ExceptionEntry {
  name: string
  message: string
  at: number
  frames: StackFrame[]
  /** Source lines around the first application frame. */
  excerpt?: { file: string, line: number, start: number, lines: string[] }
  context?: unknown
}

export interface EventEntry {
  name: string
  at: number
  payload?: unknown
}

export interface CacheEntry {
  type: CacheEventType
  key: string
  ttl?: number
  duration?: number
  at: number
}

export interface MailEntry {
  to: string[]
  subject: string
  from?: string
  driver: string
  success: boolean
  message?: string
  duration: number
  at: number
}

export interface JobEntry {
  event: DebugbarJobEvent
  name: string
  queue: string
  at: number
  payload?: unknown
  error?: string
}

export interface RouteSection {
  method: DebugbarHttpMethod
  /** The registered pattern, such as `/cars/{id}`. */
  path: string
  handler: string
  middleware: string[]
}

export interface ViewSection {
  /** The template this URL resolves to by convention, when one was found. */
  template?: string
  layout?: string
  fragment: boolean
  /** Milliseconds from the request arriving to the rendered response. */
  renderMs: number
}

export interface DebugbarSummary {
  method: DebugbarHttpMethod
  /** Path and query, secrets redacted. */
  url: string
  path: string
  status: number
  kind: DebugbarRequestKind
  process: DebugbarProcess
  duration: number
  /** Megabytes of resident memory when the request finished. */
  memory: number
  queries: number
  queryDuration: number
  models?: number
  logs: number
  exceptions: number
  route?: string
  user?: { id: number | string, name?: string, email?: string }
  /** Telescope-scope execution category (defaults to `'request'` when absent). */
  type?: DebugbarEntryType
  /** Telescope-scope outcome status. */
  entryStatus?: DebugbarEntryStatus
  /** Human-readable name (job class, scheduled task, command, or route). */
  name?: string
  /** Optional searchable tags attached to this entry. */
  tags?: string[]
  /** Top-level error summary when the entry failed or errored. */
  error?: string
}

/** One finished execution (HTTP request, job, scheduled task, or CLI command), as written to disk and served to the bar. */
export interface DebugbarRecord {
  id: string
  version: 1
  /** ISO-8601. */
  startedAt: string
  /** Execution category (defaults to `'request'` when absent for backward compatibility). */
  type?: DebugbarEntryType
  /** Outcome status (`'ok' | 'error' | 'failed'`). */
  status?: DebugbarEntryStatus
  /** Searchable tags attached to this entry. */
  tags?: string[]
  /** Human-readable execution name (e.g. job name, schedule name, command name). */
  name?: string
  /** Error summary when the execution failed or threw. */
  error?: string
  summary: DebugbarSummary
  /** One entry per collector that had something to say, keyed by its name. */
  collectors: Record<string, unknown>
  /** Tab titles for collectors an app registered. */
  labels?: Record<string, string>
}

/** What `/__debugbar/users` answers with. */
export interface SignInAsListing {
  enabled: boolean
  users: DebugbarUser[]
  current: DebugbarUser | null
  tokenStorageKey?: string
}

/** Explicit authorization gate for remote debugbar or production Pulse access. */
// eslint-disable-next-line pickier/no-unused-vars
export type DebugbarAuthorizeFn = (request: Request) => boolean | Promise<boolean>

/** Security options extending `@stacksjs/types`'s `DebugbarConfig`. */
export interface DebugbarSecurityOptions {
  /** Authorization callback required when `allowRemote: true` (unless `allowedIps` is set). */
  authorize?: DebugbarAuthorizeFn
  /** Explicit IP allow-list permitted when `allowRemote: true`. */
  allowedIps?: readonly string[]
  /** Reverse-proxy peer IPs whose `X-Forwarded-Host` header may be trusted. */
  trustedProxies?: readonly string[]
  /** Rotate `.token` on every server boot (default: `true`). */
  rotateOnBoot?: boolean
}

/** The resolved settings every part of the package reads. */
export interface ResolvedDebugbarConfig extends DebugbarConfig, DebugbarSecurityOptions {
  storage: { path: string, maxRequests: number }
  except: string[]
  queries: { slowThresholdMs: number, nPlusOneThreshold: number, backtrace: boolean, maxQueries: number }
  rotateOnBoot: boolean
}
