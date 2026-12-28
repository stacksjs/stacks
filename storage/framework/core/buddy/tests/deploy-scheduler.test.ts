/**
 * Which site runs the app's scheduled work.
 *
 * `app/Scheduler.ts` is the Laravel-shaped place to declare recurring work, and
 * a deploy shipped it to a box where nothing ran it: ts-cloud installs a
 * scheduler for a site that asks for one, and nothing ever asked. Every
 * schedule any app declared was inert in production — silently, because a task
 * that never fires looks exactly like a task with nothing to do.
 *
 * Both mistakes here are quiet ones. Turning it on for every site fires every
 * job twice, which surfaces as two of every email rather than as an error.
 * Turning it on for an app that schedules nothing leaves a daemon running a
 * loop with no work in it.
 */

import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { applyScheduledWork, declaresScheduledWork } from '../src/commands/deploy'
import { describeScheduledJobs } from '../src/deploy-default-jobs'

/** An `app/Scheduler.ts` holding `body`, at a path no other test shares. */
function schedulerFile(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-scheduler-'))
  const file = join(dir, 'Scheduler.ts')

  writeFileSync(file, body)

  return file
}

/** The two-site shape this is really about: one codebase, `main` + `api`. */
const SITES = {
  main: {
    start: 'bun storage/framework/runtime/production/serve.js',
    preStart: ['bun install', './buddy migrate'],
  },
  api: { start: 'bun node_modules/@stacksjs/actions/dist/serve/api.js', preStart: ['bun install'] },
  docs: { root: 'docs' },
}

const REAL = schedulerFile(`
  export default function () {
    schedule.job('Inspire').hourly()
    schedule.command('./buddy menu:sync').daily().at('04:00')
  }
`)

describe('declaresScheduledWork', () => {
  it('is false for an app with no Scheduler.ts at all', () => {
    expect(declaresScheduledWork(join(tmpdir(), 'nothing-here', 'Scheduler.ts'))).toBe(false)
  })

  it('is false when every example is still commented out', () => {
    /*
     * The scaffold's file names `schedule.action` and `schedule.command` in its
     * commented examples. Counting those would put an always-on daemon on every
     * app that was generated and never edited.
     */
    const scaffold = schedulerFile(`
      export default function () {
        // schedule.action('CleanupTempFiles').everyFiveMinutes()
        /* schedule.command('echo hi').daily() */
      }
    `)

    expect(declaresScheduledWork(scaffold)).toBe(false)
  })

  it('is true once something is actually scheduled', () => {
    expect(declaresScheduledWork(REAL)).toBe(true)
  })

  it('counts a durable workflow, which only the scheduler resumes', () => {
    const registered = 'import { registerScheduledWorkflow } from \'./workflows\'\nexport default function () {'

    expect(declaresScheduledWork(schedulerFile(`${registered}\n registerScheduledWorkflow(orderFollowUp)\n}`))).toBe(true)
    expect(declaresScheduledWork(schedulerFile(`${registered}\n // registerScheduledWorkflow(orderFollowUp)\n}`))).toBe(false)
  })

  it('counts a scheduled notification', () => {
    const notification = 'schedule.notification({ email: \'team@example.com\' }, { body: \'Hi\' }).daily()'

    expect(declaresScheduledWork(schedulerFile(`export default () => {\n ${notification}\n}`))).toBe(true)
    expect(declaresScheduledWork(schedulerFile(`export default () => {\n // ${notification}\n}`))).toBe(false)
  })

  it('does not read a protocol-relative URL as a comment', () => {
    // `//` inside a string is not a comment, and treating it as one would eat
    // the rest of the line — including a schedule declared after it.
    const withUrl = schedulerFile(`
      export default function () {
        schedule.command('curl https://example.com/ping').daily()
      }
    `)

    expect(declaresScheduledWork(withUrl)).toBe(true)
  })
})

describe('applyScheduledWork', () => {
  it('turns the scheduler on', () => {
    const out = applyScheduledWork(SITES, REAL)

    expect(out.main.scheduler).toBe(true)
  })

  it('turns it on for exactly one site', () => {
    /*
     * One `app/Scheduler.ts` is shared by every site of a project. A scheduler
     * per site runs the same jobs that many times over — two menu imports
     * racing each other over one SQLite file, two of every email.
     */
    const on = Object.values(applyScheduledWork(SITES, REAL)).filter(site => site.scheduler)

    expect(on).toHaveLength(1)
  })

  it('picks the site that owns the database', () => {
    // The same owner the persistent-state paths pick: scheduled work writes,
    // and it should write from the site whose migrations built the schema.
    const reordered = { api: SITES.api, main: SITES.main }

    expect(applyScheduledWork(reordered, REAL).main.scheduler).toBe(true)
    expect(applyScheduledWork(reordered, REAL).api.scheduler).toBeUndefined()
  })

  it('falls back to the first app site when nothing migrates', () => {
    const noMigrations = { api: { start: 'bun serve.js', preStart: ['bun install'] } }

    expect(applyScheduledWork(noMigrations, REAL).api.scheduler).toBe(true)
  })

  it('never puts one on a static site', () => {
    // `docs` has no `start`: it is build output behind a web server, with no
    // process to schedule anything from.
    expect(applyScheduledWork(SITES, REAL).docs.scheduler).toBeUndefined()
  })

  it('runs it for the framework\'s own work, such as a profile\'s backups (stacksjs/stacks#3617)', () => {
    const empty = schedulerFile('export default function () {}')
    const on = Object.entries(applyScheduledWork(SITES, empty, true)).filter(([, site]) => site.scheduler)

    expect(on.map(([name]) => name)).toEqual(['main'])
  })

  it('installs nothing for an app that schedules nothing', () => {
    const empty = schedulerFile('export default function () {}')

    for (const site of Object.values(applyScheduledWork(SITES, empty)))
      expect(site.scheduler).toBeUndefined()
  })

  it('leaves a site that decided for itself alone', () => {
    // Explicit in both directions: an app that runs its scheduler somewhere
    // else has said so, and one that turned it off has said that too.
    const off = applyScheduledWork({ ...SITES, main: { ...SITES.main, scheduler: false } }, REAL)

    expect(off.main.scheduler).toBe(false)
    expect(off.api.scheduler).toBeUndefined()

    const elsewhere = applyScheduledWork({ ...SITES, api: { ...SITES.api, scheduler: true } }, REAL)

    expect(elsewhere.api.scheduler).toBe(true)
    expect(elsewhere.main.scheduler).toBeUndefined()
  })

  it('takes no for an answer when only the framework has work', () => {
    const empty = schedulerFile('export default function () {}')
    const off = applyScheduledWork({ ...SITES, main: { ...SITES.main, scheduler: false } }, empty, true)

    expect(off.main.scheduler).toBe(false)
    expect(off.api.scheduler).toBeUndefined()

    // Said on another site, it is still the app's answer.
    const onApi = applyScheduledWork({ ...SITES, api: { ...SITES.api, scheduler: false } }, empty, true)

    expect(onApi.main.scheduler).toBeUndefined()
  })

  it('does not mutate the sites it was given', () => {
    const sites = { main: { start: 'bun serve.js' } }

    applyScheduledWork(sites, REAL)

    expect(sites.main).not.toHaveProperty('scheduler')
  })
})

/** Ask the deploy about an app made of `files`, once per environment, in a process that started as `local`. */
async function askDeployedApp(files: Record<string, string>, environments: string[]): Promise<Record<string, unknown>> {
  const checkout = resolve(import.meta.dir, '../../../../..')
  const root = mkdtempSync(join(tmpdir(), 'stacks-deployed-jobs-'))
  try {
    for (const [file, source] of Object.entries({
      'package.json': '{ "name": "fixture" }',
      'config/app.ts': 'export default { env: process.env.APP_ENV }',
      ...files,
    })) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), source)
    }
    writeFileSync(join(root, 'ask.ts'), `
      import { applyScheduledWork } from ${JSON.stringify(join(checkout, 'storage/framework/core/buddy/src/commands/deploy.ts'))}
      import { deployedScheduledJobs } from ${JSON.stringify(join(checkout, 'storage/framework/core/buddy/src/deploy-default-jobs.ts'))}
      const answers = {}
      for (const environment of ${JSON.stringify(environments)}) {
        process.env.APP_ENV = environment
        const jobs = await deployedScheduledJobs(environment, warning => { throw new Error(warning) })
        const sites = applyScheduledWork({ main: { start: 'bun serve.js' } }, 'app/Scheduler.ts', jobs.app.length + jobs.framework.length > 0)
        answers[environment] = { scheduler: sites.main.scheduler === true, ...jobs }
      }
      await Bun.write('answers.json', JSON.stringify(answers))
      process.exit(0)
    `)
    const child = Bun.spawn([process.execPath, '--no-env-file', '--tsconfig-override', join(checkout, 'storage/framework/tsconfig.framework.json'), join(root, 'ask.ts')], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, APP_ENV: 'local' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 40_000,
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code, stdout + stderr).toBe(0)
    return await Bun.file(join(root, 'answers.json')).json()
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('deployedScheduledJobs', () => {
  /*
   * One app whose features are each on in an environment of their own, read by
   * a process that started as `local`. Every answer is therefore the deployed
   * environment's, and never the one of the machine deploying.
   */
  it('turns the scheduler on for each feature in use where the app is deployed, and for nothing else', async () => {
    const answers = await askDeployedApp({
      'config/commerce.ts': `export default { enabled: true, env: ['shop', 'recovery'], cartRecovery: process.env.APP_ENV === 'recovery' }`,
      'config/cms.ts': `export default { enabled: true, env: ['pages', 'feeds'], pages: process.env.APP_ENV === 'pages', posts: false }`,
      'config/analytics.ts': `export default { capturePageviews: process.env.APP_ENV === 'pageviews', retentionDays: process.env.APP_ENV === 'retention' ? 90 : false }`,
      'config/database.ts': `export default { default: 'sqlite', outbox: { relay: process.env.APP_ENV === 'outbox' } }`,
      'app/Jobs/Commerce/CleanupAbandonedCartsJob.ts': 'export default { enabled: false }',
    }, ['shop', 'recovery', 'pages', 'feeds', 'pageviews', 'retention', 'outbox', 'production'])

    // The carts job is the one this app turned off.
    const commerce = ['Commerce/ReleaseExpiredHoldsJob', 'Commerce/RetryUnconfirmedRefundsJob', 'Commerce/ReleaseStaleUpsellsJob']
    const running = (...framework: string[]) => ({ scheduler: framework.length > 0, app: [], framework })
    expect(answers).toEqual({
      shop: running(...commerce),
      recovery: running(...commerce, 'Commerce/DispatchAbandonedCartRecoveryJob'),
      pages: running('PublishScheduledPagesJob'),
      // The CMS without pages or posts has nothing to publish.
      feeds: running(),
      pageviews: running('Analytics/RollupDailyAnalyticsJob'),
      retention: running('Analytics/RollupDailyAnalyticsJob', 'Analytics/PruneAnalyticsEventsJob'),
      outbox: running('Database/RelayOutboxJob'),
      production: running(),
    })
  }, 45_000)

  it('turns it on for the jobs in app/Jobs that the scheduler would schedule', async () => {
    const { production } = await askDeployedApp({
      'config/cms.ts': 'export default { enabled: true, pages: true }',
      'app/Jobs/Digest.ts': `import { config } from '@stacksjs/config'\nexport default { rate: '0 8 * * *', enabled: config.app.env === 'production' }`,
      // Only the server has what this one imports.
      'app/Jobs/Import.ts': `import 'only-on-the-server'\nexport default { rate: '0 9 * * *' }`,
      // The app's copy of a default job is reported once, as the app's.
      'app/Jobs/PublishScheduledPagesJob.ts': `export default { rate: '0 * * * *' }`,
      'app/Jobs/Paused.ts': `export default { rate: '0 8 * * *', enabled: false }`,
      'app/Jobs/Dispatched.ts': 'export default { handle() {} }',
    }, ['production'])

    expect(production).toEqual({
      scheduler: true,
      app: [{ name: 'Digest', loaded: true }, { name: 'Import', loaded: false }, { name: 'PublishScheduledPagesJob', loaded: true }],
      framework: [],
    })
  }, 45_000)

  it('starts nothing for jobs that the app dispatches, pauses or keeps in a folder', async () => {
    const { production } = await askDeployedApp({
      'app/Jobs/Dispatched.ts': 'export default { handle() {} }',
      'app/Jobs/Paused.ts': `export default { rate: '0 8 * * *', enabled: false }`,
      'app/Jobs/helpers.ts': 'export const helper = 1',
      'app/Jobs/Reports/Nested.ts': `export default { rate: '0 8 * * *' }`,
    }, ['production'])

    expect(production).toEqual({ scheduler: false, app: [], framework: [] })
  }, 45_000)
})

describe('describeScheduledJobs', () => {
  it('names every job, and says which could not be read', () => {
    expect(describeScheduledJobs({ app: [{ name: 'Digest', loaded: true }, { name: 'Import', loaded: false }], framework: ['PublishScheduledPagesJob'] })).toBe(
      'the jobs in app/Jobs with a `rate` (Digest) and jobs in app/Jobs that could not be loaded here, so may have a `rate` (Import) and the framework\'s default jobs (PublishScheduledPagesJob)',
    )
  })
})
