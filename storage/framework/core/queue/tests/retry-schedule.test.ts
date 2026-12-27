import { describe, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

/**
 * `backoffConfig` was typed, stored and scaffolded while no worker read it, and
 * nine of the declared queue events were never raised. Each driver runs the
 * same two jobs here; the fixture checks every wait and counts every event.
 */
async function run(driver: string, unitMs: number, env: Record<string, string> = {}): Promise<void> {
  await withDisposableDatabase('sqlite', async (database) => {
    const jobs = join(database.directory, 'app/Jobs')
    await mkdir(jobs, { recursive: true })
    await mkdir(join(database.directory, 'config'), { recursive: true })
    await writeFile(join(database.directory, 'config/queue.ts'), `export default { default: '${driver}', connections: { redis: { driver: 'redis', prefix: 'retry-schedule-${process.pid}', defaultDeadLetterOptions: { enabled: true }, redis: { url: process.env.REDIS_URL } } } }`)
    const backoffConfig = { strategy: 'exponential', initialDelay: 2 * unitMs, factor: 3, maxDelay: 10 * unitMs, jitter: { enabled: false } }
    // The plain backoff beside it must not count.
    await writeFile(join(jobs, 'Failing.ts'), `export default { name: 'Failing', tries: 4, backoff: 99, backoffConfig: ${JSON.stringify(backoffConfig)}, handle() { throw new Error('always') } }`)
    for (const name of ['Working', 'Abandoned'])
      await writeFile(join(jobs, `${name}.ts`), `export default { name: '${name}', tries: 1, handle() {} }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/retry-schedule.ts`, {
      cwd: database.directory,
      env: {
        ...database.env,
        APP_ENV: 'test',
        QUEUE_DRIVER: driver,
        RETRY_EXPECTED_MS: JSON.stringify([2 * unitMs, 6 * unitMs, 10 * unitMs]),
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
        AWS_ACCOUNT_ID: '000000000000',
        ...env,
      },
      envFile: false,
      preload: [],
      timeoutMs: 40_000,
    }), `retry schedule OK (${driver})`)
  })
}

describe('retry delays and events', () => {
  test('database', () => run('database', 1000), 50_000)
  test('memory', () => run('memory', 10), 50_000)
  test('sqs', () => run('sqs', 1000), 50_000)
  test('redis, without a server', () => run('redis', 10, { RETRY_FAKE_REDIS: '1' }), 50_000)
  test.skipIf(!process.env.REDIS_URL)('redis, against REDIS_URL', () => run('redis', 200, { REDIS_URL: process.env.REDIS_URL! }), 50_000)
})
