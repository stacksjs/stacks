import { expect, test } from 'bun:test'
import { RedisClient } from 'bun'

const redisUrl = process.env.STACKS_TEST_REDIS_URL

/** Start one API process and wait for the port it prints. */
async function start(prefix: string): Promise<{ url: string, stop: () => void }> {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/throttle-shared-server.ts`], {
    env: { ...process.env, APP_ENV: 'test', STACKS_RATE_LIMIT_SCALE: '1', THROTTLE_SHARED_REDIS_URL: redisUrl!, THROTTLE_SHARED_PREFIX: prefix },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const reader = child.stdout.getReader()
  let seen = ''
  const deadline = Date.now() + 20_000
  while (!/PORT (\d+)/.test(seen)) {
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`the API process did not start: ${seen}${await new Response(child.stderr).text()}`)
    }
    const { value, done } = await reader.read()
    if (done)
      throw new Error(`the API process exited: ${seen}${await new Response(child.stderr).text()}`)
    seen += new TextDecoder().decode(value)
  }
  return { url: `http://127.0.0.1:${seen.match(/PORT (\d+)/)![1]}/shared-throttle`, stop: () => child.kill() }
}

/*
 * The Throttle middleware counted in bun-router's in-process limiter, so
 * behind two processes a client got the whole budget from each. With a Redis
 * cache it now counts there, as route `.rateLimit()` already did.
 */
test.skipIf(!redisUrl)('a throttle budget holds across two processes sharing the Redis cache', async () => {
  const prefix = `stacks:test:throttle:${process.pid}:${crypto.randomUUID()}`
  const [one, two] = await Promise.all([start(prefix), start(prefix)])
  try {
    const statuses: number[] = []
    for (const url of [one.url, two.url, one.url, two.url, one.url])
      statuses.push((await fetch(url)).status)
    // 3 per minute in all, not 3 from each process.
    expect(statuses).toEqual([200, 200, 200, 429, 429])
    const refused = await fetch(two.url)
    expect(refused.headers.get('x-ratelimit-limit')).toBe('3')
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
  }
  finally {
    one.stop()
    two.stop()
    const client = new RedisClient(redisUrl!)
    try {
      for (const key of await client.send('KEYS', [`${prefix}:*`]) as string[])
        await client.del(key)
    }
    finally { client.close() }
  }
}, 60_000)
