import type { SchedulableActionName, SchedulableJobName } from './schedule'
import { log } from '@stacksjs/logging'
import { appPath } from '@stacksjs/path'
import { resolveJobFile } from '@stacksjs/queue'
import { Schedule } from './schedule'

/**
 * Housekeeping the framework schedules for every app, beside whatever
 * app/Scheduler.ts declares.
 *
 * Auth tokens were never deleted unless the app scheduled `auth:prune`
 * itself, which nothing told it to do: one Postline user had 66 access and 66
 * refresh tokens in the dev database (stacksjs/stacks#3360). Expired tokens,
 * and revoked ones older than 7 days, are now pruned daily.
 */
export const TOKEN_PRUNE_TASK = 'auth/prune'

/** Names an app may have scheduled the same prune under itself. */
const TOKEN_PRUNE_ALIASES = [TOKEN_PRUNE_TASK, 'Auth/Prune', 'AuthPrune']

/** When the daily prune runs, in the app's timezone: off-peak, and away from midnight's rush of other jobs. */
const TOKEN_PRUNE_TIME = '03:15'

/**
 * Outbound webhook delivery attempts are one row each, forever, unless
 * something deletes them (stacksjs/stacks#3573). Finished ones older than
 * `notification.webhooks.retentionDays` (30) are pruned daily.
 */
export const WEBHOOK_PRUNE_TASK = 'webhooks/prune'

const WEBHOOK_PRUNE_ALIASES = [WEBHOOK_PRUNE_TASK, 'Webhooks/Prune', 'WebhooksPrune']

/** After the token prune and the 03:30 retention run, so they do not contend. */
const WEBHOOK_PRUNE_TIME = '03:45'

/**
 * Every model's declared retention, and the retention a compliance profile
 * gives the activity feed and the request log, applied daily
 * (stacksjs/stacks#3618). It used to be a default job, PruneRetainedDataJob,
 * that nothing ever scheduled: the scheduler only reads app/Jobs. Without a
 * profile and with no model declaring one, the run changes nothing.
 */
export const RETENTION_PRUNE_TASK = 'gdpr/prune'

/** The same run, scheduled by the app as an action or as the default job. */
const RETENTION_PRUNE_ALIASES = [RETENTION_PRUNE_TASK, 'Gdpr/Prune', 'GdprPrune', 'PruneRetainedDataJob']

/** An app that runs `buddy gdpr:prune` from app/Scheduler.ts keeps its own timing. */
const RETENTION_PRUNE_COMMAND = /\bgdpr:prune(?![\w:-])/

/** The 03:30 slot PruneRetainedDataJob always declared. */
const RETENTION_PRUNE_TIME = '03:30'

/**
 * Audit rows past `logging.auditRetentionDays`, which a compliance profile
 * fills in (one year under `soc2`, six under `hipaa`), are pruned daily from
 * the start of each hash chain (stacksjs/stacks#3611). Nothing is scheduled
 * while the retention is 0, which keeps every row.
 */
export const AUDIT_PRUNE_TASK = 'audit/prune'

const AUDIT_PRUNE_ALIASES = [AUDIT_PRUNE_TASK, 'Audit/Prune', 'AuditPrune']

/** After the other daily prunes. */
const AUDIT_PRUNE_TIME = '04:00'

/**
 * A database backup every day, and a restore test of the newest one every
 * month, under a compliance profile or `backups.schedule` and
 * `backups.restoreTest` (stacksjs/stacks#3617). Run as buddy commands, the
 * way the scheduler runs its own background tasks, so a scheduled backup is
 * exactly what `buddy db:backup` takes by hand: encrypted, with its manifest,
 * copied offsite.
 */
export const BACKUP_TASK = 'db:backup'
export const RESTORE_TEST_TASK = 'db:restore-test'

/** Before the 03:15 prune, in the night's quiet. */
const BACKUP_TIME = '02:30'

/** On the first of the month, after that night's backup and prunes. */
const RESTORE_TEST_TIME = '05:00'

/** An app that runs either command from app/Scheduler.ts keeps its own timing. */
const BACKUP_COMMAND = /\bdb:backup(?![\w:-])/
const RESTORE_TEST_COMMAND = /\bdb:restore-test(?![\w:-])/

interface MaintenanceBackupConfig {
  /** Take a backup every day. */
  daily: boolean
  /** Restore-test the newest backup every month. */
  restoreTest: boolean
  /** The buddy executable to run, such as `<app>/buddy`. */
  buddy: string
}

/**
 * Is this where an app is deployed, so a profile's backup schedule applies?
 * Not on a developer's machine, where `buddy dev` runs the scheduler too, and
 * not in a test. The one definition is in @stacksjs/config, beside the
 * profile's other production rules (stacksjs/stacks#3616).
 */
export { isDeployedEnvironment } from '@stacksjs/config'

/** A path as one word of a shell command. */
function shellWord(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

interface MaintenanceAuthConfig {
  /** `false` stops the framework pruning tokens. Default `true`. */
  pruneTokens?: boolean
  /** Deprecated and read by nothing; set only to be warned about. */
  tokenRotation?: number
}

interface MaintenanceWebhookConfig {
  /** `false` keeps delivery attempts, so the framework does not prune them. Default 30. */
  retentionDays?: number | false
}

interface MaintenanceAuditConfig {
  /** Resolved days audit rows are kept. 0 keeps every row, so nothing is scheduled. */
  retentionDays: number
}

/**
 * What the framework schedules for an app: the tasks, and the warnings to
 * print about its config. Pure, so the decision can be tested apart from the
 * scheduler.
 */
export function frameworkMaintenancePlan(input: {
  auth: MaintenanceAuthConfig | undefined
  webhooks?: MaintenanceWebhookConfig
  audit?: MaintenanceAuditConfig
  backups?: MaintenanceBackupConfig
  isScheduled: (name: string) => boolean
  /** Every task name scheduled so far, to find a command the app runs itself. */
  scheduledNames?: string[]
}): { tasks: string[], warnings: string[] } {

  const auth = input.auth ?? {}
  const tasks: string[] = []
  if (auth.pruneTokens !== false && !TOKEN_PRUNE_ALIASES.some(name => input.isScheduled(name)))
    tasks.push(TOKEN_PRUNE_TASK)
  const runsItself = (command: RegExp): boolean => (input.scheduledNames ?? []).some(name => command.test(name))
  if (!RETENTION_PRUNE_ALIASES.some(name => input.isScheduled(name)) && !runsItself(RETENTION_PRUNE_COMMAND))
    tasks.push(RETENTION_PRUNE_TASK)
  if (input.webhooks?.retentionDays !== false && !WEBHOOK_PRUNE_ALIASES.some(name => input.isScheduled(name)))
    tasks.push(WEBHOOK_PRUNE_TASK)
  if ((input.audit?.retentionDays ?? 0) > 0 && !AUDIT_PRUNE_ALIASES.some(name => input.isScheduled(name)))
    tasks.push(AUDIT_PRUNE_TASK)
  if (input.backups?.daily && !runsItself(BACKUP_COMMAND))
    tasks.push(BACKUP_TASK)
  if (input.backups?.restoreTest && !runsItself(RESTORE_TEST_COMMAND))
    tasks.push(RESTORE_TEST_TASK)

  const warnings: string[] = []

  if (auth.tokenRotation !== undefined) {
    warnings.push('[scheduler] config/auth.ts sets `tokenRotation`, which nothing reads: a token is never rotated automatically, because a rotation could not hand the new bearer back to its client. Remove it, and rotate with `Auth.rotateToken()` or a refresh-token exchange.')
  }

  return { tasks, warnings }
}

/**
 * Register the framework's housekeeping with the scheduler. Called by
 * `runScheduler()` after the app has registered its own tasks, so an app that
 * schedules `auth/prune` itself keeps its own timing.
 */
/** Alert through `@stacksjs/notifications`, loaded only when a task fails. */
export function maintenanceFailureAlert(task: string): (error: Error, output?: string) => Promise<void> {
  return async (error, output) => {
    const { alertOnFailure: hook } = await import('@stacksjs/notifications')
    await hook(task, { source: 'backup' })(error, output)
  }
}

export function scheduleFrameworkMaintenance(config: { auth?: MaintenanceAuthConfig, webhooks?: MaintenanceWebhookConfig, audit?: MaintenanceAuditConfig, backups?: MaintenanceBackupConfig }): void {
  const plan = frameworkMaintenancePlan({
    auth: config.auth,
    webhooks: config.webhooks,
    audit: config.audit,
    backups: config.backups,
    isScheduled: name => Schedule.isScheduled(name),
    scheduledNames: Schedule.listJobs().map(job => job.name),
  })
  for (const warning of plan.warnings)
    log.warn(warning)
  if (plan.tasks.includes(TOKEN_PRUNE_TASK))
    Schedule.action(TOKEN_PRUNE_TASK as SchedulableActionName).dailyAt(TOKEN_PRUNE_TIME)
  if (plan.tasks.includes(RETENTION_PRUNE_TASK))
    Schedule.action(RETENTION_PRUNE_TASK as SchedulableActionName).dailyAt(RETENTION_PRUNE_TIME)
  if (plan.tasks.includes(WEBHOOK_PRUNE_TASK))
    Schedule.action(WEBHOOK_PRUNE_TASK as SchedulableActionName).dailyAt(WEBHOOK_PRUNE_TIME)
  if (plan.tasks.includes(AUDIT_PRUNE_TASK))
    Schedule.action(AUDIT_PRUNE_TASK as SchedulableActionName).dailyAt(AUDIT_PRUNE_TIME)
  // A backup or restore test nobody hears failing is the failure backups
  // exist to prevent, so both alert (config/notification.ts `alerts`).
  if (config.backups && plan.tasks.includes(BACKUP_TASK))
    Schedule.command(`${shellWord(config.backups.buddy)} db:backup`).dailyAt(BACKUP_TIME).onFailure(maintenanceFailureAlert('Database backup'))
  if (config.backups && plan.tasks.includes(RESTORE_TEST_TASK))
    Schedule.command(`${shellWord(config.backups.buddy)} db:restore-test`).monthly().at(RESTORE_TEST_TIME).onFailure(maintenanceFailureAlert('Database restore test'))
}

/** Which of the features that own a default job the app uses. */
export interface FrameworkJobUses {
  commerce: boolean
  /** `commerce.cartRecovery`. */
  cartRecovery: boolean
  /** The CMS, with pages or posts on. */
  cms: boolean
  /** `database.outbox.relay`. */
  outboxRelay: boolean
  /** Something writes `analytics_events`, or deletes old ones. */
  analyticsRollup: boolean
  /** `analytics.retentionDays`. */
  analyticsPrune: boolean
}

interface FrameworkJob {
  /** Names the file: `Commerce/X` is app/Jobs/Commerce/X.ts, else the framework's. */
  name: string
  rate: string
  /** The feature that has to be in use. Without one the job is always scheduled. */
  uses?: keyof FrameworkJobUses
  /** The zone `rate` is read in. Default: the app's. */
  timeZone?: 'UTC'
  /** Asked before each run. While it answers no, nothing is claimed, run or logged. */
  when?: () => Promise<boolean>
}

const WORKFLOWS_JOB = 'Workflows/ResumeSleepingWorkflowsJob'

/** An app's copy of the job may find its workflows some other way, so it always runs. */
async function hasScheduledWorkflows(): Promise<boolean> {
  const file = await resolveJobFile(WORKFLOWS_JOB)
  if (!file)
    return false

  const { getScheduledWorkflowRegistry } = await import(file) as { getScheduledWorkflowRegistry?: () => ReadonlyMap<string, unknown> }
  return getScheduledWorkflowRegistry ? getScheduledWorkflowRegistry().size > 0 : true
}

/**
 * The default jobs that only happen if something runs them, and when they run.
 *
 * Three wait for the app to ask, because turning them on could hurt one that
 * has not: cart recovery announces shoppers' carts to listeners that may email
 * them, the outbox relay takes messages an app's own relay is waiting for, and
 * the analytics prune deletes rows.
 */
export const FRAMEWORK_JOBS: readonly FrameworkJob[] = [
  { name: 'PublishScheduledPagesJob', rate: '* * * * *', uses: 'cms' },
  { name: WORKFLOWS_JOB, rate: '* * * * *', when: hasScheduledWorkflows },
  { name: 'Database/RelayOutboxJob', rate: '* * * * *', uses: 'outboxRelay' },
  { name: 'Commerce/ReleaseExpiredHoldsJob', rate: '*/5 * * * *', uses: 'commerce' },
  // Well inside the 23 hours a refund can safely be repeated for.
  { name: 'Commerce/RetryUnconfirmedRefundsJob', rate: '*/10 * * * *', uses: 'commerce' },
  { name: 'Commerce/ReleaseStaleUpsellsJob', rate: '*/10 * * * *', uses: 'commerce' },
  { name: 'Commerce/DispatchAbandonedCartRecoveryJob', rate: '0 * * * *', uses: 'cartRecovery' },
  // After the other daily prunes.
  { name: 'Commerce/CleanupAbandonedCartsJob', rate: '15 4 * * *', uses: 'commerce' },
  // A rollup covers a UTC day, so both follow that clock: in the app's zone, the
  // prune could reach a day the rollup before it had not summed up yet.
  { name: 'Analytics/RollupDailyAnalyticsJob', rate: '0 1 * * *', timeZone: 'UTC', uses: 'analyticsRollup' },
  { name: 'Analytics/PruneAnalyticsEventsJob', rate: '30 2 * * *', timeZone: 'UTC', uses: 'analyticsPrune' },
]

/** What the app's config, once loaded, says about the features that own a job. */
export function frameworkJobUses(config: unknown, enabled: { commerce: boolean, cms: boolean }): FrameworkJobUses {
  const { analytics, commerce, database } = (config ?? {}) as {
    analytics?: { capturePageviews?: boolean, retentionDays?: number | false }
    commerce?: { cartRecovery?: boolean }
    database?: { outbox?: { relay?: boolean } }
  }
  // Anything but `false` counts, so that the job reports a value it cannot use.
  const prunes = (analytics?.retentionDays ?? false) !== false
  return {
    commerce: enabled.commerce,
    cartRecovery: enabled.commerce && commerce?.cartRecovery === true,
    cms: enabled.cms,
    outboxRelay: database?.outbox?.relay === true,
    analyticsRollup: prunes || analytics?.capturePageviews === true,
    analyticsPrune: prunes,
  }
}

/** {@link frameworkJobUses} for the app this process runs in, once its config has loaded. */
export async function appJobUses(): Promise<FrameworkJobUses> {
  const { awaitConfig, feature } = await import('@stacksjs/config')
  const { cmsSubsystem } = await import('@stacksjs/config/cms')
  // Every feature reads as off until the app's config has loaded.
  const config = await awaitConfig()
  return frameworkJobUses(config, {
    commerce: feature('commerce'),
    cms: cmsSubsystem('pages') || cmsSubsystem('posts'),
  })
}

/** The names `schedule.job()` finds a job by: with or without its folder, and `Job`. */
function namesOf(job: string): string[] {
  const file = job.slice(job.lastIndexOf('/') + 1)
  return [job, file].flatMap(name => [name, name.replace(/Job$/, '')])
}

/** The app's own copy of a default job, if it has one. */
async function appJobFile(name: string): Promise<string | undefined> {
  const file = await resolveJobFile(name)
  return file?.startsWith(appPath('Jobs')) ? file : undefined
}

/** What an app's own copy of a default job says about running it. */
async function appJobOptions(name: string): Promise<{ rate?: string, enabled?: boolean }> {
  const file = await appJobFile(name)
  if (!file)
    return {}

  return ((await import(file)) as { default?: { rate?: string, enabled?: boolean } }).default ?? {}
}

/**
 * Schedule the default jobs whose feature is in use, called by `runScheduler()`
 * after the app's own tasks. An app that schedules one itself keeps its own
 * timing, and its copy at the same path in `app/Jobs` runs instead of the
 * default, at its own `rate` if it declares one, or not at all with
 * `enabled: false`.
 */
export async function scheduleFrameworkJobs(options: {
  uses: FrameworkJobUses
  jobOptions?: (name: string) => Promise<{ rate?: string, enabled?: boolean }>
}): Promise<void> {

  for (const { name, rate, uses, timeZone, when } of FRAMEWORK_JOBS) {
    if ((uses && !options.uses[uses]) || namesOf(name).some(scheduled => Schedule.isScheduled(scheduled)))
      continue

    try {
      const own = await (options.jobOptions ?? appJobOptions)(name)
      if (own.enabled === false)
        continue

      const task = Schedule.job(name as SchedulableJobName).cron(own.rate ?? rate).withoutOverlapping().onOneServer()
      if (timeZone && !own.rate)
        task.setTimeZone(timeZone)
      if (when)
        task.when(when)
    }
    catch (error) {
      log.error(`[scheduler] could not schedule ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * The default jobs that are reason enough to run a scheduler: the ones
 * {@link scheduleFrameworkJobs} would schedule, asked by `buddy deploy` and
 * `buddy dev` before they start one.
 *
 * The workflows job is scheduled in every app and does nothing until a workflow
 * is registered in `app/Scheduler.ts`, so it only counts when the app has a copy.
 */
export async function neededFrameworkJobs(options: {
  uses?: FrameworkJobUses
  jobOptions?: (name: string) => Promise<{ rate?: string, enabled?: boolean }>
} = {}): Promise<string[]> {
  const inUse = options.uses ?? await appJobUses()
  const needed: string[] = []
  for (const { name, uses } of FRAMEWORK_JOBS) {
    if (uses ? !inUse[uses] : !await appJobFile(name))
      continue
    // A copy that only loads inside the app, with its auto-imports, still runs there.
    const own = await (options.jobOptions ?? appJobOptions)(name).catch((): { enabled?: boolean } => ({}))
    if (own.enabled !== false)
      needed.push(name)
  }
  return needed
}
