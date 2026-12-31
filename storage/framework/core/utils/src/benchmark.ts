/**
 * Laravel 11/12 `Benchmark` utility for timing synchronous and asynchronous
 * callables or named scenario maps.
 */

export type BenchmarkCallback<T = unknown> = () => T
export type BenchmarkInput
  = | BenchmarkCallback
    | readonly BenchmarkCallback[]
    | Record<string, BenchmarkCallback>

type BenchmarkSingleReturn<TReturn, TSync> =
  [Extract<TReturn, PromiseLike<unknown>>] extends [never]
    ? TSync
    : [Exclude<TReturn, PromiseLike<unknown>>] extends [never]
      ? Promise<TSync>
      : TSync | Promise<TSync>

type AnyCallbackAsync<TCb> = true extends (TCb extends () => infer R
  ? [Exclude<R, PromiseLike<unknown>>] extends [never]
      ? true
      : false
  : false)
  ? true
  : false

type AllCallbacksSync<TCb> = [Extract<TCb extends () => infer R ? R : never, PromiseLike<unknown>>] extends [never]
  ? true
  : false

type BenchmarkCollectionReturn<TCb, TSync> =
  AllCallbacksSync<TCb> extends true
    ? TSync
    : AnyCallbackAsync<TCb> extends true
      ? Promise<TSync>
      : TSync | Promise<TSync>

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function'
}

function measureSingleSyncOrAsync(
  callback: BenchmarkCallback,
  iterations: number,
): number | Promise<number> {
  const count = Math.max(1, Math.floor(iterations))
  let total = 0

  for (let i = 0; i < count; i++) {
    const start = performance.now()
    const result = callback()

    if (isPromiseLike(result)) {
      return (async () => {
        await result
        total += performance.now() - start

        for (let j = i + 1; j < count; j++) {
          const iterStart = performance.now()
          await callback()
          total += performance.now() - iterStart
        }

        return total / count
      })()
    }

    total += performance.now() - start
  }

  return total / count
}

function formatMs(ms: number): string {
  return `${ms.toFixed(3)}ms`
}

function formatResults(measured: number | number[] | Record<string, number>): string | string[] | Record<string, string> {
  if (typeof measured === 'number')
    return formatMs(measured)
  if (Array.isArray(measured))
    return measured.map(formatMs)

  const out: Record<string, string> = {}

  for (const [key, val] of Object.entries(measured)) {
    out[key] = formatMs(val)
  }

  return out
}

export class Benchmark {
  /**
   * Measure the average execution time (in milliseconds) of a callback, array
   * of callbacks, or named map of callbacks over `iterations` runs.
   *
   * Returns synchronously for synchronous callbacks and returns a Promise when
   * any callback is asynchronous.
   */
  static measure<T>(benchmarkables: () => T, iterations?: number): BenchmarkSingleReturn<T, number>
  static measure<const TList extends readonly BenchmarkCallback[]>(benchmarkables: TList, iterations?: number): BenchmarkCollectionReturn<TList[number], number[]>
  static measure<const TMap extends Record<string, BenchmarkCallback>>(benchmarkables: TMap, iterations?: number): BenchmarkCollectionReturn<TMap[keyof TMap], Record<keyof TMap, number>>
  static measure(
    benchmarkables: BenchmarkInput,
    iterations = 1,
  ): number | number[] | Record<string, number> | Promise<number | number[] | Record<string, number>> {
    if (typeof benchmarkables === 'function') {
      return measureSingleSyncOrAsync(benchmarkables, iterations)
    }

    if (Array.isArray(benchmarkables)) {
      const results: Array<number | Promise<number>> = []
      let hasAsync = false

      for (const cb of benchmarkables) {
        const measured = measureSingleSyncOrAsync(cb, iterations)
        if (isPromiseLike(measured))
          hasAsync = true
        results.push(measured)
      }

      if (hasAsync) {
        return (async () => {
          const out: number[] = []

          for (const item of results) {
            out.push(await item)
          }

          return out
        })()
      }

      return results as number[]
    }

    const entries = Object.entries(benchmarkables)
    const syncOut: Record<string, number> = {}

    for (let i = 0; i < entries.length; i++) {
      const [key, cb] = entries[i]!
      const measured = measureSingleSyncOrAsync(cb, iterations)

      if (isPromiseLike(measured)) {
        return (async () => {
          syncOut[key] = await measured

          for (let j = i + 1; j < entries.length; j++) {
            const [nextKey, nextCb] = entries[j]!
            syncOut[nextKey] = await measureSingleSyncOrAsync(nextCb, iterations)
          }

          return syncOut
        })()
      }

      syncOut[key] = measured
    }

    return syncOut
  }

  /**
   * Measure a callback and return `[value, durationMs]` (or a Promise resolving
   * to `[value, durationMs]` when the callback is asynchronous).
   */
  static value<T>(callback: () => Promise<T>): Promise<[T, number]>
  static value<T>(callback: () => T): [T, number]
  static value<T>(callback: () => T | Promise<T>): [T, number] | Promise<[T, number]> {
    const start = performance.now()
    const result = callback()
    if (isPromiseLike(result)) {
      return Promise.resolve(result).then((resolved): [T, number] => [resolved, performance.now() - start])
    }
    return [result, performance.now() - start]
  }

  /**
   * Measure and dump human-readable millisecond timings to `console.log`
   * (returning the formatted output for inspection/testing).
   */
  static dd<T>(
    benchmarkables: () => T,
    iterations?: number,
    writer?: (output: string) => void,
  ): BenchmarkSingleReturn<T, string>
  static dd<const TList extends readonly BenchmarkCallback[]>(
    benchmarkables: TList,
    iterations?: number,
    writer?: (output: string[]) => void,
  ): BenchmarkCollectionReturn<TList[number], string[]>
  static dd<const TMap extends Record<string, BenchmarkCallback>>(
    benchmarkables: TMap,
    iterations?: number,
    writer?: (output: Record<keyof TMap, string>) => void,
  ): BenchmarkCollectionReturn<TMap[keyof TMap], Record<keyof TMap, string>>
  static dd(
    benchmarkables: BenchmarkInput,
    iterations = 1,
    writer:
      | ((output: string) => void)
      | ((output: string[]) => void)
      | ((output: Record<string, string>) => void) = (output: string | string[] | Record<string, string>) => console.log(output),
  ): string | string[] | Record<string, string> | Promise<string | string[] | Record<string, string>> {
    const emit = writer as (output: string | string[] | Record<string, string>) => void
    const measured = Benchmark.measure(benchmarkables as BenchmarkCallback, iterations) as
      | number
      | number[]
      | Record<string, number>
      | Promise<number | number[] | Record<string, number>>

    if (isPromiseLike(measured)) {
      return Promise.resolve(measured).then((resolved) => {
        const formatted = formatResults(resolved)
        emit(formatted)
        return formatted
      })
    }

    const formatted = formatResults(measured)
    emit(formatted)
    return formatted
  }
}
