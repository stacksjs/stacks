import type { CacheOperation } from '../src'
import {
  cache,
  cacheKey,
  createCache,
  DatabaseCacheStore,
  FailoverCacheStore,
  LruCacheStore,
  onCacheOperation,
  SingleStoreCacheStore,
  SqliteCacheStore,
} from '../src'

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

  // Standalone cache stores preserve literal keys on mget and accept readonly mset/del
  declare const lru: LruCacheStore
  declare const sqlite: SqliteCacheStore
  declare const dbStore: DatabaseCacheStore
  declare const singleStore: SingleStoreCacheStore
  declare const failoverStore: FailoverCacheStore

  const lruVals = await lru.mget<number>(['k1', 'k2'])
  const k1: number | undefined = lruVals.k1
  // @ts-expect-error unrequested key on LruCacheStore.mget is rejected
  void lruVals.k3

  const sqliteVals = await sqlite.mget<string>(['s1', 's2'] as const)
  const s1: string | undefined = sqliteVals.s1
  // @ts-expect-error unrequested key on SqliteCacheStore.mget is rejected
  void sqliteVals.s3

  const dbVals = await dbStore.mget<boolean>(['d1'])
  const d1: boolean | undefined = dbVals.d1
  // @ts-expect-error unrequested key on DatabaseCacheStore.mget is rejected
  void dbVals.d2

  const ssVals = await singleStore.mget<number>(['m1'])
  const m1: number | undefined = ssVals.m1
  // @ts-expect-error unrequested key on SingleStoreCacheStore.mget is rejected
  void ssVals.m2

  const foVals = await failoverStore.mget<string>(['f1'])
  const f1: string | undefined = foVals.f1
  // @ts-expect-error unrequested key on FailoverCacheStore.mget is rejected
  void foVals.f2

  await lru.mset([{ key: 'k1', value: 1 }] as const)
  await lru.del(['k1'] as const)
  const key = cacheKey('users', { page: 1, active: true } as const)
  void [k1, s1, d1, m1, f1, key]
}
