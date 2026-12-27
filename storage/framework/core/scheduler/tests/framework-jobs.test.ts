import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { appPath, frameworkPath } from '@stacksjs/path'
import { registerInlineJob, resolveJobFile, unregisterInlineJob } from '@stacksjs/queue'
import type { FrameworkJobUses } from '../src/maintenance'
import { FRAMEWORK_JOBS, frameworkJobUses, neededFrameworkJobs, scheduleFrameworkJobs } from '../src/maintenance'
import { Schedule } from '../src/schedule'

const REFUNDS = 'Commerce/RetryUnconfirmedRefundsJob'
const UPSELLS = 'Commerce/ReleaseStaleUpsellsJob'
const CARTS = 'Commerce/CleanupAbandonedCartsJob'
const HOLDS = 'Commerce/ReleaseExpiredHoldsJob'
const RECOVERY = 'Commerce/DispatchAbandonedCartRecoveryJob'
const PUBLISH = 'PublishScheduledPagesJob'
const OUTBOX = 'Database/RelayOutboxJob'
const WORKFLOWS = 'Workflows/ResumeSleepingWorkflowsJob'
const ROLLUP = 'Analytics/RollupDailyAnalyticsJob'
const PRUNE = 'Analytics/PruneAnalyticsEventsJob'

/** Nothing in use, but for what a test names. */
function using(uses: Partial<FrameworkJobUses> = {}): FrameworkJobUses {
  return { commerce: false, cartRecovery: false, cms: false, outboxRelay: false, analyticsRollup: false, analyticsPrune: false, ...uses }
}
const commerce = using({ commerce: true })

const internals = Schedule as unknown as { lockDir: string }
const lockDir = internals.lockDir
let scratch = ''

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'stacks-framework-jobs-'))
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
  // Always scheduled; its own tests are below.
  return Object.fromEntries(Schedule.listJobs().filter(job => job.name !== WORKFLOWS).map(job => [job.name, job.pattern]))
}

describe('the commerce jobs the framework schedules', () => {
  test('are shipped defaults, so every name resolves to a job', async () => {
    for (const { name } of FRAMEWORK_JOBS)
      expect(await resolveJobFile(name)).toBe(frameworkPath(`defaults/app/Jobs/${name}.ts`))
  })

  test('run every few minutes, and nightly for carts', async () => {
    await scheduleFrameworkJobs({ uses: commerce })
    expect(await scheduled()).toEqual({ [HOLDS]: '*/5 * * * *', [REFUNDS]: '*/10 * * * *', [UPSELLS]: '*/10 * * * *', [CARTS]: '15 4 * * *' })
  })

  test('are not scheduled in an app without commerce', async () => {
    await scheduleFrameworkJobs({ uses: using() })
    expect(await scheduled()).toEqual({})
  })

  test('leave an app that schedules one itself its own timing, under any of its names', async () => {
    for (const own of [CARTS, 'CleanupAbandonedCartsJob', 'CleanupAbandonedCarts']) {
      Schedule.job(own as never).cron('0 5 * * 0')
      await Promise.resolve()
      await scheduleFrameworkJobs({ uses: commerce })
      expect(await scheduled()).toEqual({ [HOLDS]: '*/5 * * * *', [own]: '0 5 * * 0', [REFUNDS]: '*/10 * * * *', [UPSELLS]: '*/10 * * * *' })
      await Schedule.gracefulShutdown()
    }
  })

  test('follow the app\'s own copy: its rate, or not at all', async () => {
    const own: Record<string, { rate?: string, enabled?: boolean }> = { [REFUNDS]: { rate: '*/30 * * * *' }, [CARTS]: { enabled: false } }
    await scheduleFrameworkJobs({ uses: commerce, jobOptions: async name => own[name] ?? {} })
    expect(await scheduled()).toEqual({ [HOLDS]: '*/5 * * * *', [REFUNDS]: '*/30 * * * *', [UPSELLS]: '*/10 * * * *' })
  })

  test('one copy that cannot be loaded does not stop the others', async () => {
    await scheduleFrameworkJobs({ uses: commerce, jobOptions: async (name) => {
      if (name === REFUNDS)
        throw new Error('syntax error')
      return {}
    } })
    expect(Object.keys(await scheduled())).toEqual([HOLDS, UPSELLS, CARTS])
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
      await scheduleFrameworkJobs({ uses: commerce })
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
      await scheduleFrameworkJobs({ uses: commerce })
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

describe('the other default jobs', () => {
  const alone: Array<[keyof FrameworkJobUses, string, string]> = [
    ['cms', PUBLISH, '* * * * *'],
    ['outboxRelay', OUTBOX, '* * * * *'],
    ['cartRecovery', RECOVERY, '0 * * * *'],
    ['analyticsRollup', ROLLUP, '0 1 * * *'],
    ['analyticsPrune', PRUNE, '30 2 * * *'],
  ]

  for (const [use, name, rate] of alone) {
    test(`${name} runs only while ${use} is in use`, async () => {
      await scheduleFrameworkJobs({ uses: using({ [use]: true }) })
      expect(await scheduled()).toEqual({ [name]: rate })
    })

    test(`${name} leaves an app that schedules it alone, whichever name it used`, async () => {
      const short = name.slice(name.lastIndexOf('/') + 1).replace(/Job$/, '')
      Schedule.job(short as never).cron('7 7 * * *')
      await scheduled()
      await scheduleFrameworkJobs({ uses: using({ [use]: true }) })
      expect(await scheduled()).toEqual({ [short]: '7 7 * * *' })
    })

    test(`${name} follows the app's copy`, async () => {
      await scheduleFrameworkJobs({ uses: using({ [use]: true }), jobOptions: async () => ({ enabled: false }) })
      expect(await scheduled()).toEqual({})
      await scheduleFrameworkJobs({ uses: using({ [use]: true }), jobOptions: async () => ({ rate: '9 9 * * *' }) })
      expect((await scheduled())[name]).toBe('9 9 * * *')
    })
  }

  test('the analytics jobs follow the UTC day a rollup covers, and a rate of the app its own zone', async () => {
    const zones = async () => {
      await scheduled()
      return Object.fromEntries(Schedule.listJobs().map(job => [job.name, job.timezone]))
    }
    await scheduleFrameworkJobs({ uses: using({ analyticsRollup: true, analyticsPrune: true }), jobOptions: async name => name === PRUNE ? { rate: '0 5 * * *' } : {} })
    const found = await zones()
    expect(found[ROLLUP]).toBe('UTC')
    expect(found[PRUNE]).toBe(found[WORKFLOWS]!)
  })

  test('the workflow job runs once a workflow is registered, and not before', async () => {
    const { getScheduledWorkflowRegistry, registerScheduledWorkflow } = await import('../../../defaults/app/Jobs/Workflows/ResumeSleepingWorkflowsJob')
    let runs = 0
    registerInlineJob(WORKFLOWS, { handle: () => { runs++ } } as never)
    try {
      await scheduleFrameworkJobs({ uses: using() })
      await Promise.resolve()
      await Schedule.runNow(WORKFLOWS)
      expect(runs).toBe(0)
      registerScheduledWorkflow({ name: 'order-followup' } as never)
      await Schedule.runNow(WORKFLOWS)
      expect(runs).toBe(1)
    }
    finally {
      getScheduledWorkflowRegistry().delete('order-followup')
      unregisterInlineJob(WORKFLOWS)
    }
  })
})

describe('which features are in use', () => {
  const on = { commerce: true, cms: true }

  test('nothing that emails, deletes or takes messages is on until the app asks', () => {
    expect(frameworkJobUses({}, on)).toEqual(using({ commerce: true, cms: true }))
    expect(frameworkJobUses(undefined, { commerce: false, cms: false })).toEqual(using())
  })

  test('cart recovery needs commerce as well', () => {
    const config = { commerce: { cartRecovery: true } }
    expect(frameworkJobUses(config, on).cartRecovery).toBe(true)
    expect(frameworkJobUses(config, { commerce: false, cms: false }).cartRecovery).toBe(false)
  })

  test('the outbox relay follows database.outbox.relay', () => {
    expect(frameworkJobUses({ database: { outbox: { relay: true } } }, on).outboxRelay).toBe(true)
    expect(frameworkJobUses({ database: { outbox: {} } }, on).outboxRelay).toBe(false)
  })

  test('captured pageviews are summed up, and deleted only with a retention', () => {
    const analytics = (config: object) => {
      const { analyticsRollup, analyticsPrune } = frameworkJobUses({ analytics: config }, on)
      return { analyticsRollup, analyticsPrune }
    }
    expect(analytics({ capturePageviews: true })).toEqual({ analyticsRollup: true, analyticsPrune: false })
    expect(analytics({ capturePageviews: true, retentionDays: false })).toEqual({ analyticsRollup: true, analyticsPrune: false })
    expect(analytics({ retentionDays: 30 })).toEqual({ analyticsRollup: true, analyticsPrune: true })
  })
})

describe('the jobs that are reason enough to run a scheduler', () => {
  test('none, in an app that uses none of the features', async () => {
    expect(await neededFrameworkJobs({ uses: using() })).toEqual([])
  })

  for (const use of Object.keys(using()) as Array<keyof FrameworkJobUses>) {
    test(`${use}: exactly the ones the scheduler goes on to schedule`, async () => {
      const uses = using({ [use]: true })
      const needed = await neededFrameworkJobs({ uses })
      expect(needed.length).toBeGreaterThan(0)
      await scheduleFrameworkJobs({ uses })
      expect(Object.keys(await scheduled())).toEqual(needed)
    })
  }

  test('not one the app turned off', async () => {
    const off = (names: string[]) => ({ uses: commerce, jobOptions: async (name: string) => ({ enabled: !names.includes(name) }) })
    expect(await neededFrameworkJobs(off([HOLDS, CARTS]))).toEqual([REFUNDS, UPSELLS])
    expect(await neededFrameworkJobs(off([HOLDS, CARTS, REFUNDS, UPSELLS]))).toEqual([])
  })

  test('one whose copy cannot be loaded here still counts', async () => {
    const jobOptions = async (): Promise<never> => { throw new ReferenceError('Job is not defined') }
    expect(await neededFrameworkJobs({ uses: using({ cms: true }), jobOptions })).toEqual([PUBLISH])
  })

  test('the workflows job only as a copy of the app\'s own', async () => {
    const file = appPath(`Jobs/${WORKFLOWS}.ts`)
    if (existsSync(file))
      throw new Error(`${file} exists; this test would overwrite it`)
    const madeDirectory = !existsSync(dirname(file))
    mkdirSync(dirname(file), { recursive: true })
    try {
      writeFileSync(file, 'export default { handle: () => {} }\n')
      expect(await neededFrameworkJobs({ uses: using() })).toEqual([WORKFLOWS])
    }
    finally {
      rmSync(file, { force: true })
      if (madeDirectory)
        rmdirSync(dirname(file))
    }
  })
})

test('runScheduler adds them after the app\'s own tasks, from the config of the app', () => {
  const source = readFileSync(join(import.meta.dir, '../src/run.ts'), 'utf8')
  const own = source.indexOf('await runSchedulerInstance()')
  expect(own).toBeGreaterThan(-1)
  expect(source.indexOf('await scheduleFrameworkJobs({ uses: await appJobUses() })')).toBeGreaterThan(own)
})
