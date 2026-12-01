export interface ApplicationHealthCheck {
  ok: boolean
  message?: string
  ms: number
}

export interface ApplicationHealthResult {
  status: 'healthy' | 'degraded'
  checks: Record<string, ApplicationHealthCheck>
  timestamp: number
}

export interface HealthProbe {
  name: string
  run: () => Promise<unknown>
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

  const entries = await Promise.all(probes.map(async ({ name, run }): Promise<[string, ApplicationHealthCheck]> => {
    const startedAt = now()
    let timeout: ReturnType<typeof setTimeout> | undefined

    try {
      await Promise.race([
        run(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('timeout')), timeoutMs)
        }),
      ])
      return [name, { ok: true, ms: Math.max(0, now() - startedAt) }]
    }
    catch (error) {
      return [name, {
        ok: false,
        ms: Math.max(0, now() - startedAt),
        message: error instanceof Error ? error.message : String(error),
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
 * the app unable to serve (`critical`), an optional one leaves it serving with
 * less (`degraded`). Either way the report is a 503, as `/api/health` is.
 */
export interface HealthComponent {
  name: string
  required: boolean
  run: () => Promise<unknown>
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
}

export interface ApplicationHealthReport {
  status: 'ok' | 'degraded' | 'critical'
  timestamp: number
  services: HealthComponentReport[]
}

/** The HTTP status for a report: 200 when every component passed, 503 otherwise. */
export function healthReportStatusCode(report: Pick<ApplicationHealthReport, 'status'>): 200 | 503 {
  return report.status === 'ok' ? 200 : 503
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
      ...(ok ? {} : { message: check?.message === 'timeout' ? 'timeout' as const : 'failed' as const }),
    }
  })

  const failing = services.filter(service => service.status === 'failing')
  return {
    status: failing.length === 0 ? 'ok' : failing.some(service => service.required) ? 'critical' : 'degraded',
    timestamp: result.timestamp,
    services,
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
    const { config } = await import('@stacksjs/config')
    components = configuredHealthComponents(config as { queue?: { default?: unknown } })
  }
  return healthReport(await runHealthProbes(components, options), components)
}
