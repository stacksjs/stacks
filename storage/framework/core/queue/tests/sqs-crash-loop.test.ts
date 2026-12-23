import { test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

test('an SQS job that keeps killing its worker is recorded as failed, and a rate-limited one is not', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    const jobs = join(database.directory, 'app/Jobs')
    await mkdir(jobs, { recursive: true })
    for (const name of ['Crasher', 'Recovering'])
      await writeFile(join(jobs, `${name}.ts`), `export default { name: '${name}', tries: 1, handle() { recordRun('${name}') } }`)
    await writeFile(join(jobs, 'HeldBack.ts'), `let held = 0
export default { name: 'HeldBack', tries: 1, middleware: [async (job, next) => { if (held++ < 9) job.release(0); else await next() }], handle() { recordRun('HeldBack') } }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/sqs-crash-loop.ts`, {
      cwd: database.directory,
      env: {
        ...database.env,
        APP_ENV: 'test',
        QUEUE_DRIVER: 'sqs',
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
        AWS_ACCOUNT_ID: '000000000000',
      },
      envFile: false,
      preload: [],
      timeoutMs: 40_000,
    }), 'sqs crash loop OK')
  })
}, 50_000)
