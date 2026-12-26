import { test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

const queueSource = join(import.meta.dir, '../src/index.ts')

test('the database worker bounds crashes and throttled failures, and refills its slots', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    const jobs = join(database.directory, 'app/Jobs')
    await mkdir(jobs, { recursive: true })
    const define = (name: string, body: string): Promise<void> => writeFile(join(jobs, `${name}.ts`), body)
    await define('CrashedOnce', `export default { name: 'CrashedOnce', tries: 1, handle() { recordRun('CrashedOnce') } }`)
    await define('AlwaysCrashes', `export default { name: 'AlwaysCrashes', tries: 1, handle() { recordRun('AlwaysCrashes') } }`)
    await define('Throttled', `import { ThrottlesExceptions } from ${JSON.stringify(queueSource)}
export default { name: 'Throttled', middleware: [ThrottlesExceptions(10, 60, { backoff: 0 })], handle() { recordRun('Throttled'); throw new Error('upstream down') } }`)
    await define('HeldBack', `let held = 0, ran = 0
export default { name: 'HeldBack', middleware: [async (job, next) => { if (held++ < 6) job.release(0); else await next() }], handle() { recordRun('HeldBack'); if (++ran === 1) throw new Error('once') } }`)
    await define('Slow', `export default { name: 'Slow', async handle() { await slowGate; recordRun('Slow:done') } }`)
    await define('Quick', `export default { name: 'Quick', handle() { recordRun('Quick') } }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/worker-recovery.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database' },
      envFile: false,
      preload: [],
      timeoutMs: 40_000,
    }), 'worker recovery OK')
  })
}, 50_000)

for (const connection of ['redis', 'sqs'] as const) {
  test(`${connection}: failures are recorded with their connection and retried onto it`, async () => {
    await withDisposableDatabase('sqlite', async (database) => {
      await mkdir(join(database.directory, 'config'), { recursive: true })
      await mkdir(join(database.directory, 'app/Jobs'), { recursive: true })
      await writeFile(join(database.directory, 'config/queue.ts'), `export default { default: '${connection}', connections: { redis: { driver: 'redis', redis: { url: 'redis://127.0.0.1:1' } }, sqs: { driver: 'sqs' } }, batching: { driver: 'database' } }`)
      await writeFile(join(database.directory, 'app/Jobs/Failing.ts'), `export default { name: 'Failing', tries: 2, timeout: 7, backoff: 9, handle() { throw new Error('no luck') } }`)
      await writeFile(join(database.directory, 'app/Jobs/HeldBack.ts'), `export default { name: 'HeldBack', middleware: [job => job.release(30)], handle() {} }`)
      assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/requeue-connection.ts`, {
        cwd: database.directory,
        env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: connection },
        envFile: false,
        preload: [],
        timeoutMs: 40_000,
      }), 'requeue connection OK')
    })
  }, 50_000)
}
