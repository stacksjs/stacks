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

/** After the token prune and the 03:30 retention job, so they do not contend. */
const WEBHOOK_PRUNE_TIME = '03:45'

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
export function frameworkMaintenancePlan(input: { auth: MaintenanceAuthConfig | undefined, webhooks?: MaintenanceWebhookConfig, audit?: MaintenanceAuditConfig, isScheduled: (name: string) => boolean }): { tasks: string[], warnings: string[] } {
  const auth = input.auth ?? {}
  const tasks: string[] = []
  if (auth.pruneTokens !== false && !TOKEN_PRUNE_ALIASES.some(name => input.isScheduled(name)))
    tasks.push(TOKEN_PRUNE_TASK)
  if (input.webhooks?.retentionDays !== false && !WEBHOOK_PRUNE_ALIASES.some(name => input.isScheduled(name)))
    tasks.push(WEBHOOK_PRUNE_TASK)
  if ((input.audit?.retentionDays ?? 0) > 0 && !AUDIT_PRUNE_ALIASES.some(name => input.isScheduled(name)))
    tasks.push(AUDIT_PRUNE_TASK)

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
export function scheduleFrameworkMaintenance(config: { auth?: MaintenanceAuthConfig, webhooks?: MaintenanceWebhookConfig, audit?: MaintenanceAuditConfig }): void {
  const plan = frameworkMaintenancePlan({ auth: config.auth, webhooks: config.webhooks, audit: config.audit, isScheduled: name => Schedule.isScheduled(name) })
  for (const warning of plan.warnings)
    log.warn(warning)
  if (plan.tasks.includes(TOKEN_PRUNE_TASK))
    Schedule.action(TOKEN_PRUNE_TASK as SchedulableActionName).dailyAt(TOKEN_PRUNE_TIME)
  if (plan.tasks.includes(WEBHOOK_PRUNE_TASK))
    Schedule.action(WEBHOOK_PRUNE_TASK as SchedulableActionName).dailyAt(WEBHOOK_PRUNE_TIME)
  if (plan.tasks.includes(AUDIT_PRUNE_TASK))
    Schedule.action(AUDIT_PRUNE_TASK as SchedulableActionName).dailyAt(AUDIT_PRUNE_TIME)
}
