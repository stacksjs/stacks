import { queue } from '@stacksjs/config'
import { resolveQueueDriver } from '@stacksjs/queue'

/** Mirror the queue's batch store selection before checking for SQL migrations. */
export function batchStore(
  configured: string | undefined = queue?.batching?.driver,
  driver?: string,
): 'database' | 'redis' {
  if (configured === 'redis' || configured === 'database')
    return configured

  return (driver ?? resolveQueueDriver()) === 'redis' ? 'redis' : 'database'
}
