import process from 'node:process'
import { config } from '@stacksjs/config/runtime'
import { log, report } from '@stacksjs/logging/runtime'

export interface ServerTimeouts {
  /** Bun.serve idleTimeout in seconds (0..255). Default: 10s. */
  idleTimeout: number
  /** Maximum request duration budget in ms. Default: 30_000ms. */
  requestTimeout: number
  /** Upstream reverse-proxy timeout in ms. Default: 30_000ms. */
  proxyTimeoutMs: number
}

export interface ServerTimeoutConfigInput {
  idleTimeout?: number
  requestTimeout?: number
  proxyTimeoutMs?: number
}

const DEFAULT_IDLE_TIMEOUT_SECONDS = 10
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_PROXY_TIMEOUT_MS = 30_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000

function positiveFinite(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

/**
 * Resolve server timeout settings from an explicit server config object or
 * `config.server`, with safe defaults.
 */
export function resolveServerTimeouts(serverConfig?: ServerTimeoutConfigInput): ServerTimeouts {
  const cfg = serverConfig ?? ((config as { server?: ServerTimeoutConfigInput } | undefined)?.server)
  const rawIdle = positiveFinite(cfg?.idleTimeout, DEFAULT_IDLE_TIMEOUT_SECONDS)
  // Bun.serve enforces idleTimeout <= 255 seconds.
  const idleTimeout = Math.min(255, Math.max(1, Math.floor(rawIdle)))
  const requestTimeout = Math.floor(positiveFinite(cfg?.requestTimeout, DEFAULT_REQUEST_TIMEOUT_MS))
  const proxyTimeoutMs = Math.floor(positiveFinite(cfg?.proxyTimeoutMs, DEFAULT_PROXY_TIMEOUT_MS))

  return {
    idleTimeout,
    requestTimeout,
    proxyTimeoutMs,
  }
}

export interface StoppableServer {
  stop?: (closeActiveConnections?: boolean) => unknown
}

export type ProcessLifecycleListener = (...args: unknown[]) => void

export interface ProcessLifecycleTarget {
  on(event: string, listener: ProcessLifecycleListener): unknown
  off?(event: string, listener: ProcessLifecycleListener): unknown
  removeListener?(event: string, listener: ProcessLifecycleListener): unknown
}

export interface ProcessLifecycleOptions {
  /** Running Bun/router server instance (or getter returning it). */
  server?: StoppableServer | (() => StoppableServer | undefined)
  /** Human-readable process label for logs and error reports. */
  name: string
  /** Hard grace timeout in milliseconds before forcing exit. Defaults to `SHUTDOWN_GRACE_MS` or 15s. */
  shutdownTimeoutMs?: number
  /** Additional shutdown cleanup callback. */
  onShutdown?: (signal: string) => void | Promise<void>
  /** Custom exit handler (defaults to `process.exit`). */
  exit?: (code: number) => void
  /** Optional process event emitter override (for unit tests). */
  processTarget?: ProcessLifecycleTarget
  /** Optional custom deferred drain hook (for unit tests). */
  drainDeferred?: () => Promise<void>
  /** Optional custom router shutdown hook runner (for unit tests). */
  runHooks?: () => Promise<void>
  /** Optional custom push connection pool closer (for unit tests). */
  closePushPools?: () => Promise<void>
  /** Optional custom log flusher (for unit tests). */
  flushLogs?: () => Promise<void>
}

export interface ProcessLifecycleHandle {
  /** Trigger graceful shutdown programmatically (idempotent). */
  shutdown: (signal?: string) => Promise<void>
  /** Remove all registered signal and error handlers. */
  dispose: () => void
  /** Whether graceful shutdown has already begun. */
  isShuttingDown: () => boolean
}

async function defaultDrainDeferred(timeoutMs: number): Promise<void> {
  // Prefer `drainDeferredCallbacks` when available (router or utils), falling
  // back to `runDeferredCallbacks` so in-flight deferred work finishes before exit.
  try {
    const routerMod = await import('@stacksjs/router') as {
      drainDeferredCallbacks?: (timeoutMs?: number) => Promise<boolean | void>
      runDeferredCallbacks?: (hadError?: boolean) => Promise<void>
    }

    if (typeof routerMod.drainDeferredCallbacks === 'function') {
      await routerMod.drainDeferredCallbacks(timeoutMs)
      return
    }

    if (typeof routerMod.runDeferredCallbacks === 'function') {
      await routerMod.runDeferredCallbacks(false)
      return
    }
  }
  catch {
    // Router unavailable; try utils fallback below.
  }

  try {
    const utilsMod = await import('@stacksjs/utils') as {
      drainDeferredCallbacks?: (timeoutMs?: number) => Promise<boolean | void>
      runDeferredCallbacks?: (hadError?: boolean) => Promise<void>
    }

    if (typeof utilsMod.drainDeferredCallbacks === 'function') {
      await utilsMod.drainDeferredCallbacks(timeoutMs)
    }
    else if (typeof utilsMod.runDeferredCallbacks === 'function') {
      await utilsMod.runDeferredCallbacks(false)
    }
  }
  catch {
    // No deferred callback runtime loaded.
  }
}

async function defaultRunShutdownHooks(): Promise<void> {
  try {
    const { runShutdownHooks } = await import('@stacksjs/router')
    if (typeof runShutdownHooks === 'function')
      await runShutdownHooks()
  }
  catch {
    // Router shutdown hooks unavailable.
  }
}

async function defaultClosePushPools(): Promise<void> {
  try {
    const pushSpec = '@stacksjs/push'
    const pushMod = await import(pushSpec) as { closeApnsPool?: () => Promise<void> | void }
    if (typeof pushMod.closeApnsPool === 'function')
      await pushMod.closeApnsPool()
  }
  catch {
    // @stacksjs/push is optional or not loaded.
  }
}

async function defaultFlushLogs(): Promise<void> {
  try {
    if (typeof log.flush === 'function')
      await log.flush()
  }
  catch {
    // Best-effort log flush.
  }
}

export interface UpLivenessRouterLike {
  getAllowedMethods: (pathname: string, domain?: string) => string[]
  health?: () => unknown
  bunRouter?: {
    get: (path: string, handler: () => Response) => unknown
  }
}

/**
 * Ensure `/up` responds with a fast 200 OK liveness probe during server boot
 * without clobbering any user-defined `GET /up` route.
 *
 * Returns `true` if a default `/up` route was mounted, or `false` if `/up`
 * was already defined by the application.
 */
export function ensureUpLivenessRoute(router: UpLivenessRouterLike): boolean {
  if (router.getAllowedMethods('/up').includes('GET'))
    return false

  if (typeof router.health === 'function' && !router.getAllowedMethods('/api/health/live').includes('GET')) {
    router.health()
    if (router.getAllowedMethods('/up').includes('GET'))
      return true
  }

  if (router.bunRouter && typeof router.bunRouter.get === 'function') {
    router.bunRouter.get('/up', () => Response.json(
      {
        ok: true,
        status: 'up',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
      },
      {
        status: 200,
        headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
      },
    ))
    return true
  }

  return false
}

/**
 * Bridge slow/executed database queries from `@stacksjs/database` into
 * `@stacksjs/debugbar`'s `Pulse.recordQuery()` during server boot.
 *
 * Safe no-op returning `null` if either package is unavailable.
 */
export async function registerServerPulseQueryBridge(): Promise<(() => void) | null> {
  try {
    const dbSpec = '@stacksjs/database/slow-query'
    const debugbarSpec = '@stacksjs/debugbar'
    const [dbMod, debugbarMod] = await Promise.all([
      import(dbSpec) as Promise<{
        registerPulseQueryBridge?: (recorder: ((entry: { sql: string, durationMs: number, connection: string }) => void) | null) => () => void
      }>,
      import(debugbarSpec) as Promise<{
        Pulse?: {
          readonly enabled?: boolean
          isEnabled?: () => boolean
          recordQuery?: (input: { sql: string, durationMs: number, connection?: string }) => void
        }
      }>,
    ])

    const registerBridge = dbMod?.registerPulseQueryBridge
    const pulse = debugbarMod?.Pulse
    if (typeof registerBridge !== 'function' || !pulse || typeof pulse.recordQuery !== 'function')
      return null

    return registerBridge((entry) => {
      const active = typeof pulse.isEnabled === 'function'
        ? pulse.isEnabled() === true
        : pulse.enabled !== false
      if (!active)
        return

      pulse.recordQuery!({
        sql: entry.sql,
        durationMs: entry.durationMs,
        connection: entry.connection,
      })
    })
  }
  catch {
    return null
  }
}

/**
 * Install unified graceful shutdown and process-level error handlers
 * (`SIGTERM`, `SIGINT`, `unhandledRejection`, `uncaughtException`).
 *
 * - Guarded against double-shutdown so repeated signals never race.
 * - Stops accepting new connections (`server.stop()`), drains in-flight
 *   `defer()` callbacks, runs `runShutdownHooks()` + `onShutdown()`, flushes
 *   logs, and exits cleanly within `shutdownTimeoutMs`.
 * - Routes `unhandledRejection` through `report()` without taking the server down.
 * - Routes `uncaughtException` through `report()`, flushes logs, and exits with code `1`.
 */
export function installProcessLifecycle(options: ProcessLifecycleOptions): ProcessLifecycleHandle {
  const target: ProcessLifecycleTarget = options.processTarget ?? process
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const label = options.name || 'server'
  const envGrace = Number(process.env.SHUTDOWN_GRACE_MS)
  const shutdownTimeoutMs = positiveFinite(
    options.shutdownTimeoutMs ?? (Number.isFinite(envGrace) && envGrace > 0 ? envGrace : undefined),
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
  )

  let shuttingDown = false
  let shutdownPromise: Promise<void> | null = null
  let exited = false
  let fatal = false

  const finishExit = (code: number): void => {
    if (exited)
      return

    exited = true
    exit(code)
  }

  const resolveServer = (): StoppableServer | undefined => {
    return typeof options.server === 'function' ? options.server() : options.server
  }

  const shutdown = (signal = 'SIGTERM'): Promise<void> => {
    if (shutdownPromise)
      return shutdownPromise

    shuttingDown = true
    shutdownPromise = (async () => {
      let timedOut = false
      // A pending cleanup promise alone cannot keep the process alive.
      const deadline = setTimeout(() => {
        timedOut = true
        finishExit(1)
      }, shutdownTimeoutMs)

      try {
        // Phase 1a: Stop accepting new HTTP connections and await in-flight requests FIRST.
        await Promise.allSettled([
          Promise.resolve().then(() => resolveServer()?.stop?.()),
        ])
        // Phase 1b: Run caller onShutdown hook after HTTP traffic has drained.
        await Promise.allSettled([
          Promise.resolve().then(() => options.onShutdown?.(signal)),
        ])
        // Phase 2: Drain deferred post-response callbacks while pools/hooks are still open.
        await Promise.allSettled([
          Promise.resolve().then(options.drainDeferred ?? (() => defaultDrainDeferred(shutdownTimeoutMs))),
        ])
        // Phase 3: Run user shutdown hooks & close DB/push connection pools.
        await Promise.allSettled([
          Promise.resolve().then(options.runHooks ?? defaultRunShutdownHooks),
          Promise.resolve().then(options.closePushPools ?? defaultClosePushPools),
        ])
        // Phase 4: Flush buffered logs last so shutdown telemetry is never lost.
        await Promise.allSettled([
          Promise.resolve().then(options.flushLogs ?? defaultFlushLogs),
        ])
      }
      finally {
        clearTimeout(deadline)
        if (!timedOut)
          finishExit(fatal ? 1 : 0)
      }
    })()

    return shutdownPromise
  }

  const onSigterm = (): void => {
    void shutdown('SIGTERM')
  }

  const onSigint = (): void => {
    void shutdown('SIGINT')
  }

  const onUnhandledRejection = (reason?: unknown): void => {
    report(reason, { label: `[${label}] unhandledRejection` })
  }

  const onUncaughtException = (error?: unknown): void => {
    fatal = true
    shuttingDown = true
    report(error, { label: `[${label}] uncaughtException` })
    const deadline = setTimeout(() => finishExit(1), Math.min(shutdownTimeoutMs, 5_000))
    void Promise.resolve()
      .then(options.flushLogs ?? defaultFlushLogs)
      .catch(() => {})
      .finally(() => {
        clearTimeout(deadline)
        finishExit(1)
      })
  }

  target.on('SIGTERM', onSigterm)
  target.on('SIGINT', onSigint)
  target.on('unhandledRejection', onUnhandledRejection)
  target.on('uncaughtException', onUncaughtException)

  const detach = (event: string, listener: ProcessLifecycleListener): void => {
    if (typeof target.off === 'function')
      target.off(event, listener)
    else if (typeof target.removeListener === 'function')
      target.removeListener(event, listener)
  }

  return {
    shutdown,
    isShuttingDown: () => shuttingDown,
    dispose: () => {
      detach('SIGTERM', onSigterm)
      detach('SIGINT', onSigint)
      detach('unhandledRejection', onUnhandledRejection)
      detach('uncaughtException', onUncaughtException)
    },
  }
}
