import type { CacheOperation } from '../src'
import { cache, createCache, onCacheOperation } from '../src'

export async function checkCacheDefaultsAndReadonly(): Promise<void> {
  const maybe: string | undefined = await cache.get<string>('k')
  const withDefault: string = await cache.get('k', 'fallback')
  const withLazy: number = await cache.get('n', async () => 42)
  const takenDefault: boolean = await cache.take('flag', false)
  const takenLazy: string = await cache.take('lazy', () => 'ok')

  const keys = ['a', 'b'] as const
  const values = await cache.mget<number>(keys)
  const aVal: number | undefined = values.a
  // @ts-expect-error key not requested in mget(['a', 'b']) is rejected
  void values.c
  const literalValues = await cache.mget<string>(['x', 'y'])
  const xVal: string | undefined = literalValues.x
  // @ts-expect-error unrequested key on inline array literal is rejected
  void literalValues.z
  void [aVal, xVal]
  await cache.mset([{ key: 'a', value: 1 }] as const)
  await cache.del(keys)
  await cache.deleteMany(keys)
  await cache.flexible('swr', [10, 60] as const, () => 'fresh')

  const failover = createCache('failover', { stores: ['redis', 'memory'] as const })
  const taggedDefault: string = await cache.tags(['users'] as const).get('u:1', 'guest')

  const stop = onCacheOperation((op: CacheOperation) => {
    if (op.type === 'write' || op.type === 'miss') {
      const ttl: number | undefined = op.ttl
      void ttl
    }
    else {
      const noTtl: undefined = op.ttl
      void noTtl
    }
  })

  void [maybe, withDefault, withLazy, takenDefault, takenLazy, values, failover, taggedDefault, stop]
}
