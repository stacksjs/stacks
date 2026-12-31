/**
 * Per-task scope isolation, health heartbeat emission, and observability wiring
 * for scheduled tasks.
 *
 * - Runs each scheduled task inside isolated `Context.scope`,
 *   `runWithCacheMemoScope` (`@stacksjs/cache`), and `runWithFeatureCache`
 *   (`@stacksjs/feature-flags`) AsyncLocalStorage scopes synchronously so task
 *   bodies begin executing without introducing an extra microtask yield.
 * - Emits live heartbeats via `recordScheduleHeartbeat` (`@stacksjs/health`)
 *   so `ScheduleCheck` observes active ticks and completions automatically.
 * - Records task executions into `Pulse.recordJob` (always, production-safe)
 *   and Telescope `recordScheduledTask` (when debugbar is active or enabled).
 *
 * All peer integrations are resolved lazily and guarded so environments
 * without optional peers continue working cleanly.
 */
import { createRequire } from 'node:module'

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

export type ScheduledTaskObservabilityStatus = 'ok' | 'failed'

export interface ScheduledTaskScopeMeta {
  taskName: string
  expression?: string
}

export interface ScheduledTaskObservabilityInput {
  name: string
  expression?: string
  command?: string
  status: ScheduledTaskObservabilityStatus
  durationMs: number
  output?: string
  error?: string | Error
  startedAt?: number
}

const passthroughScope: ScopeRunner = fn => fn()
const localRequire = createRequire(import.meta.url)

function tryRequireSync<T>(pkg: string): T | null {
  try {
    return localRequire(pkg) as T
  }
  catch {
    return null
  }
}

let resolvedScopes = false
let contextModSync: ContextModule | null = null
let cacheModSync: CacheModule | null = null
let featureModSync: FeatureFlagsModule | null = null

let healthPromise: Promise<HealthModule | null> | null = null
let debugbarPromise: Promise<DebugbarModule | null> | null = null

function ensureScopeModulesSync(): void {
  if (resolvedScopes)
    return

  resolvedScopes = true
  contextModSync = tryRequireSync<ContextModule>('@stacksjs/utils')
  cacheModSync = tryRequireSync<CacheModule>('@stacksjs/cache')
  featureModSync = tryRequireSync<FeatureFlagsModule>('@stacksjs/feature-flags')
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
 * concurrent runs. Executes synchronously without adding an extra microtask
 * before `fn()` begins.
 */
export function runInScheduledTaskScopes<T>(
  meta: ScheduledTaskScopeMeta,
  fn: () => T,
): T {
  ensureScopeModulesSync()

  const runMemo: ScopeRunner = typeof cacheModSync?.runWithCacheMemoScope === 'function'
    ? cacheModSync.runWithCacheMemoScope
    : passthroughScope
  const runFeature: ScopeRunner = typeof featureModSync?.runWithFeatureCache === 'function'
    ? featureModSync.runWithFeatureCache
    : passthroughScope

  const runInner = () => runMemo(() => runFeature(fn))

  if (typeof contextModSync?.Context?.scope === 'function') {
    const initialData: Record<string, unknown> = {
      scheduler_task: meta.taskName,
      ...(meta.expression ? { scheduler_expression: meta.expression } : {}),
    }
    return contextModSync.Context.scope(runInner, { data: initialData })
  }

  return runInner()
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
