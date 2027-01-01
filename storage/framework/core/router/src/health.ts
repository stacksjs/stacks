import process from 'node:process'

export interface ApplicationHealthCheck {
  ok: boolean
  message?: string
  /** A failure's public reason, from a {@link HealthProbeFailure}. */
  reason?: string
  ms: number
}

const PUBLIC_REASON = /^[a-z][a-z0-9-]{0,39}$/

/**
 * A probe failure whose reason may be shown in the health report.
 *
 * A probe's error message never reaches the report: it can name hosts, users
 * or credentials. A probe that has something safe to say instead - that the
 * search engine is still `warming`, that a release swap is half done - rejects
 * with this, and the report carries its `reason` next to `failed`. The reason
 * is a short slug the app chose (lower-case letters, digits and hyphens, at
 * most 40), so it cannot carry anything the app did not write. The message,
 * for logs, may say more.
 *
 * ```ts
 * throw new HealthProbeFailure('warming', `Typesense answered ${status}`)
 * ```
 */
export class HealthProbeFailure extends Error {
  readonly reason: string

  constructor(reason: string, message?: string) {
    if (!PUBLIC_REASON.test(reason))
      throw new RangeError(`[health] a probe failure reason is a lower-case slug of at most 40 characters, got "${reason}"`)

    super(message ?? reason)
    this.name = 'HealthProbeFailure'
    this.reason = reason
  }
}

/** The public reason of a thrown value, when it is a well-formed `HealthProbeFailure` (from any copy of this module). */
function publicReason(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== 'HealthProbeFailure')
    return undefined

  const reason = (error as { reason?: unknown }).reason
  return typeof reason === 'string' && PUBLIC_REASON.test(reason) ? reason : undefined
}

export interface ApplicationHealthResult {
  status: 'healthy' | 'degraded'
  checks: Record<string, ApplicationHealthCheck>
  timestamp: number
}

export interface HealthProbe {
  name: string
  run: () => Promise<unknown>
  /** This probe's own deadline; falls back to the run's `timeoutMs`. */
  timeoutMs?: number
}

export interface HealthProbeOptions {
  timeoutMs?: number
  now?: () => number
}

export async function runHealthProbes(
  probes: HealthProbe[],
  options: HealthProbeOptions = {},
): Promise<ApplicationHealthResult> {
  const timeoutMs = options.timeoutMs ?? 1500
  const now = options.now ?? Date.now

  const entries = await Promise.all(probes.map(async ({ name, run, timeoutMs: probeTimeoutMs }): Promise<[string, ApplicationHealthCheck]> => {
    const startedAt = now()
    let timeout: ReturnType<typeof setTimeout> | undefined

    try {
      const probePromise = Promise.resolve().then(() => run())
      probePromise.catch(() => {})
      await Promise.race([
        probePromise,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('timeout')), probeTimeoutMs ?? timeoutMs)
          timeout.unref?.()
        }),
      ])
      return [name, { ok: true, ms: Math.max(0, now() - startedAt) }]
    }
    catch (error) {
      const reason = publicReason(error)
      return [name, {
        ok: false,
        ms: Math.max(0, now() - startedAt),
        message: error instanceof Error ? error.message : String(error),
        ...(reason ? { reason } : {}),
      }]
    }
    finally {
      if (timeout)
        clearTimeout(timeout)
    }
  }))
  const checks = Object.fromEntries(entries)

  return {
    status: Object.values(checks).every(check => check.ok) ? 'healthy' : 'degraded',
    checks,
    timestamp: now(),
  }
}

export async function checkApplicationHealth(
  options: HealthProbeOptions = {},
): Promise<ApplicationHealthResult> {
  return runHealthProbes([databaseHealthComponent, cacheHealthComponent], options)
}

/**
 * One dependency the application health report covers.
 *
 * `required` decides what a failure means: a required component failing makes
 * the app unable to serve (`critical`, 503), an optional one leaves it serving
 * with less (`degraded`, still 200).
 */
export interface HealthComponent {
  name: string
  required: boolean
  run: () => Promise<unknown>
  /** This component's own deadline; falls back to the report's `timeoutMs`. */
  timeoutMs?: number
}

/** A component as the report shows it: what was measured, nothing invented. */
export interface HealthComponentReport {
  name: string
  status: 'healthy' | 'failing'
  required: boolean
  /** How long the probe took, measured. */
  latencyMs: number
  /** `timeout` or `failed`. Never the raw error, which can name hosts or credentials. */
  message?: 'timeout' | 'failed'
  /** Why it failed, when the probe said so with a {@link HealthProbeFailure}: a slug the app chose. */
  reason?: string
}

export interface ApplicationHealthReport {
  status: 'ok' | 'degraded' | 'critical'
  timestamp: number
  services: HealthComponentReport[]
  /** Deployed commit SHA or release tag (`APP_RELEASE`), when set. */
  release?: string
  /** Deployed release directory or platform release identifier (`APP_RELEASE_ID`), when set. */
  releaseId?: string
}

function appReleaseMetadata(env: NodeJS.ProcessEnv = process.env): { release?: string, releaseId?: string } {
  const release = env.APP_RELEASE?.trim()
  const releaseId = env.APP_RELEASE_ID?.trim()
  return {
    ...(release ? { release } : {}),
    ...(releaseId ? { releaseId } : {}),
  }
}

/**
 * The HTTP status for a report: 503 when a required component failed, 200
 * otherwise. An optional component that fails is reported (`degraded`) but
 * does not take the app out of service.
 */
export function healthReportStatusCode(report: Pick<ApplicationHealthReport, 'status'>): 200 | 503 {
  return report.status === 'critical' ? 503 : 200
}

/** Turn probe results into a report, judging failures by each component's `required` flag. */
export function healthReport(result: ApplicationHealthResult, components: HealthComponent[]): ApplicationHealthReport {
  const services = components.map((component): HealthComponentReport => {
    const check = result.checks[component.name]
    const ok = check?.ok === true
    return {
      name: component.name,
      status: ok ? 'healthy' : 'failing',
      required: component.required,
      latencyMs: check?.ms ?? 0,
      ...(ok ? {} : { message: check?.message === 'timeout' ? 'timeout' as const : 'failed' as const, ...(check?.reason ? { reason: check.reason } : {}) }),
    }
  })

  const failing = services.filter(service => service.status === 'failing')
  return {
    status: failing.length === 0 ? 'ok' : failing.some(service => service.required) ? 'critical' : 'degraded',
    timestamp: result.timestamp,
    services,
    ...appReleaseMetadata(),
  }
}

/** The database probe: one raw `SELECT 1` through the configured connection. */
export const databaseHealthComponent: HealthComponent = {
  name: 'database',
  required: true,
  async run() {
    const { db } = await import('@stacksjs/database/runtime')
    const unsafe = (db as { unsafe?: (sql: string) => Promise<unknown> }).unsafe
    if (typeof unsafe !== 'function')
      throw new Error('database driver does not expose a raw health probe')

    await unsafe.call(db, 'SELECT 1')
  },
}

/** The cache probe: write, then delete, a short-lived key. */
export const cacheHealthComponent: HealthComponent = {
  name: 'cache',
  required: true,
  async run() {
    const { cache } = await import('@stacksjs/cache')
    const key = `__health__:${Date.now()}`
    let stored = false

    try {
      await cache.set(key, 1, 5)
      stored = true
    }
    finally {
      if (stored)
        await cache.del(key)
    }
  },
}

/** The queue probe: the queue package's own verdict, failing when it says unhealthy. */
export const queueHealthComponent: HealthComponent = {
  name: 'queue',
  required: false,
  async run() {
    const { checkQueueHealth } = await import('@stacksjs/queue')
    const health = await checkQueueHealth()
    if (health.status === 'unhealthy')
      throw new Error('queue unhealthy')
  },
}

/**
 * The components this app actually has. Database and cache always; the queue
 * only when a driver other than `sync` is configured, because a sync queue has
 * no backlog or workers to be unhealthy.
 */
export function configuredHealthComponents(config: { queue?: { default?: unknown } } = {}): HealthComponent[] {
  const components = [databaseHealthComponent, cacheHealthComponent]
  const queueDriver = config.queue?.default
  if (typeof queueDriver === 'string' && queueDriver && queueDriver !== 'sync')
    components.push(queueHealthComponent)
  return components
}

/**
 * Probe every configured component and report the result. This is what the
 * default `HealthAction` serves: real probes, measured latency, and a status
 * code that says when the app cannot serve.
 */
export async function checkApplicationComponents(
  options: HealthProbeOptions & { components?: HealthComponent[] } = {},
): Promise<ApplicationHealthReport> {
  let components = options.components

  if (!components) {
    await loadHealthConfig()
    const { config } = await import('@stacksjs/config')
    components = [
      ...configuredHealthComponents(config as { queue?: { default?: unknown } }),
      ...registeredHealthProbes().filter(probe => !probe.readinessOnly),
    ]
  }

  return healthReport(await runHealthProbes(components, { timeoutMs: healthSettings.timeoutMs, ...options }), components)
}

// ---------------------------------------------------------------------------
// Pluggable probes, liveness and readiness (stacksjs/stacks#3569)
// ---------------------------------------------------------------------------

/** How a probe is registered. */
export interface HealthProbeRegistrationOptions {
  /** A failing required probe turns readiness to 503. Optional probes only report. Default false. */
  required?: boolean
  /** Deadline for this probe. Defaults to the configured `timeoutMs` (1500ms). */
  timeoutMs?: number
  /** Only gates `/api/health/ready`; left out of the `/health` component report. */
  readinessOnly?: boolean
}

export interface RegisteredHealthProbe extends HealthComponent {
  readinessOnly: boolean
}

/** What `config/health.ts` may export as its default. */
export interface HealthConfig {
  /** How long a readiness result is reused, in ms. Default 2000; 0 disables. */
  cacheMs?: number
  /** Default per-probe deadline, in ms. Default 1500. */
  timeoutMs?: number
  /**
   * How long a deployed API process may check its own readiness before it
   * takes the port, in ms. Default 0: it listens at once.
   *
   * A new release shares the port with the one it replaces, so from the moment
   * it listens it gets half of the connections, ready or not. With a limit here
   * the old one answers alone until the new one is ready. When the time is up
   * it listens all the same, since a dependency that is down is down for both.
   */
  readyBeforeListenMs?: number
  /** Probes to register, by name. */
  probes?: Record<string, HealthProbeRegistrationOptions & { run: () => Promise<unknown> }>
}

const registry = new Map<string, RegisteredHealthProbe>()
const healthSettings: { cacheMs: number, timeoutMs: number, readyBeforeListenMs: number } = { cacheMs: 2000, timeoutMs: 1500, readyBeforeListenMs: 0 }
const BUILT_IN = new Set(['database', 'cache', 'queue'])

/**
 * Register a probe for readiness (and, unless `readinessOnly`, the `/health`
 * report). Call it from the app's bootstrap or `config/health.ts`.
 * Re-registering a name replaces it. Returns a function that unregisters it.
 *
 * Takes a name and a function, or a `{ name, run }` probe such as
 * `searchEngineHealthProbe(useSearchEngine)` from `@stacksjs/search-engine`.
 */
export function registerHealthProbe(probe: HealthProbe, options?: HealthProbeRegistrationOptions): () => void
export function registerHealthProbe(name: string, run: () => Promise<unknown>, options?: HealthProbeRegistrationOptions): () => void
export function registerHealthProbe(
  nameOrProbe: string | HealthProbe,
  runOrOptions?: (() => Promise<unknown>) | HealthProbeRegistrationOptions,
  maybeOptions: HealthProbeRegistrationOptions = {},
): () => void {
  const probe = typeof nameOrProbe === 'string' ? undefined : nameOrProbe
  const name = probe ? probe.name : nameOrProbe as string
  const run = probe ? probe.run : runOrOptions as (() => Promise<unknown>) | undefined
  const options: HealthProbeRegistrationOptions = probe
    ? { ...(probe.timeoutMs !== undefined ? { timeoutMs: probe.timeoutMs } : {}), ...(runOrOptions as HealthProbeRegistrationOptions | undefined) }
    : maybeOptions
  if (!name || typeof name !== 'string')
    throw new Error('registerHealthProbe needs a name')
  if (BUILT_IN.has(name))
    throw new Error(`'${name}' is a built-in health component; register the probe under another name`)
  if (typeof run !== 'function')
    throw new Error(`registerHealthProbe('${name}') needs a function to run`)
  registry.set(name, {
    name,
    run,
    required: options.required === true,
    readinessOnly: options.readinessOnly === true,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
  readinessCache = undefined
  return () => unregisterHealthProbe(name)
}

export function unregisterHealthProbe(name: string): void {
  registry.delete(name)
  readinessCache = undefined
}

/** Every registered probe, in registration order. */
export function registeredHealthProbes(): RegisteredHealthProbe[] {
  return [...registry.values()]
}

/** Set the readiness cache interval, the default probe deadline and the wait before listening. */
export function configureHealth(settings: Pick<HealthConfig, 'cacheMs' | 'timeoutMs' | 'readyBeforeListenMs'>): void {
  if (settings.cacheMs !== undefined)
    healthSettings.cacheMs = Math.max(0, settings.cacheMs)
  if (settings.timeoutMs !== undefined)
    healthSettings.timeoutMs = Math.max(1, settings.timeoutMs)
  if (settings.readyBeforeListenMs !== undefined)
    healthSettings.readyBeforeListenMs = Math.max(0, settings.readyBeforeListenMs)
  readinessCache = undefined
}

/** Forget every registered probe, the settings and the cached result. For tests. */
export function resetHealthProbes(): void {
  registry.clear()
  healthSettings.cacheMs = 2000
  healthSettings.timeoutMs = 1500
  healthSettings.readyBeforeListenMs = 0
  readinessCache = undefined
  loggedFailures = ''
  healthConfigLoad = undefined
}

/** Apply a `config/health.ts` default export. */
export function applyHealthConfig(config: HealthConfig | undefined): void {
  if (!config || typeof config !== 'object')
    return

  configureHealth(config)
  for (const [name, probe] of Object.entries(config.probes ?? {}))
    registerHealthProbe(name, probe.run, probe)
}

let healthConfigLoad: Promise<void> | undefined

/**
 * Load the app's `config/health.ts` once, if it exists. Its default export is
 * applied with {@link applyHealthConfig}; calls to `registerHealthProbe` at its
 * top level work too.
 */
export function loadHealthConfig(): Promise<void> {
  healthConfigLoad ??= (async () => {
    try {
      const { existsSync } = await import('node:fs')
      const { path } = await import('@stacksjs/path')
      const file = path.projectPath('config/health.ts')
      if (!existsSync(file))
        return

      const module = await import(file) as { default?: HealthConfig }
      applyHealthConfig(module.default)
    }
    catch (error) {
      console.error(`[health] config/health.ts could not be loaded: ${error instanceof Error ? error.message : String(error)}`)
    }
  })()
  return healthConfigLoad
}

/** The liveness answer: the process is up and serving. No dependency is checked. */
export function livenessReport(now: () => number = Date.now): { status: 'ok', timestamp: number, uptimeSeconds: number, release?: string, releaseId?: string } {
  return { status: 'ok', timestamp: now(), uptimeSeconds: Math.floor(process.uptime()), ...appReleaseMetadata() }
}

let readinessCache: { at: number, report: Promise<ApplicationHealthReport> } | undefined

/** What readiness last failed on, so a failure is logged when it changes and not on every probe. */
let loggedFailures = ''

/**
 * The report answers `failed` or a reason slug, and leaves the detail to the
 * server log. Write it there: which component failed, how long it took and what
 * it said, once when that set changes, and once when all of it is healthy again.
 */
async function logReadinessChange(result: ApplicationHealthResult): Promise<void> {
  const failing = Object.entries(result.checks).filter(([, check]) => !check.ok)
  const key = failing.map(([name, check]) => `${name}:${check.reason ?? (check.message === 'timeout' ? 'timeout' : 'failed')}`).sort().join(',')
  if (key === loggedFailures)
    return

  loggedFailures = key
  const { log } = await import('@stacksjs/logging')
  if (failing.length === 0)
    log.info('[health] readiness recovered: every check passes again')
  else
    log.warn(`[health] readiness: ${failing.map(([name, check]) => `${name} failed after ${Math.round(check.ms)} ms (${check.message ?? 'no detail'})`).join('; ')}`)
}

/**
 * Whether the app can serve traffic: every configured component and every
 * registered probe, run concurrently with per-probe deadlines. A failing
 * required probe is `critical` (503); a failing optional one is reported as
 * `degraded` and readiness stays 200.
 *
 * The result is reused for `cacheMs`, and concurrent requests share one run,
 * so a probe storm from load balancers reaches each dependency once per
 * interval.
 */
export async function checkReadiness(
  options: HealthProbeOptions & { components?: HealthComponent[], cacheMs?: number } = {},
): Promise<ApplicationHealthReport> {
  const now = options.now ?? Date.now
  const cacheMs = options.cacheMs ?? healthSettings.cacheMs
  if (!options.components && cacheMs > 0 && readinessCache && now() - readinessCache.at < cacheMs)
    return readinessCache.report

  const run = (async () => {
    let components = options.components

    if (!components) {
      await loadHealthConfig()
      const { config } = await import('@stacksjs/config')
      components = [
        ...configuredHealthComponents(config as { queue?: { default?: unknown } }),
        ...registeredHealthProbes(),
      ]
    }

    const result = await runHealthProbes(components, { timeoutMs: healthSettings.timeoutMs, ...options })
    if (!options.components)
      await logReadinessChange(result)
    return healthReport(result, components)
  })()

  if (!options.components && cacheMs > 0) {
    readinessCache = { at: now(), report: run }
    // A run that throws must not be served from the cache.
    run.catch(() => {
      if (readinessCache?.report === run)
        readinessCache = undefined
    })
  }

  return run
}

/** What {@link readyBeforeListening} found. */
export interface ReadyBeforeListening {
  ready: boolean
  /** How often readiness was checked. 0 when the app sets no `readyBeforeListenMs`. */
  checks: number
  ms: number
}

/**
 * Check readiness until it passes, for a process that has not taken its port
 * yet: the first run opens the connections, files and caches the probes touch,
 * so the first visitor does not wait for them. Does nothing unless
 * `config/health.ts` sets `readyBeforeListenMs`, and never throws.
 */
export async function readyBeforeListening(
  options: { limitMs?: number, pauseMs?: number, components?: HealthComponent[], now?: () => number, sleep?: (ms: number) => Promise<void> } = {},
): Promise<ReadyBeforeListening> {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const startedAt = now()
  await loadHealthConfig()
  const limitMs = options.limitMs ?? healthSettings.readyBeforeListenMs
  let checks = 0

  while (limitMs > 0) {
    checks++
    const report = await checkReadiness({ cacheMs: 0, ...(options.components ? { components: options.components } : {}) }).catch(() => undefined)
    if (report && healthReportStatusCode(report) === 200)
      return { ready: true, checks, ms: now() - startedAt }

    const left = limitMs - (now() - startedAt)
    if (left <= 0)
      break

    await sleep(Math.min(options.pauseMs ?? 250, left))
  }

  return { ready: false, checks, ms: now() - startedAt }
}

// Ready-made probes. Each returns a function for `registerHealthProbe`.

/**
 * Object storage: one existence check against a disk (a HEAD request on S3).
 * The answer does not matter, only that the disk could be asked.
 */
export function objectStorageHealthProbe(options: { disk?: string, key?: string } = {}): () => Promise<void> {
  return async () => {
    const { Storage } = await import('@stacksjs/storage')
    await (Storage.disk as (name?: string) => { fileExists: (key: string) => Promise<boolean> })(options.disk).fileExists(options.key ?? '.stacks-health')
  }
}

/** A file the app cannot serve without (a data file, a model, a mounted volume). */
export function fileExistsHealthProbe(path: string): () => Promise<void> {
  return async () => {
    const { existsSync } = await import('node:fs')
    if (!existsSync(path))
      throw new Error('required file is missing')
  }
}

/** The built-in components as probe functions, for apps that register them under their own names. */
export const databaseHealthProbe = (): Promise<unknown> => databaseHealthComponent.run()
export const cacheHealthProbe = (): Promise<unknown> => cacheHealthComponent.run()
export const queueHealthProbe = (): Promise<unknown> => queueHealthComponent.run()
