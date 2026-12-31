import type { CollectionOperations } from 'ts-collect'
import { collect as baseCollect, isCollection } from 'ts-collect'

export type PrimitiveTypeName =
  | 'string'
  | 'number'
  | 'boolean'
  | 'bigint'
  | 'symbol'
  | 'undefined'
  | 'function'
  | 'object'
  | 'array'
  | 'null'

export type EnsureTypeMap = {
  string: string
  number: number
  boolean: boolean
  bigint: bigint
  symbol: symbol
  undefined: undefined
  function: (...args: never[]) => unknown
  object: Record<string, unknown>
  array: unknown[]
  null: null
}

// eslint-disable-next-line pickier/no-unused-vars
export type Constructor<T = unknown> = abstract new (...args: never[]) => T
export type EnsureType = PrimitiveTypeName | Constructor

export type ResolvedEnsureType<E extends EnsureType> =
  E extends keyof EnsureTypeMap
    ? EnsureTypeMap[E]
    : E extends Constructor<infer Instance>
      ? Instance
      : never

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false

  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasUnsafeSegment(key: string): boolean {
  if (!key) return false

  return key.split('.').some(seg => UNSAFE_KEYS.has(seg))
}

/**
 * Flatten a multi-dimensional object or array into a single-level record with
 * dot-separated keys (Laravel `Arr::dot` / `Collection::dot`).
 */
export function dot(
  input: Record<string, unknown> | readonly unknown[],
  prepend = '',
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  if (hasUnsafeSegment(prepend)) return result

  const active = new WeakSet<object>()

  const walk = (value: unknown, prefix: string): void => {
    if (Array.isArray(value)) {
      if (active.has(value)) return

      if (value.length === 0) {
        if (prefix) result[prefix] = []
        return
      }

      active.add(value)

      for (let i = 0; i < value.length; i++) {
        const key = prefix ? `${prefix}.${i}` : String(i)
        walk(value[i], key)
      }

      active.delete(value)
      return
    }

    if (isPlainObject(value)) {
      if (active.has(value)) return

      const entries = Object.entries(value)

      if (entries.length === 0) {
        if (prefix) result[prefix] = {}
        return
      }

      active.add(value)

      for (const [k, v] of entries) {
        if (UNSAFE_KEYS.has(k)) continue

        const key = prefix ? `${prefix}.${k}` : k
        walk(v, key)
      }

      active.delete(value)
      return
    }

    if (prefix) {
      result[prefix] = value
    }
  }

  walk(input, prepend)
  return result
}

/**
 * Expand a dot-notated record back into a nested object (Laravel `Arr::undot`
 * / `Collection::undot`). Guards against prototype-polluting key segments.
 */
export function undot(input: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  // Containers this call built, so only those (never a caller's value) can
  // become arrays below.
  const built = new Set<Record<string, unknown>>()
  built.add(result)

  for (const [flatKey, val] of Object.entries(input)) {
    const segments = flatKey.split('.')
    if (segments.some(seg => UNSAFE_KEYS.has(seg))) continue

    let cursor: Record<string, unknown> = result

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!

      if (i === segments.length - 1) {
        cursor[seg] = val
      }
      else {
        const next = cursor[seg]

        if (!isPlainObject(next) || !built.has(next as Record<string, unknown>)) {
          const container: Record<string, unknown> = isPlainObject(next) ? { ...(next as Record<string, unknown>) } : {}
          built.add(container)
          cursor[seg] = container
        }

        cursor = cursor[seg] as Record<string, unknown>
      }
    }
  }

  // The top level stays a record, even when its keys are 0..n-1.
  for (const key of Object.keys(result))
    result[key] = listsFromIndexKeys(result[key], built)
  return result
}

/**
 * `dot()` writes an array's items as `list.0`, `list.1`, so a built container
 * whose keys are exactly 0..n-1 was an array and is rebuilt as one (as
 * Laravel's `Arr::undot` does). Without this, `undot(dot({ a: [1, 2] }))`
 * returned `{ a: { 0: 1, 1: 2 } }`.
 */
function listsFromIndexKeys(value: unknown, built: Set<Record<string, unknown>>): unknown {
  if (!isPlainObject(value) || !built.has(value as Record<string, unknown>))
    return value

  const record = value as Record<string, unknown>
  for (const key of Object.keys(record))
    record[key] = listsFromIndexKeys(record[key], built)
  const keys = Object.keys(record)
  const isList = keys.length > 0 && keys.every((key, index) => key === String(index))
  return isList ? keys.map(key => record[key]) : record
}

/**
 * Create sliding windows of `size` advancing by `step` items (Laravel `Collection::sliding`).
 */
export function sliding<T>(items: readonly T[], size = 2, step = 1): T[][] {
  if (!Number.isFinite(size) || size < 1) {
    throw new RangeError('sliding size must be at least 1')
  }

  if (!Number.isFinite(step) || step < 1) {
    throw new RangeError('sliding step must be at least 1')
  }

  const windowSize = Math.floor(size)
  const windowStep = Math.floor(step)
  const windows: T[][] = []

  for (let i = 0; i + windowSize <= items.length; i += windowStep) {
    windows.push(items.slice(i, i + windowSize))
  }

  return windows
}

/**
 * Split items into `numberOfGroups` groups, filling earlier groups completely
 * before assigning the remainder to the final group (Laravel `Collection::splitIn`).
 */
export function splitIn<T>(items: readonly T[], numberOfGroups: number): T[][] {
  const groups = Math.floor(numberOfGroups)
  if (items.length === 0 || !Number.isFinite(groups) || groups <= 0) {
    return []
  }

  const chunkSize = Math.ceil(items.length / groups)
  const result: T[][] = []

  for (let i = 0; i < items.length; i += chunkSize) {
    result.push(items.slice(i, i + chunkSize))
  }

  return result
}

function matchesEnsureType(value: unknown, expected: EnsureType): boolean {
  if (typeof expected === 'function') {
    return value instanceof expected
  }

  switch (expected) {
    case 'array':
      return Array.isArray(value)
    case 'null':
      return value === null
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    default:
      return typeof value === expected
  }
}

function describeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'object') return value.constructor?.name || 'object'

  return typeof value
}

function describeExpected(expected: EnsureType): string {
  return typeof expected === 'function' ? (expected.name || 'Class') : expected
}

/**
 * Verify that every item matches at least one of the allowed types/constructors
 * (Laravel `Collection::ensure`). Throws `TypeError` on mismatch.
 */
export function ensure<E extends EnsureType>(
  items: readonly unknown[],
  types: E | readonly E[],
): readonly ResolvedEnsureType<E>[] {
  const allowed = Array.isArray(types) ? types : [types]

  for (let i = 0; i < items.length; i++) {
    const item = items[i]

    if (!allowed.some(t => matchesEnsureType(item, t))) {
      const expectedStr = allowed.map(describeExpected).join(' | ')
      throw new TypeError(
        `Collection should only include [${expectedStr}] items, but '${describeType(item)}' found at index ${i}.`,
      )
    }
  }

  return items as readonly ResolvedEnsureType<E>[]
}

/**
 * Repeat the items array `multiplier` times (Laravel `Collection::multiply`).
 */
export function multiply<T>(items: readonly T[], multiplier: number): T[] {
  const count = Math.floor(multiplier)
  if (!Number.isFinite(count) || count <= 0 || items.length === 0) {
    return []
  }

  const result: T[] = []

  for (let i = 0; i < count; i++) {
    for (let j = 0; j < items.length; j++) {
      result.push(items[j]!)
    }
  }

  return result
}

/**
 * Instantiate a class with the given collection (Laravel `Collection::pipeInto`).
 */
export function pipeInto<C, R>(collection: C, TargetClass: new (collection: C) => R): R {
  return new TargetClass(collection)
}

type PipeStep<TIn, TOut> = (value: TIn) => TOut

/**
 * Pass a collection sequentially through an array of callbacks (Laravel `Collection::pipeThrough`).
 */
export function pipeThrough<C, A>(collection: C, callbacks: readonly [PipeStep<C, A>]): A
export function pipeThrough<C, A, B>(collection: C, callbacks: readonly [PipeStep<C, A>, PipeStep<A, B>]): B
export function pipeThrough<C, A, B, D>(collection: C, callbacks: readonly [PipeStep<C, A>, PipeStep<A, B>, PipeStep<B, D>]): D
export function pipeThrough<C, A, B, D, E>(collection: C, callbacks: readonly [PipeStep<C, A>, PipeStep<A, B>, PipeStep<B, D>, PipeStep<D, E>]): E
export function pipeThrough<C, A, B, D, E, F>(collection: C, callbacks: readonly [PipeStep<C, A>, PipeStep<A, B>, PipeStep<B, D>, PipeStep<D, E>, PipeStep<E, F>]): F
export function pipeThrough<C, A, B, D, E, F, G>(collection: C, callbacks: readonly [PipeStep<C, A>, PipeStep<A, B>, PipeStep<B, D>, PipeStep<D, E>, PipeStep<E, F>, PipeStep<F, G>]): G
export function pipeThrough<C, R = unknown>(
  collection: C,
  callbacks: ReadonlyArray<(value: never) => unknown>,
): R
export function pipeThrough<C, R = unknown>(
  collection: C,
  callbacks: ReadonlyArray<(value: never) => unknown>,
): R {
  return callbacks.reduce<unknown>((carry, fn) => fn(carry as never), collection) as R
}

/**
 * Group consecutive items into chunks while `predicate(value, index, chunk)` returns true
 * (Laravel `Collection::chunkWhile`).
 */
export function chunkWhile<T>(
  items: readonly T[],
  predicate: (value: T, index: number, chunk: readonly T[]) => boolean,
): T[][] {
  if (items.length === 0) return []

  const chunks: T[][] = []
  let current: T[] = [items[0]!]

  for (let i = 1; i < items.length; i++) {
    const item = items[i]!

    if (predicate(item, i, current)) {
      current.push(item)
    }
    else {
      chunks.push(current)
      current = [item]
    }
  }

  chunks.push(current)
  return chunks
}

/**
 * Select only the specified keys from each object item (Laravel `Collection::select`).
 */
export function select<T, K extends keyof T>(
  items: readonly T[],
  keys: readonly K[],
): Array<Pick<T, K>> {
  return items.map((item) => {
    const picked = {} as Pick<T, K>

    if (item !== null && typeof item === 'object') {
      for (const key of keys) {
        if (Object.hasOwn(item as object, key)) {
          Object.defineProperty(picked, key, {
            value: item[key],
            enumerable: true,
            configurable: true,
            writable: true,
          })
        }
      }
    }

    return picked
  })
}

/**
 * Retrieve the value of `key` from the first item that has a non-null value for it
 * (Laravel `Collection::value`), or `defaultValue` when none does.
 */
export function value<T, K extends keyof T>(
  items: readonly T[],
  key: K,
): T[K] | undefined
export function value<T, K extends keyof T, D>(
  items: readonly T[],
  key: K,
  defaultValue: D,
): Exclude<T[K], undefined> | D
export function value<T, K extends keyof T, D = undefined>(
  items: readonly T[],
  key: K,
  defaultValue?: D,
): T[K] | D | undefined {
  // Laravel reads the first item whose value for the key is not null: the
  // first item alone gave `undefined` for [{ b: 1 }, { a: 2 }] and 'a'.
  for (const item of items) {
    if (item === null || item === undefined || typeof item !== 'object' || !Object.hasOwn(item as object, key))
      continue

    const found = (item as Record<PropertyKey, unknown>)[key]
    if (found !== null && found !== undefined)
      return found as T[K]
  }

  return defaultValue
}

/**
 * Additional Laravel Collection methods attached transparently to every `collect()` instance.
 */
export interface CollectionExtensions<T> {
  dot: (prepend?: string) => ExtendedCollection<Record<string, unknown>>
  undot: () => ExtendedCollection<Record<string, unknown>>
  sliding: (size?: number, step?: number) => ExtendedCollection<T[]>
  splitIn: (numberOfGroups: number) => ExtendedCollection<T[]>
  ensure: <E extends EnsureType>(types: E | readonly E[]) => ExtendedCollection<ResolvedEnsureType<E>>
  multiply: (multiplier: number) => ExtendedCollection<T>
  pipeInto: <R>(TargetClass: new (collection: ExtendedCollection<T>) => R) => R
  pipeThrough: {
    <A>(callbacks: readonly [PipeStep<ExtendedCollection<T>, A>]): A
    <A, B>(callbacks: readonly [PipeStep<ExtendedCollection<T>, A>, PipeStep<A, B>]): B
    <A, B, D>(callbacks: readonly [PipeStep<ExtendedCollection<T>, A>, PipeStep<A, B>, PipeStep<B, D>]): D
    <A, B, D, E>(callbacks: readonly [PipeStep<ExtendedCollection<T>, A>, PipeStep<A, B>, PipeStep<B, D>, PipeStep<D, E>]): E
    <A, B, D, E, F>(callbacks: readonly [PipeStep<ExtendedCollection<T>, A>, PipeStep<A, B>, PipeStep<B, D>, PipeStep<D, E>, PipeStep<E, F>]): F
    <A, B, D, E, F, G>(callbacks: readonly [PipeStep<ExtendedCollection<T>, A>, PipeStep<A, B>, PipeStep<B, D>, PipeStep<D, E>, PipeStep<E, F>, PipeStep<F, G>]): G
    <R = unknown>(callbacks: ReadonlyArray<(value: never) => unknown>): R
  }
  chunkWhile: (predicate: (value: T, index: number, chunk: readonly T[]) => boolean) => ExtendedCollection<T[]>
  select: <K extends keyof T>(keys: readonly K[] | K, ...rest: K[]) => ExtendedCollection<Pick<T, K>>
  value: {
    <K extends keyof T>(key: K): T[K] | undefined
    <K extends keyof T, D>(key: K, defaultValue: D): Exclude<T[K], undefined> | D
  }
}

export type ExtendedCollection<T> = Omit<CollectionOperations<T>, 'undot'> & CollectionExtensions<T>

const EXTENDED_MARKER = Symbol.for('stacks.collections.extended')

function wrapResult(res: unknown): unknown {
  if (res && typeof res === 'object') {
    if (EXTENDED_MARKER in res) return res
    if (isCollection(res)) return enhanceCollection(res as CollectionOperations<unknown>)

    if (Array.isArray(res) && res.length === 2 && isCollection(res[0]) && isCollection(res[1])) {
      return [
        enhanceCollection(res[0] as CollectionOperations<unknown>),
        enhanceCollection(res[1] as CollectionOperations<unknown>),
      ]
    }

    if (res instanceof Map) {
      let hasCollections = false

      for (const v of res.values()) {
        if (isCollection(v)) {
          hasCollections = true
          break
        }
      }

      if (hasCollections) {
        const wrapped = new Map()

        for (const [k, v] of res.entries()) {
          wrapped.set(k, isCollection(v) ? enhanceCollection(v as CollectionOperations<unknown>) : v)
        }

        return wrapped
      }
    }
  }

  return res
}

/**
 * Attach Laravel extension helpers onto a `ts-collect` collection instance
 * without mutating `ts-collect` internals or breaking `CollectionOperations<T>`.
 */
export function enhanceCollection<T>(base: CollectionOperations<T>): ExtendedCollection<T> {
  if ((base as unknown as Record<symbol, unknown>)[EXTENDED_MARKER]) {
    return base as unknown as ExtendedCollection<T>
  }

  let proxy!: ExtendedCollection<T>

  const extensions: CollectionExtensions<T> = {
    dot(prepend = ''): ExtendedCollection<Record<string, unknown>> {
      const dotted = base.items.map((item) => {
        if (hasUnsafeSegment(prepend)) return {}

        if (isPlainObject(item) || Array.isArray(item)) {
          return dot(item as Record<string, unknown> | readonly unknown[], prepend)
        }

        return prepend ? { [prepend]: item } : { '0': item }
      })
      return collect(dotted)
    },

    undot(): ExtendedCollection<Record<string, unknown>> {
      const expanded = base.items.map((item) => {
        if (isPlainObject(item)) {
          return undot(item)
        }

        return {}
      })
      return collect(expanded)
    },

    sliding(size = 2, step = 1): ExtendedCollection<T[]> {
      return collect(sliding(base.items, size, step))
    },

    splitIn(numberOfGroups: number): ExtendedCollection<T[]> {
      return collect(splitIn(base.items, numberOfGroups))
    },

    ensure<E extends EnsureType>(types: E | readonly E[]): ExtendedCollection<ResolvedEnsureType<E>> {
      ensure(base.items, types)
      return proxy as unknown as ExtendedCollection<ResolvedEnsureType<E>>
    },

    multiply(multiplier: number): ExtendedCollection<T> {
      return collect(multiply(base.items, multiplier))
    },

    pipeInto<R>(TargetClass: new (collection: ExtendedCollection<T>) => R): R {
      return pipeInto(proxy, TargetClass)
    },

    pipeThrough<R = unknown>(callbacks: ReadonlyArray<(value: never) => unknown>): R {
      return pipeThrough(proxy, callbacks)
    },

    chunkWhile(predicate: (value: T, index: number, chunk: readonly T[]) => boolean): ExtendedCollection<T[]> {
      return collect(chunkWhile(base.items, predicate))
    },

    select<K extends keyof T>(keys: readonly K[] | K, ...rest: K[]): ExtendedCollection<Pick<T, K>> {
      const keyList: readonly K[] = Array.isArray(keys) ? keys : [keys as K, ...rest]
      return collect(select(base.items, keyList))
    },

    value<K extends keyof T, D = undefined>(key: K, defaultValue?: D): T[K] | D | undefined {
      return value(base.items, key, defaultValue)
    },
  }

  proxy = new Proxy(base as unknown as ExtendedCollection<T>, {
    get(target, prop, receiver) {
      if (prop === EXTENDED_MARKER) return true

      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(extensions, prop)) {
        return (extensions as unknown as Record<string, unknown>)[prop]
      }

      const orig = Reflect.get(target, prop, receiver)
      if (typeof orig !== 'function') return orig

      return (...args: unknown[]) => {
        const result = orig.apply(target, args)
        if (result === target) return proxy

        return wrapResult(result)
      }
    },
    has(target, prop) {
      if (prop === EXTENDED_MARKER) return true

      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(extensions, prop)) {
        return true
      }

      return Reflect.has(target, prop)
    },
  })

  return proxy
}

/**
 * Create a Stacks collection wrapping `ts-collect` with additional Laravel helpers.
 */
export function collect<T>(items: readonly T[] | Iterable<T>): ExtendedCollection<T> {
  return enhanceCollection(baseCollect(items))
}
