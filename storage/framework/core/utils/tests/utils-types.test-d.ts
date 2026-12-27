import { Benchmark } from '../src/benchmark'
import { unless, when } from '../src/conditionable'
import { Context } from '../src/context'
import { Pipeline } from '../src/pipeline'

type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export async function typedUtilsChecks(): Promise<void> {
  // Benchmark.measure preserves sync vs async and named map keys
  const syncSingle = Benchmark.measure(() => 1 + 1)
  const asyncSingle = Benchmark.measure(async () => 1 + 1)
  const syncMap = Benchmark.measure({ fast: () => 1, slow: () => 2 })
  const asyncMap = Benchmark.measure({ fast: () => 1, slow: async () => 2 })

  // eslint-disable-next-line pickier/no-unused-vars
  type SyncSingleIsNumber = Assert<Equal<typeof syncSingle, number>>
  // eslint-disable-next-line pickier/no-unused-vars
  type AsyncSingleIsPromise = Assert<Equal<typeof asyncSingle, Promise<number>>>
  // eslint-disable-next-line pickier/no-unused-vars
  type SyncMapHasExactKeys = Assert<Equal<typeof syncMap, Record<'fast' | 'slow', number>>>
  // eslint-disable-next-line pickier/no-unused-vars
  type AsyncMapHasExactKeys = Assert<Equal<typeof asyncMap, Promise<Record<'fast' | 'slow', number>>>>

  // @ts-expect-error syncMap has no `unknownKey` property
  void syncMap.unknownKey

  // when() / unless() drop undefined when defaultCallback is provided
  const withDefault = when(Math.random() > 0.5 ? 'ok' : null, val => val.length, () => -1)
  const withoutDefault = when(Math.random() > 0.5 ? 'ok' : null, val => val.length)
  const unlessWithDefault = unless(Math.random() > 0.5 ? 'ok' : null, () => 'missing', val => val.toUpperCase())

  // eslint-disable-next-line pickier/no-unused-vars
  type WithDefaultIsNumber = Assert<Equal<typeof withDefault, number>>
  // eslint-disable-next-line pickier/no-unused-vars
  type WithoutDefaultIsOptional = Assert<Equal<typeof withoutDefault, number | undefined>>
  // eslint-disable-next-line pickier/no-unused-vars
  type UnlessWithDefaultIsString = Assert<Equal<typeof unlessWithDefault, string>>

  // Context.get with default infers non-undefined return; Context.only narrows keys
  const fallback = Context.get('region', () => 'us-east-1')
  const explicitFallback = Context.get<string>('region', 'us-east-1')
  const picked = Context.only(['user_id', 'org'] as const)
  // eslint-disable-next-line pickier/no-unused-vars
  type FallbackIsString = Assert<Equal<typeof fallback, string>>
  // eslint-disable-next-line pickier/no-unused-vars
  type ExplicitFallbackIsString = Assert<Equal<typeof explicitFallback, string>>
  // @ts-expect-error picked only contains `user_id` and `org`
  void picked.other

  // Pipeline.then preserves transformed destination return type
  const formatted = Pipeline.send(42)
    .through([(n, next) => next(n + 1)])
    .then(n => `val:${n}`)
  // eslint-disable-next-line pickier/no-unused-vars
  type FormattedIsString = Assert<Equal<typeof formatted, string>>

  void [syncSingle, asyncSingle, syncMap, asyncMap, withDefault, withoutDefault, unlessWithDefault, fallback, explicitFallback, picked, formatted]
}
