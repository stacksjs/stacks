import type { BugHqMonitoringOptions, ErrorReporter } from '@stacksjs/types'
import process from 'node:process'
import { BugHQClient } from '@bughq/sdk'

export interface CreateBugHqReporterOptions extends BugHqMonitoringOptions {
  /** Resolved by Stacks' shared integration environment gate. */
  environment: string
}

/**
 * Create the BugHQ reporter used by `config/monitoring.ts`.
 *
 * Error paths only enqueue through the SDK. Network failures stay inside the
 * client, and the framework drains its in-flight requests through `log.flush()`.
 */
export function createBugHqReporter(options: CreateBugHqReporterOptions): ErrorReporter | null {
  const key = options.key?.trim()
  const dsn = options.dsn?.trim()
  if (!key && !dsn)
    return null

  // The SDK keeps tags per client, which a server shares between requests, so
  // one report's tags are added to its own event as it is built: the SDK
  // builds and hands the event to beforeSend synchronously inside capture.
  let pendingTags: Record<string, string> | undefined
  const client = new BugHQClient({
    key: key || undefined,
    dsn: dsn || undefined,
    host: options.host?.trim() || undefined,
    project: options.project?.trim() || undefined,
    release: options.release?.trim() || process.env.BUGHQ_RELEASE?.trim() || process.env.APP_RELEASE?.trim() || undefined,
    environment: options.environment,
    enabled: options.enabled,
    sampleRate: options.sampleRate,
    dedupeMs: options.dedupeMs,
    maxRetries: options.maxRetries,
    framework: 'stacks',
    sdkName: 'bughq.stacks',
    userAgent: '@stacksjs/error-handling (+server; Bun)',
    autoInstrument: false,
    captureUnhandled: false,
    heartbeat: false,
    beforeSend: event => pendingTags ? { ...event, tags: { ...event.tags, ...pendingTags } } : event,
  })

  return {
    name: 'bughq',
    report(event) {
      const { tags, ...extra } = event.context ?? {}
      pendingTags = tags && Object.keys(tags).length ? tags : undefined
      try {
        client.captureException(event.error, event.context ? extra : undefined)
      }
      finally {
        pendingTags = undefined
      }
    },
    async flush() {
      await client.flush(options.flushTimeout)
    },
  }
}
