import type { SearchDriverName } from './params'
import type { SearchEngineDriver, SearchEngineHealth, SearchEngineMetrics } from '@stacksjs/types'

export const DEFAULT_HEALTH_TIMEOUT_MS = 2000

/**
 * Run a health check that may neither throw nor hang: an error becomes
 * `{ ok: false, detail }`, and a check still running at `timeoutMs` is
 * abandoned (its request aborted through `signal`) and reported as a timeout.
 */
export async function guardedHealth(
  timeoutMs: number | undefined,
  check: (signal: AbortSignal) => Promise<SearchEngineHealth>,
): Promise<SearchEngineHealth> {
  const ms = timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      check(controller.signal),
      new Promise<SearchEngineHealth>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve({ ok: false, detail: `no answer within ${ms}ms` })
        }, ms)
      }),
    ])
  }
  catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
  finally {
    if (timer) clearTimeout(timer)
  }
}

/** A number from an engine response that may send numbers as strings. */
export function toNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : undefined
}

/**
 * A probe for an application health registry: `{ name, run }`, where `run`
 * resolves when the engine is ready and rejects with the reason when not.
 * It is the shape `runHealthProbes` in `@stacksjs/router` takes.
 */
export function searchEngineHealthProbe(
  driver: () => SearchEngineDriver | Promise<SearchEngineDriver>,
  options: { name?: string, timeoutMs?: number } = {},
): { name: string, run: () => Promise<void> } {
  return {
    name: options.name ?? 'search',
    run: async () => {
      const health = await (await driver()).health({ timeoutMs: options.timeoutMs })
      if (!health.ok)
        throw new Error(health.detail ?? 'the search engine is not ready')
    },
  }
}

export interface SearchEngineStatus {
  driver: SearchDriverName
  health: SearchEngineHealth
  metrics?: SearchEngineMetrics
  /** Set when metrics could not be read. */
  metricsError?: string
}

/** Health, then metrics when the engine is healthy. Never throws. */
export async function readSearchEngineStatus(driverName: SearchDriverName, driver: SearchEngineDriver): Promise<SearchEngineStatus> {
  const health = await driver.health()
  const status: SearchEngineStatus = { driver: driverName, health }
  if (!health.ok)
    return status

  try {
    status.metrics = await driver.metrics()
  }
  catch (error) {
    status.metricsError = error instanceof Error ? error.message : String(error)
  }

  return status
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return 'n/a'

  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }

  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

/** The status as a plain-text table, for `buddy search:status`. */
export function formatSearchEngineStatus(status: SearchEngineStatus): string {
  const lines = [
    `Driver   ${status.driver}`,
    `Health   ${status.health.ok ? 'ok' : 'UNHEALTHY'}${status.health.detail ? ` (${status.health.detail})` : ''}`,
  ]

  if (status.metrics) {
    lines.push(`Memory   ${formatBytes(status.metrics.memoryBytes)}`)
    lines.push(`Disk     ${formatBytes(status.metrics.diskBytes)}`)
    lines.push(`Docs     ${status.metrics.documents ?? 'n/a'}`)
    const indexes = status.metrics.indexes ?? []

    if (indexes.length > 0) {
      const width = Math.max(5, ...indexes.map(index => index.name.length))
      lines.push('', `${'Index'.padEnd(width)}  Documents`)
      for (const index of [...indexes].sort((a, b) => a.name.localeCompare(b.name)))
        lines.push(`${index.name.padEnd(width)}  ${index.documents}`)
    }
  }

  if (status.metricsError)
    lines.push(`Metrics  unavailable: ${status.metricsError}`)
  return lines.join('\n')
}
