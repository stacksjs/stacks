/**
 * Per-job scope isolation and observability wiring for queue workers.
 *
 * - Isolates per-job `cache.memo()` calls via `runWithCacheMemoScope` (`@stacksjs/cache`).
 * - Isolates per-job feature-flag caching via `runWithFeatureCache` (`@stacksjs/feature-flags`).
 * - Records completed, failed, and released jobs into `Pulse.recordJob(...)` and,
 *   when the debugbar/Telescope runtime is active or enabled, into `recordJobExecution(...)`.
 *
 * All peer integrations are resolved lazily and guarded so environments or tests
 * without optional peers never fail.
 */
import { runWithCacheMemoScope } from '@stacksjs/cache'

type ScopeRunner = <T>(fn: () => T) => T

interface FeatureFlagsModule {
  runWithFeatureCache?: ScopeRunner
}

interface DebugbarModule {
  debugbarEnabled?: () => boolean
  debugbarRuntime?: () => unknown
  recordJobExecution?: (input: {
    name: string
    queue: string
    connection: string
    payload?: unknown
    status: 'ok' | 'error' | 'failed'
    durationMs: number
    attempts?: number
    error?: string | Error
    tags?: string[]
    startedAt?: number
  }) => Promise<unknown>
  Pulse?: {
    recordJob: (input: {
      name: string
      queue: string
      status: 'processed' | 'failed' | 'released'
      durationMs: number
      error?: string
    }) => void
  }
}

export interface JobObservabilityInput {
  name: string
  queue: string
  connection: string
  status: 'ok' | 'failed' | 'released'
  durationMs: number
  attempts?: number
  payload?: unknown
  error?: string | Error
  startedAt?: number
}

const passthroughScope: ScopeRunner = fn => fn()

let featureFlagsPromise: Promise<FeatureFlagsModule | null> | null = null
let debugbarPromise: Promise<DebugbarModule | null> | null = null

async function loadFeatureFlags(): Promise<FeatureFlagsModule | null> {
  if (!featureFlagsPromise) {
    const pkg = '@stacksjs/feature-flags'
    featureFlagsPromise = import(pkg)
      .then(mod => mod as FeatureFlagsModule)
      .catch(() => null)
  }

  return featureFlagsPromise
}

async function loadDebugbar(): Promise<DebugbarModule | null> {
  if (!debugbarPromise) {
    const pkg = '@stacksjs/debugbar'
    debugbarPromise = import(pkg)
      .then(mod => mod as DebugbarModule)
      .catch(() => null)
  }

  return debugbarPromise
}

/**
 * Execute a queued job handler inside isolated cache-memo and feature-flag
 * per-job AsyncLocalStorage scopes.
 */
export async function runInJobScopes<T>(fn: () => Promise<T>): Promise<T> {
  const featureFlags = await loadFeatureFlags()
  const runFeature: ScopeRunner = typeof featureFlags?.runWithFeatureCache === 'function'
    ? featureFlags.runWithFeatureCache
    : passthroughScope

  return await runWithCacheMemoScope(() => runFeature(() => fn()))
}

/**
 * Record job execution telemetry into Pulse (always, production-safe) and
 * Telescope/Debugbar (only when debugbar is active or enabled).
 */
export async function recordJobObservability(input: JobObservabilityInput): Promise<void> {
  const debugbar = await loadDebugbar()
  if (!debugbar)
    return

  const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
  const errorMessage = input.error instanceof Error
    ? input.error.message
    : typeof input.error === 'string'
      ? input.error
      : undefined

  // Pulse is production-safe and always records aggregated job metrics.
  try {
    debugbar.Pulse?.recordJob({
      name: input.name,
      queue: input.queue,
      status: input.status === 'ok'
        ? 'processed'
        : input.status === 'released'
          ? 'released'
          : 'failed',
      durationMs,
      ...(errorMessage ? { error: errorMessage } : {}),
    })
  }
  catch {
    // Best-effort APM recording must never affect job execution.
  }

  // Telescope records full job entries only when debugbar is active or enabled.
  try {
    const active = Boolean(debugbar.debugbarRuntime?.()) || Boolean(debugbar.debugbarEnabled?.())

    if (active && typeof debugbar.recordJobExecution === 'function') {
      await debugbar.recordJobExecution({
        name: input.name,
        queue: input.queue,
        connection: input.connection,
        status: input.status === 'failed' ? 'failed' : 'ok',
        durationMs,
        attempts: input.attempts ?? 1,
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.status === 'released' ? { tags: ['released'] } : {}),
        ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
      })
    }
  }
  catch {
    // Best-effort Telescope recording must never affect job execution.
  }
}
