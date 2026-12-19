import type { CatchCallbackFn } from '@stacksjs/cron'
import type { Job } from '@stacksjs/queue'
import type { SchedulableActions, SchedulableJobs } from './index'
import type {
  ScheduledJob,
  ScheduleFailureHook,
  ScheduleHook,
  ScheduleMailer,
  ScheduleMailPayload,
  SchedulePredicate,
  TimedSchedule,
  Timezone,
  UntimedSchedule,
} from './types'
import type { NotificationChannel, NotificationPayload, NotificationRecipient, NotifyOptions } from '@stacksjs/notifications'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { runNamedAction } from '@stacksjs/action-runner'
import { log, runCommand } from '@stacksjs/cli'
import { config } from '@stacksjs/config'
import { parse } from '@stacksjs/cron'
import { report } from '@stacksjs/logging'
import { frameworkPath } from '@stacksjs/path'
import { job as queuedJob, runJob } from '@stacksjs/queue'
import type { Dialect, SchedulerLockHandle } from './scheduler-lock'
import { claimSchedulerSlot } from './scheduler-claims'
import { acquireSchedulerLock } from './scheduler-lock'
import type { ScheduleInterruptOptions } from './interrupt'
import { shouldInterruptSchedule } from './interrupt'
import { emitScheduleHeartbeat, recordScheduledTaskObservability, runInScheduledTaskScopes } from './observability'

/**
 * Send a failed scheduled task to the error reporters (BugHQ and any other
 * registered reporter) through the logging `report()` chokepoint, which also
 * writes the error log line. A `withErrorHandler()` callback still runs; it is
 * no longer the only way a failure leaves the process (stacksjs/stacks#3656).
 *
 * A task has no client to blame, so an `HttpError` it throws is reported
 * whatever its status.
 */
function reportFailedTask(error: unknown, taskName: string, expression?: string, slot?: Date): void {
  report(error, {
    label: slot
      ? `[scheduler] task ${taskName} runMissed slot ${slot.toISOString()} failed`
      : `[scheduler] task ${taskName} failed`,
    reportClientErrors: true,
    context: {
      task: taskName,
      ...(expression ? { expression } : {}),
      ...(slot ? { slot: slot.toISOString() } : {}),
    },
  })
}

/**
 * A stable name for a scheduled notification: the same notification gets the
 * same name in every process, which is what `schedule:run-one` and the
 * pause list look it up by, and two different ones never share it.
 */
function notificationTaskName(...parts: unknown[]): string {
  const canonical = JSON.stringify(parts, (_key, value: unknown) => {
    if (typeof value === 'bigint') return `${value}n`
    if (typeof value === 'function') return `[function ${value.name}]`
    // Key order is not part of the notification.
    if (value && typeof value === 'object' && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    return value
  })
  return `notification-${createHash('sha256').update(canonical).digest('hex').slice(0, 12)}`
}

/** What a guarded task resolves to when its lock is held elsewhere and it did not run. */
const SKIPPED_BY_LOCK = Symbol('skipped-by-lock')

type MaintenanceChecker = () => boolean | Promise<boolean>

let customMaintenanceChecker: MaintenanceChecker | null = null
let customFetch: typeof fetch | null = null
let customMailer: ScheduleMailer | null = null

/**
 * Override the maintenance mode check (primarily for tests or custom app hooks).
 * Pass `null` to restore the default `storage/framework/down` file + `APP_MAINTENANCE` check.
 */
export function setMaintenanceModeChecker(checker: MaintenanceChecker | null): void {
  customMaintenanceChecker = checker
}

function isInMaintenanceModeSync(): boolean | Promise<boolean> {
  if (customMaintenanceChecker) {
    const res = customMaintenanceChecker()
    if (res && typeof (res as Promise<boolean>).then === 'function')
      return (res as Promise<boolean>).then(Boolean)
    return Boolean(res)
  }
  if (process.env.APP_MAINTENANCE === 'true' || process.env.APP_MAINTENANCE === '1') {
    return true
  }
  try {
    return existsSync(frameworkPath('down'))
  }
  catch {
    return false
  }
}

/**
 * Check whether the application is currently in maintenance mode.
 * Matches `@stacksjs/server`'s `storage/framework/down` marker and `APP_MAINTENANCE=true`.
 */
export async function isInMaintenanceMode(): Promise<boolean> {
  return await isInMaintenanceModeSync()
}

async function evaluatePredicate(predicate: SchedulePredicate): Promise<boolean> {
  return Boolean(typeof predicate === 'function' ? await predicate() : predicate)
}

function resolveCurrentEnvironment(): string {
  const envVal = process.env.APP_ENV
  if (envVal && envVal.trim()) return envVal.trim()
  const configured = (config as { app?: { env?: string } }).app?.env
  if (configured && configured.trim()) return configured.trim()
  if (process.env.NODE_ENV && process.env.NODE_ENV.trim()) return process.env.NODE_ENV.trim()
  return 'local'
}

async function pingUrl(url: string, timeoutMs = 10_000): Promise<void> {
  const fetchFn = customFetch ?? globalThis.fetch
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined,
    })
    await res?.body?.cancel?.().catch(() => {})
  }
  catch (error) {
    log.warn(`[scheduler] HTTP ping to "${url}" failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function deliverScheduledOutputEmail(payload: ScheduleMailPayload): Promise<void> {
  if (payload.to.length === 0) return
  try {
    if (customMailer) {
      await customMailer(payload)
      return
    }
    try {
      const emailMod = await import('@stacksjs/email' as string) as {
        mail?: { send?: (msg: { to: string | string[], subject: string, text?: string, html?: string }) => Promise<unknown> }
        send?: (msg: { to: string | string[], subject: string, text?: string, html?: string }) => Promise<unknown>
      }
      const sendFn = emailMod.mail?.send ?? emailMod.send
      if (typeof sendFn === 'function') {
        await sendFn({
          to: payload.to,
          subject: payload.subject,
          text: payload.text,
        })
        return
      }
    }
    catch {
      // Fall back to @stacksjs/notifications if @stacksjs/email is unavailable
    }

    const { notify } = await import('@stacksjs/notifications')
    for (const address of payload.to) {
      await notify(
        { email: address },
        { subject: payload.subject, body: payload.text },
        ['email'],
      )
    }
  }
  catch (error) {
    log.error(`[scheduler] Failed to email output for task "${payload.taskName}": ${error instanceof Error ? error.message : String(error)}`)
  }
}

function toWindowDate(value: string | Date, label: string): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  if (Number.isNaN(date.getTime()))
    throw new Error(`between(): ${label} is not a valid date: ${String(value)}`)
  return date
}

/**
 * Schedule class for creating and managing scheduled tasks.
 *
 * Uses standard 5-field cron patterns (minute hour day month weekday)
 * powered by `@stacksjs/cron`, read in UTC or the task's timezone, never the
 * server's.
 *
 * @example
 * ```ts
 * import { schedule } from '@stacksjs/scheduler'
 *
 * schedule.job('Inspire').hourly().setTimeZone('America/Los_Angeles')
 * schedule.action('CleanupTempFiles').everyFiveMinutes()
 * schedule.command('echo "maintenance"').daily()
 * ```
 */
type RegisteredSchedulableJobName = Extract<keyof SchedulableJobs, string>
type WithoutJobSuffix<T> = T extends `${infer TBase}Job` ? (TBase extends '' ? never : TBase) : never
type JobPayloadOf<J> = J extends Job<infer P> ? P : unknown

/**
 * A job name `schedule.job()` accepts (with or without the `Job` suffix).
 *
 * `schedule.job('Inpsire')` used to type-check and fail at the scheduled hour,
 * with the misspelling visible only in a log line nobody was reading at 3am.
 */
export type SchedulableJobName = keyof SchedulableJobs extends never
  ? string
  : RegisteredSchedulableJobName | WithoutJobSuffix<RegisteredSchedulableJobName>

/**
 * The payload type `schedule.job(name).withContext(...)` accepts when
 * `SchedulableJobs` maps names to `Job<Payload>` modules.
 */
export type SchedulableJobPayload<N extends SchedulableJobName> = N extends keyof SchedulableJobs
  ? JobPayloadOf<SchedulableJobs[N]>
  : `${N}Job` extends keyof SchedulableJobs
    ? JobPayloadOf<SchedulableJobs[`${N}Job`]>
    : unknown

/** An action path `schedule.action()` accepts. @see {@link SchedulableJobName} */
export type SchedulableActionName = keyof SchedulableActions extends never
  ? string
  : Extract<keyof SchedulableActions, string>

export class Schedule<TContext = unknown> implements UntimedSchedule<TContext> {
  private static jobs = new Map<string, ScheduledJob>()
  private static generation = 0
  private readonly generation = Schedule.generation
  private static allJobs = new Set<ScheduledJob>()
  // Dedupe registry: normalized job name + cron pattern → the timer already
  // started for it, so scheduling the same job on the same cadence twice (a
  // Job's `rate` auto-scheduled by the runner + an explicit Scheduler.ts entry)
  // creates ONE timer, not two. See start().
  private static scheduledKeys = new Map<string, ScheduledJob>()
  private cronPattern = ''
  private intervalMs: number | null = null
  /** Set by setTimeZone(); otherwise the task follows the app's, see zone(). */
  private timezone: Timezone | null = null
  private readonly task: (context?: TContext) => unknown
  // The project's, not the working directory's: a process started elsewhere
  // must read the same pauses and take the same locks (#3386).
  private static lockDir = frameworkPath('locks')
  private static stateFile = frameworkPath('runtime/scheduler-state.json')
  /** Each task's last run, beside the pause state, so every process sees it (#3364). */
  private static historyFile = defaultHistoryFile()
  private static activeLocks = new Map<string, SchedulerLockHandle | null>()
  private static historyWriteQueue: Promise<void> = Promise.resolve()
  private static disabledCache: { file: string, checkedAt: number, disabled: Set<string> } | null = null
  private static disabledRefreshInFlight = false
  /** Runs in progress in this process, by task, so a shutdown can wait for them. */
  private static inFlight = new Map<Promise<void>, string>()
  /** Each background task's run in this process, for `runNow(name, { inProcess: true })`. */
  private static inProcessRuns = new Map<string, () => Promise<void>>()
  private shouldPreventOverlap = false
  /** Set by allowOverlapping(); otherwise a tick never starts on top of a running one. */
  private allowOverlap = false
  private overlapExpiresAfterMinutes = 24 * 60
  private shouldRunOnOneServer = false
  private shouldRunInBackground = false
  /** stdout/stderr redirect target (S-3). Null = no capture. */
  private outputPath: string | null = null
  /** When true, append to outputPath; otherwise overwrite per run. */
  private outputAppend = false
  /** A command task redirects its own output to `outputPath`. */
  private handlesOwnOutput = false
  /** Set by `schedule.job(name)`: the job this schedule runs. */
  private jobName: string | null = null
  /** Set by `schedule.command(cmd)`: the shell command text for observability. */
  private commandText: string | null = null
  /** Set by `.onQueue(name)`: dispatch the job there instead of running it here. */
  private dispatchQueue: string | null = null
  /** Conditional filter predicates (`.when(...)` — all must pass). */
  private whenPredicates: SchedulePredicate[] = []
  /** Conditional skip predicates (`.skip(...)` — any true skips execution). */
  private skipPredicates: SchedulePredicate[] = []
  /** Allowed environments (`.environments(...)`). Empty = all environments. */
  private allowedEnvironments: string[] = []
  /** Allow running during maintenance mode (`.evenInMaintenanceMode()`). */
  private runsInMaintenanceMode = false
  /** Lifecycle hooks. */
  private beforeHooks: Array<() => void | Promise<void>> = []
  private afterHooks: ScheduleHook[] = []
  private successHooks: ScheduleHook[] = []
  private failureHooks: ScheduleFailureHook[] = []
  /** Email output recipient lists. */
  private emailOutputAddresses: string[] = []
  private emailOnFailureAddresses: string[] = []
  /** Last run status / output tracked per task name for `runScheduledTaskByName`. */
  private static lastRunOutcome = new Map<string, { skipped: boolean, output?: string }>()
  private options: {
    timezone?: string
    catch?: CatchCallbackFn
    maxRuns?: number
    protect?: boolean | ((_job: ScheduledJob) => void)
    name?: string
    context?: TContext
    interval?: number
    startAt?: Date
    stopAt?: Date
  } = {}

  constructor(task: (context?: TContext) => unknown) {
    this.task = task
    // Defer `start()` until the synchronous chain settles. Users write
    // `schedule(task).daily().withName('x')` — `start()` can't run
    // inside the constructor because `cronPattern` hasn't been set
    // yet, but it should run *as soon as* the chain finishes (no
    // observable delay).
    //
    // queueMicrotask is the right primitive here: it runs after the
    // current synchronous run-to-completion (so all chain methods
    // have set their fields) but before any I/O turn — measurably
    // tighter than setTimeout(0), which gets queued behind every
    // pending timer in the loop.
    queueMicrotask(() => {
      if (this.generation !== Schedule.generation) return
      try {
        this.start()
      }
      catch (error) {
        log.error(`Failed to start scheduled task: ${error}`)
      }
    })
  }

  /** Expose the resolved cron pattern (useful for testing/debugging) */
  get pattern(): string {
    return this.cronPattern
  }

  /**
   * A cron expression carries two independent axes: the time of day (minute
   * and hour) and which days it falls on (day-of-month, month, day-of-week).
   * Every cadence method below writes one axis through `setTimeOfDay` or
   * `setDays` and leaves the other as it found it, so the order they are
   * called in cannot change the answer. They used to assign the whole
   * pattern, and `.at('09:00').onDays([2])` ran the job at midnight while
   * `.onDays([2]).at('09:00')` was correct - both read as "Tuesdays at nine".
   */
  private cronFields(): [string, string, string, string, string] {
    const fields = this.cronPattern.trim().split(/\s+/)
    return fields.length === 5
      ? fields as [string, string, string, string, string]
      : ['0', '0', '*', '*', '*']
  }

  /** Set minute and hour, keeping the days the pattern already runs on. */
  private setTimeOfDay(minute: string, hour: string): TimedSchedule<TContext> {
    const [, , dayOfMonth, month, dayOfWeek] = this.cronFields()
    this.releaseInterval()
    this.cronPattern = `${minute} ${hour} ${dayOfMonth} ${month} ${dayOfWeek}`
    return this as TimedSchedule<TContext>
  }

  /** Set the days to run on, keeping a time of day already set. */
  private setDays(dayOfMonth: string, month: string, dayOfWeek: string): TimedSchedule<TContext> {
    const [minute, hour] = this.cronFields()
    this.releaseInterval()
    this.cronPattern = `${minute} ${hour} ${dayOfMonth} ${month} ${dayOfWeek}`
    return this as TimedSchedule<TContext>
  }

  /**
   * A seconds cadence runs off `intervalMs`, which outranks `cronPattern` in
   * `start()`, so moving to a cron cadence has to release it or the job keeps
   * its old sub-minute tick.
   */
  private releaseInterval(): void {
    this.intervalMs = null
  }

  // --- Timing methods (standard 5-field cron patterns) ---

  everySecond(): TimedSchedule<TContext> {
    this.intervalMs = 1000
    this.cronPattern = '@every_second'
    return this as TimedSchedule<TContext>
  }

  everyTwoSeconds(): TimedSchedule<TContext> {
    this.intervalMs = 2000
    this.cronPattern = '@every_2_seconds'
    return this as TimedSchedule<TContext>
  }

  everyFiveSeconds(): TimedSchedule<TContext> {
    this.intervalMs = 5000
    this.cronPattern = '@every_5_seconds'
    return this as TimedSchedule<TContext>
  }

  everyTenSeconds(): TimedSchedule<TContext> {
    this.intervalMs = 10_000
    this.cronPattern = '@every_10_seconds'
    return this as TimedSchedule<TContext>
  }

  everyFifteenSeconds(): TimedSchedule<TContext> {
    this.intervalMs = 15_000
    this.cronPattern = '@every_15_seconds'
    return this as TimedSchedule<TContext>
  }

  everyTwentySeconds(): TimedSchedule<TContext> {
    this.intervalMs = 20_000
    this.cronPattern = '@every_20_seconds'
    return this as TimedSchedule<TContext>
  }

  everyThirtySeconds(): TimedSchedule<TContext> {
    this.intervalMs = 30_000
    this.cronPattern = '@every_30_seconds'
    return this as TimedSchedule<TContext>
  }

  everyMinute(): TimedSchedule<TContext> {
    return this.setTimeOfDay('*', '*')
  }

  everyTwoMinutes(): TimedSchedule<TContext> {
    return this.setTimeOfDay('*/2', '*')
  }

  everyFiveMinutes(): TimedSchedule<TContext> {
    return this.setTimeOfDay('*/5', '*')
  }

  everyTenMinutes(): TimedSchedule<TContext> {
    return this.setTimeOfDay('*/10', '*')
  }

  everyThirtyMinutes(): TimedSchedule<TContext> {
    return this.setTimeOfDay('*/30', '*')
  }

  everyHour(): TimedSchedule<TContext> {
    return this.setTimeOfDay('0', '*')
  }

  everyDay(): TimedSchedule<TContext> {
    return this.setDays('*', '*', '*')
  }

  hourly(): TimedSchedule<TContext> {
    return this.setTimeOfDay('0', '*')
  }

  daily(): TimedSchedule<TContext> {
    return this.setDays('*', '*', '*')
  }

  weekly(): TimedSchedule<TContext> {
    return this.setDays('*', '*', '0')
  }

  monthly(): TimedSchedule<TContext> {
    return this.setDays('1', '*', '*')
  }

  yearly(): TimedSchedule<TContext> {
    return this.setDays('1', '1', '*')
  }

  annually(): TimedSchedule<TContext> {
    return this.setDays('1', '1', '*')
  }

  /**
   * Any cron expression: five fields, or six with a leading seconds field.
   *
   * Six fields run on seconds only as `* * * * * *` or `*\/N * * * * *` (N
   * dividing 60), which is every N seconds; a seconds field of `0` is the
   * five-field expression after it. Anything else in the seconds field is
   * refused - the cron parser drops seconds, so `15 * * * * *` would quietly
   * have run at second 0 of every minute. An expression that cannot be parsed,
   * or that never matches, throws here rather than never firing.
   */
  cron(expression: string): TimedSchedule<TContext> {
    const fields = String(expression).trim().split(/\s+/).filter(Boolean)
    if (fields.length === 6) {
      const [seconds, ...rest] = fields as [string, ...string[]]
      if (rest.every(field => field === '*')) {
        const step = seconds === '*' ? 1 : Number(/^\*\/(\d+)$/.exec(seconds)?.[1])
        if (Number.isInteger(step) && step >= 1 && step < 60 && 60 % step === 0) {
          this.intervalMs = step * 1000
          this.cronPattern = step === 1 ? '@every_second' : `@every_${step}_seconds`
          return this as TimedSchedule<TContext>
        }
      }
      if (seconds !== '0')
        throw new Error(`cron(): '${expression}' runs on particular seconds, which the scheduler cannot do. Use '*' or '*/N' (N dividing 60) with every other field '*', or a seconds field of 0`)
      fields.shift()
    }
    if (fields.length !== 5)
      throw new Error(`cron(): '${expression}' is not a cron expression; expected 5 fields, or 6 with leading seconds`)

    const pattern = fields.join(' ')
    let next: Date | null
    try {
      next = parse(pattern, Date.now(), { tz: 'UTC' })
    }
    catch (error) {
      throw new Error(`cron(): '${expression}' is not a valid cron expression: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!next)
      throw new Error(`cron(): '${expression}' never matches a date`)

    this.intervalMs = null
    this.cronPattern = pattern
    return this as TimedSchedule<TContext>
  }

  /** Every day at "HH:MM" - `.daily().at(time)`. */
  dailyAt(time: string): TimedSchedule<TContext> {
    return this.daily().at(time)
  }

  /**
   * Monday to Friday only. Keeps a time of day already set, and is midnight
   * otherwise, so `.weekdays().at('09:00')` and `.at('09:00').weekdays()`
   * agree.
   */
  weekdays(): TimedSchedule<TContext> {
    return this.setDays('*', '*', '1-5')
  }

  onDays(days: number[]): TimedSchedule<TContext> {
    // Each day-of-week field in cron is 0-6 (Sun-Sat). A typo'd
    // `[32]` used to silently produce a pattern that never fires;
    // surface it at definition time instead.
    if (!Array.isArray(days) || days.length === 0) {
      throw new Error(`onDays() requires a non-empty array; got ${JSON.stringify(days)}`)
    }
    for (const d of days) {
      if (!Number.isInteger(d) || d < 0 || d > 6) {
        throw new Error(`onDays(): each day must be an integer 0-6 (Sun-Sat). Got ${d}`)
      }
    }
    return this.setDays('*', '*', days.join(','))
  }

  at(time: string): TimedSchedule<TContext> {
    const parts = time.split(':')
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
      throw new Error(`Invalid time format "${time}". Expected "HH:MM" (e.g., "14:30")`)
    }
    const [hour, minute] = parts.map(Number) as [number | undefined, number | undefined]
    if (hour === undefined || minute === undefined || Number.isNaN(hour) || Number.isNaN(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new Error(`Invalid time "${time}". Hour must be 0-23, minute must be 0-59`)
    }
    // Only the time of day changes. `.weekly().at('09:00')` and
    // `.monthly().at('09:00')` are the documented spellings, and rebuilding
    // the whole pattern as `m h * * *` quietly turned both into daily jobs:
    // a Monday digest sent every morning. The day, month and weekday fields a
    // timing method set are kept; with none set yet, this is a daily time.
    return this.setTimeOfDay(String(minute), String(hour))
  }

  // --- Configuration methods ---

  setTimeZone(timezone: Timezone): this {
    this.timezone = timezone
    this.options.timezone = timezone
    return this
  }

  withErrorHandler(handler: CatchCallbackFn): this {
    this.options.catch = handler
    return this
  }

  withMaxRuns(runs: number): this {
    this.options.maxRuns = runs
    return this
  }

  /**
   * Skip a tick while the previous run of this task is still going, in this
   * process. `callback`, when given, hears about each skipped tick.
   * `withoutOverlapping()` is the cross-process form, through a lock.
   */
  withProtection(callback?: (job: ScheduledJob) => void): this {
    this.options.protect = callback || true
    return this
  }

  /**
   * Let a tick start while the previous run of this task is still going.
   *
   * Off by default: the next tick used to start without waiting for the
   * last, so a task slower than its interval ran on top of itself, and a
   * digest or a scheduled post went out twice (stacksjs/stacks#3364). Only
   * for a task that is safe to run concurrently with itself.
   */
  allowOverlapping(): this {
    this.allowOverlap = true
    return this
  }

  withName(name: string): this {
    this.options.name = name
    return this
  }

  /**
   * A value handed to the task on every run: as the callback's argument for
   * `new Schedule(fn)`, and as the job's `context` for `schedule.job(...)`.
   */
  withContext(context: TContext): this {
    this.options.context = context
    return this
  }

  /**
   * At least this many seconds between two runs. A tick that comes sooner
   * after the last run started is skipped.
   */
  withInterval(seconds: number): this {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0)
      throw new Error(`withInterval() takes a positive number of seconds; got ${String(seconds)}`)
    this.options.interval = seconds
    return this
  }

  /**
   * Only run from `startAt` until `stopAt`. Ticks before the window are
   * skipped, and the task stops for good once the window has passed.
   *
   * Both ends were stored and never read, so a campaign job scheduled
   * `.between(launch, end)` ran from the moment it was registered and kept
   * running after the end date.
   */
  between(startAt: string | Date, stopAt: string | Date): this {
    const start = toWindowDate(startAt, 'startAt')
    const stop = toWindowDate(stopAt, 'stopAt')
    if (stop.getTime() <= start.getTime())
      throw new Error(`between(): stopAt (${stop.toISOString()}) must be after startAt (${start.toISOString()})`)
    this.options.startAt = start
    this.options.stopAt = stop
    return this
  }

  /**
   * Dispatch the scheduled job onto this queue for a worker to run, rather
   * than running it in the scheduler process. Only `schedule.job(...)` has a
   * job to dispatch.
   */
  onQueue(queue: string): this {
    if (this.jobName === null)
      throw new Error('onQueue() applies to schedule.job(...) only: an action, command or callback has no job to dispatch')
    if (typeof queue !== 'string' || queue.trim() === '')
      throw new Error(`onQueue() takes a queue name; got ${JSON.stringify(queue)}`)
    this.dispatchQueue = queue
    return this
  }

  withoutOverlapping(expiresAfterMinutes?: number): this {
    this.shouldPreventOverlap = true
    if (expiresAfterMinutes !== undefined)
      this.overlapExpiresAfterMinutes = expiresAfterMinutes
    return this
  }

  onOneServer(): this {
    this.shouldRunOnOneServer = true
    return this
  }

  runInBackground(): this {
    this.shouldRunInBackground = true
    return this
  }

  /**
   * Redirect this task's stdout/stderr to `path` (overwrite mode).
   * Implemented for `schedule.command(...)` shell tasks
   * (stacksjs/stacks#1877 S-3) — captures the spawned process's
   * stdio to the file. For `schedule.job(...)` / `schedule.action(...)`
   * tasks, the framework's logger already routes to whatever
   * sink is configured globally, so this option is a no-op for
   * those (with a one-time warn).
   *
   * @example
   * ```ts
   * schedule.command('backup.sh').daily().sendOutputTo('/var/log/stacks/backup.log')
   * ```
   */
  sendOutputTo(path: string): this {
    this.outputPath = path
    this.outputAppend = false
    return this
  }

  /**
   * Same as `sendOutputTo` but appends instead of overwriting. Use
   * when you want a rolling log of every scheduled run.
   */
  appendOutputTo(path: string): this {
    this.outputPath = path
    this.outputAppend = true
    return this
  }

  // --- Conditional filters, maintenance mode, hooks, HTTP pings & email output ---

  /**
   * Only run the task when `predicate` evaluates truthy.
   * Multiple `.when()` calls are combinable (all must return true).
   */
  when(predicate: SchedulePredicate): this {
    this.whenPredicates.push(predicate)
    return this
  }

  /**
   * Skip the task when `predicate` evaluates truthy.
   * Multiple `.skip()` calls are combinable (any truthy result skips execution).
   */
  skip(predicate: SchedulePredicate): this {
    this.skipPredicates.push(predicate)
    return this
  }

  /**
   * Restrict execution to specific environments (e.g. `.environments('production', 'staging')`
   * or `.environments(['production', 'staging'])`).
   */
  // eslint-disable-next-line ts/no-empty-object-type
  environments(...envs: Array<'local' | 'development' | 'staging' | 'production' | 'testing' | (string & {}) | ReadonlyArray<'local' | 'development' | 'staging' | 'production' | 'testing' | (string & {})>>): this {
    for (const entry of envs) {
      if (Array.isArray(entry)) {
        for (const e of entry) {
          if (typeof e === 'string' && e.trim()) this.allowedEnvironments.push(e.trim())
        }
      }
      else if (typeof entry === 'string' && entry.trim()) {
        this.allowedEnvironments.push(entry.trim())
      }
    }
    return this
  }

  /**
   * Allow this task to run even while the application is in maintenance mode.
   * By default, scheduled tasks are skipped when `isInMaintenanceMode()` is true.
   */
  evenInMaintenanceMode(): this {
    this.runsInMaintenanceMode = true
    return this
  }

  /**
   * Register a hook to run immediately before the task executes.
   */
  before(callback: () => void | Promise<void>): this {
    this.beforeHooks.push(callback)
    return this
  }

  /**
   * Register a hook to run after the task finishes (whether it succeeded or failed).
   */
  after(callback: ScheduleHook): this {
    this.afterHooks.push(callback)
    return this
  }

  /**
   * Register a hook to run only when the task completes without throwing.
   */
  onSuccess(callback: ScheduleHook): this {
    this.successHooks.push(callback)
    return this
  }

  /**
   * Register a hook to run only when the task throws / fails.
   */
  onFailure(callback: ScheduleFailureHook): this {
    this.failureHooks.push(callback)
    return this
  }

  /**
   * Ping `url` (HTTP GET, non-throwing) immediately before the task executes.
   */
  pingBefore(url: string): this {
    return this.before(() => pingUrl(url))
  }

  /**
   * Ping `url` (HTTP GET, non-throwing) after the task finishes.
   */
  thenPing(url: string): this {
    return this.after(() => pingUrl(url))
  }

  /**
   * Conditionally ping `url` before the task executes when `condition` is truthy.
   */
  pingBeforeIf(condition: SchedulePredicate, url: string): this {
    return this.before(async () => {
      if (await evaluatePredicate(condition)) {
        await pingUrl(url)
      }
    })
  }

  /**
   * Conditionally ping `url` after the task finishes when `condition` is truthy.
   */
  thenPingIf(condition: SchedulePredicate, url: string): this {
    return this.after(async () => {
      if (await evaluatePredicate(condition)) {
        await pingUrl(url)
      }
    })
  }

  /**
   * Ping `url` (HTTP GET, non-throwing) when the task succeeds.
   */
  pingOnSuccess(url: string): this {
    return this.onSuccess(() => pingUrl(url))
  }

  /**
   * Ping `url` (HTTP GET, non-throwing) when the task fails.
   */
  pingOnFailure(url: string): this {
    return this.onFailure(() => pingUrl(url))
  }

  /**
   * Report start, success, and failure heartbeats to StatusHQ for a cron
   * monitor (`/ping/{token}/start`, `/ping/{token}`, `/ping/{token}/fail`).
   * An empty token is a no-op so env-driven tokens stay safe in local dev.
   */
  pingStatusHq(token: string | undefined, options: { baseUrl?: string, reportStart?: boolean } = {}): this {
    const trimmed = token?.trim()
    if (!trimmed)
      return this
    const origin = (options.baseUrl || process.env.STATUSHQ_URL || 'https://statushq.org').replace(/\/+$/, '')
    const base = `${origin}/ping/${encodeURIComponent(trimmed)}`
    if (options.reportStart !== false)
      this.pingBefore(`${base}/start`)
    return this.pingOnSuccess(base).pingOnFailure(`${base}/fail`)
  }

  /**
   * Capture task output and email it to `addresses` upon completion.
   */
  emailOutputTo(addresses: string | string[]): this {
    const list = Array.isArray(addresses) ? addresses : [addresses]
    for (const addr of list) {
      if (typeof addr === 'string' && addr.trim()) this.emailOutputAddresses.push(addr.trim())
    }
    return this
  }

  /**
   * Capture task output and email it to `addresses` only when the task fails.
   */
  emailOutputOnFailure(addresses: string | string[]): this {
    const list = Array.isArray(addresses) ? addresses : [addresses]
    for (const addr of list) {
      if (typeof addr === 'string' && addr.trim()) this.emailOnFailureAddresses.push(addr.trim())
    }
    return this
  }

  /**
   * Inject a custom `fetch` implementation for scheduler HTTP pings (pass `null` to reset).
   */
  static setFetch(fetchFn: typeof fetch | null): void {
    customFetch = fetchFn
  }

  /**
   * Inject a custom mailer for `.emailOutputTo()` / `.emailOutputOnFailure()` (pass `null` to reset).
   */
  static setMailer(mailer: ScheduleMailer | null): void {
    customMailer = mailer
  }

  private needsOutputCapture(): boolean {
    return (
      this.emailOutputAddresses.length > 0
      || this.emailOnFailureAddresses.length > 0
      || this.afterHooks.length > 0
      || this.successHooks.length > 0
      || this.failureHooks.length > 0
    )
  }

  private shouldSkipByFiltersSync(taskName: string): boolean | Promise<boolean> {
    const checkRemainingAsync = async (startPhase: 'maintenance' | 'when' | 'skip', startIndex: number, pending: Promise<boolean>): Promise<boolean> => {
      if (startPhase === 'maintenance') {
        if (await pending) {
          log.debug(`[scheduler] task ${taskName} skipped: application is in maintenance mode`)
          return true
        }
        return await this.checkEnvAndPredicatesAsync(taskName)
      }
      if (startPhase === 'when') {
        if (!(await pending)) {
          log.debug(`[scheduler] task ${taskName} skipped: when() predicate returned false`)
          return true
        }
        for (let i = startIndex + 1; i < this.whenPredicates.length; i++) {
          if (!(await evaluatePredicate(this.whenPredicates[i]!))) {
            log.debug(`[scheduler] task ${taskName} skipped: when() predicate returned false`)
            return true
          }
        }
        for (const predicate of this.skipPredicates) {
          if (await evaluatePredicate(predicate)) {
            log.debug(`[scheduler] task ${taskName} skipped: skip() predicate returned true`)
            return true
          }
        }
        return false
      }
      if (await pending) {
        log.debug(`[scheduler] task ${taskName} skipped: skip() predicate returned true`)
        return true
      }
      for (let i = startIndex + 1; i < this.skipPredicates.length; i++) {
        if (await evaluatePredicate(this.skipPredicates[i]!)) {
          log.debug(`[scheduler] task ${taskName} skipped: skip() predicate returned true`)
          return true
        }
      }
      return false
    }

    if (!this.runsInMaintenanceMode) {
      const maint = isInMaintenanceModeSync()
      if (maint && typeof (maint as Promise<boolean>).then === 'function') {
        return checkRemainingAsync('maintenance', 0, maint as Promise<boolean>)
      }
      if (maint) {
        log.debug(`[scheduler] task ${taskName} skipped: application is in maintenance mode`)
        return true
      }
    }

    if (this.allowedEnvironments.length > 0) {
      const currentEnv = resolveCurrentEnvironment()
      if (!this.allowedEnvironments.includes(currentEnv)) {
        log.debug(`[scheduler] task ${taskName} skipped: environment "${currentEnv}" not in [${this.allowedEnvironments.join(', ')}]`)
        return true
      }
    }

    for (let i = 0; i < this.whenPredicates.length; i++) {
      const p = this.whenPredicates[i]!
      const res = typeof p === 'function' ? p() : p
      if (res && typeof (res as Promise<boolean>).then === 'function') {
        return checkRemainingAsync('when', i, (res as Promise<boolean>).then(Boolean))
      }
      if (!res) {
        log.debug(`[scheduler] task ${taskName} skipped: when() predicate returned false`)
        return true
      }
    }

    for (let i = 0; i < this.skipPredicates.length; i++) {
      const p = this.skipPredicates[i]!
      const res = typeof p === 'function' ? p() : p
      if (res && typeof (res as Promise<boolean>).then === 'function') {
        return checkRemainingAsync('skip', i, (res as Promise<boolean>).then(Boolean))
      }
      if (res) {
        log.debug(`[scheduler] task ${taskName} skipped: skip() predicate returned true`)
        return true
      }
    }

    return false
  }

  private async checkEnvAndPredicatesAsync(taskName: string): Promise<boolean> {
    if (this.allowedEnvironments.length > 0) {
      const currentEnv = resolveCurrentEnvironment()
      if (!this.allowedEnvironments.includes(currentEnv)) {
        log.debug(`[scheduler] task ${taskName} skipped: environment "${currentEnv}" not in [${this.allowedEnvironments.join(', ')}]`)
        return true
      }
    }
    for (const predicate of this.whenPredicates) {
      if (!(await evaluatePredicate(predicate))) {
        log.debug(`[scheduler] task ${taskName} skipped: when() predicate returned false`)
        return true
      }
    }
    for (const predicate of this.skipPredicates) {
      if (await evaluatePredicate(predicate)) {
        log.debug(`[scheduler] task ${taskName} skipped: skip() predicate returned true`)
        return true
      }
    }
    return false
  }

  /**
   * Fire the task once for every cron slot that was missed since
   * `since` (stacksjs/stacks#1877 Cr-4). The default scheduler
   * search-forward semantics discard missed runs silently — a
   * server that was down for 5 minutes loses 5 ticks of a
   * `* * * * *` task. This helper walks the cron expression
   * forward from `since` and invokes the task for each matching
   * slot up to `Date.now()`, in this process and awaited, through the
   * guards a live tick has: nothing for a paused task, only slots inside
   * `between()`, and none while the task holds its overlap lock.
   *
   * Persistence is the caller's responsibility: store the task's
   * lastRunAt timestamp somewhere (DB, file, etc.) on every run,
   * then pass that timestamp as `since` on the next boot.
   *
   * `max` (default 100) caps the catch-up so a long outage doesn't
   * bury the system in stale work. Beyond `max`, the helper logs
   * a warn and skips ahead to the most recent slot.
   *
   * @example
   * ```ts
   * // Inside the task: write lastRunAt after each successful run.
   * await schedule.job('ProcessQueue')
   *   .everyMinute()
   *   .runMissed({ since: lastSavedRunAt, max: 60 })
   * ```
   */
  async runMissed(opts: { since: Date | number, max?: number }): Promise<number> {
    if (!this.cronPattern || this.intervalMs !== null) {
      log.warn('[scheduler] runMissed() requires a cron-based schedule; interval-based tasks (everySecond) have no concept of missed slots')
      return 0
    }
    const max = opts.max ?? 100
    const since = opts.since instanceof Date ? opts.since.getTime() : opts.since
    const now = Date.now()
    if (since >= now) return 0

    // A missed slot is a run like a live tick's, through the same guards. It
    // used to call the task directly: a paused task caught up on every boot,
    // a between() window was ignored, and a slot ran while the task held its
    // withoutOverlapping() or onOneServer() lock.
    const taskName = this.options.name || 'unnamed-task'
    if (!Schedule.isEnabled(taskName)) {
      log.info(`[scheduler] runMissed: ${taskName} is paused, so its missed slots are not run`)
      return 0
    }
    const { startAt, stopAt } = this.options
    const inWindow = (slot: Date): boolean => (!startAt || slot >= startAt) && (!stopAt || slot <= stopAt)

    // The newest `max` slots since `since`. The loop used to stop after max+1
    // and drop one, so it kept the OLDEST slots - after ten minutes down with
    // `max: 3` it fired 09:51-09:53 and called it "4 missed" - while the docs
    // promise it "skips ahead to the most recent". Walking every slot from
    // `since` instead costs ~50µs a slot, seconds for a long outage, so the
    // window grows back from `now` until it holds more than `max` or reaches
    // `since`. The right boundary is inclusive: a slot whose minute is "now"
    // counts as missed, the common case after a boot that lands just past a
    // slot. In the task's own zone, as its live schedule is.
    const zone = this.zone()
    const tz = zone !== 'UTC' ? { tz: zone } : {}
    const slotsAfter = (from: number): Date[] => {
      const found: Date[] = []
      let cursor = from
      while (true) {
        const next = parse(this.cronPattern, cursor, tz)
        if (!next || next.getTime() > now) return found
        if (inWindow(next)) found.push(next)
        cursor = next.getTime()
      }
    }

    let span = 60_000 * (max + 1)
    let from = Math.max(since, now - span)
    let slots = slotsAfter(from)
    while (slots.length <= max && from > since) {
      span *= 2
      from = Math.max(since, now - span)
      slots = slotsAfter(from)
    }

    if (slots.length > max) {
      const missed = from === since ? `${slots.length}` : `more than ${max}`
      log.warn(`[scheduler] runMissed: ${missed} missed slots since ${new Date(since).toISOString()}, running the ${max} most recent - older runs dropped`)
      slots = slots.slice(-max)
    }

    // In this process, awaited, with the overlap and one-server locks.
    const context = this.options.context
    const run = this.wrapTask(context === undefined ? this.task : () => this.task(context), true)
    let fired = 0
    for (const slot of slots) {
      const startedAt = Date.now()
      try {
        // Two servers booting together replay the same slots: each one runs
        // where its claim went in (stacksjs/stacks#3152).
        if (!(await this.claimSlot(taskName, slot.getTime()))) {
          log.info(`[scheduler] runMissed slot ${slot.toISOString()} skipped: another server claimed it`)
          continue
        }
        const result = await runInScheduledTaskScopes(
          { taskName, expression: this.cronPattern || undefined },
          async () => {
            const raw = run()
            return (raw && typeof (raw as Promise<unknown>).then === 'function')
              ? await (raw as Promise<unknown>)
              : raw
          },
        )
        if (result === SKIPPED_BY_LOCK) {
          log.info(`[scheduler] runMissed slot ${slot.toISOString()} skipped: ${taskName} is already running`)
          continue
        }
        fired++
        await emitScheduleHeartbeat()
        await recordScheduledTaskObservability({
          name: taskName,
          expression: this.cronPattern || undefined,
          command: this.commandText || undefined,
          status: 'ok',
          durationMs: Date.now() - startedAt,
          output: typeof result === 'string' ? result : undefined,
          startedAt,
        })
      }
      catch (err) {
        reportFailedTask(err, taskName, this.cronPattern || undefined, slot)
        await emitScheduleHeartbeat()
        await recordScheduledTaskObservability({
          name: taskName,
          expression: this.cronPattern || undefined,
          command: this.commandText || undefined,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err : String(err),
          startedAt,
        })
        if (this.options.catch) this.options.catch(err as Error)
      }
    }
    return fired
  }

  /**
   * Snapshot every currently-registered scheduled job
   * (stacksjs/stacks#1877 S-1). Returned objects share the
   * `ScheduledJob` shape with `pattern` / `timezone` / `name` /
   * `nextRun` populated. Used by `buddy schedule:list` to give
   * operators a view of what's scheduled and when it next runs,
   * without having to read source.
   */
  static listJobs(): Array<{
    name: string
    pattern?: string
    timezone?: Timezone
    nextRun: Date | null
    enabled: boolean
    lastRun?: ScheduledRun
    environments?: string[]
    evenInMaintenanceMode?: boolean
  }> {
    const out: Array<{
      name: string
      pattern?: string
      timezone?: Timezone
      nextRun: Date | null
      enabled: boolean
      lastRun?: ScheduledRun
      environments?: string[]
      evenInMaintenanceMode?: boolean
    }> = []
    const history = Schedule.lastRuns()
    for (const [name, job] of Schedule.jobs) {
      out.push({
        name,
        pattern: job.pattern,
        timezone: job.timezone,
        nextRun: job.nextRun ? job.nextRun() : null,
        enabled: Schedule.isEnabled(name),
        lastRun: history[name],
        ...(job.environments && job.environments.length > 0 ? { environments: job.environments } : {}),
        ...(job.evenInMaintenanceMode ? { evenInMaintenanceMode: true } : {}),
      })
    }
    return out
  }

  /**
   * Each task's last run, as every scheduler process on this machine recorded
   * it: when it started and finished, how it ended, its error, and when it
   * last succeeded. A missing or unreadable file is no history.
   */
  static lastRuns(): Record<string, ScheduledRun> {
    try {
      const value = JSON.parse(readFileSync(Schedule.historyFile, 'utf8')) as { runs?: Record<string, ScheduledRun> }
      return value.runs && typeof value.runs === 'object' ? value.runs : {}
    }
    catch {
      return {}
    }
  }

  /**
   * Record a run's start or end asynchronously so hot ticks never block the event
   * loop with sync FS I/O. Serialized per process and written via temp file + rename
   * so readers never see a half-written file.
   * Best effort: a history that cannot be written never fails the task.
   */
  private static recordRun(name: string, run: Omit<ScheduledRun, 'lastSuccessAt'>): Promise<void> {
    const file = Schedule.historyFile
    const write = Schedule.historyWriteQueue.then(async () => {
      try {
        let runs: Record<string, ScheduledRun> = {}
        try {
          const raw = await readFile(file, 'utf8')
          const value = JSON.parse(raw) as { runs?: Record<string, ScheduledRun> }
          if (value.runs && typeof value.runs === 'object')
            runs = value.runs
        }
        catch {
          // Missing or unreadable file starts fresh
        }
        const lastSuccessAt = run.status === 'success' ? run.finishedAt : runs[name]?.lastSuccessAt
        runs[name] = { ...run, ...(lastSuccessAt ? { lastSuccessAt } : {}) }
        await mkdir(dirname(file), { recursive: true })
        const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
        await writeFile(temporary, `${JSON.stringify({ runs }, null, 2)}\n`, { mode: 0o600 })
        await rename(temporary, file)
      }
      catch (error) {
        log.debug(`[scheduler] could not record the run of ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    Schedule.historyWriteQueue = write.catch(() => {})
    return write
  }

  /**
   * Run one registered task through its normal overlap and error guards.
   *
   * `inProcess` runs a `runInBackground()` task here rather than spawning it
   * again - it is how the background process itself runs the task.
   */
  static async runNow(name: string, options: { inProcess?: boolean } = {}): Promise<void> {
    const job = Schedule.jobs.get(name)
    if (!job)
      throw new Error(`Scheduled task "${name}" was not found.`)
    if (!Schedule.isEnabled(name))
      throw new Error(`Scheduled task "${name}" is paused.`)
    const here = options.inProcess ? Schedule.inProcessRuns.get(name) : undefined
    await (here ? here() : job.run())
  }

  /** Persist an operator pause independently from the scheduler process. */
  static setEnabled(name: string, enabled: boolean): void {
    const disabled = Schedule.disabledJobs(true)
    if (enabled)
      disabled.delete(name)
    else
      disabled.add(name)

    mkdirSync(dirname(Schedule.stateFile), { recursive: true })
    const temporary = `${Schedule.stateFile}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ disabled: [...disabled].sort() }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, Schedule.stateFile)
    Schedule.disabledCache = { file: Schedule.stateFile, checkedAt: Date.now(), disabled: new Set(disabled) }
  }

  static isEnabled(name: string): boolean {
    return !Schedule.disabledJobs().has(name)
  }

  private static refreshDisabledCacheAsync(file: string): void {
    if (Schedule.disabledRefreshInFlight)
      return
    Schedule.disabledRefreshInFlight = true
    void readFile(file, 'utf8')
      .then((raw) => {
        if (Schedule.stateFile !== file)
          return
        const value = JSON.parse(raw) as { disabled?: unknown }
        const disabled = new Set(Array.isArray(value.disabled) ? value.disabled.filter((entry): entry is string => typeof entry === 'string') : [])
        Schedule.disabledCache = { file, checkedAt: Date.now(), disabled }
      })
      .catch(() => {
        if (Schedule.stateFile === file)
          Schedule.disabledCache = { file, checkedAt: Date.now(), disabled: new Set() }
      })
      .finally(() => {
        Schedule.disabledRefreshInFlight = false
      })
  }

  /**
   * Whether a job of this name already has a scheduled task.
   *
   * The scheduler has two sources: a `rate` on the job file, and an explicit
   * entry in `app/Scheduler.ts`. A job that appears in both was registered
   * twice and ran twice - see `runScheduler`, which uses this to let the
   * explicit entry win, since only it can carry a timezone and an overlap
   * policy.
   */
  static isScheduled(name: string): boolean {
    return Schedule.jobs.has(name)
  }

  private static disabledJobs(forceRead = false): Set<string> {
    const file = Schedule.stateFile
    const now = Date.now()
    const cached = Schedule.disabledCache
    if (!forceRead && cached && cached.file === file) {
      if (now - cached.checkedAt >= 1000)
        Schedule.refreshDisabledCacheAsync(file)
      return new Set(cached.disabled)
    }
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as { disabled?: unknown }
      const disabled = new Set(Array.isArray(value.disabled) ? value.disabled.filter((name): name is string => typeof name === 'string') : [])
      Schedule.disabledCache = { file, checkedAt: now, disabled: new Set(disabled) }
      return disabled
    }
    catch {
      const empty = new Set<string>()
      Schedule.disabledCache = { file, checkedAt: now, disabled: new Set() }
      return empty
    }
  }

  /**
   * Snapshot currently-held overlap / one-server locks (the JS-side
   * activeLocks map). Used by `buddy schedule:status` to surface
   * which tasks are mid-flight when a tick fires
   * (stacksjs/stacks#1877 S-1). Does NOT cross instance boundaries —
   * for cluster-wide lock state, query the database directly.
   */
  static listLocks(): string[] {
    return Array.from(Schedule.activeLocks.keys())
  }

  // --- Lock management ---
  //
  // Pre-fix (#1877 Cr-3): file-only lock in `storage/framework/locks/<name>.lock`.
  // Worked for a single process but completely failed to serialize across
  // instances — `onOneServer()` and `withoutOverlapping()` both silently
  // no-op'd in multi-instance deployments because each box had its own
  // lock directory.
  //
  // Post-fix: pair the file lock with a DB-backed advisory lock when a
  // SQL connection is available. PG advisory locks are session-scoped
  // (auto-release on disconnect), MySQL named locks the same. SQLite
  // falls back to file-only since SQLite is single-writer anyway.

  private async acquireLock(name: string): Promise<boolean> {
    // Already locked (or acquisition in flight) by this process? — reserve synchronously
    // before the first await so a concurrent caller cannot enter and unlock a re-entrant
    // Postgres advisory lock held by the first caller.
    if (Schedule.activeLocks.has(name)) return false
    Schedule.activeLocks.set(name, null)

    try {
      const expiryMs = this.overlapExpiresAfterMinutes * 60 * 1000

      // `onOneServer()` REQUIRES the DB; `withoutOverlapping()` works
      // with either path.
      const { dialect, adminDb } = this.shouldRunOnOneServer
        ? await this.oneServerDb(true)
        : { dialect: null, adminDb: null }

      const handle = await acquireSchedulerLock(name, expiryMs, dialect, adminDb, Schedule.lockDir)
      if (!handle) {
        Schedule.activeLocks.delete(name)
        return false
      }

      Schedule.activeLocks.set(name, handle)
      return true
    }
    catch (error) {
      Schedule.activeLocks.delete(name)
      throw error
    }
  }

  /**
   * The SQL dialect + connection `onOneServer()` coordinates through, resolved
   * lazily so the scheduler doesn't import @stacksjs/database at module-load
   * time (tests and CLI scripts that don't touch the DB shouldn't pay for it).
   * Both are null when no connection is available; `warn` logs that once per
   * run, from the lock, rather than again from the slot claim.
   */
  private async oneServerDb(warn: boolean): Promise<{ dialect: Dialect | null, adminDb: { unsafe: (sql: string) => Promise<unknown> } | null }> {
    try {
      const { db, dialectCapabilities, resolvedDatabaseDriver } = await import('@stacksjs/database/runtime')
      // The Stacks db proxy exposes a Bun.SQL-compatible `unsafe`
      // method — same shape `migration-lock.ts` uses.
      const adminDb = db as unknown as { unsafe: (sql: string) => Promise<unknown> }
      const driver = resolvedDatabaseDriver()
      const wire = dialectCapabilities(driver).wire
      const dialect: Dialect | null = wire === 'postgres' || wire === 'mysql' || wire === 'sqlite' ? wire : null
      return { dialect, adminDb }
    }
    catch (err) {
      // No DB connection available — onOneServer() degrades to
      // file-lock-only with a warning. Better than silently
      // running on every instance.
      if (warn)
        log.warn(`[scheduler] onOneServer() couldn't reach DB; falling back to file-only lock (which only serializes within this process): ${err instanceof Error ? err.message : String(err)}`)
      return { dialect: null, adminDb: null }
    }
  }

  /**
   * Whether this server runs `slot` (epoch ms) of an `onOneServer()` task.
   * The advisory lock is released when a run ends, so on its own it lets a
   * server whose tick lands after the first one finished run the same slot
   * again (stacksjs/stacks#3152). A task without `onOneServer()` always runs.
   */
  private async claimSlot(name: string, slot: number): Promise<boolean> {
    if (!this.shouldRunOnOneServer) return true
    const { dialect, adminDb } = await this.oneServerDb(false)
    return claimSchedulerSlot(name, slot, dialect, adminDb)
  }

  private async releaseLock(name: string): Promise<void> {
    const handle = Schedule.activeLocks.get(name)
    Schedule.activeLocks.delete(name)
    if (!handle) return
    await handle.release()
  }

  // --- Task wrapping ---

  private wrapTask(originalTask: () => unknown, inProcess = false): () => unknown {
    const taskName = this.options.name || 'unnamed-task'
    let wrappedTask: () => unknown = originalTask

    if (this.shouldPreventOverlap || this.shouldRunOnOneServer) {
      const self = this
      const innerTask = wrappedTask
      // Lock acquisition is async (a DB advisory lock can require a round-trip)
      // while cron ticks are sync, so the guarded body has to be a Promise.
      //
      // It is RETURNED rather than discarded, which is the whole of
      // stacksjs/stacks#2403. This used to be `void (async () => {…})()`, so
      // every caller expecting to await the task got `undefined`: the runner's
      // `if (result?.then) await result` never fired, `withErrorHandler` never
      // saw a guarded task fail, and `Schedule.runNow()` resolved in ~0ms while
      // the task was still running and about to throw. Three behaviours, one
      // missing `return`, and only for tasks that chain `.withoutOverlapping()`
      // or `.onOneServer()` - which is the combination the framework's own docs
      // put in their worked example.
      wrappedTask = () => (async () => {
        // Deliberately NOT in a try: a lock layer that cannot answer is a
        // failure to run, and the runner is what decides what that means.
        // Previously it sat in a detached promise, so an unwritable lock
        // directory (`ENOTDIR`, a full disk, a read-only mount) surfaced as an
        // unhandled rejection, which terminates the process under Bun's
        // default policy.
        const acquired = await self.acquireLock(taskName)
        if (!acquired) {
          log.info(`Skipping overlapping task: ${taskName}`)
          return SKIPPED_BY_LOCK
        }
        try {
          const result: unknown = innerTask()
          if (result && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
            return await (result as Promise<unknown>)
          }
          return result
        }
        finally {
          // Swallowed on purpose, and only here. A throw from `finally`
          // REPLACES the task's own error, so an unguarded release would hide
          // the failure the operator actually needs to see behind a lock-file
          // complaint - and it is already too late to do anything about the
          // release.
          try {
            await self.releaseLock(taskName)
          }
          catch (error) {
            log.error(`[scheduler] releasing the lock for ${taskName} failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      })()
    }

    if (this.shouldRunInBackground && !inProcess) {
      // A background run is this task, by name, in a process of its own:
      // `buddy schedule:run-one <name> --in-process` registers the app's
      // schedule the way `schedule:run` does and runs the one task there,
      // overlap lock and all.
      //
      // It used to evaluate the task's SOURCE in `bun -e`, which only works for
      // a function that refers to nothing outside itself. Every task the
      // framework builds does: `schedule.job(name)` closes over `name` and
      // `runJob`, `schedule.action` over `runNamedAction`, `schedule.command`
      // over `cmd`. So every one of them died in the child on a ReferenceError,
      // and only the exit code reached the log.
      //
      // The lock is the child's to take. Taking it here as well would hold it
      // for the instant the spawn takes, then let a second child start while
      // the first was still working.
      const buddy = join(process.cwd(), 'buddy')
      // A command task writes its output to the file itself; anything else
      // has its process's output captured there.
      const outputPath = this.handlesOwnOutput ? null : this.outputPath
      const outputAppend = this.outputAppend
      wrappedTask = () => {
        let output: number | 'inherit' = 'inherit'
        if (outputPath) {
          try {
            mkdirSync(dirname(outputPath), { recursive: true })
            output = openSync(outputPath, outputAppend ? 'a' : 'w')
          }
          catch (err) {
            log.warn(`[scheduler] couldn't open ${outputPath} for background task ${taskName}: ${err instanceof Error ? err.message : String(err)}; its output goes to this process instead`)
          }
        }
        const closeOutput = () => {
          if (typeof output !== 'number') return
          try {
            closeSync(output)
          }
          catch {
            // Already closed: nothing to recover.
          }
          output = 'inherit'
        }

        const child = spawn(buddy, ['schedule:run-one', taskName, '--in-process'], {
          cwd: process.cwd(),
          detached: true,
          stdio: ['ignore', output, output],
        })
        // The child holds its own copy of the descriptor.
        closeOutput()
        child.on('error', (error) => {
          log.error(`[scheduler] background task ${taskName} failed to start (${buddy}): ${error.message}`)
        })
        // Crash visibility (stacksjs/stacks#1877 S-2): `.unref()` hands the
        // child to the OS, so its exit is the only signal there is.
        child.on('exit', (code, signal) => {
          if (code !== 0 && code !== null)
            log.error(`[scheduler] background task ${taskName} (pid: ${child.pid}) exited with code ${code}`)
          else if (signal)
            log.warn(`[scheduler] background task ${taskName} (pid: ${child.pid}) terminated by signal ${signal}`)
        })
        child.unref()
        log.info(`Task ${taskName} spawned in background (pid: ${child.pid})`)
      }
    }

    return wrappedTask
  }

  // --- Scheduling engine (powered by @stacksjs/cron parse) ---

  private getNextRunTime(afterMs?: number): Date | null {
    if (!this.cronPattern || this.intervalMs !== null) return null

    // Not before the `between()` window opens, and nothing once it has closed.
    const { startAt, stopAt } = this.options
    // The base is always explicit: Bun's native parser reads its own clock when
    // given none, which is not the `Date.now()` the delay is measured against.
    const now = afterMs !== undefined ? Math.max(Date.now(), afterMs) : Date.now()
    const base = startAt && startAt.getTime() > now ? startAt.getTime() - 1 : now
    const next = this.nextCronTime(base)
    if (next && stopAt && next.getTime() > stopAt.getTime()) return null
    return next
  }

  /**
   * The zone this task runs in: its own from setTimeZone(), else the app's
   * `config.app.timezone`, else UTC. Every task used to start in
   * America/Los_Angeles whatever the app said, so a 09:00 task in a Berlin app
   * ran at 17:00 (stacksjs/stacks#3080). Read when a run time is computed rather
   * than when the task is declared: app/Scheduler.ts declares its tasks at
   * import, which can come before the app's config overrides have loaded.
   */
  private zone(): Timezone {
    if (this.timezone)
      return this.timezone
    const app = (config as { app?: { timezone?: string } }).app
    return (app?.timezone || 'UTC') as Timezone
  }

  private nextCronTime(base: number): Date | null {
    const zone = this.zone()
    if (zone === 'UTC') {
      return parse(this.cronPattern, base)
    }

    // Timezone-aware scheduling via parseCron's `tz` option
    // (stacksjs/stacks#1877 Cr-1 — closes the DST drift gap).
    //
    // Pre-fix: this method computed `localNow = new Date(now.toLocaleString(tz))`,
    // parsed the cron against that local time in UTC mode, then added
    // the resulting delta back to `now.getTime()`. That worked when the
    // TZ offset was stable but went off by ±1h across DST transitions —
    // the offset on the "local now" side and the "local match" side
    // differed by an hour during spring-forward / fall-back windows,
    // so the wall-clock delta no longer mapped cleanly to UTC.
    //
    // Post-fix: parseCron's tz-aware part-extractor uses
    // `Intl.DateTimeFormat.formatToParts` which auto-handles DST.
    // The search loop walks UTC milliseconds; field comparisons run
    // against the local-in-tz view of each candidate instant. Spring-
    // forward: the cron's target local time is skipped that day
    // (the task doesn't fire because the wall-clock instant doesn't
    // exist). Fall-back: the target local time happens twice, and
    // the scheduler fires twice on the transition day — apps that
    // care need idempotency keys or exclusive locks on the task body.
    return parse(this.cronPattern, base, { tz: zone })
  }

  private start(): ScheduledJob {
    if (!this.cronPattern && this.intervalMs === null) {
      return { stop: () => {}, run: async () => {}, nextRun: () => null }
    }

    // Dedupe: the same job scheduled on the same cadence twice — e.g. a Job's
    // `rate` auto-scheduled by the runner AND an explicit `schedule.job(...)` in
    // the app's Scheduler.ts — must create ONE timer, not two (else it fires
    // twice). Key on the normalized name + pattern, so a job intentionally
    // scheduled on two DIFFERENT cadences still gets both timers.
    const dedupeKey = this.options.name
      ? `${this.options.name.toLowerCase().replace(/[^a-z0-9]+/g, '')}::${this.cronPattern || `every:${this.intervalMs}`}`
      : null
    if (dedupeKey) {
      const existing = Schedule.scheduledKeys.get(dedupeKey)
      if (existing) {
        log.debug(`[scheduler] duplicate schedule for "${this.options.name}" (${this.cronPattern || `every ${this.intervalMs}ms`}) skipped`)
        return existing
      }
    }

    // A background task is run by name in a child process, which has nothing
    // else to find it by.
    if (this.shouldRunInBackground && !this.options.name)
      throw new Error('runInBackground() needs a named task: add .withName(...) so the background process can find it')

    const context = this.options.context
    const base = context === undefined ? this.task : () => this.task(context)
    const task = this.wrapTask(base)
    // What the background process runs: the same task, in that process.
    const taskHere = this.shouldRunInBackground ? this.wrapTask(base, true) : task
    let stopped = false
    let activeRuns = 0
    let lastStartedAt: number | null = null
    let timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null = null
    let runCount = 0

    const stop = () => {
      stopped = true
      if (timer !== null) {
        if (this.intervalMs !== null)
          clearInterval(timer)
        else
          clearTimeout(timer)
        timer = null
      }
    }

    const nextRun = (): Date | null => {
      return this.getNextRunTime()
    }

    const taskName = this.options.name || 'unnamed-task'
    const taskExpression = this.intervalMs !== null ? `every ${this.intervalMs / 1000}s` : (this.cronPattern || undefined)
    // `slot` is the time a tick woke for. runNow() and the background
    // process's run have none: they always run, as `buddy schedule:run-one`
    // promises, and a background run's slot was claimed before it spawned.
    const runTask = async (body: () => unknown, slot?: number): Promise<void> => {
      if (slot !== undefined && await Schedule.checkInterrupt()) {
        return
      }
      if (!Schedule.isEnabled(taskName)) {
        log.debug(`[scheduler] task ${taskName} is paused`)
        return
      }
      const { startAt, stopAt, interval, protect } = this.options
      const now = Date.now()
      if (stopAt && now > stopAt.getTime()) {
        log.debug(`[scheduler] task ${taskName} is past its between() window; stopping`)
        stop()
        return
      }
      if (startAt && now < startAt.getTime()) {
        log.debug(`[scheduler] task ${taskName} has not reached its between() window`)
        return
      }
      if (this.options.maxRuns && runCount >= this.options.maxRuns) {
        stop()
        return
      }
      const overlaps = (): boolean => {
        if (activeRuns === 0) return false
        if (protect) {
          log.debug(`[scheduler] task ${taskName} is still running; skipping this tick (withProtection)`)
          if (typeof protect === 'function') protect(job)
          return true
        }
        // Manual runs have no slot and are allowed by default.
        if (slot === undefined || this.allowOverlap) return false
        log.info(`[scheduler] task ${taskName} is still running; skipping this tick (allowOverlapping() to run concurrently)`)
        return true
      }
      if (overlaps()) return
      if (interval && lastStartedAt !== null && now - lastStartedAt < interval * 1000) {
        log.debug(`[scheduler] task ${taskName} ran less than ${interval}s ago; skipping this tick (withInterval)`)
        return
      }
      const skipCheck = this.shouldSkipByFiltersSync(taskName)
      if (typeof skipCheck === 'boolean' ? skipCheck : await skipCheck) {
        Schedule.lastRunOutcome.set(taskName, { skipped: true })
        return
      }
      // A different tick may have started while the filters were pending.
      if (this.generation !== Schedule.generation || (typeof skipCheck !== 'boolean' && (overlaps() || !Schedule.isEnabled(taskName)))) return
      // Re-check maxRuns and interval synchronously after any async filter await,
      // then reserve runCount / lastStartedAt / activeRuns BEFORE awaiting claimSlot
      // or body() so concurrent ticks (e.g. allowOverlapping()) cannot race past them.
      const reserveNow = Date.now()
      if (this.options.maxRuns && runCount >= this.options.maxRuns) {
        stop()
        return
      }
      if (interval && lastStartedAt !== null && reserveNow - lastStartedAt < interval * 1000) {
        log.debug(`[scheduler] task ${taskName} ran less than ${interval}s ago; skipping this tick (withInterval)`)
        return
      }
      const previousLastStartedAt = lastStartedAt
      runCount++
      lastStartedAt = reserveNow
      activeRuns++
      const rollbackReservation = (): void => {
        runCount = Math.max(0, runCount - 1)
        if (lastStartedAt === reserveNow)
          lastStartedAt = previousLastStartedAt
      }
      if (slot !== undefined) {
        let claimed: boolean
        try {
          claimed = await this.claimSlot(taskName, slot)
        }
        catch (error) {
          rollbackReservation()
          activeRuns--
          reportFailure(error)
          throw error
        }
        if (!claimed || this.generation !== Schedule.generation) {
          rollbackReservation()
          activeRuns--
          if (!claimed) log.info(`[scheduler] task ${taskName} slot ${new Date(slot).toISOString()} skipped: another server claimed it (onOneServer)`)
          return
        }
      }
      let settle: () => void = () => {}
      const tracked = new Promise<void>((resolve) => { settle = resolve })
      Schedule.inFlight.set(tracked, taskName)
      void Schedule.recordRun(taskName, { startedAt: new Date(now).toISOString(), status: 'running' })
      let failure: unknown
      let capturedOutput: string | undefined
      let skippedByLock = false
      try {
        await runInScheduledTaskScopes(
          { taskName, expression: taskExpression },
          async () => {
            if (this.beforeHooks.length > 0) {
              for (const hook of this.beforeHooks) {
                await hook()
              }
            }

            const rawResult = body()
            const resolvedResult = (rawResult && typeof (rawResult as Promise<unknown>).then === 'function')
              ? await (rawResult as Promise<unknown>)
              : rawResult

            if (resolvedResult === SKIPPED_BY_LOCK) {
              skippedByLock = true
              rollbackReservation()
              Schedule.lastRunOutcome.set(taskName, { skipped: true })
            }
            else {
              if (typeof resolvedResult === 'string') {
                capturedOutput = resolvedResult
              }
              Schedule.lastRunOutcome.set(taskName, { skipped: false, output: capturedOutput })

              for (const hook of this.successHooks) {
                await hook(capturedOutput)
              }
              for (const hook of this.afterHooks) {
                await hook(capturedOutput)
              }
              if (this.emailOutputAddresses.length > 0) {
                await deliverScheduledOutputEmail({
                  to: [...this.emailOutputAddresses],
                  subject: `Scheduled Task Output: ${taskName}`,
                  text: capturedOutput ?? '',
                  taskName,
                  failed: false,
                })
              }
            }
          },
        )
      }
      catch (error) {
        failure = error
        const errObj = error instanceof Error ? error : new Error(String(error))
        const errorOutput = typeof (error as { output?: unknown })?.output === 'string'
          ? (error as { output: string }).output
          : capturedOutput
        Schedule.lastRunOutcome.set(taskName, { skipped: false, output: errorOutput })

        for (const hook of this.failureHooks) {
          try {
            await hook(errObj, errorOutput)
          }
          catch (hookErr) {
            log.error(`[scheduler] onFailure hook for ${taskName} threw: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`)
          }
        }
        for (const hook of this.afterHooks) {
          try {
            await hook(errorOutput)
          }
          catch (hookErr) {
            log.error(`[scheduler] after hook for ${taskName} threw: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`)
          }
        }

        const failureRecipients = [...new Set([...this.emailOutputAddresses, ...this.emailOnFailureAddresses])]
        if (failureRecipients.length > 0) {
          const textBody = errorOutput
            ? `${errorOutput}\n\nError: ${errObj.message}`
            : `Task "${taskName}" failed: ${errObj.stack || errObj.message}`
          await deliverScheduledOutputEmail({
            to: failureRecipients,
            subject: `Scheduled Task Failed: ${taskName}`,
            text: textBody,
            taskName,
            failed: true,
          })
        }

        reportFailure(error)
        throw error
      }
      finally {
        activeRuns--
        const finished = Date.now()
        if (!skippedByLock) {
          const durationMs = finished - now
          await Schedule.recordRun(taskName, {
            startedAt: new Date(now).toISOString(),
            finishedAt: new Date(finished).toISOString(),
            durationMs,
            status: failure === undefined ? 'success' : 'failed',
            error: failure === undefined ? undefined : String(failure instanceof Error ? failure.message : failure).slice(0, 500),
          })
          await emitScheduleHeartbeat(finished)
          await recordScheduledTaskObservability({
            name: taskName,
            expression: taskExpression,
            command: this.commandText || undefined,
            status: failure === undefined ? 'ok' : 'failed',
            durationMs,
            output: capturedOutput,
            error: failure === undefined ? undefined : (failure instanceof Error ? failure : String(failure)),
            startedAt: now,
          })
        }
        Schedule.inFlight.delete(tracked)
        settle()
      }
    }
    const reportFailure = (error: unknown): void => {
      reportFailedTask(error, taskName, taskExpression)
      if (this.options.catch)
        this.options.catch(error as Error)
    }
    const executeTask = (slot: number): Promise<void> => runTask(task, slot)

    const job: ScheduledJob = {
      stop,
      run: () => runTask(task),
      nextRun,
      pattern: this.intervalMs !== null ? `every ${this.intervalMs / 1000}s` : this.cronPattern,
      timezone: this.zone(),
      name: this.options.name,
      enabled: Schedule.isEnabled(taskName),
      ...(this.allowedEnvironments.length > 0 ? { environments: [...this.allowedEnvironments] } : {}),
      ...(this.runsInMaintenanceMode ? { evenInMaintenanceMode: true } : {}),
    }

    if (this.intervalMs !== null) {
      // Sub-minute scheduling (everySecond): use setInterval.
      // .unref() so the timer doesn't pin the event loop open after
      // every other work item finishes — without this, a CLI script
      // that registers a `.everySecond()` schedule blocks the process
      // from exiting cleanly.
      // Its slot is the wall-clock interval the tick fell in. Interval timers
      // are not aligned across servers, so two whose ticks straddle a boundary
      // claim different slots and both run.
      const intervalMs = this.intervalMs
      timer = setInterval(() => {
        if (stopped) return
        void emitScheduleHeartbeat()
        void executeTask(Math.floor(Date.now() / intervalMs) * intervalMs).catch(() => {})
      }, intervalMs)
      ;(timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.()
    }
    else if (this.cronPattern) {
      // Minute+ scheduling: parse() + setTimeout loop
      // setTimeout max is 2^31-1 ms (~24.8 days). For longer delays, chain shorter timeouts.
      const MAX_TIMEOUT = 2147483647
      const scheduleNext = (afterMs?: number) => {
        if (stopped) return
        if (this.options.maxRuns && runCount >= this.options.maxRuns) return

        const nextTime = this.getNextRunTime(afterMs)
        if (!nextTime) {
          stop()
          return
        }

        const delay = Math.max(nextTime.getTime() - Date.now(), 0)
        if (delay > MAX_TIMEOUT) {
          // Delay exceeds setTimeout max — wait the max then re-check
          timer = setTimeout(() => {
            if (stopped) return
            scheduleNext(afterMs)
          }, MAX_TIMEOUT)
          ;(timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()
        }
        else {
          timer = setTimeout(() => {
            if (stopped) return
            void emitScheduleHeartbeat()
            void executeTask(nextTime.getTime()).catch(() => {})
            // Advance strictly past the fired slot so a 1-2ms early timer
            // wakeup cannot schedule the exact same cron slot a second time.
            scheduleNext(nextTime.getTime() + 1000)
          }, delay)
          ;(timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()
        }
      }
      scheduleNext()
    }

    Schedule.allJobs.add(job)
    if (this.options.name) {
      Schedule.jobs.set(this.options.name, job)
      Schedule.inProcessRuns.set(this.options.name, () => runTask(taskHere))
    }
    if (dedupeKey) {
      Schedule.scheduledKeys.set(dedupeKey, job)
    }

    log.info(`Scheduled task with pattern: ${this.cronPattern} in timezone: ${this.zone()}`)
    return job
  }

  // --- Static factory methods ---

  static job<const N extends SchedulableJobName>(name: N): UntimedSchedule<SchedulableJobPayload<N>> {
    // Read at run time, so an `.onQueue()` chained after this is seen.
    let instance: Schedule<SchedulableJobPayload<N>> | null = null
    instance = new Schedule<SchedulableJobPayload<N>>(async (context?: SchedulableJobPayload<N>) => {
      const queue = instance?.dispatchQueue ?? null
      try {
        if (queue !== null) {
          log.info(`Dispatching job: ${name} to queue ${queue}`)
          const pending = queuedJob(name as never).onQueue(queue)
          await (context === undefined ? pending : pending.withContext(context)).dispatch()
          return
        }
        log.info(`Running job: ${name}`)
        await runJob(name, context === undefined ? {} : { context })
      }
      catch (error) {
        log.error(`Job ${name} failed:`, error)
        throw error
      }
    })
    instance.jobName = name
    return instance.withName(name) as UntimedSchedule<SchedulableJobPayload<N>>
  }

  static action(name: SchedulableActionName): UntimedSchedule {
    return new Schedule(async () => {
      log.info(`Running action: ${name}`)
      try {
        await runNamedAction(name)
      }
      catch (error) {
        log.error(`Action ${name} failed:`, error)
        throw error
      }
    }).withName(name) as UntimedSchedule
  }

  static command(cmd: string): UntimedSchedule {
    // Defer field-reads to task-execution time so `.sendOutputTo(...)`
    // chained AFTER `.command(...)` is observed (stacksjs/stacks#1877
    // S-3). Holder pattern lets us reference the Schedule instance
    // inside the task closure without circular construction.
    let instance: Schedule | null = null
    const task = async () => {
      const outputPath = instance?.outputPath ?? null
      const outputAppend = instance?.outputAppend ?? false
      const captureOutput = instance?.needsOutputCapture() ?? false
      try {
        log.info(`Executing command: ${cmd}`)
        if (outputPath || captureOutput) {
          const { spawn: childSpawn } = await import('node:child_process')
          const { createWriteStream } = await import('node:fs')
          const MAX_CAPTURED_OUTPUT_CHARS = 1024 * 1024 // 1 MiB capped memory tail
          let captured = ''
          let fileStream: ReturnType<typeof createWriteStream> | null = null
          if (outputPath) {
            try {
              mkdirSync(dirname(outputPath), { recursive: true })
              fileStream = createWriteStream(outputPath, { flags: outputAppend ? 'a' : 'w' })
              fileStream.on('error', () => { /* best-effort output file write */ })
            }
            catch {
              fileStream = null
            }
          }

          const appendChunk = (chunk: Buffer | string) => {
            if (fileStream) {
              try { fileStream.write(chunk) }
              catch { /* best-effort */ }
            }
            const str = String(chunk)
            if (captured.length + str.length <= MAX_CAPTURED_OUTPUT_CHARS) {
              captured += str
            }
            else if (str.length >= MAX_CAPTURED_OUTPUT_CHARS) {
              captured = str.slice(-MAX_CAPTURED_OUTPUT_CHARS)
            }
            else {
              captured = captured.slice(captured.length + str.length - MAX_CAPTURED_OUTPUT_CHARS) + str
            }
          }

          const closeFileStream = (): Promise<void> => new Promise((done) => {
            if (!fileStream) {
              done()
              return
            }
            const stream = fileStream
            fileStream = null
            stream.once('finish', () => done())
            stream.once('error', () => done())
            try { stream.end() }
            catch { done() }
          })

          await new Promise<void>((resolve, reject) => {
            const child = childSpawn(cmd, {
              shell: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            })
            child.stdout?.on('data', appendChunk)
            child.stderr?.on('data', appendChunk)
            child.on('error', (err) => {
              void closeFileStream().finally(() => reject(err))
            })
            // Listen to 'close' (not 'exit') so all buffered stdout/stderr chunks flush first.
            child.on('close', (code) => {
              void closeFileStream().then(() => {
                if (code === 0) {
                  resolve()
                }
                else {
                  const err = new Error(`Command '${cmd}' exited with code ${code}`) as Error & { output?: string }
                  err.output = captured
                  reject(err)
                }
              })
            })
          })
          return captured
        }

        const result = await runCommand(cmd)
        if (result.isErr) {
          log.error(result.error)
          throw result.error
        }
      }
      catch (error) {
        log.error(`Command execution failed: ${error}`)
        throw error
      }
    }
    instance = new Schedule(task)
    instance.handlesOwnOutput = true
    instance.commandText = cmd
    return instance.withName(`command-${cmd}`) as UntimedSchedule
  }

  /**
   * Schedule a notification dispatch on a cron tick (stacksjs/stacks#930).
   *
   * Thin wrapper around `notify(...)` from `@stacksjs/notifications` —
   * avoids the boilerplate of writing an Action just to send a daily
   * digest or weekly report.
   *
   * `@stacksjs/notifications` is lazy-imported so the scheduler keeps a
   * narrow dep graph at boot; only schedules that actually use this
   * factory pull in the notifications module.
   *
   * Each notification is named after what it sends, so two of them are two
   * tasks. They were all named `notification`, and the scheduler drops a
   * second task with the same name and cadence as a duplicate: of a team
   * digest and a billing digest both sent `.daily()`, only the first went
   * out. Name one yourself with `.withName(...)` to run or pause it by name.
   *
   * A run fails when any channel fails to deliver. `notify()` reports a
   * failed channel in its result rather than throwing, so a digest nobody
   * received used to count as a successful run.
   *
   * @example
   * ```ts
   * schedule.notification(
   *   { email: 'team@example.com' },
   *   { subject: 'Daily report', body: '...' },
   *   ['email'],
   * ).dailyAt('08:00')
   * ```
   */
  static notification(
    recipient: NotificationRecipient,
    payload: NotificationPayload,
    channels?: NotificationChannel[],
    options?: NotifyOptions,
  ): UntimedSchedule {
    return new Schedule(async () => {
      try {
        const { notify } = await import('@stacksjs/notifications')
        const results = await notify(recipient, payload, channels, options)
        const failed = results.filter(result => !result.success)
        if (failed.length > 0) {
          const reasons = failed.map(result => `${result.channel}: ${result.error?.message ?? 'not delivered'}`).join('; ')
          throw new Error(`Scheduled notification was not delivered on ${failed.length} of ${results.length} channel(s) - ${reasons}`)
        }
      }
      catch (error) {
        log.error('Scheduled notification failed:', error)
        throw error
      }
    }).withName(notificationTaskName(recipient, payload, channels, options)) as UntimedSchedule
  }

  /**
   * Stop every schedule, then wait for the runs already in progress to finish,
   * for up to `timeoutMs` (default 30 seconds). Resolves with the tasks still
   * running when it gave up.
   *
   * It used to stop the timers and return at once, so a process that exited
   * after it killed a job halfway through (stacksjs/stacks#3364).
   */
  static async gracefulShutdown(options: { timeoutMs?: number } = {}): Promise<{ unfinished: string[] }> {
    // Invalidate pending registrations and ticks still evaluating async guards.
    Schedule.generation++
    log.info('Gracefully shutting down scheduled jobs...')
    Schedule.stopInterruptWatcher()

    for (const job of Schedule.allJobs) {
      job.stop()
    }
    for (const [name, job] of Schedule.jobs) {
      log.debug(`Stopping job: ${name}`)
      job.stop()
    }

    Schedule.allJobs.clear()
    Schedule.jobs.clear()
    Schedule.inProcessRuns.clear()
    Schedule.scheduledKeys.clear()
    Schedule.lastRunOutcome.clear()

    const running = [...Schedule.inFlight.keys()]
    if (running.length > 0) {
      log.info(`[scheduler] waiting for ${running.length} running job(s) to finish...`)
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, options.timeoutMs ?? 30_000) })
      await Promise.race([Promise.allSettled(running), deadline])
      clearTimeout(timer)
    }

    const unfinished = [...new Set(Schedule.inFlight.values())]
    // Awaited: stopOnSignals() exits as soon as this returns, and an
    // unawaited log line is dropped by the exit.
    if (unfinished.length > 0)
      await log.warn(`[scheduler] stopped without waiting for: ${unfinished.join(', ')}`)
    else
      await log.info('All jobs have been stopped')
    return { unfinished }
  }

  private static stoppingOnSignals = false

  /**
   * On SIGTERM or SIGINT, stop the scheduler gracefully and exit: running jobs
   * finish first, up to `timeoutMs`. `runScheduler()` installs this; it is safe
   * to call twice. Nothing handled SIGTERM before, so a deploy killed a job
   * halfway through (stacksjs/stacks#3364).
   */
  static stopOnSignals(options: { timeoutMs?: number } = {}): void {
    if (Schedule.stoppingOnSignals) return
    Schedule.stoppingOnSignals = true
    let stopping = false
    const stopAndExit = async (signal: NodeJS.Signals): Promise<void> => {
      if (stopping) return
      stopping = true
      try {
        await log.info(`[scheduler] ${signal}: stopping after the running jobs finish`)
        await Schedule.gracefulShutdown(options)
      }
      finally {
        process.exit(0)
      }
    }
    process.on('SIGTERM', signal => void stopAndExit(signal))
    process.on('SIGINT', signal => void stopAndExit(signal))
  }

  private static interruptWatcherTimer: ReturnType<typeof setInterval> | null = null
  private static interruptWatcherConfig: {
    startedAtMs: number
    interruptOptions?: ScheduleInterruptOptions
    timeoutMs?: number
    exitOnInterrupt?: boolean
    onInterrupt?: () => void | Promise<void>
    triggered: boolean
  } | null = null

  private static interruptCheckInFlight: Promise<boolean> | null = null

  /**
   * Check whether an active interrupt watcher has observed a `schedule:interrupt`
   * signal newer than when the scheduler loop started. Triggers graceful shutdown
   * once and returns `true` when interrupted.
   */
  static async checkInterrupt(): Promise<boolean> {
    if (Schedule.interruptCheckInFlight)
      return await Schedule.interruptCheckInFlight

    const cfg = Schedule.interruptWatcherConfig
    if (!cfg)
      return false
    if (cfg.triggered)
      return true

    const run = (async (): Promise<boolean> => {
      const interrupted = await shouldInterruptSchedule(cfg.startedAtMs, cfg.interruptOptions)
      if (!interrupted)
        return false
      if (cfg.triggered)
        return true

      cfg.triggered = true
      Schedule.stopInterruptWatcher()
      log.info('[scheduler] Interrupt signal received; gracefully shutting down scheduled tasks...')

      try {
        await Schedule.gracefulShutdown({ timeoutMs: cfg.timeoutMs })
        await cfg.onInterrupt?.()
      }
      finally {
        if (cfg.exitOnInterrupt) {
          process.exit(0)
        }
      }
      return true
    })().finally(() => {
      if (Schedule.interruptCheckInFlight === run)
        Schedule.interruptCheckInFlight = null
    })

    Schedule.interruptCheckInFlight = run
    return await run
  }

  /**
   * Poll for cross-process `schedule:interrupt` signals so `buddy schedule:interrupt`
   * can gracefully stop a running `schedule:run` daemon after in-flight tasks finish.
   */
  static watchForInterrupt(options: {
    startedAtMs?: number
    pollIntervalMs?: number
    interruptOptions?: ScheduleInterruptOptions
    timeoutMs?: number
    exitOnInterrupt?: boolean
    onInterrupt?: () => void | Promise<void>
  } = {}): { stop: () => void, checkNow: () => Promise<boolean> } {
    Schedule.stopInterruptWatcher()

    const startedAtMs = options.startedAtMs ?? Date.now()
    const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 1000)

    Schedule.interruptWatcherConfig = {
      startedAtMs,
      interruptOptions: options.interruptOptions,
      timeoutMs: options.timeoutMs,
      exitOnInterrupt: options.exitOnInterrupt,
      onInterrupt: options.onInterrupt,
      triggered: false,
    }

    if (pollIntervalMs > 0) {
      Schedule.interruptWatcherTimer = setInterval(() => {
        void Schedule.checkInterrupt().catch((err) => {
          log.error(`[scheduler] Interrupt watcher check failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, pollIntervalMs)
      ;(Schedule.interruptWatcherTimer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.()
    }

    return {
      stop: () => Schedule.stopInterruptWatcher(),
      checkNow: () => Schedule.checkInterrupt(),
    }
  }

  /** Stop the active interrupt watcher timer and clear its state. */
  static stopInterruptWatcher(): void {
    if (Schedule.interruptWatcherTimer !== null) {
      clearInterval(Schedule.interruptWatcherTimer)
      Schedule.interruptWatcherTimer = null
    }
    Schedule.interruptWatcherConfig = null
  }

  /**
   * Look up the last run outcome (skipped/output) for `runScheduledTaskByName`.
   */
  static getLastRunOutcome(name: string): { skipped: boolean, output?: string } | undefined {
    return Schedule.lastRunOutcome.get(name)
  }
}

export interface ScheduledTaskRunResult {
  name: string
  status: 'success' | 'skipped'
  durationMs: number
  output?: string
}

/**
 * Snapshot all currently registered scheduled tasks (for CLI `buddy schedule:list`
 * and `buddy schedule:test`).
 */
export function listScheduledTasks() {
  return Schedule.listJobs()
}

/**
 * Execute a registered scheduled task immediately by name (for `buddy schedule:test`).
 * Supports exact match or unambiguous case-insensitive fallback.
 */
export async function runScheduledTaskByName(
  name: string,
  options: { inProcess?: boolean } = {},
): Promise<ScheduledTaskRunResult> {
  const tasks = Schedule.listJobs()
  let target = tasks.find(t => t.name === name)?.name
  if (!target) {
    const lower = name.toLowerCase()
    const matches = tasks.filter(t => t.name.toLowerCase() === lower)
    if (matches.length === 1) {
      target = matches[0]!.name
    }
  }

  if (!target) {
    throw new Error(`Scheduled task "${name}" was not found.`)
  }

  const start = Date.now()
  await Schedule.runNow(target, options)
  const durationMs = Date.now() - start
  const outcome = Schedule.getLastRunOutcome(target)

  return {
    name: target,
    status: outcome?.skipped ? 'skipped' : 'success',
    durationMs,
    output: outcome?.output,
  }
}

/**
 * Where run history is kept: the project's runtime directory, except in a test
 * process (Bun's runner sets NODE_ENV=test), where every task a test runs would
 * otherwise land in the developer's real history. Tests share one file in the
 * temporary directory: Bun's runner does not emit `exit`, so a file per
 * process could never be cleaned up, and a test that asserts history points
 * `historyFile` at its own.
 */
function defaultHistoryFile(): string {
  return process.env.NODE_ENV === 'test'
    ? join(tmpdir(), 'stacks-scheduler-history-test.json')
    : frameworkPath('runtime/scheduler-history.json')
}

/** A task's last run, as `Schedule.lastRuns()` reports it. */
export interface ScheduledRun {
  startedAt: string
  finishedAt?: string
  durationMs?: number
  status: 'running' | 'success' | 'failed'
  /** The failure's message, at most 500 characters. */
  error?: string
  /** When it last finished successfully, kept through later failures. */
  lastSuccessAt?: string
}

export class Queue extends Schedule { }

/**
 * Get the next run time for a cron expression.
 *
 * @param cronExpression - Standard 5-field cron expression or nickname
 * @returns The next Date the expression matches, or null
 */
export function sendAt(cronExpression: string | Date): Date | null {
  if (cronExpression instanceof Date) {
    return cronExpression > new Date() ? cronExpression : null
  }
  return parse(cronExpression)
}

/**
 * Get the number of milliseconds until the next run of a cron expression.
 *
 * @param cronExpression - Standard 5-field cron expression or nickname
 * @returns Milliseconds until next run, or -1 if no upcoming run
 */
export function timeout(cronExpression: string | Date): number {
  const next = sendAt(cronExpression)
  if (!next) return -1
  return next.getTime() - Date.now()
}

export type Scheduler = typeof Schedule
export const schedule: Scheduler = Schedule

export default Schedule
