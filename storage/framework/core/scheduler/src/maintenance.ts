import type { SchedulableActionName } from './schedule'
import { log } from '@stacksjs/logging'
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

/**
 * The Secureframe sync, daily once its key and secret are set
 * (stacksjs/stacks#3627), run as the buddy command so a scheduled sync is
 * exactly `buddy compliance:sync secureframe` by hand, dry run included.
 */
export const SECUREFRAME_SYNC_TASK = 'compliance:sync secureframe'

/** After the night's backup and restore test, so the bundle it sends names them. */
const SECUREFRAME_SYNC_TIME = '05:30'

const SECUREFRAME_SYNC_COMMAND = /\bcompliance:sync\s+secureframe\b/

interface MaintenanceSecureframeConfig {
  /** Sync every day. */
  daily: boolean
  /** The buddy executable to run, such as `<app>/buddy`. */
  buddy: string
}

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
 * not in a test. An unset APP_ENV is `local`, as config/app.ts reads it.
 */
export function isDeployedEnvironment(appEnv: string | undefined): boolean {
  const env = (appEnv ?? '').trim().toLowerCase() || 'local'
  return !['local', 'dev', 'development', 'test', 'testing'].includes(env)
}

/**
 * Does the Secureframe sync run daily here? Only where the app is deployed,
 * so a developer's scheduler never pushes its accounts to Secureframe, and
 * only once the key and secret are set, unless `schedule: false`. The rest
 * of the config is the command's to check: it says what is wrong when it
 * runs, where a throw here would stop every other task.
 */
export function secureframeSyncDaily(appEnv: string | undefined, secureframe: { apiKey?: unknown, apiSecret?: unknown, schedule?: unknown } | undefined): boolean {
  const filled = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''
  return isDeployedEnvironment(appEnv) && filled(secureframe?.apiKey) && filled(secureframe?.apiSecret) && secureframe?.schedule !== false
}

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
  secureframe?: MaintenanceSecureframeConfig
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
  if (input.secureframe?.daily && !runsItself(SECUREFRAME_SYNC_COMMAND))
    tasks.push(SECUREFRAME_SYNC_TASK)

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
export function scheduleFrameworkMaintenance(config: { auth?: MaintenanceAuthConfig, webhooks?: MaintenanceWebhookConfig, audit?: MaintenanceAuditConfig, backups?: MaintenanceBackupConfig, secureframe?: MaintenanceSecureframeConfig }): void {
  const plan = frameworkMaintenancePlan({
    auth: config.auth,
    webhooks: config.webhooks,
    audit: config.audit,
    backups: config.backups,
    secureframe: config.secureframe,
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
  if (config.backups && plan.tasks.includes(BACKUP_TASK))
    Schedule.command(`${shellWord(config.backups.buddy)} db:backup`).dailyAt(BACKUP_TIME)
  if (config.backups && plan.tasks.includes(RESTORE_TEST_TASK))
    Schedule.command(`${shellWord(config.backups.buddy)} db:restore-test`).monthly().at(RESTORE_TEST_TIME)
  if (config.secureframe && plan.tasks.includes(SECUREFRAME_SYNC_TASK))
    Schedule.command(`${shellWord(config.secureframe.buddy)} ${SECUREFRAME_SYNC_TASK}`).dailyAt(SECUREFRAME_SYNC_TIME)
}
