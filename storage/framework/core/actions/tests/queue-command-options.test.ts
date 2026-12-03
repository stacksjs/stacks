import { expect, test } from 'bun:test'
import { buddyOptionArgs, parseArgv } from '@stacksjs/cli'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { queueActionOptions } from '../src/queue/options'

test('queue actions preserve Buddy values in both argument forms', () => {
  const expected = { queue: '01=mail queue', id: '003', for: '120', force: 'true' }
  expect(queueActionOptions(buddyOptionArgs({ queue: expected.queue, id: expected.id, for: 120, force: true }))).toEqual(expected)
  expect(queueActionOptions(['--queue=01=mail queue', '--id=003', '--for=120', '--force'])).toEqual(expected)
  expect(queueActionOptions(['-q', 'delivery-refunds'])).toEqual({ queue: 'delivery-refunds' })
  expect(queueActionOptions(['-q=delivery-refunds'])).toEqual({ queue: 'delivery-refunds' })
  expect(queueActionOptions(['--q', 'delivery-refunds', '--queue', 'delivery-refunds'])).toEqual({ queue: 'delivery-refunds' })
  expect(queueActionOptions(['--force=false'])).toEqual({ force: 'false' })
  expect(() => queueActionOptions(['--queue', '--force'])).toThrow('--queue requires a value')
  expect(() => queueActionOptions(['-q'])).toThrow('--queue requires a value')
  expect(() => queueActionOptions(['--queue='])).toThrow('--queue requires a value')
  expect(() => queueActionOptions(['-q='])).toThrow('--queue requires a value')
  expect(parseArgv(['--number=3', '--flag=false']).options).toEqual({ number: 3, flag: false })
  // queue:unlock forwards the job and its lock key verbatim (stacksjs/stacks#3571).
  expect(queueActionOptions(buddyOptionArgs({ name: 'RebuildIndex', key: '007' }))).toEqual({ name: 'RebuildIndex', key: '007' })
  expect(() => queueActionOptions(['--name', 'RebuildIndex', '--key'])).toThrow('--key requires a value')
})

test('queue work action exits non-zero with a validation error when --queue has no value', async () => {
  const workEntry = new URL('../src/queue/work.ts', import.meta.url).pathname
  for (const args of [['--queue'], ['-q'], ['--queue=']]) {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--config=/dev/null', workEntry, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exitCode).not.toBe(0)
    expect(`${stdout}\n${stderr}`).toContain('--queue requires a value')
  }
})

test('real queue actions pause, resume, clear and retry only the requested identities', async () => {
  await withDisposableDatabase('sqlite', async database => {
    const result = await runIsolated(`${import.meta.dir}/fixtures/queue-command-options.ts`, {
      cwd: database.directory, env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database' },
      envFile: false, preload: [], timeoutMs: 20000,
    })
    assertIsolatedOk(result, 'scoped queue controls preserve unrelated jobs')
  })
}, 30000)
