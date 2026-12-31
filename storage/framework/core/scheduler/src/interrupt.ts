/**
 * Cross-process scheduler interrupt signal (`buddy schedule:interrupt`).
 *
 * Persists a monotonic timestamp (by default to
 * `storage/framework/cache/schedule-interrupt.timestamp`, or an injectable store
 * for Redis/cache-backed deployments and deterministic tests). A running
 * `schedule:run` daemon checks `shouldInterruptSchedule(loopStartedAtMs)` and
 * initiates `Schedule.gracefulShutdown()` once a newer timestamp is observed.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { storagePath } from '@stacksjs/path'

export interface ScheduleInterruptStore {
  get: () => Promise<number | null> | number | null
  set: (timestampMs: number) => Promise<void> | void
  clear?: () => Promise<void> | void
}

export interface ScheduleInterruptOptions {
  /** Override the interrupt signal file path. Defaults to `storage/framework/cache/schedule-interrupt.timestamp`. */
  filePath?: string
  /** Injectable backing store (for Redis/cache drivers or deterministic tests). */
  store?: ScheduleInterruptStore
  /** Explicit timestamp (epoch ms) to record in `signalScheduleInterrupt`. Defaults to `Date.now()`. */
  timestampMs?: number
}

const DEFAULT_INTERRUPT_RELATIVE_PATH = 'framework/cache/schedule-interrupt.timestamp'

/** Resolve the default schedule interrupt timestamp file path. */
export function defaultScheduleInterruptFilePath(): string {
  try {
    return storagePath(DEFAULT_INTERRUPT_RELATIVE_PATH)
  }
  catch {
    return join(process.cwd(), 'storage', DEFAULT_INTERRUPT_RELATIVE_PATH)
  }
}

function resolveFilePath(options?: ScheduleInterruptOptions): string {
  return options?.filePath || defaultScheduleInterruptFilePath()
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
 * Signal any running `schedule:run` daemon to stop gracefully after finishing
 * in-flight tasks. Writes the interrupt timestamp atomically and returns it.
 */
export async function signalScheduleInterrupt(options: ScheduleInterruptOptions = {}): Promise<number> {
  const timestampMs = options.timestampMs ?? Date.now()
  if (!Number.isFinite(timestampMs) || timestampMs <= 0)
    throw new Error(`Invalid schedule interrupt timestamp: ${String(timestampMs)}`)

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
 * Read the last persisted schedule interrupt timestamp (epoch ms), or `null` if none exists.
 */
export async function getScheduleInterruptTimestamp(options: ScheduleInterruptOptions = {}): Promise<number | null> {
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
 * Clear any persisted schedule interrupt signal.
 */
export async function clearScheduleInterrupt(options: ScheduleInterruptOptions = {}): Promise<void> {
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
 * Return `true` when an interrupt signal was recorded strictly AFTER the
 * scheduler loop started (`signalTimestamp > loopStartedAtMs`).
 */
export async function shouldInterruptSchedule(
  loopStartedAtMs: number,
  options: ScheduleInterruptOptions = {},
): Promise<boolean> {
  if (!Number.isFinite(loopStartedAtMs))
    return false

  const signalTs = await getScheduleInterruptTimestamp(options)
  return signalTs !== null && signalTs > loopStartedAtMs
}
