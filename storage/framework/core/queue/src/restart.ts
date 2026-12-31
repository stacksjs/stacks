/**
 * Graceful Queue Worker Restart Signal (`buddy queue:restart`).
 *
 * Persists a monotonic timestamp (by default to
 * `storage/framework/cache/queue-restart.timestamp`, or an injectable store
 * for Redis/cache-backed deployments and deterministic tests). Running workers
 * poll `shouldWorkerRestart(workerStartedAtMs)` between jobs and exit cleanly
 * once a newer timestamp is observed so a process supervisor can reload fresh
 * application code without interrupting in-flight jobs.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { storagePath } from '@stacksjs/path'

export interface QueueRestartStore {
  get: () => Promise<number | null> | number | null
  set: (timestampMs: number) => Promise<void> | void
  clear?: () => Promise<void> | void
}

export interface QueueRestartOptions {
  /** Override the restart signal file path. Defaults to `storage/framework/cache/queue-restart.timestamp`. */
  filePath?: string
  /** Injectable backing store (for Redis/cache drivers or deterministic tests). */
  store?: QueueRestartStore
  /** Explicit timestamp (epoch ms) to record in `signalQueueRestart`. Defaults to `Date.now()`. */
  timestampMs?: number
}

const DEFAULT_RESTART_RELATIVE_PATH = 'framework/cache/queue-restart.timestamp'

/** Resolve the default restart timestamp file path. */
export function defaultQueueRestartFilePath(): string {
  try {
    return storagePath(DEFAULT_RESTART_RELATIVE_PATH)
  }
  catch {
    return join(process.cwd(), 'storage', DEFAULT_RESTART_RELATIVE_PATH)
  }
}

function resolveFilePath(options?: QueueRestartOptions): string {
  return options?.filePath || defaultQueueRestartFilePath()
}

function parseTimestamp(raw: unknown): number | null {
  if (typeof raw === 'number')
    return Number.isFinite(raw) && raw > 0 ? raw : null

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed)
      return null

    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }

  return null
}

/**
 * Signal all running queue workers (and supervisors) to gracefully restart.
 * Writes the restart timestamp atomically and returns the persisted epoch ms.
 */
export async function signalQueueRestart(options: QueueRestartOptions = {}): Promise<number> {
  const timestampMs = options.timestampMs ?? Date.now()
  if (!Number.isFinite(timestampMs) || timestampMs <= 0)
    throw new Error(`Invalid queue restart timestamp: ${String(timestampMs)}`)

  if (options.store) {
    await options.store.set(timestampMs)
    return timestampMs
  }

  const filePath = resolveFilePath(options)
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmpPath, `${timestampMs}\n`, 'utf8')
  renameSync(tmpPath, filePath)
  return timestampMs
}

/**
 * Read the last persisted queue restart timestamp (epoch ms), or `null` if none exists.
 */
export async function getQueueRestartTimestamp(options: QueueRestartOptions = {}): Promise<number | null> {
  if (options.store) {
    try {
      return parseTimestamp(await options.store.get())
    }
    catch {
      return null
    }
  }

  const filePath = resolveFilePath(options)

  try {
    if (!existsSync(filePath))
      return null

    const raw = readFileSync(filePath, 'utf8')
    return parseTimestamp(raw)
  }
  catch {
    return null
  }
}

/**
 * Clear any persisted queue restart signal (primarily useful for cleanup/tests).
 */
export async function clearQueueRestartSignal(options: QueueRestartOptions = {}): Promise<void> {
  if (options.store) {
    await options.store.clear?.()
    return
  }

  const filePath = resolveFilePath(options)

  try {
    if (existsSync(filePath))
      unlinkSync(filePath)
  }
  catch {
    // Ignore races where another process already removed the file
  }
}

/**
 * Return `true` when a restart signal was recorded strictly AFTER the worker
 * started (`signalTimestamp > workerStartedAtMs`). A freshly restarted worker
 * records a new `workerStartedAtMs >= signalTimestamp` and therefore does not
 * loop on the same signal.
 */
export async function shouldWorkerRestart(
  workerStartedAtMs: number,
  options: QueueRestartOptions = {},
): Promise<boolean> {
  if (!Number.isFinite(workerStartedAtMs))
    return false

  const signalTs = await getQueueRestartTimestamp(options)
  return signalTs !== null && signalTs > workerStartedAtMs
}
