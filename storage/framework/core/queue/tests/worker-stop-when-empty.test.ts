import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { redisJobsLeft } from '../src/worker'

test('a worker told to stop at an empty queue works off follow-ups and retries first', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    const jobs = join(database.directory, 'app/Jobs')
    await mkdir(jobs, { recursive: true })
    const define = (name: string, body: string): Promise<void> => writeFile(join(jobs, `${name}.ts`), `export default { name: '${name}', ${body} }`)
    await define('Parent', `async handle() { recordRun('Parent'); await Bun.sleep(300); await queueFollowUp() }`)
    await define('StartsQueue', `async handle() { recordRun('StartsQueue'); await startQueue() }`)
    await define('FollowUp', `handle() { recordRun('FollowUp') }`)
    await writeFile(join(jobs, 'FailsOnce.ts'), `let ran = 0
export default { name: 'FailsOnce', handle() { recordRun('FailsOnce'); if (++ran === 1) throw new Error('once') } }`)
    for (const name of ['Quick', 'Later', 'Elsewhere', 'OtherQueue'])
      await define(name, `handle() { recordRun('${name}') }`)
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/worker-stop-when-empty.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database' },
      envFile: false,
      preload: [],
      timeoutMs: 40_000,
    }), 'stop when empty OK')
  })
}, 50_000)

test('a Redis queue has work left while a job is due, running, or waiting for its next try', async () => {
  const queue = (counts: Record<string, number>, delayed: Array<{ attemptsMade?: number, data?: unknown }> = []) => ({ getJobCounts: async () => counts, getJobs: async () => delayed })
  expect(await redisJobsLeft(queue({ waiting: 0, active: 0, delayed: 0 }))).toBe(false)
  expect(await redisJobsLeft(queue({ waiting: 1 }))).toBe(true)
  expect(await redisJobsLeft(queue({ active: 1 }))).toBe(true)
  expect(await redisJobsLeft(queue({ delayed: 1 }, [{ attemptsMade: 0 }]))).toBe(false)
  expect(await redisJobsLeft(queue({ delayed: 2 }, [{ attemptsMade: 0 }, { attemptsMade: 1 }]))).toBe(true)
  // One a worker put back, held back before it ran or after a try: a copy with no tries of its own.
  expect(await redisJobsLeft(queue({ delayed: 1 }, [{ attemptsMade: 0, data: { jobName: 'Held', _queueAttemptsMade: 0 } }]))).toBe(true)
  expect(await redisJobsLeft(queue({ delayed: 1 }, [{ attemptsMade: 0, data: '{"jobName":"Held","_queueAttemptsMade":1}' }]))).toBe(true)
})
