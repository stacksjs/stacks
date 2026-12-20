import type { ErrorReport, ErrorReportContext, ErrorReporter } from '@stacksjs/types'
import process from 'node:process'

const registered: ErrorReporter[] = []
const reported = new WeakSet<Error>()
const broken = new WeakSet<ErrorReporter>()
const configuredSeen = new Set<unknown>()
const CONFIG_OVERRIDES_KEY = Symbol.for('@stacksjs/config:overrides')

function attachConfiguredReporters(): void {
  const overrides = (globalThis as Record<symbol, unknown>)[CONFIG_OVERRIDES_KEY] as {
    monitoring?: { reporters?: unknown }
  } | undefined
  const configured = overrides?.monitoring?.reporters
  if (!Array.isArray(configured))
    return

  for (const reporter of configured) {
    if (configuredSeen.has(reporter))
      continue
    configuredSeen.add(reporter)
    if (!registered.includes(reporter as ErrorReporter))
      registerErrorReporter(reporter as ErrorReporter)
  }
}

const REQUEST_STORAGE_KEY = Symbol.for('stacks.router.requestStorage')
const requestTags = new WeakMap<object, Record<string, string>>()
const TAG_KEY = /^[\w.-]{1,64}$/

function currentRequest(): object | undefined {
  const storage = (globalThis as Record<symbol, unknown>)[REQUEST_STORAGE_KEY] as
    | { getStore: () => unknown }
    | undefined
  const request = storage?.getStore?.()
  return request && typeof request === 'object' ? request : undefined
}

/**
 * Label whatever is reported while the current request is served, for
 * example `setErrorTag('team', String(team.id))` in middleware, so a reporter
 * can filter one account's errors. Tags stay with that request: a concurrent
 * one never sees them. Outside a request this does nothing and returns false.
 *
 * Keys are 1-64 word characters, dots or dashes; values are cut to 200
 * characters. Never put a secret or personal data in a tag.
 */
export function setErrorTag(key: string, value: string | number | boolean): boolean {
  const request = currentRequest()
  if (!request || !TAG_KEY.test(key))
    return false
  const tags = requestTags.get(request) ?? {}
  tags[key] = String(value).slice(0, 200)
  requestTags.set(request, tags)
  return true
}

/** The tags `setErrorTag` set on the current request, if any. */
export function errorTags(): Record<string, string> | undefined {
  const request = currentRequest()
  const tags = request ? requestTags.get(request) : undefined
  return tags && Object.keys(tags).length ? { ...tags } : undefined
}

function asError(value: unknown): Error {
  if (value instanceof Error)
    return value
  if (typeof value === 'string')
    return new Error(value)

  try {
    const json = JSON.stringify(value)
    return new Error(json ?? String(value))
  }
  catch {
    return new Error(String(value))
  }
}

/** Attach a reporter and return a function that detaches it. */
export function registerErrorReporter(reporter: ErrorReporter): () => void {
  if (!reporter || typeof reporter.name !== 'string' || !reporter.name || typeof reporter.report !== 'function') {
    process.stderr.write('[error-reporting] Ignoring a reporter without a name and report() function.\n')
    return () => {}
  }

  registered.push(reporter)
  return () => {
    const at = registered.indexOf(reporter)
    if (at !== -1)
      registered.splice(at, 1)
  }
}

/** A copy of the reporters attached to this process. */
export function reporters(): readonly ErrorReporter[] {
  attachConfiguredReporters()
  return [...registered]
}

/**
 * Deliver one exception without ever throwing back onto its handling path.
 *
 * Error identity is the deduplication key. The same exception may pass through
 * an action boundary, the router boundary, and a process boundary, but it is
 * still one failure and each reporter receives it once.
 */
export function captureError(value: unknown, context?: ErrorReportContext): Error {
  attachConfiguredReporters()
  const error = asError(value)
  if (registered.length === 0 || reported.has(error))
    return error

  reported.add(error)
  const tags = errorTags()
  const withTags = tags ? { ...context, tags: { ...tags, ...context?.tags } } : context
  const event: ErrorReport = { error, ...(withTags ? { context: withTags } : {}) }

  // A reporter may register or detach callbacks while handling the event.
  for (const reporter of [...registered]) {
    const onReporterFailure = (cause: unknown): void => {
      if (broken.has(reporter))
        return
      broken.add(reporter)
      const reason = cause instanceof Error ? cause.message : String(cause)
      process.stderr.write(`[error-reporting] Reporter "${reporter.name}" threw: ${reason}. Further throws from it are silent.\n`)
    }
    try {
      const result = reporter.report(event) as unknown
      if (result && typeof (result as PromiseLike<unknown>).then === 'function')
        void Promise.resolve(result).catch(onReporterFailure)
    }
    catch (cause) {
      onReporterFailure(cause)
    }
  }

  return error
}

/** Drain every buffering reporter without turning shutdown into a failure. */
export async function flushErrorReporters(): Promise<void> {
  attachConfiguredReporters()
  const pending = registered
    .filter(reporter => typeof reporter.flush === 'function')
    .map(reporter => Promise.resolve().then(() => reporter.flush!()))

  if (pending.length > 0)
    await Promise.allSettled(pending)
}
