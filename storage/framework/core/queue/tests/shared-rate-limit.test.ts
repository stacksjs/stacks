import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryCache } from '@stacksjs/cache'
import { JobReleasedError, RateLimited, resetMiddlewareStores, runJobMiddleware, ThrottlesExceptions } from '../src'

const context = { jobName: 'Mail', payload: {}, attempt: 1, maxTries: 1, queue: 'default' }

async function workers(kind: 'rate' | 'throttle', count: number): Promise<number> {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-rate-limit-'))
  try {
    const outputs = await Promise.all(Array.from({ length: count }, async () => {
      const child = Bun.spawn([process.execPath, '--conditions=development', join(import.meta.dir, 'fixtures/shared-rate-limit.ts'), join(directory, 'cache.sqlite'), kind], { stdout: 'pipe', stderr: 'pipe' })
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      expect(code, stderr).toBe(0)
      return Number(/ran=(\d+)/.exec(stdout)![1])
    }))
    return outputs.reduce((sum, ran) => sum + ran, 0)
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

afterEach(resetMiddlewareStores)

describe('job limits across workers', () => {
  test('two processes share one rate limit', async () => {
    expect(await workers('rate', 2)).toBe(10)
  }, 30_000)

  test('two processes share one exception throttle', async () => {
    const ran = await workers('throttle', 2)
    // The limit is read before a job runs and counted after it throws, so a job
    // each other worker had already started can still finish.
    expect(ran).toBeGreaterThanOrEqual(3)
    expect(ran).toBeLessThanOrEqual(4)
  }, 30_000)

  test('concurrent jobs never exceed the limit, and the window reopens', async () => {
    const store = createMemoryCache()
    const limit = RateLimited('burst', { maxAttempts: 5, decaySeconds: 1, store })
    let ran = 0
    const burst = () => Promise.allSettled(Array.from({ length: 30 }, () => runJobMiddleware([limit], context, () => { ran++ })))
    await burst()
    expect(ran).toBe(5)
    await Bun.sleep(1100)
    await burst()
    expect(ran).toBe(10)
  })

  test('a held job is released for what is left of the window', async () => {
    const limit = RateLimited('held', { maxAttempts: 1, decaySeconds: 60, store: createMemoryCache() })
    await runJobMiddleware([limit], context, () => {})
    const error = await runJobMiddleware([limit], context, () => {}).catch(caught => caught)
    expect(error).toBeInstanceOf(JobReleasedError)
    expect(error.delaySeconds).toBeGreaterThan(50)
    expect(error.delaySeconds).toBeLessThanOrEqual(60)
  })

  test('without a cache the limits still hold in this process', async () => {
    const down = async (): Promise<never> => { throw new Error('connection refused') }
    const store = { get: down, add: down, increment: down }
    let ran = 0
    const limit = RateLimited('down', { maxAttempts: 2, decaySeconds: 60, store })
    for (let i = 0; i < 5; i++)
      await runJobMiddleware([limit], context, () => { ran++ }).catch(() => {})
    expect(ran).toBe(2)

    let failures = 0
    const throttle = ThrottlesExceptions(2, 60, { store })
    for (let i = 0; i < 5; i++)
      await runJobMiddleware([throttle], context, () => { failures++; throw new Error('no') }).catch(() => {})
    expect(failures).toBe(2)
  })
})
