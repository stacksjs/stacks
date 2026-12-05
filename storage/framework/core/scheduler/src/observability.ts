/**
 * Per-task scope isolation, health heartbeat emission, and observability wiring
 * for scheduled tasks.
 *
 * - Runs each scheduled task inside isolated `Context.scope`,
 *   `runWithCacheMemoScope` (`@stacksjs/cache`), and `runWithFeatureCache`
 *   (`@stacksjs/feature-flags`) AsyncLocalStorage scopes.
 * - Emits live heartbeats via `recordScheduleHeartbeat` (`@stacksjs/health`)
 *   so `ScheduleCheck` observes active ticks and completions automatically.
 * - Records task executions into `Pulse.recordJob` (always, production-safe)
 *   and Telescope `recordScheduledTask` (when debugbar is active or enabled).
 *
 * All peer integrations are dynamically resolved and guarded so environments
 * without optional peers continue working cleanly.
 */

type ScopeRunner = <T>(fn: () => T) => T

interface ContextModule {
  Context?: {
    scope: <T>(fn: () => T, initial?: { data?: Record<string, unknown>, hidden?: Record<string, unknown> }) => T
  }
}

interface CacheModule {
  runWithCacheMemoScope?: ScopeRunner
}

interface FeatureFlagsModule {
  runWithFeatureCache?: ScopeRunner
}

interface HealthModule {
  recordScheduleHeartbeat?: (atMs?: number) => void
}

interface DebugbarModule {
  debugbarEnabled?: () => boolean
  debugbarRuntime?: () => unknown
  recordScheduledTask?: (input: {
    name: string
    expression?: string
    command?: string
    status: 'ok' | 'error' | 'failed'
    durationMs: number
    output?: string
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

export interface ScheduledTaskScopeMeta {
  taskName: string
  expression?: string
}

export interface ScheduledTaskObservabilityInput {
  name: string
  expression?: string
  command?: string
  status: 'ok' | 'failed'
  durationMs: number
  output?: string
  error?: string | Error
  startedAt?: number
}

const passthroughScope: ScopeRunner = fn => fn()

let contextPromise: Promise<ContextModule | null> | null = null
let cachePromise: Promise<CacheModule | null> | null = null
let featureFlagsPromise: Promise<FeatureFlagsModule | null> | null = null
let healthPromise: Promise<HealthModule | null> | null = null
let debugbarPromise: Promise<DebugbarModule | null> | null = null

async function loadContext(): Promise<ContextModule | null> {
  if (!contextPromise) {
    const pkg = '@stacksjs/utils'
    contextPromise = import(pkg)
      .then(mod => mod as ContextModule)
      .catch(() => null)
  }
  return contextPromise
}

async function loadCache(): Promise<CacheModule | null> {
  if (!cachePromise) {
    const pkg = '@stacksjs/cache'
    cachePromise = import(pkg)
      .then(mod => mod as CacheModule)
      .catch(() => null)
  }
  return cachePromise
}

async function loadFeatureFlags(): Promise<FeatureFlagsModule | null> {
  if (!featureFlagsPromise) {
    const pkg = '@stacksjs/feature-flags'
    featureFlagsPromise = import(pkg)
      .then(mod => mod as FeatureFlagsModule)
      .catch(() => null)
  }
  return featureFlagsPromise
}

async function loadHealth(): Promise<HealthModule | null> {
  if (!healthPromise) {
    const pkg = '@stacksjs/health'
    healthPromise = import(pkg)
      .then(mod => mod as HealthModule)
      .catch(() => null)
  }
  return healthPromise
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
 * Execute a scheduled task inside isolated `Context.scope`, cache-memo, and
 * feature-flag AsyncLocalStorage scopes so state never leaks between tasks or
 * concurrent runs.
 */
export async function runInScheduledTaskScopes<T>(
  meta: ScheduledTaskScopeMeta,
  fn: () => Promise<T>,
): Promise<T> {
  const [contextMod, cacheMod, featureMod] = await Promise.all([
    loadContext(),
    loadCache(),
    loadFeatureFlags(),
  ])

  const runMemo: ScopeRunner = typeof cacheMod?.runWithCacheMemoScope === 'function'
    ? cacheMod.runWithCacheMemoScope
    : passthroughScope
  const runFeature: ScopeRunner = typeof featureMod?.runWithFeatureCache === 'function'
    ? featureMod.runWithFeatureCache
    : passthroughScope

  const runInner = () => runMemo(() => runFeature(() => fn()))

  if (typeof contextMod?.Context?.scope === 'function') {
    const initialData: Record<string, unknown> = {
      scheduler_task: meta.taskName,
      ...(meta.expression ? { scheduler_expression: meta.expression } : {}),
    }
    return await contextMod.Context.scope(runInner, { data: initialData })
  }

  return await runInner()
}

/**
 * Record a scheduler heartbeat into `@stacksjs/health` (`ScheduleCheck`).
 */
export async function emitScheduleHeartbeat(atMs: number = Date.now()): Promise<void> {
  try {
    const health = await loadHealth()
    health?.recordScheduleHeartbeat?.(atMs)
  }
  catch {
    // Best-effort health heartbeat must never disrupt task execution.
  }
}

/**
 * Record a scheduled task execution into Pulse (`schedule:<name>` on queue
 * `'scheduler'`) and Telescope (`recordScheduledTask`) when debugbar is active
 * or enabled.
 */
export async function recordScheduledTaskObservability(
  input: ScheduledTaskObservabilityInput,
): Promise<void> {
  const debugbar = await loadDebugbar()
  if (!debugbar)
    return

  const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
  const errorMessage = input.error instanceof Error
    ? input.error.message
    : typeof input.error === 'string'
      ? input.error
      : undefined

  // Pulse is production-safe and always records aggregated task metrics.
  try {
    debugbar.Pulse?.recordJob({
      name: `schedule:${input.name}`,
      queue: 'scheduler',
      status: input.status === 'ok' ? 'processed' : 'failed',
      durationMs,
      ...(errorMessage ? { error: errorMessage } : {}),
    })
  }
  catch {
    // Best-effort APM recording must never disrupt task execution.
  }

  // Telescope records full scheduled task entries when debugbar is active/enabled.
  try {
    const active = Boolean(debugbar.debugbarRuntime?.()) || Boolean(debugbar.debugbarEnabled?.())
    if (active && typeof debugbar.recordScheduledTask === 'function') {
      await debugbar.recordScheduledTask({
        name: input.name,
        ...(input.expression ? { expression: input.expression } : {}),
        ...(input.command ? { command: input.command } : {}),
        status: input.status,
        durationMs,
        ...(input.output !== undefined ? { output: input.output } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
      })
    }
  }
  catch {
    // Best-effort Telescope recording must never disrupt task execution.
  }
}
