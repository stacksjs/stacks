import { Benchmark } from '../src/benchmark'
import { CircuitBreaker } from '../src/circuit-breaker'
import { Concurrency } from '../src/concurrency'
import { unless, when } from '../src/conditionable'
import { Context } from '../src/context'
import { debounce, throttle } from '../src/debounce'
import { markdownTableFromObjects } from '../src/markdown'
import { Pipeline } from '../src/pipeline'
import { Uri, type UriScheme } from '../src/uri'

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

  // debounce & throttle preserve exact parameter and return types without any
  const debounced = debounce((x: number, label: string) => `${label}:${x}`, 10)
  const throttled = throttle((flag: boolean) => (flag ? 1 : 0), 10)
  // eslint-disable-next-line pickier/no-unused-vars
  type DebouncedReturn = Assert<Equal<ReturnType<typeof debounced>, string | undefined>>
  // eslint-disable-next-line pickier/no-unused-vars
  type ThrottledReturn = Assert<Equal<ReturnType<typeof throttled>, number | undefined>>

  // Concurrency.run preserves exact tuple and keyed record result types without any
  const tupleRes = await Concurrency.run([() => 1 as const, async () => 'ok' as const] as const)
  const mapRes = await Concurrency.run({ count: () => 42, ok: async () => true })
  // eslint-disable-next-line pickier/no-unused-vars
  type TupleResExact = Assert<Equal<typeof tupleRes, readonly [1, 'ok']>>
  // eslint-disable-next-line pickier/no-unused-vars
  type MapResExact = Assert<Equal<typeof mapRes, { count: number, ok: boolean }>>

  // markdownTableFromObjects accepts readonly arrays of typed objects
  const table = markdownTableFromObjects([{ name: 'Ada', score: 100 }] as const)

  // Context.only accepts inline array literals without `as const`
  const inlinePicked = Context.only(['trace_id', 'span_id'])
  // @ts-expect-error inlinePicked only contains `trace_id` and `span_id`
  void inlinePicked.missingKey

  // CircuitBreaker.execute supports a distinct fallback return type
  const breaker = CircuitBreaker.create({
    name: 'payments',
    onStateChange: async () => {},
  })
  const primaryOnly = await breaker.execute(() => 42)
  const withFallback = await breaker.execute(() => ({ ok: true as const }), () => null)
  // eslint-disable-next-line pickier/no-unused-vars
  type PrimaryOnlyNum = Assert<Equal<typeof primaryOnly, number>>
  // eslint-disable-next-line pickier/no-unused-vars
  type WithFallbackUnion = Assert<Equal<typeof withFallback, { ok: true } | null>>

  // UriQueryString.get preserves undefined without default and narrows with default
  const uri = Uri.of('https://stacksjs.com/docs?page=2').withScheme('https').withQuery({ sort: 'asc' } as const)
  const maybePage = uri.query().get<string>('page')
  const surePage = uri.query().get('page', '1')
  const scheme: UriScheme | null = uri.scheme()
  // eslint-disable-next-line pickier/no-unused-vars
  type MaybePageType = Assert<Equal<typeof maybePage, string | undefined>>
  // eslint-disable-next-line pickier/no-unused-vars
  type SurePageType = Assert<Equal<typeof surePage, string>>

  void [syncSingle, asyncSingle, syncMap, asyncMap, withDefault, withoutDefault, unlessWithDefault, fallback, explicitFallback, picked, formatted, debounced, throttled, tupleRes, mapRes, table, inlinePicked, primaryOnly, withFallback, maybePage, surePage, scheme]
}
