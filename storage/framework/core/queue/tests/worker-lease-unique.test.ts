import { test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

/*
 * stacksjs/stacks#3571 (unique jobs) and #3572 (lease heartbeat), in a child
 * process with a disposable SQLite queue: the reservation TTL is cut to three
 * seconds and the sweep to one, and the job runs for about ten.
 */
test('a unique job queues once, and a job longer than the reservation TTL runs once', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    await mkdir(join(database.directory, 'app/Jobs'), { recursive: true })
    await writeFile(join(database.directory, 'app/Jobs/LongJob.ts'), `export default { name: 'LongJob', tries: 1, async handle() { globalThis.recordLeaseJob(); await Bun.sleep(10_000) } }`)
    await writeFile(join(database.directory, 'app/Jobs/DelayedJob.ts'), `export default { name: 'DelayedJob', handle() {} }`)
    await writeFile(join(database.directory, 'app/Jobs/FailsOnce.ts'), `export default { name: 'FailsOnce', tries: 2, backoff: 5000, handle() { throw new Error('try later') } }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/worker-lease-unique.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database', STACKS_QUEUE_RESERVATION_TTL_SEC: '3', STACKS_QUEUE_SWEEP_INTERVAL_SEC: '1' },
      envFile: false,
      preload: [],
      timeoutMs: 45_000,
    }), 'worker lease and unique OK')
  })
}, 60_000)
