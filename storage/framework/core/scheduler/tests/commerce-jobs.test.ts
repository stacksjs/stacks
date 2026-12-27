import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { appPath, frameworkPath } from '@stacksjs/path'
import { registerInlineJob, resolveJobFile, unregisterInlineJob } from '@stacksjs/queue'
import { COMMERCE_JOBS, scheduleCommerceJobs } from '../src/maintenance'
import { Schedule } from '../src/schedule'

const REFUNDS = 'Commerce/RetryUnconfirmedRefundsJob'
const UPSELLS = 'Commerce/ReleaseStaleUpsellsJob'
const CARTS = 'Commerce/CleanupAbandonedCartsJob'

const internals = Schedule as unknown as { lockDir: string }
const lockDir = internals.lockDir
let scratch = ''

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'stacks-commerce-jobs-'))
  internals.lockDir = scratch
})
afterEach(async () => {
  await Schedule.gracefulShutdown()
  internals.lockDir = lockDir
  rmSync(scratch, { recursive: true, force: true })
})

/** What is scheduled, once the chains have settled a microtask later. */
async function scheduled(): Promise<Record<string, string | undefined>> {
  await Promise.resolve()
  return Object.fromEntries(Schedule.listJobs().map(job => [job.name, job.pattern]))
}

describe('the commerce jobs the framework schedules', () => {
  test('are shipped defaults, so every name resolves to a job', async () => {
    for (const { name } of COMMERCE_JOBS)
      expect(await resolveJobFile(name)).toBe(frameworkPath(`defaults/app/Jobs/${name}.ts`))
  })

  test('run every ten minutes, and nightly for carts', async () => {
    await scheduleCommerceJobs({ enabled: true })
    expect(await scheduled()).toEqual({ [REFUNDS]: '*/10 * * * *', [UPSELLS]: '*/10 * * * *', [CARTS]: '15 4 * * *' })
  })

  test('are not scheduled in an app without commerce', async () => {
    await scheduleCommerceJobs({ enabled: false })
    expect(await scheduled()).toEqual({})
  })

  test('leave an app that schedules one itself its own timing, under any of its names', async () => {
    for (const own of [CARTS, 'CleanupAbandonedCartsJob', 'CleanupAbandonedCarts']) {
      Schedule.job(own as never).cron('0 5 * * 0')
      await Promise.resolve()
      await scheduleCommerceJobs({ enabled: true })
      expect(await scheduled()).toEqual({ [own]: '0 5 * * 0', [REFUNDS]: '*/10 * * * *', [UPSELLS]: '*/10 * * * *' })
      await Schedule.gracefulShutdown()
    }
  })

  test('follow the app\'s own copy: its rate, or not at all', async () => {
    const own: Record<string, { rate?: string, enabled?: boolean }> = { [REFUNDS]: { rate: '*/30 * * * *' }, [CARTS]: { enabled: false } }
    await scheduleCommerceJobs({ enabled: true, jobOptions: async name => own[name] ?? {} })
    expect(await scheduled()).toEqual({ [REFUNDS]: '*/30 * * * *', [UPSELLS]: '*/10 * * * *' })
  })

  test('one copy that cannot be loaded does not stop the others', async () => {
    await scheduleCommerceJobs({ enabled: true, jobOptions: async (name) => {
      if (name === REFUNDS)
        throw new Error('syntax error')
      return {}
    } })
    expect(Object.keys(await scheduled())).toEqual([UPSELLS, CARTS])
  })

  test('app/Jobs/Commerce replaces the default', async () => {
    const file = appPath(`Jobs/${CARTS}.ts`)
    if (existsSync(file))
      throw new Error(`${file} exists; this test would overwrite it`)
    const madeDirectory = !existsSync(dirname(file))
    mkdirSync(dirname(file), { recursive: true })
    try {
      writeFileSync(file, 'export default { rate: \'0 6 * * *\', handle: () => {} }\n')
      expect(await resolveJobFile(CARTS)).toBe(file)
      await scheduleCommerceJobs({ enabled: true })
      expect((await scheduled())[CARTS]).toBe('0 6 * * *')
    }
    finally {
      rmSync(file, { force: true })
      if (madeDirectory)
        rmdirSync(dirname(file))
    }
  })

  test('never overlap with themselves, in this process or another on the machine', async () => {
    const release = Promise.withResolvers<void>()
    let runs = 0
    registerInlineJob(REFUNDS, { handle: async () => { runs++; await release.promise } } as never)
    try {
      await scheduleCommerceJobs({ enabled: true })
      await scheduled()
      const first = Schedule.runNow(REFUNDS)
      while (runs === 0)
        await Bun.sleep(5)
      // The lock another scheduler process would find.
      expect(Schedule.listLocks()).toContain(REFUNDS)
      await Schedule.runNow(REFUNDS)
      expect(runs).toBe(1)
      release.resolve()
      await first
      await Schedule.runNow(REFUNDS)
      expect(runs).toBe(2)
    }
    finally {
      release.resolve()
      unregisterInlineJob(REFUNDS)
    }
  })
})

test('runScheduler adds them after the app\'s own tasks, while the commerce feature is on', () => {
  const source = readFileSync(join(import.meta.dir, '../src/run.ts'), 'utf8')
  expect(source.indexOf('await scheduleCommerceJobs({ enabled: feature(\'commerce\') })')).toBeGreaterThan(source.indexOf('await runSchedulerInstance()'))
})
