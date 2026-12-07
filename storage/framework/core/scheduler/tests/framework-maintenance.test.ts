import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AUDIT_PRUNE_TASK, BACKUP_TASK, frameworkMaintenancePlan, isDeployedEnvironment, RESTORE_TEST_TASK, RETENTION_PRUNE_TASK, scheduleFrameworkMaintenance, SECUREFRAME_SYNC_TASK, secureframeSyncDaily, TOKEN_PRUNE_TASK, WEBHOOK_PRUNE_TASK } from '../src/maintenance'
import { Schedule } from '../src/schedule'

// stacksjs/stacks#3360. Auth tokens were never deleted unless the app
// scheduled `auth:prune` itself: one Postline user had 66 access and 66
// refresh tokens in the dev database. The scheduler now prunes them daily by
// default, and says so when a config still sets the dead `tokenRotation`.

afterEach(async () => {
  await Schedule.gracefulShutdown()
})

describe('the framework maintenance plan', () => {
  test('prunes tokens, retained data and webhook deliveries daily by default', () => {
    expect(frameworkMaintenancePlan({ auth: {}, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK, RETENTION_PRUNE_TASK, WEBHOOK_PRUNE_TASK])
    expect(frameworkMaintenancePlan({ auth: undefined, webhooks: { retentionDays: 30 }, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK, RETENTION_PRUNE_TASK, WEBHOOK_PRUNE_TASK])
  })

  test('auth.pruneTokens: false turns the token prune off', () => {
    expect(frameworkMaintenancePlan({ auth: { pruneTokens: false }, isScheduled: () => false }).tasks).toEqual([RETENTION_PRUNE_TASK, WEBHOOK_PRUNE_TASK])
  })

  test('notification.webhooks.retentionDays: false keeps webhook deliveries', () => {
    expect(frameworkMaintenancePlan({ auth: {}, webhooks: { retentionDays: false }, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK, RETENTION_PRUNE_TASK])
  })

  test('an app that schedules a prune itself keeps its own', () => {
    for (const name of ['auth/prune', 'Auth/Prune', 'AuthPrune'])
      expect(frameworkMaintenancePlan({ auth: {}, isScheduled: scheduled => scheduled === name }).tasks).toEqual([RETENTION_PRUNE_TASK, WEBHOOK_PRUNE_TASK])
    for (const name of ['webhooks/prune', 'Webhooks/Prune', 'WebhooksPrune'])
      expect(frameworkMaintenancePlan({ auth: {}, isScheduled: scheduled => scheduled === name }).tasks).toEqual([TOKEN_PRUNE_TASK, RETENTION_PRUNE_TASK])
  })

  // stacksjs/stacks#3618. PruneRetainedDataJob declared a daily 03:30
  // schedule that nothing read, so no model's retention was ever applied.
  test('retention is applied daily, unless the app runs it itself', () => {
    const plan = (isScheduled: (name: string) => boolean, scheduledNames: string[] = []) =>
      frameworkMaintenancePlan({ auth: { pruneTokens: false }, webhooks: { retentionDays: false }, isScheduled, scheduledNames }).tasks
    expect(plan(() => false)).toEqual([RETENTION_PRUNE_TASK])
    // As the action, or as the default job scheduled from app/Scheduler.ts or by its own rate...
    for (const name of ['gdpr/prune', 'Gdpr/Prune', 'GdprPrune', 'PruneRetainedDataJob'])
      expect(plan(scheduled => scheduled === name)).toEqual([])
    // ...or as the buddy command, which other gdpr commands are not mistaken for.
    expect(plan(() => false, ['command-./buddy gdpr:prune'])).toEqual([])
    expect(plan(() => false, ['command-./buddy gdpr:register --check', 'command-buddy gdpr:pruned'])).toEqual([RETENTION_PRUNE_TASK])
  })

  test('audit rows are pruned daily only while a retention is set (stacksjs/stacks#3611)', () => {
    expect(frameworkMaintenancePlan({ auth: {}, audit: { retentionDays: 366 }, isScheduled: () => false }).tasks).toEqual([TOKEN_PRUNE_TASK, RETENTION_PRUNE_TASK, WEBHOOK_PRUNE_TASK, AUDIT_PRUNE_TASK])
    // 0 keeps every row, and is what an app with no profile and no setting has.
    expect(frameworkMaintenancePlan({ auth: {}, audit: { retentionDays: 0 }, isScheduled: () => false }).tasks).not.toContain(AUDIT_PRUNE_TASK)
    expect(frameworkMaintenancePlan({ auth: {}, isScheduled: () => false }).tasks).not.toContain(AUDIT_PRUNE_TASK)
    for (const name of ['audit/prune', 'Audit/Prune', 'AuditPrune'])
      expect(frameworkMaintenancePlan({ auth: {}, audit: { retentionDays: 30 }, isScheduled: scheduled => scheduled === name }).tasks).not.toContain(AUDIT_PRUNE_TASK)
  })

  test('backups are taken daily and restore-tested monthly only while asked for (stacksjs/stacks#3617)', () => {
    const plan = (backups: { daily: boolean, restoreTest: boolean } | undefined, scheduledNames: string[] = []) =>
      frameworkMaintenancePlan({ auth: { pruneTokens: false }, webhooks: { retentionDays: false }, backups: backups && { ...backups, buddy: '/srv/app/buddy' }, isScheduled: name => name === RETENTION_PRUNE_TASK, scheduledNames }).tasks
    expect(plan({ daily: true, restoreTest: true })).toEqual([BACKUP_TASK, RESTORE_TEST_TASK])
    expect(plan({ daily: true, restoreTest: false })).toEqual([BACKUP_TASK])
    expect(plan({ daily: false, restoreTest: false })).toEqual([])
    expect(plan(undefined)).toEqual([])
    // An app that runs either command itself keeps its own timing...
    expect(plan({ daily: true, restoreTest: true }, ['command-./buddy db:backup --destination disk://backups'])).toEqual([RESTORE_TEST_TASK])
    expect(plan({ daily: true, restoreTest: true }, ['command-bun buddy db:restore-test'])).toEqual([BACKUP_TASK])
    // ...and other db commands are not mistaken for them.
    expect(plan({ daily: true, restoreTest: true }, ['command-./buddy db:backups', 'command-./buddy db:backup-key'])).toEqual([BACKUP_TASK, RESTORE_TEST_TASK])
  })

  test('a profile schedules backups where the app is deployed, not on a developer\'s machine', () => {
    for (const env of ['production', 'staging', 'Production '])
      expect(isDeployedEnvironment(env)).toBe(true)
    for (const env of ['local', 'development', 'dev', 'test', 'testing', '', undefined])
      expect(isDeployedEnvironment(env)).toBe(false)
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
  expect(Schedule.listJobs().find(entry => entry.name === RETENTION_PRUNE_TASK)?.pattern).toBe('30 3 * * *')
  expect(Schedule.listJobs().find(entry => entry.name === WEBHOOK_PRUNE_TASK)?.pattern).toBe('45 3 * * *')
  expect(Schedule.isScheduled(AUDIT_PRUNE_TASK)).toBe(false)
})

test('the audit prune is registered daily at 04:00 when a retention is set', async () => {
  scheduleFrameworkMaintenance({ auth: {}, audit: { retentionDays: 2192 } })
  await Promise.resolve()
  expect(Schedule.listJobs().find(entry => entry.name === AUDIT_PRUNE_TASK)?.pattern).toBe('0 4 * * *')
})

test('the backup runs daily at 02:30 and the restore test on the first at 05:00, through buddy', async () => {
  scheduleFrameworkMaintenance({ auth: {}, backups: { daily: true, restoreTest: true, buddy: '/srv/my app/buddy' } })
  await Promise.resolve()
  const jobs = Schedule.listJobs()
  expect(jobs.find(entry => entry.name === 'command-\'/srv/my app/buddy\' db:backup')?.pattern).toBe('30 2 * * *')
  expect(jobs.find(entry => entry.name === 'command-\'/srv/my app/buddy\' db:restore-test')?.pattern).toBe('0 5 1 * *')
})

describe('the Secureframe sync (stacksjs/stacks#3627)', () => {
  const keys = { apiKey: 'sf-key', apiSecret: 'sf-secret' }

  test('runs daily only where deployed, with the key and secret set, unless schedule is false', () => {
    expect(secureframeSyncDaily('production', keys)).toBe(true)
    expect(secureframeSyncDaily('staging', { ...keys, schedule: true })).toBe(true)
    // A developer's scheduler never pushes its accounts.
    for (const env of [undefined, '', 'local', 'development', 'test'])
      expect([env, secureframeSyncDaily(env, keys)]).toEqual([env, false])
    expect(secureframeSyncDaily('production', { ...keys, schedule: false })).toBe(false)
    for (const partial of [undefined, {}, { apiKey: 'sf-key' }, { apiKey: 'sf-key', apiSecret: '  ' }, { apiKey: 'sf-key', apiSecret: 42 }])
      expect(secureframeSyncDaily('production', partial)).toBe(false)
  })

  test('is planned unless the app already runs the command itself', () => {
    const plan = (scheduledNames: string[], daily = true): string[] => frameworkMaintenancePlan({ auth: { pruneTokens: false }, webhooks: { retentionDays: false }, secureframe: { daily, buddy: './buddy' }, isScheduled: () => false, scheduledNames }).tasks
    expect(plan([])).toContain(SECUREFRAME_SYNC_TASK)
    expect(plan([], false)).not.toContain(SECUREFRAME_SYNC_TASK)
    expect(plan(['command-./buddy compliance:sync secureframe --dry-run'])).not.toContain(SECUREFRAME_SYNC_TASK)
    expect(plan(['command-./buddy compliance:evidence'])).toContain(SECUREFRAME_SYNC_TASK)
  })

  test('runs at 05:30 through buddy, after the night\'s backup and restore test', async () => {
    scheduleFrameworkMaintenance({ auth: {}, secureframe: { daily: true, buddy: '/srv/my app/buddy' } })
    await Promise.resolve()
    expect(Schedule.listJobs().find(entry => entry.name === 'command-\'/srv/my app/buddy\' compliance:sync secureframe')?.pattern).toBe('30 5 * * *')
  })

  test('runScheduler decides it from APP_ENV and compliance.secureframe', () => {
    const source = readFileSync(join(import.meta.dir, '../src/run.ts'), 'utf8')
    expect(source).toContain('daily: secureframeSyncDaily(process.env.APP_ENV, (config.compliance as { secureframe?: Record<string, unknown> } | undefined)?.secureframe)')
  })
})

test('runScheduler reads the backup schedule through the compliance profile, only where deployed', () => {
  const source = readFileSync(join(import.meta.dir, '../src/run.ts'), 'utf8')
  expect(source).toContain('const profile = isDeployedEnvironment(process.env.APP_ENV) ? undefined : false')
  expect(source).toContain('daily: complianceDefault(\'scheduledBackups\', flag(backups?.schedule), false, profile)')
  expect(source).toContain('restoreTest: complianceDefault(\'restoreTests\', flag(backups?.restoreTest), false, profile)')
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
