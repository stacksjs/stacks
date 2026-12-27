import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

// An app that migrated none of the tables these jobs work on.
const file = join(tmpdir(), `stacks-no-job-tables-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = file
process.env.APP_ENV = 'test'
process.on('exit', () => rmSync(file, { force: true }))

const { config } = await import('@stacksjs/config')
const { ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { db } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: file, prefix: '' } } } })

const { DatabaseWorkflowStore, Workflow } = await import('@stacksjs/queue')
const jobs = '../../../../defaults/app/Jobs'
const load = async (name: string) => (await import(`${jobs}/${name}`)).default as { handle: (payload?: unknown) => Promise<unknown> }

const settings = config as unknown as Record<string, unknown>
settings.cms = { enabled: true }
settings.analytics = { retentionDays: 30 }
Workflow.setDefaultStore(new DatabaseWorkflowStore())
process.env.CART_RECOVERY_SECRET = 'fixture'

const printed: unknown[] = []
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream)
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    printed.push(String(chunk))
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest)
  }) as typeof stream.write
}
for (const method of ['log', 'info', 'warn', 'error'] as const) {
  // eslint-disable-next-line no-console
  console[method] = (...args: unknown[]) => { printed.push(args) }
}

for (const name of [
  'PublishScheduledPagesJob',
  'Database/RelayOutboxJob',
  'Workflows/ResumeSleepingWorkflowsJob',
  'Commerce/ReleaseExpiredHoldsJob',
  'Commerce/DispatchAbandonedCartRecoveryJob',
  'Analytics/RollupDailyAnalyticsJob',
  'Analytics/PruneAnalyticsEventsJob',
]) {
  test(`${name} does nothing without its tables, says nothing, and creates none`, async () => {
    const job = await load(name)
    printed.length = 0
    expect(await job.handle()).toMatchObject({ skipped: true })
    await Bun.sleep(20)
    expect(printed).toEqual([])
    expect(await db.unsafe('SELECT name FROM sqlite_master WHERE type = \'table\'').execute()).toEqual([])
  })
}
