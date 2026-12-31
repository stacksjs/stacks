import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import process from 'node:process'

/**
 * Process-global symbol anchoring the active W3C Trace Context AsyncLocalStorage.
 *
 * Anchoring on `globalThis` ensures:
 * 1. Duplicate module copies (e.g. `src` vs `dist`) share the same trace scope.
 * 2. Packages that do not depend on `@stacksjs/logging` (such as `@stacksjs/http`)
 *    can read the active trace context synchronously with zero extra imports.
 */
export const TRACE_CONTEXT_STORAGE_KEY: unique symbol = Symbol.for('stacks.logging.traceContext')
const TRACING_CONFIGURED_KEY = Symbol.for('stacks.logging.tracingConfigured')

export interface TraceContext {
  /** 32 lowercase hex characters (128-bit W3C trace-id, non-zero). */
  traceId: string
  /** 16 lowercase hex characters (64-bit W3C parent-id / span-id, non-zero). */
  spanId: string
  /** Parent span ID when this context represents a child span. */
  parentSpanId?: string
  /** 2 lowercase hex characters (e.g. `'01'` sampled, `'00'` unsampled). */
  traceFlags: string
  /** Convenience boolean derived from bit 0 of `traceFlags`. */
  sampled: boolean
  /** Optional W3C `tracestate` header value. */
  traceState?: string
}

export type SpanAttributeValue = string | number | boolean | readonly string[] | readonly number[] | readonly boolean[]
export type SpanAttributes = Record<string, SpanAttributeValue | undefined>

export type SpanKind = 'internal' | 'server' | 'client' | 'producer' | 'consumer'
export type SpanStatusCode = 'unset' | 'ok' | 'error'

export interface SpanEvent {
  name: string
  timeUnixNano: string
  attributes?: SpanAttributes
}

export interface RecordedSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  traceState?: string
  name: string
  kind: SpanKind
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: Record<string, SpanAttributeValue>
  events: SpanEvent[]
  status: {
    code: SpanStatusCode
    message?: string
  }
}

export interface SpanHandle {
  readonly context: TraceContext
  setAttribute: (key: string, value: SpanAttributeValue) => void
  setAttributes: (attrs: SpanAttributes) => void
  addEvent: (name: string, attributes?: SpanAttributes) => void
  setStatus: (code: SpanStatusCode, message?: string) => void
  recordException: (error: unknown) => void
}

export interface TracingExporterConfig {
  /** OTLP/HTTP endpoint (e.g. `http://localhost:4318` or `http://localhost:4318/v1/traces`). */
  endpoint?: string
  /** Service name emitted as `service.name` resource attribute. Default: `'stacks'`. */
  serviceName?: string
  /** Optional extra HTTP headers sent with OTLP/HTTP export requests. */
  headers?: Record<string, string>
  /** Max spans per exported batch. Default: 64. */
  maxBatchSize?: number
  /** Max buffered spans before dropping oldest. Default: 2048. */
  maxQueueSize?: number
  /** Periodic flush interval in ms. Default: 5000. */
  flushIntervalMs?: number
  /** Per-export HTTP timeout in ms. Default: 5000. */
  timeoutMs?: number
  /** Optional fetch implementation override (useful for unit tests). */
  fetchFn?: typeof fetch
}

const TRACEPARENT_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000'
const ALL_ZERO_SPAN_ID = '0000000000000000'
const TRACE_ID_RE = /^[0-9a-f]{32}$/
const SPAN_ID_RE = /^[0-9a-f]{16}$/
const TRACE_FLAGS_RE = /^[0-9a-f]{2}$/

const SPAN_KIND_CODE: Record<SpanKind, number> = {
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
}

const SPAN_STATUS_CODE: Record<SpanStatusCode, number> = {
  unset: 0,
  ok: 1,
  error: 2,
}

function getTraceContextStorage(): AsyncLocalStorage<TraceContext> {
  const g = globalThis as Record<symbol, unknown>
  let storage = g[TRACE_CONTEXT_STORAGE_KEY] as AsyncLocalStorage<TraceContext> | undefined

  if (!storage) {
    storage = new AsyncLocalStorage<TraceContext>()
    g[TRACE_CONTEXT_STORAGE_KEY] = storage
  }

  return storage
}

/** Generate a 128-bit W3C trace ID (32 lowercase hex characters, guaranteed non-zero). */
export function generateTraceId(): string {
  for (let i = 0; i < 4; i++) {
    const hex = randomBytes(16).toString('hex')
    if (hex !== ALL_ZERO_TRACE_ID)
      return hex
  }

  return '00000000000000000000000000000001'
}

/** Generate a 64-bit W3C span ID (16 lowercase hex characters, guaranteed non-zero). */
export function generateSpanId(): string {
  for (let i = 0; i < 4; i++) {
    const hex = randomBytes(8).toString('hex')
    if (hex !== ALL_ZERO_SPAN_ID)
      return hex
  }

  return '0000000000000001'
}

/**
 * Parse a W3C Trace Context `traceparent` header (`00-<32hex>-<16hex>-<2hex>`).
 * Returns `null` for absent, malformed, version-`ff`, or all-zero IDs.
 */
export function parseTraceparent(
  header: string | null | undefined,
  traceState?: string | null,
): TraceContext | null {
  if (typeof header !== 'string')
    return null

  const trimmed = header.trim()
  if (!trimmed)
    return null

  const match = TRACEPARENT_REGEX.exec(trimmed)
  if (!match)
    return null

  const version = match[1]!
  const traceId = match[2]!
  const spanId = match[3]!
  const traceFlags = match[4]!

  // Per W3C Trace Context spec: version `ff` is invalid, version `00` must have exact 4 fields.
  if (version === 'ff')
    return null
  if (version === '00' && trimmed.length !== 55)
    return null
  if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID)
    return null

  const flagsInt = Number.parseInt(traceFlags, 16)
  const cleanState = typeof traceState === 'string' && traceState.trim() ? traceState.trim() : undefined

  return {
    traceId,
    spanId,
    traceFlags,
    sampled: (flagsInt & 0x01) === 0x01,
    ...(cleanState ? { traceState: cleanState } : {}),
  }
}

/**
 * Format a W3C Trace Context `traceparent` header (`00-<traceId>-<spanId>-<traceFlags>`).
 */
export function formatTraceparent(
  ctx: Pick<TraceContext, 'traceId' | 'spanId'> & { traceFlags?: string, sampled?: boolean },
): `00-${string}-${string}-${string}` {
  const flags = ctx.traceFlags && TRACE_FLAGS_RE.test(ctx.traceFlags)
    ? ctx.traceFlags
    : ctx.sampled === false
      ? '00'
      : '01'
  return `00-${ctx.traceId}-${ctx.spanId}-${flags}`
}

/** Return the active W3C Trace Context in the current async execution flow, if any. */
export function currentTraceContext(): TraceContext | undefined {
  return getTraceContextStorage().getStore()
}

function normalizeTraceContext(input: TraceContext | Partial<TraceContext> | string): TraceContext {
  if (typeof input === 'string') {
    const parsed = parseTraceparent(input)
    if (parsed)
      return parsed

    return {
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      traceFlags: '01',
      sampled: true,
    }
  }

  const traceId = input.traceId && TRACE_ID_RE.test(input.traceId) && input.traceId !== ALL_ZERO_TRACE_ID
    ? input.traceId
    : generateTraceId()
  const spanId = input.spanId && SPAN_ID_RE.test(input.spanId) && input.spanId !== ALL_ZERO_SPAN_ID
    ? input.spanId
    : generateSpanId()

  let traceFlags: string

  if (input.traceFlags && TRACE_FLAGS_RE.test(input.traceFlags)) {
    traceFlags = input.traceFlags
  }
  else {
    traceFlags = input.sampled === false ? '00' : '01'
  }

  const sampled = (Number.parseInt(traceFlags, 16) & 0x01) === 0x01

  return {
    traceId,
    spanId,
    traceFlags,
    sampled,
    ...(input.parentSpanId && SPAN_ID_RE.test(input.parentSpanId) ? { parentSpanId: input.parentSpanId } : {}),
    ...(input.traceState ? { traceState: input.traceState } : {}),
  }
}

/**
 * Run `fn` inside an async execution scope bound to the given W3C Trace Context
 * (or parsed `traceparent` header string).
 */
export function runWithTraceContext<T>(
  ctx: TraceContext | Partial<TraceContext> | string,
  fn: () => T,
): T {
  const normalized = normalizeTraceContext(ctx)
  return getTraceContextStorage().run(normalized, fn)
}

// --- Zero-dep Batched OTLP/HTTP JSON Exporter -------------------------------

let programmaticConfig: TracingExporterConfig | null = null
const spanBuffer: RecordedSpan[] = []
const inFlightExports = new Set<Promise<void>>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw)
    return out

  for (const part of raw.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0)
      continue

    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()

    if (key) {
      try {
        out[key] = decodeURIComponent(val)
      }
      catch {
        out[key] = val
      }
    }
  }

  return out
}

// A NaN splice count removes nothing, so flushTraces would never finish.
function queueLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback
}

function resolveExporterConfig(): {
  endpoint: string
  serviceName: string
  headers: Record<string, string>
  maxBatchSize: number
  maxQueueSize: number
  flushIntervalMs: number
  timeoutMs: number
  fetchFn: typeof fetch
} | null {
  const rawEndpoint = programmaticConfig?.endpoint
    ?? process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
    ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT

  const trimmed = rawEndpoint?.trim()
  if (!trimmed)
    return null

  const endpoint = trimmed.endsWith('/v1/traces')
    ? trimmed
    : `${trimmed.replace(/\/+$/, '')}/v1/traces`

  const serviceName = programmaticConfig?.serviceName
    ?? process.env.OTEL_SERVICE_NAME
    ?? 'stacks'

  const envHeaders = parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS)
  const headers: Record<string, string> = {
    ...envHeaders,
    ...(programmaticConfig?.headers ?? {}),
  }

  return {
    endpoint,
    serviceName,
    headers,
    maxBatchSize: queueLimit(programmaticConfig?.maxBatchSize, 64),
    maxQueueSize: queueLimit(programmaticConfig?.maxQueueSize, 2048),
    flushIntervalMs: Math.max(10, programmaticConfig?.flushIntervalMs ?? 5000),
    timeoutMs: Math.max(100, programmaticConfig?.timeoutMs ?? 5000),
    fetchFn: programmaticConfig?.fetchFn ?? globalThis.fetch,
  }
}

/** Whether an OTLP/HTTP trace exporter endpoint is currently configured. */
export function isTracingExporterEnabled(): boolean {
  if (programmaticConfig?.endpoint?.trim())
    return true

  return Boolean(
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()
    || process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim(),
  )
}

/** Programmatically configure the OTLP/HTTP trace exporter (or pass `null` to clear). */
export function configureTracing(config: TracingExporterConfig | null): void {
  programmaticConfig = config ? { ...config } : null
  ;(globalThis as Record<symbol, unknown>)[TRACING_CONFIGURED_KEY] = Boolean(programmaticConfig?.endpoint?.trim())
}

/** Clear buffered spans, timers, and programmatic configuration (intended for tests). */
export function resetTracing(): void {
  programmaticConfig = null
  ;(globalThis as Record<symbol, unknown>)[TRACING_CONFIGURED_KEY] = false
  spanBuffer.length = 0

  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

const EPOCH_ORIGIN_NS = BigInt(Date.now()) * 1_000_000n
const MONO_ORIGIN_NS = typeof Bun !== 'undefined' && typeof Bun.nanoseconds === 'function'
  ? BigInt(Bun.nanoseconds())
  : BigInt(Math.round(performance.now() * 1_000_000))

function nowUnixNano(): string {
  const monoNow = typeof Bun !== 'undefined' && typeof Bun.nanoseconds === 'function'
    ? BigInt(Bun.nanoseconds())
    : BigInt(Math.round(performance.now() * 1_000_000))
  return `${EPOCH_ORIGIN_NS + (monoNow - MONO_ORIGIN_NS)}`
}

function encodeOtlpAttributeValue(value: SpanAttributeValue): Record<string, unknown> {
  if (typeof value === 'string')
    return { stringValue: value }
  if (typeof value === 'boolean')
    return { boolValue: value }

  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { intValue: String(value) }
      : { doubleValue: value }
  }

  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map(item => encodeOtlpAttributeValue(item as SpanAttributeValue)),
      },
    }
  }

  return { stringValue: String(value) }
}

function encodeOtlpAttributes(attrs: Record<string, SpanAttributeValue | undefined>): Array<{ key: string, value: Record<string, unknown> }> {
  const out: Array<{ key: string, value: Record<string, unknown> }> = []

  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined)
      continue

    out.push({ key, value: encodeOtlpAttributeValue(value) })
  }

  return out
}

/**
 * Serialize recorded spans into a valid OTLP/HTTP JSON `ExportTraceServiceRequest` payload.
 */
export function buildOtlpTracePayload(
  spans: readonly RecordedSpan[],
  serviceName = 'stacks',
): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: '@stacksjs/logging',
            },
            spans: spans.map(span => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              ...(span.traceState ? { traceState: span.traceState } : {}),
              name: span.name,
              kind: SPAN_KIND_CODE[span.kind] ?? 1,
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: encodeOtlpAttributes(span.attributes),
              events: span.events.map(ev => ({
                name: ev.name,
                timeUnixNano: ev.timeUnixNano,
                attributes: ev.attributes ? encodeOtlpAttributes(ev.attributes) : [],
              })),
              status: {
                code: SPAN_STATUS_CODE[span.status.code] ?? 0,
                ...(span.status.message ? { message: span.status.message } : {}),
              },
            })),
          },
        ],
      },
    ],
  }
}

function sendBatch(batch: RecordedSpan[]): Promise<void> {
  const cfg = resolveExporterConfig()
  if (!cfg || batch.length === 0 || typeof cfg.fetchFn !== 'function')
    return Promise.resolve()

  const payload = JSON.stringify(buildOtlpTracePayload(batch, cfg.serviceName))
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...cfg.headers,
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs)
  if (typeof timer === 'object' && timer && 'unref' in timer)
    (timer as { unref: () => void }).unref()

  const promise = Promise.resolve()
    .then(() => cfg.fetchFn(cfg.endpoint, {
      method: 'POST',
      headers,
      body: payload,
      signal: controller.signal,
    }))
    .then(async (res) => {
      // Drain/cancel body so keep-alive sockets are released cleanly.
      try {
        await res.body?.cancel()
      }
      catch { /* ignore */ }
    })
    .catch(() => {
      // Non-blocking best-effort export: tracing must never crash application code.
    })
    .finally(() => {
      clearTimeout(timer)
      inFlightExports.delete(promise)
    })

  inFlightExports.add(promise)
  return promise
}

function scheduleFlush(intervalMs: number): void {
  if (flushTimer !== null)
    return

  flushTimer = setTimeout(() => {
    flushTimer = null

    if (spanBuffer.length > 0) {
      const cfg = resolveExporterConfig()
      const maxBatch = cfg?.maxBatchSize ?? 64
      const batch = spanBuffer.splice(0, maxBatch)
      void sendBatch(batch)
      if (spanBuffer.length > 0)
        scheduleFlush(intervalMs)
    }
  }, intervalMs)

  if (typeof flushTimer === 'object' && flushTimer && 'unref' in flushTimer)
    (flushTimer as { unref: () => void }).unref()
}

function enqueueSpan(span: RecordedSpan): void {
  const cfg = resolveExporterConfig()
  if (!cfg)
    return

  if (spanBuffer.length >= cfg.maxQueueSize) {
    // Drop oldest spans to bound memory usage.
    spanBuffer.splice(0, spanBuffer.length - cfg.maxQueueSize + 1)
  }

  spanBuffer.push(span)

  if (spanBuffer.length >= cfg.maxBatchSize) {
    const batch = spanBuffer.splice(0, cfg.maxBatchSize)
    void sendBatch(batch)
  }
  else {
    scheduleFlush(cfg.flushIntervalMs)
  }
}

/**
 * Flush all buffered spans to the configured OTLP/HTTP endpoint and wait for
 * any in-flight exports to settle. No-op with zero overhead when unconfigured.
 */
export async function flushTraces(): Promise<void> {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }

  const cfg = resolveExporterConfig()

  if (cfg && spanBuffer.length > 0) {
    while (spanBuffer.length > 0) {
      const batch = spanBuffer.splice(0, cfg.maxBatchSize)
      void sendBatch(batch)
    }
  }
  else if (!cfg) {
    spanBuffer.length = 0
  }

  if (inFlightExports.size > 0)
    await Promise.allSettled([...inFlightExports])
}

/**
 * Execute `fn` inside a new child span (or a new root trace when no trace context
 * is currently active).
 *
 * When no OTLP/HTTP endpoint is configured, this skips span recording/buffering
 * completely and only propagates the W3C Trace Context through `AsyncLocalStorage`.
 */
export function withSpan<T>(
  name: string,
  fn: (span: SpanHandle) => T,
): T
export function withSpan<T>(
  name: string,
  attrs: SpanAttributes & { kind?: SpanKind },
  fn: (span: SpanHandle) => T,
): T
export function withSpan<T>(
  name: string,
  attrsOrFn: (SpanAttributes & { kind?: SpanKind }) | ((span: SpanHandle) => T),
  maybeFn?: (span: SpanHandle) => T,
): T {
  const fn = typeof attrsOrFn === 'function' ? attrsOrFn : maybeFn!
  const rawAttrs = typeof attrsOrFn === 'function' ? undefined : attrsOrFn

  const parent = currentTraceContext()
  const childCtx: TraceContext = {
    traceId: parent?.traceId ?? generateTraceId(),
    spanId: generateSpanId(),
    ...(parent?.spanId ? { parentSpanId: parent.spanId } : {}),
    traceFlags: parent?.traceFlags ?? '01',
    sampled: parent ? parent.sampled : true,
    ...(parent?.traceState ? { traceState: parent.traceState } : {}),
  }

  const exportEnabled = isTracingExporterEnabled() && childCtx.sampled

  if (!exportEnabled) {
    const noopSpan: SpanHandle = {
      context: childCtx,
      setAttribute: () => {},
      setAttributes: () => {},
      addEvent: () => {},
      setStatus: () => {},
      recordException: () => {},
    }
    return getTraceContextStorage().run(childCtx, () => fn(noopSpan))
  }

  const startTimeUnixNano = nowUnixNano()
  const attributes: Record<string, SpanAttributeValue> = {}
  let kind: SpanKind = 'internal'

  if (rawAttrs) {
    for (const [key, value] of Object.entries(rawAttrs)) {
      if (key === 'kind' && (value === 'internal' || value === 'server' || value === 'client' || value === 'producer' || value === 'consumer')) {
        kind = value
        continue
      }

      if (value !== undefined)
        attributes[key] = value
    }
  }

  const events: SpanEvent[] = []
  const status: { code: SpanStatusCode, message?: string } = { code: 'unset' }

  const spanHandle: SpanHandle = {
    context: childCtx,
    setAttribute(key, value) {
      attributes[key] = value
    },
    setAttributes(next) {
      for (const [k, v] of Object.entries(next)) {
        if (v !== undefined)
          attributes[k] = v
      }
    },
    addEvent(eventName, eventAttrs) {
      events.push({
        name: eventName,
        timeUnixNano: nowUnixNano(),
        ...(eventAttrs ? { attributes: eventAttrs } : {}),
      })
    },
    setStatus(code, message) {
      status.code = code
      status.message = message
    },
    recordException(error) {
      const err = error instanceof Error ? error : new Error(String(error))
      events.push({
        name: 'exception',
        timeUnixNano: nowUnixNano(),
        attributes: {
          'exception.type': err.name || 'Error',
          'exception.message': err.message,
          ...(err.stack ? { 'exception.stacktrace': err.stack } : {}),
        },
      })
      status.code = 'error'
      status.message = err.message
    },
  }

  const finalize = (error?: unknown): void => {
    if (error !== undefined) {
      spanHandle.recordException(error)
    }
    else if (status.code === 'unset') {
      status.code = 'ok'
    }

    enqueueSpan({
      traceId: childCtx.traceId,
      spanId: childCtx.spanId,
      ...(childCtx.parentSpanId ? { parentSpanId: childCtx.parentSpanId } : {}),
      ...(childCtx.traceState ? { traceState: childCtx.traceState } : {}),
      name,
      kind,
      startTimeUnixNano,
      endTimeUnixNano: nowUnixNano(),
      attributes,
      events,
      status: { ...status },
    })
  }

  return getTraceContextStorage().run(childCtx, () => {
    try {
      const result = fn(spanHandle)

      if (result && typeof (result as unknown as { then?: unknown }).then === 'function') {
        return (result as unknown as Promise<unknown>).then(
          (val) => {
            finalize()
            return val
          },
          (err) => {
            finalize(err)
            throw err
          },
        ) as T
      }

      finalize()
      return result
    }
    catch (err) {
      finalize(err)
      throw err
    }
  })
}
