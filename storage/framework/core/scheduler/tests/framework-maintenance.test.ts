import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AUDIT_PRUNE_TASK, frameworkMaintenancePlan, scheduleFrameworkMaintenance, TOKEN_PRUNE_TASK, WEBHOOK_PRUNE_TASK } from '../src/maintenance'
import { Schedule } from '../src/schedule'

// stacksjs/stacks#3360. Auth tokens were never deleted unless the app
// scheduled `auth:prune` itself: one Postline user had 66 access and 66
// refresh tokens in the dev database. The scheduler now prunes them daily by
// default, and says so when a config still sets the dead `tokenRotation`.

afterEach(async () => {
  await Schedule.gracefulShutdown()
})

describe('the framework maintenance plan', () => {
  test('prunes tokens and webhook deliveries daily by default', () => {
    expect(frameworkMaintenancePlan({ auth: {}, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK, WEBHOOK_PRUNE_TASK])
    expect(frameworkMaintenancePlan({ auth: undefined, webhooks: { retentionDays: 30 }, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK, WEBHOOK_PRUNE_TASK])
  })

  test('auth.pruneTokens: false turns the token prune off', () => {
    expect(frameworkMaintenancePlan({ auth: { pruneTokens: false }, isScheduled: () => false }).tasks).toEqual([WEBHOOK_PRUNE_TASK])
  })

  test('notification.webhooks.retentionDays: false keeps webhook deliveries', () => {
    expect(frameworkMaintenancePlan({ auth: {}, webhooks: { retentionDays: false }, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK])
  })

  test('an app that schedules a prune itself keeps its own', () => {
    for (const name of ['auth/prune', 'Auth/Prune', 'AuthPrune'])
      expect(frameworkMaintenancePlan({ auth: {}, isScheduled: scheduled => scheduled === name }).tasks).toEqual([WEBHOOK_PRUNE_TASK])
    for (const name of ['webhooks/prune', 'Webhooks/Prune', 'WebhooksPrune'])
      expect(frameworkMaintenancePlan({ auth: {}, isScheduled: scheduled => scheduled === name }).tasks).toEqual([TOKEN_PRUNE_TASK])
  })

  test('audit rows are pruned daily only while a retention is set (stacksjs/stacks#3611)', () => {
    expect(frameworkMaintenancePlan({ auth: {}, audit: { retentionDays: 366 }, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK, WEBHOOK_PRUNE_TASK, AUDIT_PRUNE_TASK])
    // 0 keeps every row, and is what an app with no profile and no setting has.
    expect(frameworkMaintenancePlan({ auth: {}, audit: { retentionDays: 0 }, isScheduled: () => false }).tasks).not.toContain(AUDIT_PRUNE_TASK)
    expect(frameworkMaintenancePlan({ auth: {}, isScheduled: () => false }).tasks).not.toContain(AUDIT_PRUNE_TASK)
    for (const name of ['audit/prune', 'Audit/Prune', 'AuditPrune'])
      expect(frameworkMaintenancePlan({ auth: {}, audit: { retentionDays: 30 }, isScheduled: scheduled => scheduled === name }).tasks).not.toContain(AUDIT_PRUNE_TASK)
  })

  test('a config that still sets tokenRotation is told it does nothing', () => {
    const { warnings } = frameworkMaintenancePlan({ auth: { tokenRotation: 24 }, isScheduled: () => false })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('tokenRotation')
    expect(frameworkMaintenancePlan({ auth: {}, isScheduled: () => false }).warnings).toEqual([])
  })
})

test('the prune is registered with the scheduler, daily', async () => {
  scheduleFrameworkMaintenance({ auth: {} })
  // A schedule starts once its chain has settled, a microtask later.
  await Promise.resolve()
  expect(Schedule.isScheduled(TOKEN_PRUNE_TASK)).toBe(true)
  const job = Schedule.listJobs().find(entry => entry.name === TOKEN_PRUNE_TASK)
  expect(job?.pattern).toBe('15 3 * * *')
  expect(Schedule.isScheduled(WEBHOOK_PRUNE_TASK)).toBe(true)
  expect(Schedule.listJobs().find(entry => entry.name === WEBHOOK_PRUNE_TASK)?.pattern).toBe('45 3 * * *')
  expect(Schedule.isScheduled(AUDIT_PRUNE_TASK)).toBe(false)
})

test('the audit prune is registered daily at 04:00 when a retention is set', async () => {
  scheduleFrameworkMaintenance({ auth: {}, audit: { retentionDays: 2192 } })
  await Promise.resolve()
  expect(Schedule.listJobs().find(entry => entry.name === AUDIT_PRUNE_TASK)?.pattern).toBe('0 4 * * *')
})

test('runScheduler resolves the audit retention through the compliance profile', () => {
  const source = readFileSync(join(import.meta.dir, '../src/run.ts'), 'utf8')
  expect(source).toContain('audit: { retentionDays: await resolveAuditRetentionDays({ env: process.env.AUDIT_RETENTION_DAYS')
})

test('runScheduler applies it after the app has registered its own tasks', () => {
  const source = readFileSync(join(import.meta.dir, '../src/run.ts'), 'utf8')
  const appSchedule = source.indexOf('await runSchedulerInstance()')
  const maintenance = source.indexOf('scheduleFrameworkMaintenance(')
  expect(appSchedule).toBeGreaterThan(-1)
  expect(maintenance).toBeGreaterThan(appSchedule)
})
