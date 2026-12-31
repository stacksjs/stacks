import type { ErrorReport, ErrorReportContext, ErrorReporter } from '@stacksjs/types'
import process from 'node:process'
import { errorTags, setErrorTag } from './context'

export { errorTags, setErrorTag }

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

export interface CaptureErrorOptions {
  /**
   * Original Error instance when `value` is a scrubbed clone of it, so
   * deduplication recognizes both the scrubbed copy and the original exception
   * as one failure across `report()`, `log.error()`, and `ErrorHandler`.
   */
  source?: Error
}

/**
 * Deliver one exception without ever throwing back onto its handling path.
 *
 * Error identity is the deduplication key. The same exception may pass through
 * an action boundary, the router boundary, and a process boundary, but it is
 * still one failure and each reporter receives it once.
 */
export function captureError(
  value: unknown,
  context?: ErrorReportContext,
  options?: CaptureErrorOptions,
): Error {
  attachConfiguredReporters()
  const error = asError(value)
  const source = options?.source
  if (registered.length === 0 || reported.has(error) || (source !== undefined && reported.has(source)))
    return error

  reported.add(error)
  if (source !== undefined)
    reported.add(source)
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
