import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  runScheduledTaskByName,
  Schedule,
  setMaintenanceModeChecker,
} from '../src'
import { frameworkMaintenancePlan, isDeployedEnvironment } from '../src/maintenance'
import { claimSchedulerSlot } from '../src/scheduler-claims'
import { acquireSchedulerLock, lockFileName, pluckFirstRow } from '../src/scheduler-lock'

describe('@stacksjs/scheduler hardening edge cases', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    setMaintenanceModeChecker(null)
    Schedule.setFetch(null)
    Schedule.setMailer(null)
    Schedule.stopInterruptWatcher()
    await Schedule.gracefulShutdown({ timeoutMs: 2_000 })
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('withoutOverlapping() preserves sync and async task return values for hooks, mailer, and runScheduledTaskByName', async () => {
    const seenSuccess: Array<string | undefined> = []
    const seenEmails: Array<{ subject: string, text: string }> = []
    Schedule.setMailer((payload) => {
      seenEmails.push({ subject: payload.subject, text: payload.text })
    })

    new Schedule(() => 'sync-report-ok')
      .everyMinute()
      .withName('overlap-sync-output')
      .withoutOverlapping()
      .onSuccess(out => { seenSuccess.push(out) })
      .emailOutputTo('ops@example.com')

    new Schedule(async () => {
      await Bun.sleep(5)
      return 'async-report-ok'
    })
      .everyMinute()
      .withName('overlap-async-output')
      .withoutOverlapping()
      .onSuccess(out => { seenSuccess.push(out) })

    await Bun.sleep(10)

    const r1 = await runScheduledTaskByName('overlap-sync-output')
    const r2 = await runScheduledTaskByName('overlap-async-output')
    expect(r1.status).toBe('success')
    expect(r1.output).toBe('sync-report-ok')
    expect(r2.status).toBe('success')
    expect(r2.output).toBe('async-report-ok')
    expect(seenSuccess).toEqual(['sync-report-ok', 'async-report-ok'])
    expect(seenEmails).toEqual([{ subject: 'Scheduled Task Output: overlap-sync-output', text: 'sync-report-ok' }])
  })

  test('acquireSchedulerLock reclaims corrupt JSON lock missing acquiredAt via mtime fallback and resists NTP rollback', async () => {
    const dir = makeTempDir('stacks-sched-lock-')
    const taskName = 'corrupt-lock-task'
    const lockPath = join(dir, lockFileName(taskName))

    // Valid JSON but missing acquiredAt — previously produced NaN age and deadlocked forever
    writeFileSync(lockPath, '{}', 'utf8')
    const past = new Date(Date.now() - 10_000)
    utimesSync(lockPath, past, past)

    const reclaimed = await acquireSchedulerLock(taskName, 5_000, null, null, dir)
    expect(reclaimed).not.toBeNull()
    await reclaimed!.release()
    expect(existsSync(lockPath)).toBe(false)

    // NTP backward clock shift: acquiredAt in the future clamps age to 0 -> lock stays held
    writeFileSync(lockPath, JSON.stringify({
      token: 'future-holder',
      acquiredAt: Date.now() + 60_000,
      monotonicStart: 100,
      holder: 99999,
    }), 'utf8')
    const blocked = await acquireSchedulerLock(taskName, 1_000, null, null, dir)
    expect(blocked).toBeNull()
  })

  test('acquireSchedulerLock sanitizes unsafe task names, avoids collisions, and respects token ownership on release', async () => {
    const dir = makeTempDir('stacks-sched-lock-own-')
    const a = lockFileName('../etc/passwd')
    const b = lockFileName('a/b')
    const c = lockFileName('a_b')

    expect(a.includes('/')).toBe(false)
    expect(a.startsWith('.')).toBe(false)
    expect(b).not.toBe(c)

    // Acquire, simulate stale takeover by another contender, then original release must not delete new holder's lock
    const h1 = await acquireSchedulerLock('shared-job', 1_000, null, null, dir)
    expect(h1).not.toBeNull()

    const lockPath = join(dir, lockFileName('shared-job'))
    const raw1 = JSON.parse(readFileSync(lockPath, 'utf8')) as { token: string }
    writeFileSync(lockPath, JSON.stringify({
      token: 'new-owner-token',
      acquiredAt: Date.now(),
      monotonicStart: 1,
      holder: 12345,
    }), 'utf8')

    await h1!.release()
    // Double release is also a safe no-op
    await h1!.release()

    const after = JSON.parse(readFileSync(lockPath, 'utf8')) as { token: string }
    expect(after.token).toBe('new-owner-token')
    expect(after.token).not.toBe(raw1.token)
  })

  test('acquireSchedulerLock coordinates Postgres/MySQL advisory locks and releases DB lock if file lock is busy', async () => {
    const dir = makeTempDir('stacks-sched-db-lock-')
    const queries: string[] = []
    let sessionReleased = 0

    const makeFakeDb = (acquireResult: unknown) => ({
      unsafe: async (sql: string) => {
        queries.push(sql)
        return acquireResult
      },
      reserve: async () => ({
        unsafe: async (sql: string) => {
          queries.push(sql)
          return acquireResult
        },
        release: async () => { sessionReleased++ },
      }),
    })

    // Postgres acquired + released cleanly
    const pgHandle = await acquireSchedulerLock('pg-task', 60_000, 'postgres', makeFakeDb([{ acquired: true }]), dir)
    expect(pgHandle).not.toBeNull()
    expect(queries.some(q => q.includes('pg_try_advisory_lock'))).toBe(true)

    // Second contender gets PG lock but file lock is already held -> must unlock PG and release session
    const second = await acquireSchedulerLock('pg-task', 60_000, 'postgres', makeFakeDb([{ acquired: true }]), dir)
    expect(second).toBeNull()
    expect(queries.some(q => q.includes('pg_advisory_unlock'))).toBe(true)
    expect(sessionReleased).toBe(1)

    await pgHandle!.release()
    expect(sessionReleased).toBe(2)

    // MySQL path returning acquired=0 fails fast and releases session
    const mysqlDenied = await acquireSchedulerLock('mysql-task', 60_000, 'mysql', makeFakeDb({ rows: [{ acquired: '0' }] }), dir)
    expect(mysqlDenied).toBeNull()
    expect(queries.some(q => q.includes('GET_LOCK'))).toBe(true)
    expect(sessionReleased).toBe(3)

    // pluckFirstRow edge shapes
    expect(pluckFirstRow(null)).toBeNull()
    expect(pluckFirstRow([])).toBeUndefined()
    expect(pluckFirstRow({ rows: [{ a: 1 }] })).toEqual({ a: 1 })
    expect(pluckFirstRow('scalar')).toBeNull()
  })

  test('claimSchedulerSlot handles SQLite no-op, Postgres winner/loser + pruning, and CREATE TABLE retry', async () => {
    // SQLite or null DB always succeeds
    expect(await claimSchedulerSlot('t1', 1_000_000, 'sqlite', null)).toBe(true)
    expect(await claimSchedulerSlot('t1', 1_000_000, null, null)).toBe(true)

    // Postgres: first CREATE TABLE fails once (concurrent boot race), retry succeeds; winner prunes old rows
    const stored = new Map<string, string>()
    let createAttempts = 0
    const executed: string[] = []
    const fakePg = {
      unsafe: async (sql: string) => {
        executed.push(sql)
        if (sql.startsWith('CREATE TABLE')) {
          createAttempts++
          if (createAttempts === 1) throw new Error('duplicate key value violates unique constraint')
          return []
        }
        const insertMatch = /VALUES \('([^']+)', (-?\d+), '([^']+)'\)/.exec(sql)
        if (insertMatch) {
          const key = `${insertMatch[1]}:${insertMatch[2]}`
          if (!stored.has(key)) stored.set(key, insertMatch[3]!)
          return []
        }
        const selectMatch = /WHERE task = '([^']+)' AND slot = (-?\d+)/.exec(sql)
        if (selectMatch && sql.startsWith('SELECT')) {
          const key = `${selectMatch[1]}:${selectMatch[2]}`
          return [{ claimant: stored.get(key) }]
        }
        return []
      },
    }

    const wonFirst = await claimSchedulerSlot('billing/sync', 100_000_000, 'postgres', fakePg)
    expect(wonFirst).toBe(true)
    expect(createAttempts).toBe(2)
    expect(executed.some(q => q.startsWith('DELETE FROM scheduler_claims'))).toBe(true)

    // Second server claiming the same slot loses and does NOT prune
    const countBefore = executed.filter(q => q.startsWith('DELETE FROM scheduler_claims')).length
    const wonSecond = await claimSchedulerSlot('billing/sync', 100_000_000, 'postgres', fakePg)
    expect(wonSecond).toBe(false)
    expect(executed.filter(q => q.startsWith('DELETE FROM scheduler_claims')).length).toBe(countBefore)
  })

  test('frameworkMaintenancePlan and isDeployedEnvironment handle aliases, flags, and deprecated tokenRotation', () => {
    expect(isDeployedEnvironment(undefined)).toBe(false)
    expect(isDeployedEnvironment('local')).toBe(false)
    expect(isDeployedEnvironment('  DEV ')).toBe(false)
    expect(isDeployedEnvironment('testing')).toBe(false)
    expect(isDeployedEnvironment('production')).toBe(true)
    expect(isDeployedEnvironment('staging')).toBe(true)

    const full = frameworkMaintenancePlan({
      auth: { tokenRotation: 30 },
      webhooks: { retentionDays: 14 },
      audit: { retentionDays: 365 },
      backups: { daily: true, restoreTest: true, buddy: '/app/buddy' },
      isScheduled: () => false,
      scheduledNames: ['command-./buddy db:backup-custom'], // prefix collision must NOT suppress db:backup
    })
    expect(full.tasks).toEqual(['auth/prune', 'gdpr/prune', 'webhooks/prune', 'audit/prune', 'db:backup', 'db:restore-test'])
    expect(full.warnings.length).toBe(1)
    expect(full.warnings[0]).toContain('tokenRotation')

    // Disabled / already scheduled aliases suppress each task
    const suppressed = frameworkMaintenancePlan({
      auth: { pruneTokens: false },
      webhooks: { retentionDays: false },
      audit: { retentionDays: 0 },
      backups: { daily: true, restoreTest: true, buddy: '/app/buddy' },
      isScheduled: () => false,
      scheduledNames: ['command-buddy db:backup', 'command-buddy db:restore-test', 'command-buddy gdpr:prune'],
    })
    expect(suppressed.tasks).toEqual([])
    expect(suppressed.warnings).toEqual([])
  })

  test('runMissed handles future since, interval schedules, between() window, and max cap keeping newest slots', async () => {
    const runs: number[] = []
    const s = new Schedule(() => { runs.push(Date.now()) })
      .everyMinute()
      .withName('missed-edge')
    await Bun.sleep(10)

    // since in the future -> 0
    expect(await s.runMissed({ since: Date.now() + 60_000 })).toBe(0)

    // interval-based schedule -> 0
    const subMin = new Schedule(() => {}).everySecond().withName('missed-submin')
    await Bun.sleep(10)
    expect(await subMin.runMissed({ since: Date.now() - 120_000 })).toBe(0)

    // 10 minutes missed with max: 3 -> fires exactly 3
    const fired = await s.runMissed({ since: Date.now() - 10 * 60_000, max: 3 })
    expect(fired).toBe(3)
    expect(runs.length).toBe(3)
  })

  test('pingStatusHq ignores blank tokens and constructs start/success/fail URLs cleanly', async () => {
    const pinged: string[] = []
    Schedule.setFetch((async (input: string | URL | Request) => {
      pinged.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch)

    new Schedule(() => 'done')
      .everyMinute()
      .withName('statushq-noop')
      .pingStatusHq('   ')

    new Schedule(() => 'done')
      .everyMinute()
      .withName('statushq-ok')
      .pingStatusHq('tok/123', { baseUrl: 'https://status.example.com///' })

    new Schedule(() => { throw new Error('fail-now') })
      .everyMinute()
      .withName('statushq-fail')
      .pingStatusHq('tok-fail', { baseUrl: 'https://status.example.com', reportStart: false })

    await Bun.sleep(10)
    await Schedule.runNow('statushq-noop')
    expect(pinged).toEqual([])

    await Schedule.runNow('statushq-ok')
    expect(pinged).toEqual([
      'https://status.example.com/ping/tok%2F123/start',
      'https://status.example.com/ping/tok%2F123',
    ])

    pinged.length = 0
    await expect(Schedule.runNow('statushq-fail')).rejects.toThrow('fail-now')
    expect(pinged).toEqual(['https://status.example.com/ping/tok-fail/fail'])
  })
})
