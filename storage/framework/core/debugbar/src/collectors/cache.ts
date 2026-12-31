import type { Collector } from '../collectors'
import type { CacheEntry } from '../types'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { looksLikeSecret, REDACTED, redactString } from '../redact'

// `CACHE_OPERATION_CHANNEL` in @stacksjs/cache. Named here instead of
// imported so a process that never touches the cache does not load it.
const CACHE_OPERATION_CHANNEL = 'stacks:cache:operation'

interface CacheOperation {
  type: CacheEntry['type']
  key: string
  ttl?: number
  durationMs?: number
}

export const cacheCollector: Collector = {
  name: 'cache',
  label: 'Cache',
  install({ current }) {
    const onOperation = (message: unknown): void => {
      const collection = current()
      const operation = message as CacheOperation
      if (!collection || typeof operation?.key !== 'string')
        return

      const safeKey = operation.key
        .split(/([:/])/)
        .map(segment => (segment === ':' || segment === '/' || !looksLikeSecret(segment)) ? segment : REDACTED)
        .join('')
      collection.push<CacheEntry>('cache', {
        type: operation.type,
        key: redactString(safeKey).slice(0, 500),
        ttl: operation.ttl,
        duration: operation.durationMs,
        at: collection.elapsed(),
      })
    }
    subscribe(CACHE_OPERATION_CHANNEL, onOperation)
    return () => { unsubscribe(CACHE_OPERATION_CHANNEL, onOperation) }
  },
  collect(collection) {
    const operations = collection.list<CacheEntry>('cache')
    if (operations.length === 0)
      return undefined

    const count = (type: CacheEntry['type']): number => operations.filter(operation => operation.type === type).length
    return {
      hits: count('hit'),
      misses: count('miss'),
      writes: count('write'),
      forgets: count('forget'),
      operations,
    }
  },
}
