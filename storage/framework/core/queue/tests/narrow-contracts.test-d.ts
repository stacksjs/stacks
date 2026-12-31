import type { BatchableJob, BatchEntry } from '../src/batch'
import type { DiscoveredJob, DiscoveredJobModule, executeJob } from '../src/discovery'
import type { RedisJob, RedisQueue, sharedRedisQueue } from '../src/drivers/redis'
import type { ErrorConstructor } from '../src/middleware'
import type { FakeQueue } from '../src/testing'
import { Job } from '../src/action'
import { Batch, batchable } from '../src/batch'
import { withEvents } from '../src/events'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false
type IsAny<T> = 0 extends (1 & T) ? true : false

// BatchableJob defaults to unknown, and BatchEntry accepts heterogeneous typed jobs without any
type _BatchDefault = Expect<Equal<BatchableJob['payload'], unknown>>
const jobA = new Job<{ id: number }>({ name: 'JobA', handle: async () => {} })
const jobB = new Job<{ slug: string }>({ name: 'JobB', handle: async () => {} })
const entries: readonly BatchEntry[] = [jobA, batchable(jobB, { slug: 'hello' })]
void Batch.create(entries)

// ErrorConstructor uses never[] rest args instead of any[]
class CustomError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

const _ctor: ErrorConstructor<CustomError> = CustomError
void _ctor

// withEvents preserves exact handler signature without any
const wrapped = withEvents('default', async (job: { id: string, data: { count: number } }) => job.data.count * 2)
type _WrappedReturn = Expect<Equal<ReturnType<typeof wrapped>, Promise<number>>>
type _WrappedArg = Expect<Equal<Parameters<typeof wrapped>[0], { id: string, data: { count: number } }>>

// Discovery and Redis driver defaults use unknown instead of any
type _DiscoveredModule = Expect<Equal<DiscoveredJob['module'], DiscoveredJobModule>>
type _ExecuteDefault = Expect<Equal<ReturnType<typeof executeJob>, Promise<unknown>>>
type _RedisDefault = Expect<Equal<IsAny<Parameters<RedisQueue['add']>[0]>, false>>
type _SharedRedisDefault = Expect<Equal<IsAny<Parameters<ReturnType<typeof sharedRedisQueue>['add']>[0]>, false>>
type _RedisJobDefault = Expect<Equal<IsAny<ConstructorParameters<typeof RedisJob>[2]>, false>>
type _ClusterInfo = Expect<Equal<ReturnType<RedisQueue['getClusterInfo']>, Promise<Record<string, unknown> | null>>>
type _ProcessHandlerReturn = Expect<Equal<ReturnType<Parameters<FakeQueue['processJob']>[1]>, Promise<unknown>>>

type _All = [
  _BatchDefault,
  _WrappedReturn,
  _WrappedArg,
  _DiscoveredModule,
  _ExecuteDefault,
  _RedisDefault,
  _SharedRedisDefault,
  _RedisJobDefault,
  _ClusterInfo,
  _ProcessHandlerReturn,
]
export type { _All }
