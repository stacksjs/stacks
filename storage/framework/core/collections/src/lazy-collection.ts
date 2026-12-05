import type { ExtendedCollection } from './extensions'
import { collect } from './extensions'

export type SyncSource<T> = Iterable<T> | (() => Iterable<T>)
export type AsyncSource<T> = AsyncIterable<T> | (() => AsyncIterable<T>)
export type LazySource<T> = SyncSource<T> | AsyncSource<T>

type MaybePromise<T, IsAsync extends boolean> = IsAsync extends true ? Promise<T> : T

export class ItemNotFoundError extends Error {
  constructor(message = 'Item not found.') {
    super(message)
    this.name = 'ItemNotFoundError'
  }
}

export class MultipleItemsFoundError extends Error {
  readonly count: number

  constructor(count = 2, message = 'Multiple items found.') {
    super(message)
    this.name = 'MultipleItemsFoundError'
    this.count = count
  }
}

class AsyncTransition<T = unknown> {
  readonly stream: AsyncIterable<T>

  constructor(stream: AsyncIterable<T>) {
    this.stream = stream
  }
}

function isPromiseLike<V = unknown>(value: unknown): value is PromiseLike<V> {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as PromiseLike<V>).then === 'function'
}

function isAsyncIterable<T>(value: unknown): value is AsyncIterable<T> {
  return value !== null
    && typeof value === 'object'
    && typeof (value as AsyncIterable<T>)[Symbol.asyncIterator] === 'function'
}

function isSyncIterable<T>(value: unknown): value is Iterable<T> {
  return value !== null
    && (typeof value === 'object' || typeof value === 'string')
    && typeof (value as Iterable<T>)[Symbol.iterator] === 'function'
}

function isAsyncFunction(fn: unknown): boolean {
  if (typeof fn !== 'function') return false
  const tag = Object.prototype.toString.call(fn)
  return tag === '[object AsyncFunction]' || tag === '[object AsyncGeneratorFunction]'
}

function resolveIterable<T>(source: LazySource<T>): Iterable<T> | AsyncIterable<T> {
  if (typeof source === 'function') {
    return source()
  }
  return source
}

function toPredicate<T>(valueOrPredicate: T | ((item: T, index: number) => boolean)): (item: T, index: number) => boolean {
  if (typeof valueOrPredicate === 'function') {
    return valueOrPredicate as (item: T, index: number) => boolean
  }
  return (item: T) => Object.is(item, valueOrPredicate)
}

function remainingToAsync<T>(iter: Iterator<T>): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      while (true) {
        let step: IteratorResult<T>
        try {
          step = iter.next()
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            for await (const item of err.stream as AsyncIterable<T>) {
              yield item
            }
            return
          }
          throw err
        }
        if (step.done) return
        yield step.value
      }
    },
  }
}

/**
 * A true streaming LazyCollection supporting both synchronous `Iterable`/`Generator`
 * and asynchronous `AsyncIterable`/`AsyncGenerator` sources.
 *
 * Transformations never allocate intermediate arrays — items flow through the
 * pipeline one element at a time and short-circuit immediately on `take`,
 * `first`, `contains`, `takeWhile`, `takeUntil`, and `sole`.
 */
export class LazyCollection<T, IsAsync extends boolean = false>
implements Iterable<T>, AsyncIterable<T> {
  private readonly source: LazySource<T>
  private readonly asyncSource?: () => AsyncIterable<T>
  readonly isAsync: boolean

  constructor(source: LazySource<T>, isAsync?: boolean, asyncSource?: () => AsyncIterable<T>) {
    this.source = source
    this.asyncSource = asyncSource
    if (isAsync !== undefined) {
      this.isAsync = isAsync
    }
    else if (typeof source === 'function') {
      this.isAsync = isAsyncFunction(source)
    }
    else {
      this.isAsync = isAsyncIterable(source) && !isSyncIterable(source)
    }
  }

  // ── Static constructors ──────────────────────────────

  static make<T>(source: SyncSource<T>): LazyCollection<T, false>
  static make<T>(source: AsyncSource<T>): LazyCollection<T, true>
  static make<T>(source: LazySource<T>): LazyCollection<T, boolean>
  static make<T>(source: LazySource<T>): LazyCollection<T, any> {
    if (source instanceof LazyCollection) {
      return source
    }
    return new LazyCollection(source)
  }

  static from<T>(source: SyncSource<T>): LazyCollection<T, false>
  static from<T>(source: AsyncSource<T>): LazyCollection<T, true>
  static from<T>(source: LazySource<T>): LazyCollection<T, boolean>
  static from<T>(source: LazySource<T>): LazyCollection<T, any> {
    return LazyCollection.make(source)
  }

  static range(start: number, end: number, step?: number): LazyCollection<number, false> {
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw new RangeError('LazyCollection.range start and end must be finite numbers')
    }
    const resolvedStep = step ?? (start <= end ? 1 : -1)
    if (resolvedStep === 0 || !Number.isFinite(resolvedStep)) {
      throw new RangeError('LazyCollection.range step must be a non-zero finite number')
    }
    if ((start < end && resolvedStep < 0) || (start > end && resolvedStep > 0)) {
      throw new RangeError('LazyCollection.range step direction does not progress from start to end')
    }

    return new LazyCollection<number, false>(function* () {
      if (resolvedStep > 0) {
        for (let i = start; i <= end; i += resolvedStep) {
          yield i
        }
      }
      else {
        for (let i = start; i >= end; i += resolvedStep) {
          yield i
        }
      }
    }, false)
  }

  static times<T = number>(count: number, callback?: (index: number) => T): LazyCollection<T, false> {
    const total = Math.max(0, Math.floor(count))
    return new LazyCollection<T, false>(function* () {
      for (let i = 0; i < total; i++) {
        yield (callback ? callback(i) : (i as unknown as T))
      }
    }, false)
  }

  static empty<T = never>(): LazyCollection<T, false> {
    return new LazyCollection<T, false>(function* () {
      // yields nothing
    }, false)
  }

  // ── Iterators ────────────────────────────────────────

  /**
   * Internal sync iterator that propagates `AsyncTransition` when a non-`async`
   * callback or factory returns a PromiseLike / AsyncIterable.
   */
  private rawSyncIterator(): Iterator<T> {
    if (this.isAsync) {
      throw new AsyncTransition<T>(this)
    }
    const iterable = resolveIterable(this.source)
    if (isSyncIterable<T>(iterable)) {
      return iterable[Symbol.iterator]()
    }
    if (isAsyncIterable<T>(iterable)) {
      throw new AsyncTransition<T>(iterable)
    }
    throw new TypeError('LazyCollection source is not synchronously iterable; use for-await-of.')
  }

  private rawSyncIterable(): Iterable<T> {
    const self = this
    return {
      [Symbol.iterator](): Iterator<T> {
        return self.rawSyncIterator()
      },
    }
  }

  [Symbol.iterator](): Iterator<T> {
    if (this.isAsync) {
      throw new TypeError('Cannot synchronously iterate an asynchronous LazyCollection; use for-await-of or async terminal methods.')
    }
    const iterable = resolveIterable(this.source)
    if (!isSyncIterable<T>(iterable)) {
      throw new TypeError('LazyCollection source is not synchronously iterable; use for-await-of.')
    }
    const inner = iterable[Symbol.iterator]()
    return {
      next(): IteratorResult<T> {
        try {
          return inner.next()
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new TypeError('Cannot synchronously iterate a LazyCollection whose callback returned a Promise or AsyncIterable; use for-await-of or async terminal methods.')
          }
          throw err
        }
      },
      return(value?: unknown): IteratorResult<T> {
        return inner.return ? inner.return(value) : { done: true, value: undefined }
      },
      throw(e?: unknown): IteratorResult<T> {
        if (inner.throw) return inner.throw(e)
        throw e
      },
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    if (this.asyncSource) {
      for await (const item of this.asyncSource()) {
        yield item
      }
      return
    }
    const iterable = resolveIterable(this.source)
    if (isAsyncIterable<T>(iterable)) {
      for await (const item of iterable) {
        yield item
      }
    }
    else if (isSyncIterable<T>(iterable)) {
      for (const item of iterable) {
        yield item
      }
    }
    else {
      throw new TypeError('LazyCollection source is neither iterable nor async iterable.')
    }
  }

  // ── Internal helpers ─────────────────────────────────

  private createDerived<U, NextAsync extends boolean = IsAsync>(
    syncGen: () => Generator<U, void, undefined>,
    asyncGen: () => AsyncGenerator<U, void, undefined>,
    forceAsync = false,
  ): LazyCollection<U, NextAsync> {
    const nextAsync = this.isAsync || forceAsync
    if (nextAsync) {
      return new LazyCollection<U, NextAsync>(asyncGen, true)
    }
    return new LazyCollection<U, NextAsync>(syncGen, false, asyncGen)
  }

  // ── Streaming transformations ────────────────────────

  map<U>(
    callback: (item: T, index: number) => Promise<U>,
  ): LazyCollection<U, true>
  map<U>(
    callback: (item: T, index: number) => U,
  ): LazyCollection<U, IsAsync>
  map<U>(
    callback: (item: T, index: number) => U | Promise<U>,
  ): LazyCollection<U, any> {
    const self = this
    const asyncCallback = isAsyncFunction(callback)
    return this.createDerived<U, any>(
      function* () {
        let index = 0
        let iter: Iterator<T>
        try {
          iter = self.rawSyncIterator()
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<U>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                yield await callback(item, index++)
              }
            })())
          }
          throw err
        }
        while (true) {
          let step: IteratorResult<T>
          try {
            step = iter.next()
          }
          catch (err) {
            if (err instanceof AsyncTransition) {
              throw new AsyncTransition<U>((async function* () {
                for await (const item of err.stream as AsyncIterable<T>) {
                  yield await callback(item, index++)
                }
              })())
            }
            throw err
          }
          if (step.done) return
          const mapped = callback(step.value, index++)
          if (isPromiseLike<U>(mapped)) {
            const firstPromise = mapped
            const rest = remainingToAsync(iter)
            throw new AsyncTransition<U>((async function* () {
              yield await firstPromise
              for await (const item of rest) {
                yield await callback(item, index++)
              }
            })())
          }
          yield mapped as U
        }
      },
      async function* () {
        let index = 0
        for await (const item of self) {
          yield await callback(item, index++)
        }
      },
      asyncCallback,
    )
  }

  filter(
    predicate: (item: T, index: number) => Promise<boolean>,
  ): LazyCollection<T, true>
  filter<S extends T>(
    predicate: (item: T, index: number) => item is S,
  ): LazyCollection<S, IsAsync>
  filter(
    predicate?: (item: T, index: number) => boolean,
  ): LazyCollection<T, IsAsync>
  filter(
    predicate?: (item: T, index: number) => unknown,
  ): LazyCollection<T, any> {
    const self = this
    const fn = predicate ?? ((item: T) => Boolean(item))
    const asyncCallback = isAsyncFunction(fn)
    return this.createDerived<T, any>(
      function* () {
        let index = 0
        let iter: Iterator<T>
        try {
          iter = self.rawSyncIterator()
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (await fn(item, index++)) yield item
              }
            })())
          }
          throw err
        }
        while (true) {
          let step: IteratorResult<T>
          try {
            step = iter.next()
          }
          catch (err) {
            if (err instanceof AsyncTransition) {
              throw new AsyncTransition<T>((async function* () {
                for await (const item of err.stream as AsyncIterable<T>) {
                  if (await fn(item, index++)) yield item
                }
              })())
            }
            throw err
          }
          if (step.done) return
          const matched = fn(step.value, index++)
          if (isPromiseLike(matched)) {
            const firstItem = step.value
            const firstPromise = matched
            const rest = remainingToAsync(iter)
            throw new AsyncTransition<T>((async function* () {
              if (await firstPromise) yield firstItem
              for await (const item of rest) {
                if (await fn(item, index++)) yield item
              }
            })())
          }
          if (matched) {
            yield step.value
          }
        }
      },
      async function* () {
        let index = 0
        for await (const item of self) {
          if (await fn(item, index++)) {
            yield item
          }
        }
      },
      asyncCallback,
    )
  }

  reject(
    predicate: (item: T, index: number) => Promise<boolean>,
  ): LazyCollection<T, true>
  reject(
    predicate: (item: T, index: number) => boolean,
  ): LazyCollection<T, IsAsync>
  reject(
    predicate: (item: T, index: number) => boolean | Promise<boolean>,
  ): LazyCollection<T, any> {
    const self = this
    const asyncCallback = isAsyncFunction(predicate)
    return this.createDerived<T, any>(
      function* () {
        let index = 0
        let iter: Iterator<T>
        try {
          iter = self.rawSyncIterator()
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (!(await predicate(item, index++))) yield item
              }
            })())
          }
          throw err
        }
        while (true) {
          let step: IteratorResult<T>
          try {
            step = iter.next()
          }
          catch (err) {
            if (err instanceof AsyncTransition) {
              throw new AsyncTransition<T>((async function* () {
                for await (const item of err.stream as AsyncIterable<T>) {
                  if (!(await predicate(item, index++))) yield item
                }
              })())
            }
            throw err
          }
          if (step.done) return
          const rejected = predicate(step.value, index++)
          if (isPromiseLike(rejected)) {
            const firstItem = step.value
            const firstPromise = rejected
            const rest = remainingToAsync(iter)
            throw new AsyncTransition<T>((async function* () {
              if (!(await firstPromise)) yield firstItem
              for await (const item of rest) {
                if (!(await predicate(item, index++))) yield item
              }
            })())
          }
          if (!rejected) {
            yield step.value
          }
        }
      },
      async function* () {
        let index = 0
        for await (const item of self) {
          if (!(await predicate(item, index++))) {
            yield item
          }
        }
      },
      asyncCallback,
    )
  }

  flatMap<U>(
    callback: (item: T, index: number) => AsyncIterable<U> | Promise<Iterable<U> | AsyncIterable<U>>,
  ): LazyCollection<U, true>
  flatMap<U>(
    callback: (item: T, index: number) => Iterable<U>,
  ): LazyCollection<U, IsAsync>
  flatMap<U>(
    callback: (item: T, index: number) => Iterable<U> | AsyncIterable<U> | Promise<Iterable<U> | AsyncIterable<U>>,
  ): LazyCollection<U, any> {
    const self = this
    const asyncCallback = isAsyncFunction(callback)
    const yieldMapped = async function* (
      mapped: Iterable<U> | AsyncIterable<U> | Promise<Iterable<U> | AsyncIterable<U>>,
    ): AsyncGenerator<U, void, undefined> {
      const resolved = await mapped
      if (isAsyncIterable<U>(resolved)) {
        for await (const inner of resolved) {
          yield inner
        }
      }
      else {
        for (const inner of resolved) {
          yield inner
        }
      }
    }
    return this.createDerived<U, any>(
      function* () {
        let index = 0
        let iter: Iterator<T>
        try {
          iter = self.rawSyncIterator()
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<U>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                yield* yieldMapped(callback(item, index++))
              }
            })())
          }
          throw err
        }
        while (true) {
          let step: IteratorResult<T>
          try {
            step = iter.next()
          }
          catch (err) {
            if (err instanceof AsyncTransition) {
              throw new AsyncTransition<U>((async function* () {
                for await (const item of err.stream as AsyncIterable<T>) {
                  yield* yieldMapped(callback(item, index++))
                }
              })())
            }
            throw err
          }
          if (step.done) return
          const mapped = callback(step.value, index++)
          if (isPromiseLike(mapped) || (isAsyncIterable<U>(mapped) && !isSyncIterable<U>(mapped))) {
            const firstMapped = mapped
            const rest = remainingToAsync(iter)
            throw new AsyncTransition<U>((async function* () {
              yield* yieldMapped(firstMapped)
              for await (const item of rest) {
                yield* yieldMapped(callback(item, index++))
              }
            })())
          }
          yield* mapped as Iterable<U>
        }
      },
      async function* () {
        let index = 0
        for await (const item of self) {
          yield* yieldMapped(callback(item, index++))
        }
      },
      asyncCallback,
    )
  }

  take(limit: number): LazyCollection<T, IsAsync> {
    const self = this
    const count = Math.trunc(limit)
    return this.createDerived<T, IsAsync>(
      function* () {
        if (Number.isNaN(count) || count === 0) return
        if (count > 0) {
          let taken = 0
          try {
            for (const item of self.rawSyncIterable()) {
              yield item
              if (++taken >= count) return
            }
          }
          catch (err) {
            if (err instanceof AsyncTransition) {
              throw new AsyncTransition<T>((async function* () {
                if (taken >= count) return
                for await (const item of err.stream as AsyncIterable<T>) {
                  yield item
                  if (++taken >= count) return
                }
              })())
            }
            throw err
          }
        }
        else {
          const keep = Math.abs(count)
          const ring = new Array<T>(keep)
          let writeIdx = 0
          let seen = 0
          try {
            for (const item of self.rawSyncIterable()) {
              ring[writeIdx] = item
              writeIdx = (writeIdx + 1) % keep
              seen++
            }
          }
          catch (err) {
            if (err instanceof AsyncTransition) {
              throw new AsyncTransition<T>((async function* () {
                for await (const item of err.stream as AsyncIterable<T>) {
                  ring[writeIdx] = item
                  writeIdx = (writeIdx + 1) % keep
                  seen++
                }
                const total = Math.min(seen, keep)
                const startIdx = seen >= keep ? writeIdx : 0
                for (let i = 0; i < total; i++) {
                  yield ring[(startIdx + i) % keep]!
                }
              })())
            }
            throw err
          }
          const total = Math.min(seen, keep)
          const startIdx = seen >= keep ? writeIdx : 0
          for (let i = 0; i < total; i++) {
            yield ring[(startIdx + i) % keep]!
          }
        }
      },
      async function* () {
        if (Number.isNaN(count) || count === 0) return
        if (count > 0) {
          let taken = 0
          for await (const item of self) {
            yield item
            if (++taken >= count) return
          }
        }
        else {
          const keep = Math.abs(count)
          const ring = new Array<T>(keep)
          let writeIdx = 0
          let seen = 0
          for await (const item of self) {
            ring[writeIdx] = item
            writeIdx = (writeIdx + 1) % keep
            seen++
          }
          const total = Math.min(seen, keep)
          const startIdx = seen >= keep ? writeIdx : 0
          for (let i = 0; i < total; i++) {
            yield ring[(startIdx + i) % keep]!
          }
        }
      },
    )
  }

  skip(count: number): LazyCollection<T, IsAsync> {
    const self = this
    const toSkip = Math.max(0, Math.trunc(count))
    return this.createDerived<T, IsAsync>(
      function* () {
        let skipped = 0
        try {
          for (const item of self.rawSyncIterable()) {
            if (skipped < toSkip) {
              skipped++
              continue
            }
            yield item
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (skipped < toSkip) {
                  skipped++
                  continue
                }
                yield item
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        let skipped = 0
        for await (const item of self) {
          if (skipped < toSkip) {
            skipped++
            continue
          }
          yield item
        }
      },
    )
  }

  takeWhile(valueOrPredicate: T | ((item: T, index: number) => boolean)): LazyCollection<T, IsAsync> {
    const self = this
    const pred = toPredicate(valueOrPredicate)
    return this.createDerived<T, IsAsync>(
      function* () {
        let index = 0
        try {
          for (const item of self.rawSyncIterable()) {
            if (!pred(item, index++)) return
            yield item
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (!pred(item, index++)) return
                yield item
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        let index = 0
        for await (const item of self) {
          if (!pred(item, index++)) return
          yield item
        }
      },
    )
  }

  takeUntil(valueOrPredicate: T | ((item: T, index: number) => boolean)): LazyCollection<T, IsAsync> {
    const self = this
    const pred = toPredicate(valueOrPredicate)
    return this.createDerived<T, IsAsync>(
      function* () {
        let index = 0
        try {
          for (const item of self.rawSyncIterable()) {
            if (pred(item, index++)) return
            yield item
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (pred(item, index++)) return
                yield item
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        let index = 0
        for await (const item of self) {
          if (pred(item, index++)) return
          yield item
        }
      },
    )
  }

  skipWhile(valueOrPredicate: T | ((item: T, index: number) => boolean)): LazyCollection<T, IsAsync> {
    const self = this
    const pred = toPredicate(valueOrPredicate)
    return this.createDerived<T, IsAsync>(
      function* () {
        let skipping = true
        let index = 0
        try {
          for (const item of self.rawSyncIterable()) {
            if (skipping && pred(item, index++)) {
              continue
            }
            skipping = false
            yield item
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (skipping && pred(item, index++)) {
                  continue
                }
                skipping = false
                yield item
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        let skipping = true
        let index = 0
        for await (const item of self) {
          if (skipping && pred(item, index++)) {
            continue
          }
          skipping = false
          yield item
        }
      },
    )
  }

  skipUntil(valueOrPredicate: T | ((item: T, index: number) => boolean)): LazyCollection<T, IsAsync> {
    const self = this
    const pred = toPredicate(valueOrPredicate)
    return this.createDerived<T, IsAsync>(
      function* () {
        let skipping = true
        let index = 0
        try {
          for (const item of self.rawSyncIterable()) {
            if (skipping) {
              if (!pred(item, index++)) continue
              skipping = false
            }
            yield item
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (skipping) {
                  if (!pred(item, index++)) continue
                  skipping = false
                }
                yield item
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        let skipping = true
        let index = 0
        for await (const item of self) {
          if (skipping) {
            if (!pred(item, index++)) continue
            skipping = false
          }
          yield item
        }
      },
    )
  }

  unique<K extends keyof T>(key?: K | ((item: T, index: number) => unknown)): LazyCollection<T, IsAsync> {
    const self = this
    const getKey = (item: T, index: number): unknown => {
      if (typeof key === 'function') return key(item, index)
      if (key !== undefined && item !== null && typeof item === 'object') {
        return (item as Record<PropertyKey, unknown>)[key]
      }
      return item
    }

    return this.createDerived<T, IsAsync>(
      function* () {
        const seen = new Set<unknown>()
        let index = 0
        try {
          for (const item of self.rawSyncIterable()) {
            const k = getKey(item, index++)
            if (!seen.has(k)) {
              seen.add(k)
              yield item
            }
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                const k = getKey(item, index++)
                if (!seen.has(k)) {
                  seen.add(k)
                  yield item
                }
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        const seen = new Set<unknown>()
        let index = 0
        for await (const item of self) {
          const k = getKey(item, index++)
          if (!seen.has(k)) {
            seen.add(k)
            yield item
          }
        }
      },
    )
  }

  chunk(size: number): LazyCollection<T[], IsAsync> {
    if (!Number.isFinite(size) || size < 1) {
      throw new RangeError('LazyCollection.chunk size must be at least 1')
    }
    const chunkSize = Math.floor(size)
    const self = this
    return this.createDerived<T[], IsAsync>(
      function* () {
        let buffer: T[] = []
        try {
          for (const item of self.rawSyncIterable()) {
            buffer.push(item)
            if (buffer.length === chunkSize) {
              yield buffer
              buffer = []
            }
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T[]>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                buffer.push(item)
                if (buffer.length === chunkSize) {
                  yield buffer
                  buffer = []
                }
              }
              if (buffer.length > 0) {
                yield buffer
              }
            })())
          }
          throw err
        }
        if (buffer.length > 0) {
          yield buffer
        }
      },
      async function* () {
        let buffer: T[] = []
        for await (const item of self) {
          buffer.push(item)
          if (buffer.length === chunkSize) {
            yield buffer
            buffer = []
          }
        }
        if (buffer.length > 0) {
          yield buffer
        }
      },
    )
  }

  chunkWhile(predicate: (value: T, index: number, chunk: readonly T[]) => boolean): LazyCollection<T[], IsAsync> {
    const self = this
    return this.createDerived<T[], IsAsync>(
      function* () {
        let current: T[] = []
        let index = 0
        try {
          for (const item of self.rawSyncIterable()) {
            if (current.length === 0) {
              current.push(item)
            }
            else if (predicate(item, index, current)) {
              current.push(item)
            }
            else {
              yield current
              current = [item]
            }
            index++
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T[]>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (current.length === 0) {
                  current.push(item)
                }
                else if (predicate(item, index, current)) {
                  current.push(item)
                }
                else {
                  yield current
                  current = [item]
                }
                index++
              }
              if (current.length > 0) {
                yield current
              }
            })())
          }
          throw err
        }
        if (current.length > 0) {
          yield current
        }
      },
      async function* () {
        let current: T[] = []
        let index = 0
        for await (const item of self) {
          if (current.length === 0) {
            current.push(item)
          }
          else if (predicate(item, index, current)) {
            current.push(item)
          }
          else {
            yield current
            current = [item]
          }
          index++
        }
        if (current.length > 0) {
          yield current
        }
      },
    )
  }

  sliding(size = 2, step = 1): LazyCollection<T[], IsAsync> {
    if (!Number.isFinite(size) || size < 1) {
      throw new RangeError('LazyCollection.sliding size must be at least 1')
    }
    if (!Number.isFinite(step) || step < 1) {
      throw new RangeError('LazyCollection.sliding step must be at least 1')
    }
    const windowSize = Math.floor(size)
    const windowStep = Math.floor(step)
    const self = this

    return this.createDerived<T[], IsAsync>(
      function* () {
        const buffer: T[] = []
        let skipCount = 0
        try {
          for (const item of self.rawSyncIterable()) {
            if (skipCount > 0) {
              skipCount--
              continue
            }
            buffer.push(item)
            if (buffer.length === windowSize) {
              yield [...buffer]
              if (windowStep >= windowSize) {
                skipCount = windowStep - windowSize
                buffer.length = 0
              }
              else {
                buffer.splice(0, windowStep)
              }
            }
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T[]>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                if (skipCount > 0) {
                  skipCount--
                  continue
                }
                buffer.push(item)
                if (buffer.length === windowSize) {
                  yield [...buffer]
                  if (windowStep >= windowSize) {
                    skipCount = windowStep - windowSize
                    buffer.length = 0
                  }
                  else {
                    buffer.splice(0, windowStep)
                  }
                }
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        const buffer: T[] = []
        let skipCount = 0
        for await (const item of self) {
          if (skipCount > 0) {
            skipCount--
            continue
          }
          buffer.push(item)
          if (buffer.length === windowSize) {
            yield [...buffer]
            if (windowStep >= windowSize) {
              skipCount = windowStep - windowSize
              buffer.length = 0
            }
            else {
              buffer.splice(0, windowStep)
            }
          }
        }
      },
    )
  }

  tapEach(callback: (item: T, index: number) => void): LazyCollection<T, IsAsync> {
    const self = this
    return this.createDerived<T, IsAsync>(
      function* () {
        let index = 0
        try {
          for (const item of self.rawSyncIterable()) {
            callback(item, index++)
            yield item
          }
        }
        catch (err) {
          if (err instanceof AsyncTransition) {
            throw new AsyncTransition<T>((async function* () {
              for await (const item of err.stream as AsyncIterable<T>) {
                callback(item, index++)
                yield item
              }
            })())
          }
          throw err
        }
      },
      async function* () {
        let index = 0
        for await (const item of self) {
          callback(item, index++)
          yield item
        }
      },
    )
  }

  /**
   * Memoizes already-iterated items so re-iterating replays cached elements
   * without re-executing the upstream source, and only pulls additional items
   * as needed beyond what was previously consumed.
   */
  remember(): LazyCollection<T, IsAsync> {
    const self = this
    const cache: T[] = []
    let syncIterator: Iterator<T> | null = null
    let asyncIterator: AsyncIterator<T> | null = null
    let pendingNext: Promise<IteratorResult<T>> | null = null
    let exhausted = false

    const pullNextAsync = (): Promise<IteratorResult<T>> => {
      if (pendingNext) return pendingNext
      if (!asyncIterator) {
        asyncIterator = self[Symbol.asyncIterator]()
      }
      const iter = asyncIterator
      pendingNext = iter.next().then(
        (res) => {
          pendingNext = null
          if (res.done) {
            exhausted = true
          }
          else {
            cache.push(res.value)
          }
          return res
        },
        (err) => {
          pendingNext = null
          asyncIterator = null
          throw err
        },
      )
      return pendingNext
    }

    const iterateAsyncFrom = async function* (startIndex: number): AsyncGenerator<T, void, undefined> {
      let index = startIndex
      while (true) {
        if (index < cache.length) {
          yield cache[index++]!
          continue
        }
        if (exhausted) return
        await pullNextAsync()
      }
    }

    return this.createDerived<T, IsAsync>(
      function* () {
        let index = 0
        while (true) {
          if (index < cache.length) {
            yield cache[index++]!
            continue
          }
          if (exhausted) return
          if (!syncIterator) {
            try {
              syncIterator = self.rawSyncIterator()
            }
            catch (err) {
              if (err instanceof AsyncTransition) {
                asyncIterator = (err.stream as AsyncIterable<T>)[Symbol.asyncIterator]()
                throw new AsyncTransition<T>(iterateAsyncFrom(index))
              }
              throw err
            }
          }
          let next: IteratorResult<T>
          try {
            next = syncIterator.next()
          }
          catch (err) {
            syncIterator = null
            if (err instanceof AsyncTransition) {
              asyncIterator = (err.stream as AsyncIterable<T>)[Symbol.asyncIterator]()
              throw new AsyncTransition<T>(iterateAsyncFrom(index))
            }
            throw err
          }
          if (next.done) {
            exhausted = true
            return
          }
          cache.push(next.value)
          index++
          yield next.value
        }
      },
      async function* () {
        yield* iterateAsyncFrom(0)
      },
    )
  }

  pipe<R>(callback: (lazy: this) => R): R {
    return callback(this)
  }

  pluck<K extends keyof T>(key: K): LazyCollection<T[K], IsAsync> {
    return this.map(item => item[key])
  }

  // ── Terminal operations ──────────────────────────────

  toArray(): MaybePromise<T[], IsAsync> {
    if (this.isAsync) {
      return (async () => {
        const result: T[] = []
        for await (const item of this) {
          result.push(item)
        }
        return result
      })() as MaybePromise<T[], IsAsync>
    }

    const result: T[] = []
    try {
      for (const item of this.rawSyncIterable()) {
        result.push(item)
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            result.push(item)
          }
          return result
        })() as MaybePromise<T[], IsAsync>
      }
      throw err
    }
    return result as MaybePromise<T[], IsAsync>
  }

  all(): MaybePromise<T[], IsAsync> {
    return this.toArray()
  }

  eager(): MaybePromise<T[], IsAsync> {
    return this.toArray()
  }

  collect(): MaybePromise<ExtendedCollection<T>, IsAsync> {
    const items = this.toArray()
    if (isPromiseLike<T[]>(items)) {
      return (async () => collect(await items))() as MaybePromise<ExtendedCollection<T>, IsAsync>
    }
    return collect(items as T[]) as MaybePromise<ExtendedCollection<T>, IsAsync>
  }

  forEach(callback: (item: T, index: number) => void | Promise<void>): MaybePromise<void, IsAsync> {
    if (this.isAsync) {
      return (async () => {
        let index = 0
        for await (const item of this) {
          await callback(item, index++)
        }
      })() as MaybePromise<void, IsAsync>
    }

    let index = 0
    try {
      for (const item of this.rawSyncIterable()) {
        callback(item, index++)
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            await callback(item, index++)
          }
        })() as MaybePromise<void, IsAsync>
      }
      throw err
    }
    return undefined as MaybePromise<void, IsAsync>
  }

  reduce<U>(
    callback: (accumulator: U, item: T, index: number) => U,
    initial: U,
  ): MaybePromise<U, IsAsync> {
    if (this.isAsync) {
      return (async () => {
        let acc = initial
        let index = 0
        for await (const item of this) {
          acc = callback(acc, item, index++)
        }
        return acc
      })() as MaybePromise<U, IsAsync>
    }

    let acc = initial
    let index = 0
    try {
      for (const item of this.rawSyncIterable()) {
        acc = callback(acc, item, index++)
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            acc = callback(acc, item, index++)
          }
          return acc
        })() as MaybePromise<U, IsAsync>
      }
      throw err
    }
    return acc as MaybePromise<U, IsAsync>
  }

  count(): MaybePromise<number, IsAsync> {
    if (this.isAsync) {
      return (async () => {
        let total = 0
        // eslint-disable-next-line pickier/no-unused-vars
        for await (const item of this) {
          total++
        }
        return total
      })() as MaybePromise<number, IsAsync>
    }

    let total = 0
    try {
      // eslint-disable-next-line pickier/no-unused-vars
      for (const item of this.rawSyncIterable()) {
        total++
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          // eslint-disable-next-line pickier/no-unused-vars
          for await (const item of err.stream as AsyncIterable<T>) {
            total++
          }
          return total
        })() as MaybePromise<number, IsAsync>
      }
      throw err
    }
    return total as MaybePromise<number, IsAsync>
  }

  first(
    predicate?: (item: T, index: number) => boolean,
    defaultValue?: T,
  ): MaybePromise<T | undefined, IsAsync> {
    if (this.isAsync) {
      return (async () => {
        let index = 0
        for await (const item of this) {
          if (!predicate || predicate(item, index++)) {
            return item
          }
        }
        return defaultValue
      })() as MaybePromise<T | undefined, IsAsync>
    }

    let index = 0
    try {
      for (const item of this.rawSyncIterable()) {
        if (!predicate || predicate(item, index++)) {
          return item as MaybePromise<T | undefined, IsAsync>
        }
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            if (!predicate || predicate(item, index++)) {
              return item
            }
          }
          return defaultValue
        })() as MaybePromise<T | undefined, IsAsync>
      }
      throw err
    }
    return defaultValue as MaybePromise<T | undefined, IsAsync>
  }

  last(
    predicate?: (item: T, index: number) => boolean,
    defaultValue?: T,
  ): MaybePromise<T | undefined, IsAsync> {
    if (this.isAsync) {
      return (async () => {
        let found = false
        let lastItem: T | undefined
        let index = 0
        for await (const item of this) {
          if (!predicate || predicate(item, index++)) {
            found = true
            lastItem = item
          }
        }
        return found ? lastItem : defaultValue
      })() as MaybePromise<T | undefined, IsAsync>
    }

    let found = false
    let lastItem: T | undefined
    let index = 0
    try {
      for (const item of this.rawSyncIterable()) {
        if (!predicate || predicate(item, index++)) {
          found = true
          lastItem = item
        }
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            if (!predicate || predicate(item, index++)) {
              found = true
              lastItem = item
            }
          }
          return found ? lastItem : defaultValue
        })() as MaybePromise<T | undefined, IsAsync>
      }
      throw err
    }
    return (found ? lastItem : defaultValue) as MaybePromise<T | undefined, IsAsync>
  }

  sole(predicate?: (item: T, index: number) => boolean): MaybePromise<T, IsAsync> {
    if (this.isAsync) {
      return (async () => {
        let matchCount = 0
        let matched: T | undefined
        let index = 0
        for await (const item of this) {
          if (!predicate || predicate(item, index++)) {
            matchCount++
            if (matchCount > 1) {
              throw new MultipleItemsFoundError(matchCount)
            }
            matched = item
          }
        }
        if (matchCount === 0) {
          throw new ItemNotFoundError()
        }
        return matched as T
      })() as MaybePromise<T, IsAsync>
    }

    let matchCount = 0
    let matched: T | undefined
    let index = 0
    try {
      for (const item of this.rawSyncIterable()) {
        if (!predicate || predicate(item, index++)) {
          matchCount++
          if (matchCount > 1) {
            throw new MultipleItemsFoundError(matchCount)
          }
          matched = item
        }
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            if (!predicate || predicate(item, index++)) {
              matchCount++
              if (matchCount > 1) {
                throw new MultipleItemsFoundError(matchCount)
              }
              matched = item
            }
          }
          if (matchCount === 0) {
            throw new ItemNotFoundError()
          }
          return matched as T
        })() as MaybePromise<T, IsAsync>
      }
      throw err
    }
    if (matchCount === 0) {
      throw new ItemNotFoundError()
    }
    return matched as MaybePromise<T, IsAsync>
  }

  contains(valueOrPredicate: T | ((item: T, index: number) => boolean)): MaybePromise<boolean, IsAsync>
  contains<K extends keyof T>(key: K, value: T[K]): MaybePromise<boolean, IsAsync>
  contains(
    firstArg: T | keyof T | ((item: T, index: number) => boolean),
    secondArg?: unknown,
  ): MaybePromise<boolean, IsAsync> {
    const hasSecondArg = arguments.length >= 2
    const sameValueZero = (a: unknown, b: unknown): boolean =>
      a === b || (Number.isNaN(a) && Number.isNaN(b))
    const matches = (item: T, index: number): boolean => {
      if (hasSecondArg) {
        return item !== null
          && typeof item === 'object'
          && Object.hasOwn(item as object, firstArg as PropertyKey)
          && sameValueZero((item as Record<PropertyKey, unknown>)[firstArg as PropertyKey], secondArg)
      }
      if (typeof firstArg === 'function') {
        return Boolean((firstArg as (item: T, index: number) => boolean)(item, index))
      }
      return sameValueZero(item, firstArg)
    }

    if (this.isAsync) {
      return (async () => {
        let index = 0
        for await (const item of this) {
          if (matches(item, index++)) return true
        }
        return false
      })() as MaybePromise<boolean, IsAsync>
    }

    let index = 0
    try {
      for (const item of this.rawSyncIterable()) {
        if (matches(item, index++)) return true as MaybePromise<boolean, IsAsync>
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            if (matches(item, index++)) return true
          }
          return false
        })() as MaybePromise<boolean, IsAsync>
      }
      throw err
    }
    return false as MaybePromise<boolean, IsAsync>
  }

  sum(keyOrCallback?: keyof T | ((item: T) => number)): MaybePromise<number, IsAsync> {
    const extract = (item: T): number => {
      if (typeof keyOrCallback === 'function') {
        return Number(keyOrCallback(item)) || 0
      }
      if (keyOrCallback !== undefined && item !== null && typeof item === 'object') {
        return Number((item as Record<PropertyKey, unknown>)[keyOrCallback]) || 0
      }
      return Number(item) || 0
    }

    if (this.isAsync) {
      return (async () => {
        let total = 0
        for await (const item of this) {
          total += extract(item)
        }
        return total
      })() as MaybePromise<number, IsAsync>
    }

    let total = 0
    try {
      for (const item of this.rawSyncIterable()) {
        total += extract(item)
      }
    }
    catch (err) {
      if (err instanceof AsyncTransition) {
        return (async () => {
          for await (const item of err.stream as AsyncIterable<T>) {
            total += extract(item)
          }
          return total
        })() as MaybePromise<number, IsAsync>
      }
      throw err
    }
    return total as MaybePromise<number, IsAsync>
  }
}
