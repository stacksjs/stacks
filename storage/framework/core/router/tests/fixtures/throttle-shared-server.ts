/**
 * One API process for `throttle-shared-store.test.ts`: serves a throttled
 * route with the Redis cache configured, prints its port, and stays up until
 * killed. Two of these must share one budget.
 */
import { config, overridesReady } from '@stacksjs/config'
// Importing the middleware registers it as `throttle`, as the app's middleware loader does.
import '../../../../defaults/app/Middleware/Throttle'
import { resetSharedRateLimitStorage } from '../../src/security-settings'
import { createStacksRouter } from '../../src/stacks-router'

const url = process.env.THROTTLE_SHARED_REDIS_URL
const prefix = process.env.THROTTLE_SHARED_PREFIX
if (!url || !prefix)
  throw new Error('THROTTLE_SHARED_REDIS_URL and THROTTLE_SHARED_PREFIX are required')

// The app's config loads in the background; let it land so it cannot replace these.
await overridesReady
const cache = config.cache as { driver?: string, prefix?: string, drivers: { redis?: { url?: string } } }
cache.driver = 'redis'
cache.prefix = prefix
cache.drivers.redis = { ...cache.drivers.redis, url }
resetSharedRateLimitStorage()

const router = createStacksRouter({ autoDiscoverRoutes: false })
router.get('/shared-throttle', () => ({ pid: process.pid })).middleware('throttle:3,1')
const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
console.log(`PORT ${server.port}`)
