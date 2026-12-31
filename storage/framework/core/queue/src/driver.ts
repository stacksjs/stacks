import type { AppEnvironment } from '@stacksjs/env'
import { config, overrides } from '@stacksjs/config/runtime'
import { env } from '@stacksjs/env'

export type QueueDriver = 'sync' | 'database' | 'redis' | 'memory' | 'sqs'

const ALLOWED_DRIVERS: ReadonlySet<string> = new Set(['sync', 'database', 'redis', 'memory', 'sqs'])

function configuredQueueDriver(production: boolean): string | undefined {
  const configured = (config as { queue?: { default?: string } } | undefined)?.queue?.default
  if (!configured)
    return undefined
  // Framework defaults set `queue.default = 'sync'`; in production without an
  // explicit user override, let the production fallback select `'database'`.
  const explicitOverride = (overrides as { queue?: { default?: string } } | undefined)?.queue?.default
  if (production && configured === 'sync' && explicitOverride !== 'sync')
    return undefined

  return configured
}

/** One driver policy for dispatchers and workers, including production durability. */
// eslint-disable-next-line ts/no-empty-object-type
export function resolveQueueDriver(driver?: QueueDriver | (string & {}), environment: AppEnvironment | undefined = env.APP_ENV): QueueDriver {
  const production = environment === 'production'
  const effectiveDriver = driver !== undefined
    ? driver
    : (env.QUEUE_DRIVER || configuredQueueDriver(production))
  const selected = effectiveDriver || (production ? 'database' : 'sync')
  if (!ALLOWED_DRIVERS.has(selected))
    throw new Error(['beanstalkd'].includes(selected)
      ? `[queue] Driver "${selected}" is not implemented yet. Set QUEUE_DRIVER to one of: redis, database, sqs, memory, sync.`
      : `[queue] Unknown QUEUE_DRIVER "${selected}". Allowed values: redis, database, sqs, memory, sync.`)
  if (production && (selected === 'sync' || selected === 'memory'))
    throw new Error(`[queue] Production requires a durable database, redis, or sqs queue; "${selected}" is not durable across process restarts.`)

  return selected as QueueDriver
}

/** A delayed sync dispatch waits inline. Explicit dispatchNow calls bypass it. */
export async function waitForSyncDelay(seconds?: number): Promise<void> {
  if (seconds && seconds > 0)
    await new Promise(resolve => setTimeout(resolve, seconds * 1000))
}
