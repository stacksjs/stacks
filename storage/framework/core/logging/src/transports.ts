import type { LogLevel, LogRecord, LogTransport } from '@stacksjs/types'
import { captureError, flushErrorReporters } from '@stacksjs/error-handling/reporters'
import { isScrubbingEnabled, originalErrorOf, scrubRecord } from './scrub'

export type AlertFetch = (input: string, init?: RequestInit) => Promise<Response>

const ALERT_LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  success: 1,
  warning: 2,
  error: 3,
}

function shouldSend(recordLevel: LogLevel, minLevel: LogLevel): boolean {
  return (ALERT_LEVEL_RANK[recordLevel] ?? 1) >= (ALERT_LEVEL_RANK[minLevel] ?? 3)
}

function slackColor(level: LogLevel): string {
  switch (level) {
    case 'error': return '#dc2626'
    case 'warning': return '#d97706'
    case 'success': return '#16a34a'
    case 'debug': return '#6b7280'
    default: return '#2563eb'
  }
}

function discordColor(level: LogLevel): number {
  switch (level) {
    case 'error': return 0xDC2626
    case 'warning': return 0xD97706
    case 'success': return 0x16A34A
    case 'debug': return 0x6B7280
    default: return 0x2563EB
  }
}

function nonBlank(text: string): string {
  return text.trim() ? text : '(empty)'
}

function formatFieldValue(val: unknown): string {
  if (typeof val === 'string') return val.slice(0, 1024)
  if (val === null || val === undefined) return String(val)
  try {
    return JSON.stringify(val).slice(0, 1024)
  }
  catch {
    return String(val).slice(0, 1024)
  }
}

function safeSerializeArgs(args: unknown[]): unknown[] {
  return args.map((arg) => {
    if (arg instanceof Error) {
      return {
        name: arg.name,
        message: arg.message,
        stack: arg.stack,
      }
    }
    return arg
  })
}

export interface SlackTransportOptions {
  webhookUrl: string
  channel?: string
  username?: string
  iconEmoji?: string
  /** Minimum log level delivered to Slack. Defaults to `'error'`. */
  level?: LogLevel
  /** Custom fetch implementation for tests. */
  fetch?: AlertFetch
  /** Request timeout in milliseconds. Defaults to `5000`. */
  timeoutMs?: number
}

/**
 * Create a non-blocking Slack Incoming Webhook alert transport.
 * Scrubs sensitive context before sending and gates on `level` (default `'error'`).
 */
const MAX_INFLIGHT_ALERTS = 32

export function createSlackTransport(options: SlackTransportOptions): LogTransport {
  const minLevel: LogLevel = options.level ?? 'error'
  const send: AlertFetch = options.fetch ?? ((input, init) => fetch(input, init))
  const inflight = new Set<Promise<void>>()

  const transport: LogTransport = {
    name: 'slack',
    level: minLevel,
    log(rawRecord: LogRecord): void {
      if (!options.webhookUrl || !shouldSend(rawRecord.level, minLevel) || inflight.size >= MAX_INFLIGHT_ALERTS)
        return

      const record = scrubRecord(rawRecord, true)
      const fields = record.context
        ? Object.entries(record.context).map(([key, val]) => ({
            title: key,
            value: formatFieldValue(val),
            short: true,
          }))
        : []

      const payload: Record<string, unknown> = {
        text: `[${record.level.toUpperCase()}] ${record.message}`,
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.username ? { username: options.username } : {}),
        ...(options.iconEmoji ? { icon_emoji: options.iconEmoji } : {}),
        attachments: [
          {
            color: slackColor(record.level),
            title: record.level.toUpperCase(),
            text: record.message,
            fields,
            ts: Math.floor(Date.parse(record.timestamp) / 1000) || Math.floor(Date.now() / 1000),
          },
        ],
      }

      const timeoutMs = options.timeoutMs ?? 5000
      const task = Promise.resolve()
        .then(() => send(options.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        }))
        .then(async (res) => {
          await (res as Response | undefined)?.body?.cancel?.().catch(() => {})
        })
        .catch(() => {
          // Alert transport failures must never interrupt application execution.
        })
        .finally(() => {
          inflight.delete(task)
        })

      inflight.add(task)
    },
    async flush(): Promise<void> {
      if (inflight.size > 0)
        await Promise.allSettled([...inflight])
    },
  }

  return transport
}

export interface DiscordTransportOptions {
  webhookUrl: string
  username?: string
  avatarUrl?: string
  /** Minimum log level delivered to Discord. Defaults to `'error'`. */
  level?: LogLevel
  /** Custom fetch implementation for tests. */
  fetch?: AlertFetch
  /** Request timeout in milliseconds. Defaults to `5000`. */
  timeoutMs?: number
}

/**
 * Create a non-blocking Discord Webhook alert transport.
 * Scrubs sensitive context before sending and gates on `level` (default `'error'`).
 */
export function createDiscordTransport(options: DiscordTransportOptions): LogTransport {
  const minLevel: LogLevel = options.level ?? 'error'
  const send: AlertFetch = options.fetch ?? ((input, init) => fetch(input, init))
  const inflight = new Set<Promise<void>>()

  const transport: LogTransport = {
    name: 'discord',
    level: minLevel,
    log(rawRecord: LogRecord): void {
      if (!options.webhookUrl || !shouldSend(rawRecord.level, minLevel) || inflight.size >= MAX_INFLIGHT_ALERTS)
        return

      const record = scrubRecord(rawRecord, true)
      const fields = record.context
        ? Object.entries(record.context).slice(0, 25).map(([key, val]) => ({
            // Discord refuses the whole message (400) for a field whose name
            // or value is empty, and the failure is swallowed, so one blank
            // context value lost the alert.
            name: nonBlank(key.slice(0, 256)),
            value: nonBlank(formatFieldValue(val)),
            inline: true,
          }))
        : []

      const payload: Record<string, unknown> = {
        ...(options.username ? { username: options.username } : {}),
        ...(options.avatarUrl ? { avatar_url: options.avatarUrl } : {}),
        embeds: [
          {
            title: `[${record.level.toUpperCase()}] Log Alert`,
            description: record.message.slice(0, 4096),
            color: discordColor(record.level),
            timestamp: record.timestamp,
            ...(fields.length > 0 ? { fields } : {}),
          },
        ],
      }

      const timeoutMs = options.timeoutMs ?? 5000
      const task = Promise.resolve()
        .then(() => send(options.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        }))
        .then(async (res) => {
          await (res as Response | undefined)?.body?.cancel?.().catch(() => {})
        })
        .catch(() => {
          // Alert transport failures must never interrupt application execution.
        })
        .finally(() => {
          inflight.delete(task)
        })

      inflight.add(task)
    },
    async flush(): Promise<void> {
      if (inflight.size > 0)
        await Promise.allSettled([...inflight])
    },
  }

  return transport
}

export interface WebhookTransportOptions {
  url: string
  headers?: Record<string, string>
  /** Minimum log level delivered to the webhook. Defaults to `'error'`. */
  level?: LogLevel
  /** HTTP method to use. Defaults to `'POST'`. */
  method?: string
  /** Custom fetch implementation for tests. */
  fetch?: AlertFetch
  /** Request timeout in milliseconds. Defaults to `5000`. */
  timeoutMs?: number
}

/**
 * Create a generic non-blocking JSON Webhook alert transport.
 * Scrubs sensitive context before sending and gates on `level` (default `'error'`).
 */
export function createWebhookTransport(options: WebhookTransportOptions): LogTransport {
  const minLevel: LogLevel = options.level ?? 'error'
  const method = (options.method ?? 'POST').toUpperCase()
  const send: AlertFetch = options.fetch ?? ((input, init) => fetch(input, init))
  const inflight = new Set<Promise<void>>()

  const transport: LogTransport = {
    name: 'webhook',
    level: minLevel,
    log(rawRecord: LogRecord): void {
      if (!options.url || !shouldSend(rawRecord.level, minLevel) || inflight.size >= MAX_INFLIGHT_ALERTS)
        return

      const record = scrubRecord(rawRecord, true)
      const payload = {
        level: record.level,
        message: record.message,
        timestamp: record.timestamp,
        context: record.context ?? {},
        args: safeSerializeArgs(record.args),
      }

      const timeoutMs = options.timeoutMs ?? 5000
      const task = Promise.resolve()
        .then(() => send(options.url, {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(options.headers ?? {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        }))
        .then(async (res) => {
          await (res as Response | undefined)?.body?.cancel?.().catch(() => {})
        })
        .catch(() => {
          // Alert transport failures must never interrupt application execution.
        })
        .finally(() => {
          inflight.delete(task)
        })

      inflight.add(task)
    },
    async flush(): Promise<void> {
      if (inflight.size > 0)
        await Promise.allSettled([...inflight])
    },
  }

  return transport
}

const reportedRecords = new WeakSet<LogRecord>()

/**
 * Mark a log record emitted internally by `report()` so neither
 * `logging.reportErrors` nor `createBugHqTransport()` forwards it a second time.
 */
export function markReportedRecord(record: LogRecord): void {
  reportedRecords.add(record)
}

function isPlainContextObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Error)
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function extractErrorFromArgs(args: readonly unknown[]): {
  error: Error
  label?: string
  extraContext?: Record<string, unknown>
} | null {
  let foundError: Error | undefined
  let label: string | undefined
  let extraContext: Record<string, unknown> | undefined

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg instanceof Error) {
      if (!foundError)
        foundError = arg
      continue
    }
    if (i === 0 && typeof arg === 'string' && arg.trim()) {
      label = arg
      continue
    }
    if (isPlainContextObject(arg)) {
      if (!foundError) {
        const nested = arg.error instanceof Error
          ? arg.error
          : (arg.err instanceof Error ? arg.err : undefined)
        if (nested) {
          foundError = nested
          const rest: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(arg)) {
            if (v !== nested)
              rest[k] = v
          }
          if (Object.keys(rest).length > 0)
            extraContext = { ...extraContext, ...rest }
          continue
        }
      }
      extraContext = { ...extraContext, ...arg }
    }
  }

  if (!foundError)
    return null

  return { error: foundError, label, extraContext }
}

function extractPlainContextFromArgs(args: readonly unknown[]): Record<string, unknown> {
  let out: Record<string, unknown> | undefined
  for (const arg of args) {
    if (isPlainContextObject(arg))
      out = { ...out, ...arg }
  }
  return out ?? {}
}

/**
 * Forward one error-level `LogRecord` to the configured error reporters
 * (such as BugHQ), scrubbed the same way `report()` scrubs and deduplicated
 * against the original `Error` identity.
 */
export function forwardRecordToErrorReporters(
  record: LogRecord,
  options: { includeMessages?: boolean } = {},
): boolean {
  if (reportedRecords.has(record))
    return false

  const safeRecord = isScrubbingEnabled() ? scrubRecord(record) : record
  const extracted = extractErrorFromArgs(safeRecord.args)

  if (extracted) {
    const merged: Record<string, unknown> = {
      ...(extracted.label ? { label: extracted.label } : {}),
      ...(safeRecord.context ?? {}),
      ...(extracted.extraContext ?? {}),
    }
    const source = originalErrorOf(extracted.error)
    captureError(
      extracted.error,
      Object.keys(merged).length > 0 ? merged : undefined,
      source !== extracted.error ? { source } : undefined,
    )
    return true
  }

  if (options.includeMessages) {
    const firstArg = safeRecord.args[0]
    const message = typeof firstArg === 'string' && firstArg.trim()
      ? firstArg
      : safeRecord.message
    const merged: Record<string, unknown> = {
      ...(safeRecord.context ?? {}),
      ...extractPlainContextFromArgs(safeRecord.args),
      level: safeRecord.level,
    }
    captureError(new Error(message), merged)
    return true
  }

  return false
}

export interface BugHqTransportOptions {
  /** Minimum log level forwarded to error reporters. Defaults to `'error'`. */
  level?: LogLevel
  /**
   * Also turn message-only error logs (calls with no `Error` argument) into
   * error-reporter events. Defaults to `false` so structured summary lines
   * such as `log.struct.request` do not duplicate already-reported 500s.
   */
  includeMessages?: boolean
}

/**
 * Create a log transport that forwards error-level records to the error
 * reporters already configured in `config/monitoring.ts` (including BugHQ).
 *
 * Records are scrubbed the same way `report()` scrubs and deduplicated by
 * `Error` identity so calling both `report(err)` and `log.error(..., err)`
 * never produces duplicate BugHQ events (stacksjs/stacks#3728).
 */
export function createBugHqTransport(options: BugHqTransportOptions = {}): LogTransport {
  const minLevel: LogLevel = options.level ?? 'error'
  const includeMessages = options.includeMessages === true

  return {
    name: 'bughq',
    level: minLevel,
    log(record: LogRecord): void {
      if (!shouldSend(record.level, minLevel))
        return
      forwardRecordToErrorReporters(record, { includeMessages })
    },
    async flush(): Promise<void> {
      await flushErrorReporters()
    },
  }
}
