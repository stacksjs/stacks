import { createSqliteCache } from '@stacksjs/cache'
import { RateLimited, runJobMiddleware, ThrottlesExceptions } from '../../src'

// One of several workers counting in the same cache file.
const [path, kind] = process.argv.slice(2) as [string, 'rate' | 'throttle']
const store = createSqliteCache({ path })
const limit = kind === 'rate'
  ? RateLimited('mail-api', { maxAttempts: 10, decaySeconds: 600, store })
  : ThrottlesExceptions(3, 600, { by: 'upstream', store })
let ran = 0
for (let i = 0; i < 20; i++) {
  await runJobMiddleware([limit], { jobName: 'Mail', payload: {}, attempt: 1, maxTries: 1, queue: 'default' }, () => {
    ran++
    if (kind === 'throttle')
      throw new Error('upstream down')
  }).catch(() => {})
}
await store.close()
console.log(`ran=${ran}`)
