import { test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

test('chains and batches survive a queue that refuses a job, and keep encrypted steps encrypted', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    await mkdir(join(database.directory, 'app/Jobs'), { recursive: true })
    await writeFile(join(database.directory, 'app/Jobs/PlainStep.ts'), `export default { name: 'PlainStep', queue: 'plain', handle(payload) { recordStep('PlainStep', payload) } }`)
    await writeFile(join(database.directory, 'app/Jobs/SecretStep.ts'), `export default { name: 'SecretStep', queue: 'secret', encrypted: true, handle(payload) { recordStep('SecretStep', payload) } }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/chain-batch-delivery.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', APP_KEY: `base64:${Buffer.alloc(32, 0x11).toString('base64')}`, QUEUE_DRIVER: 'database' },
      envFile: false,
      preload: [],
      timeoutMs: 30_000,
    }), 'chain batch delivery OK')
  })
}, 40_000)
