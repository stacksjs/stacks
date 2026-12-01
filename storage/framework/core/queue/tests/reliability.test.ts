import { assertIsolatedOk, runIsolated, withDisposableDatabase } from '@stacksjs/testing'
import { test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

for (const scenario of ['process-concurrency', 'dead-letter', 'scheduled-dispatch', 'circuit', 'poison', 'quarantine-hashes', 'concurrent-delete-without-circuit-table'] as const) {
  test(`${scenario} retains queue reliability under concurrency and failure`, async () => {
    await withDisposableDatabase('sqlite', async (database) => {
      if (scenario === 'concurrent-delete-without-circuit-table') {
        await mkdir(join(database.directory, 'app/Jobs'), { recursive: true })
        await writeFile(
          join(database.directory, 'app/Jobs/ConcurrentDrainJob.ts'),
          `export default { name: 'ConcurrentDrainJob', tries: 1, async handle(payload: { seq: number }) { await (globalThis as any).__onConcurrentDrainJob(payload) } }\n`,
        )
      }
      const result = await runIsolated(`${import.meta.dir}/fixtures/reliability.ts`, {
        cwd: scenario === 'concurrent-delete-without-circuit-table' ? database.directory : undefined,
        env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database', QUEUE_RELIABILITY_SCENARIO: scenario },
        envFile: false,
        preload: [],
        timeoutMs: 30_000,
      })
      assertIsolatedOk(result, `${scenario} OK`)
    })
  }, 40_000)
}
