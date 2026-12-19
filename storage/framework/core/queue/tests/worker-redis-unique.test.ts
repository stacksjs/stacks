import { test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

/*
 * stacksjs/stacks#3571: the Redis worker releases unique locks like the
 * database worker, in a child process against the Redis at REDIS_URL. The
 * lock table lives in the app's database (SQLite here).
 */
test.skipIf(!process.env.REDIS_URL)('redis: unique locks and batch outcomes follow terminal attempts', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    await mkdir(join(database.directory, 'app/Jobs'), { recursive: true })
    await mkdir(join(database.directory, 'config'), { recursive: true })
    await writeFile(join(database.directory, 'config/queue.ts'), `export default { default: 'redis', batching: { driver: 'database' }, connections: { redis: { driver: 'redis', prefix: 'unique-${process.pid}', redis: { url: process.env.REDIS_URL } } } }`)
    await writeFile(join(database.directory, 'app/Jobs/QuickJob.ts'), `export default { name: 'QuickJob', tries: 1, async handle(payload) { globalThis.recordRedisUnique('quick:' + payload.n) } }`)
    await writeFile(join(database.directory, 'app/Jobs/FlakyJob.ts'), `let attempt = 0\nexport default { name: 'FlakyJob', tries: 2, backoff: 1, async handle() { attempt++; globalThis.recordRedisUnique('flaky:' + attempt); await Bun.sleep(300); throw new Error('flaky ' + attempt) } }`)
    await writeFile(join(database.directory, 'app/Jobs/RetryMember.ts'), `let attempt = 0
export default { name: 'RetryMember', async handle() {
  globalThis.recordRedisUnique('member:' + ++attempt)
  if (attempt === 1) throw new Error('retry member')
} }`)
    await writeFile(join(database.directory, 'app/Jobs/SlowJob.ts'), `export default { name: 'SlowJob', tries: 1, async handle() { globalThis.recordRedisUnique('slow:start'); await globalThis.slowGate } }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/worker-redis-unique.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', APP_KEY: `base64:${Buffer.alloc(32, 0x11).toString('base64')}`, QUEUE_DRIVER: 'redis', REDIS_URL: process.env.REDIS_URL! },
      envFile: false,
      preload: [],
      timeoutMs: 60_000,
    }), 'redis unique OK')
  })
}, 90_000)
