import type { CatchCallbackFn, CronExpression } from '@stacksjs/cron'

// IANA Timezone
export type Timezone =
  | 'Africa/Abidjan'
  | 'Africa/Accra'
  | 'Africa/Addis_Ababa'
  | 'Africa/Algiers'
  | 'Africa/Cairo'
  | 'Africa/Casablanca'
  | 'Africa/Lagos'
  | 'Africa/Nairobi'
  | 'America/Anchorage'
  | 'America/Argentina/Buenos_Aires'
  | 'America/Bogota'
  | 'America/Caracas'
  | 'America/Chicago'
  | 'America/Denver'
  | 'America/Detroit'
  | 'America/Halifax'
  | 'America/Los_Angeles'
  | 'America/Mexico_City'
  | 'America/New_York'
  | 'America/Phoenix'
  | 'America/Santiago'
  | 'America/Sao_Paulo'
  | 'America/Toronto'
  | 'America/Vancouver'
  | 'Asia/Bangkok'
  | 'Asia/Dubai'
  | 'Asia/Hong_Kong'
  | 'Asia/Istanbul'
  | 'Asia/Jakarta'
  | 'Asia/Jerusalem'
  | 'Asia/Karachi'
  | 'Asia/Kolkata'
  | 'Asia/Kuwait'
  | 'Asia/Manila'
  | 'Asia/Shanghai'
  | 'Asia/Singapore'
  | 'Asia/Tokyo'
  | 'Australia/Melbourne'
  | 'Australia/Perth'
  | 'Australia/Sydney'
  | 'Europe/Amsterdam'
  | 'Europe/Athens'
  | 'Europe/Belgrade'
  | 'Europe/Berlin'
  | 'Europe/Brussels'
  | 'Europe/Budapest'
  | 'Europe/Copenhagen'
  | 'Europe/Dublin'
  | 'Europe/Helsinki'
  | 'Europe/Istanbul'
  | 'Europe/Lisbon'
  | 'Europe/London'
  | 'Europe/Madrid'
  | 'Europe/Moscow'
  | 'Europe/Paris'
  | 'Europe/Prague'
  | 'Europe/Rome'
  | 'Europe/Stockholm'
  | 'Europe/Vienna'
  | 'Europe/Warsaw'
  | 'Europe/Zurich'
  | 'Pacific/Auckland'
  | 'Pacific/Fiji'
  | 'Pacific/Honolulu'
  | 'UTC'

export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6

type ScheduleHour =
  | '00' | '01' | '02' | '03' | '04' | '05' | '06' | '07'
  | '08' | '09' | '10' | '11' | '12' | '13' | '14' | '15'
  | '16' | '17' | '18' | '19' | '20' | '21' | '22' | '23'

/** 24-hour `"HH:MM"` time string with autocomplete for top-of-hour and half-hour slots. */
// eslint-disable-next-line ts/no-empty-object-type
export type ScheduleTime = `${ScheduleHour}:${'00' | '30'}` | (string & {})

// eslint-disable-next-line ts/no-empty-object-type
export type ScheduleEnvironment = 'local' | 'development' | 'staging' | 'production' | 'testing' | (string & {})

export type SchedulePredicate = boolean | (() => boolean | Promise<boolean>)
export type ScheduleHook = (output?: string) => void | Promise<void>
export type ScheduleFailureHook = (error: Error, output?: string) => void | Promise<void>

export interface ScheduleMailPayload {
  to: string[]
  subject: string
  text: string
  taskName: string
  failed: boolean
}

export type ScheduleMailer = (payload: ScheduleMailPayload) => void | Promise<void>

export interface ScheduledJob {
  stop: () => void
  /** Execute the task immediately through the same overlap, filter, hook, and error guards. */
  run: () => Promise<void>
  nextRun: () => Date | null
  /** Cron pattern or interval description — exposed for CLI listing
   *  (stacksjs/stacks#1877 S-1). `'every Ns'` for sub-minute intervals,
   *  raw 5-field cron otherwise. */
  pattern?: string
  /** Timezone the schedule resolves against. */
  timezone?: Timezone
  /** Job name passed via `.withName(...)`. */
  name?: string
  /** False when an operator has paused the task through the scheduler registry. */
  enabled?: boolean
  /** Environments this task is restricted to (if configured via `.environments(...)`). */
  environments?: ScheduleEnvironment[]
  /** Whether this task runs during maintenance mode (`.evenInMaintenanceMode()`). */
  evenInMaintenanceMode?: boolean
}

export type ScheduledJobRunStatus = 'running' | 'success' | 'failed'

export interface ScheduledJobLastRun {
  startedAt: string
  finishedAt?: string
  durationMs?: number
  status: ScheduledJobRunStatus
  error?: string
  lastSuccessAt?: string
}

export interface StatusHqPingOptions {
  baseUrl?: string
  reportStart?: boolean
}

export interface RunMissedOptions {
  since: Date | number
  max?: number
}

export interface ScheduledJobSnapshot {
  name: string
  pattern?: string
  timezone?: Timezone
  nextRun: Date | null
  enabled: boolean
  lastRun?: ScheduledJobLastRun
  environments?: ScheduleEnvironment[]
  evenInMaintenanceMode?: boolean
}

// Base interface for common methods
export interface BaseSchedule<TContext = unknown> {
  withErrorHandler: (handler: CatchCallbackFn) => this
  withMaxRuns: (runs: number) => this
  withProtection: (callback?: (job: ScheduledJob) => void) => this
  withName: (name: string) => this
  withContext: (context: TContext) => this
  withInterval: (seconds: number) => this
  between: (startAt: string | Date, stopAt: string | Date) => this
  setTimeZone: (timezone: Timezone) => this
  withoutOverlapping: (expiresAfterMinutes?: number) => this
  /** Let a tick start while the previous run of this task is still going (off by default). */
  allowOverlapping: () => this
  onOneServer: () => this
  runInBackground: () => this
  /** Dispatch a `schedule.job(...)` to this queue instead of running it in the scheduler. */
  onQueue: (queue: string) => this
  sendOutputTo: (path: string) => this
  appendOutputTo: (path: string) => this
  /** Only run the task when `predicate` evaluates truthy. Combinable (logical AND). */
  when: (predicate: SchedulePredicate) => this
  /** Skip the task when `predicate` evaluates truthy. Combinable (logical OR). */
  skip: (predicate: SchedulePredicate) => this
  /** Restrict execution to specific application environments (e.g. `'production'`, `'staging'`). */
  environments: (...envs: Array<ScheduleEnvironment | readonly ScheduleEnvironment[]>) => this
  /** Allow this task to run even while the application is in maintenance mode. */
  evenInMaintenanceMode: () => this
  /** Lifecycle hook executed immediately before the task runs. */
  before: (callback: () => void | Promise<void>) => this
  /** Lifecycle hook executed after the task finishes (success or failure). */
  after: (callback: ScheduleHook) => this
  /** Lifecycle hook executed only when the task completes without error. */
  onSuccess: (callback: ScheduleHook) => this
  /** Lifecycle hook executed only when the task throws/fails. */
  onFailure: (callback: ScheduleFailureHook) => this
  /** Send a non-throwing HTTP GET ping before the task executes. */
  pingBefore: (url: string) => this
  /** Send a non-throwing HTTP GET ping after the task finishes. */
  thenPing: (url: string) => this
  /** Conditionally send a non-throwing HTTP GET ping before the task executes. */
  pingBeforeIf: (condition: SchedulePredicate, url: string) => this
  /** Conditionally send a non-throwing HTTP GET ping after the task finishes. */
  thenPingIf: (condition: SchedulePredicate, url: string) => this
  /** Send a non-throwing HTTP GET ping when the task succeeds. */
  pingOnSuccess: (url: string) => this
  /** Send a non-throwing HTTP GET ping when the task fails. */
  pingOnFailure: (url: string) => this
  /**
   * Report task start, success, and failure heartbeats to StatusHQ
   * (`/ping/{token}/start`, `/ping/{token}`, `/ping/{token}/fail`).
   * A blank token is a no-op so env-driven tokens stay safe in local dev.
   */
  pingStatusHq: (token: string | undefined, options?: StatusHqPingOptions) => this
  /** Capture task output and email it to `addresses` upon completion. */
  emailOutputTo: (addresses: string | readonly string[]) => this
  /** Capture task output and email it to `addresses` only when the task fails. */
  emailOutputOnFailure: (addresses: string | readonly string[]) => this
}

// Interface for schedule after timing is set
export interface TimedSchedule<TContext = unknown> extends BaseSchedule<TContext> {
  /**
   * Pin a daily/weekly/monthly schedule to a time of day, as "HH:MM".
   *
   * Declared here because `Schedule` has always implemented it and returns a
   * `TimedSchedule` from every timing method — leaving it off the interface
   * made the one spelling the docs use (`.daily().at('05:30')`) a type error.
   */
  at: (time: ScheduleTime) => TimedSchedule<TContext>
  /** Monday to Friday, keeping the time of day. */
  weekdays: () => TimedSchedule<TContext>
  /**
   * Fire the task once for each slot missed since `since`, keeping the most
   * recent `max` (default 100). Resolves to the number of runs that succeeded.
   */
  runMissed: (opts: RunMissedOptions) => Promise<number>
}

// Interface for schedule before timing is set
export interface UntimedSchedule<TContext = unknown> extends BaseSchedule<TContext> {
  everySecond: () => TimedSchedule<TContext>
  everyTwoSeconds: () => TimedSchedule<TContext>
  everyFiveSeconds: () => TimedSchedule<TContext>
  everyTenSeconds: () => TimedSchedule<TContext>
  everyFifteenSeconds: () => TimedSchedule<TContext>
  everyTwentySeconds: () => TimedSchedule<TContext>
  everyThirtySeconds: () => TimedSchedule<TContext>
  everyMinute: () => TimedSchedule<TContext>
  everyTwoMinutes: () => TimedSchedule<TContext>
  everyFiveMinutes: () => TimedSchedule<TContext>
  everyTenMinutes: () => TimedSchedule<TContext>
  everyThirtyMinutes: () => TimedSchedule<TContext>
  everyHour: () => TimedSchedule<TContext>
  everyDay: () => TimedSchedule<TContext>
  hourly: () => TimedSchedule<TContext>
  daily: () => TimedSchedule<TContext>
  weekly: () => TimedSchedule<TContext>
  monthly: () => TimedSchedule<TContext>
  yearly: () => TimedSchedule<TContext>
  annually: () => TimedSchedule<TContext>
  onDays: (days: readonly DayOfWeek[]) => TimedSchedule<TContext>
  at: (time: ScheduleTime) => TimedSchedule<TContext>
  /** Every day at "HH:MM". */
  dailyAt: (time: ScheduleTime) => TimedSchedule<TContext>
  /** Any cron expression, five fields or six with leading seconds; validated here. */
  cron: (expression: CronExpression) => TimedSchedule<TContext>
  /** Monday to Friday, at midnight unless `.at()` says otherwise. */
  weekdays: () => TimedSchedule<TContext>
}
