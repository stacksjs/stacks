import { test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

/*
 * stacksjs/stacks#3572: a job's own `lease`, in a child process with a
 * disposable SQLite queue. The default reservation TTL is two seconds and the
 * sweep runs every second.
 */
test('a job is judged by its own lease, longer or shorter than the default', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    const jobs = join(database.directory, 'app/Jobs')
    await mkdir(jobs, { recursive: true })
    const define = (name: string, body: string, extra = ''): Promise<void> =>
      writeFile(join(jobs, `${name}.ts`), `export default { name: '${name}', tries: 1${extra}, async handle() { globalThis.recordLeaseJob('${name}'); ${body} } }`)
    await define('LongLeaseJob', 'await Bun.sleep(8_000)', ', lease: { ttlSeconds: 9 }')
    await define('QuickJob', '')
    await define('OrphanLeased', '')
    await define('OrphanDefault', '')
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/worker-job-lease.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database', STACKS_QUEUE_RESERVATION_TTL_SEC: '2', STACKS_QUEUE_SWEEP_INTERVAL_SEC: '1' },
      envFile: false,
      preload: [],
      timeoutMs: 75_000,
    }), 'worker job lease OK')
  })
}, 90_000)
