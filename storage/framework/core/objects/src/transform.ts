/**
 * Reshaping an object: selecting parts of it, rewriting its keys or values,
 * reading and writing through a path.
 *
 * The counterpart to `arrays/src/transform.ts`, and the same answer to the same
 * request (stacksjs/stacks#412): the operations an application kept writing
 * inline, implemented in the package that already owns this surface rather than
 * imported from a second utility library.
 *
 * Everything here is immutable and shallow unless its own documentation says
 * otherwise. Only an object's own enumerable string keys are visited -
 * inherited and symbol keys are left alone, which matches `Object.entries` and
 * is what stops a plain-object helper from wandering into a prototype.
 *
 * Results are built with `Object.fromEntries`, and `setPath` defines its key,
 * because an assignment runs the `__proto__` setter. `JSON.parse` and the
 * router's request input keep a `"__proto__"` key as an ordinary own key, so
 * `omit(body, ['password'])` on `{"__proto__":{"isAdmin":true}}` used to come
 * back with `isAdmin` true, inherited from a prototype the client chose.
 */

/**
 * A copy without the given keys.
 *
 * The inverse of `objectPick`. Keys that are not present are ignored rather
 * than an error, so a caller can omit a superset without checking first.
 *
 * @category Object
 * @example
 * ```ts
 * omit({ a: 1, b: 2, c: 3 }, ['b']) // { a: 1, c: 3 }
 * ```
 */
export function omit<O extends object, K extends keyof O>(obj: O, keys: readonly K[]): Omit<O, K> {
  const excluded = new Set<PropertyKey>(keys.map(key => typeof key === 'number' ? String(key) : key))
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !excluded.has(key))) as Omit<O, K>
}

/**
 * A copy keeping only the entries the predicate accepts.
 *
 * @category Object
 * @example
 * ```ts
 * pickBy({ a: 1, b: 2 }, value => value > 1) // { b: 2 }
 * ```
 */
export type PickByValue<O extends object, V> = {
  [K in keyof O as K extends string ? (Extract<O[K], V> extends never ? never : K) : never]?: Extract<O[K], V>
}

export type OmitByValue<O extends object, V> = {
  [K in keyof O as K extends string ? (Exclude<O[K], V> extends never ? never : K) : never]?: Exclude<O[K], V>
}

export function pickBy<O extends object, V extends O[keyof O]>(
  obj: O,
  predicate: (value: O[keyof O], key: keyof O & string) => value is V,
): PickByValue<O, V>
export function pickBy<O extends object>(
  obj: O,
  predicate: (value: O[keyof O], key: keyof O & string) => boolean,
): Partial<O>
export function pickBy<O extends object, V = never>(
  obj: O,
  predicate: (value: O[keyof O], key: keyof O & string) => boolean,
): Partial<O> | PickByValue<O, V> {
  return Object.fromEntries(
    Object.entries(obj).filter(([key, value]) => predicate(value as O[keyof O], key as keyof O & string)),
  ) as Partial<O>
}

/**
 * A copy dropping the entries the predicate accepts.
 *
 * The complement of {@link pickBy} - the same predicate partitions an object
 * between the two.
 *
 * @category Object
 * @example
 * ```ts
 * omitBy({ a: 1, b: undefined }, value => value === undefined) // { a: 1 }
 * ```
 */
export function omitBy<O extends object, V extends O[keyof O]>(
  obj: O,
  predicate: (value: O[keyof O], key: keyof O & string) => value is V,
): OmitByValue<O, V>
export function omitBy<O extends object>(
  obj: O,
  predicate: (value: O[keyof O], key: keyof O & string) => boolean,
): Partial<O>
export function omitBy<O extends object, V = never>(
  obj: O,
  predicate: (value: O[keyof O], key: keyof O & string) => boolean,
): Partial<O> | OmitByValue<O, V> {
  return pickBy(obj, (value, key) => !predicate(value, key))
}

/**
 * A copy with every value replaced by what `transform` returns.
 *
 * Keys are untouched, which is what distinguishes this from `objectMap` and
 * makes the result's type exact: `Record<keyof O, R>` rather than something
 * that depends on what the callback did with the key.
 *
 * @category Object
 * @example
 * ```ts
 * mapValues({ a: 1, b: 2 }, value => value * 10) // { a: 10, b: 20 }
 * ```
 */
export type MappedStringValues<O extends object, R> = { [K in keyof O as K extends string | number ? K : never]: R }

export function mapValues<O extends object, R>(
  obj: O,
  transform: (value: O[Extract<keyof O, string | number>], key: `${Extract<keyof O, string | number>}`) => R,
): MappedStringValues<O, R> {
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [key, transform(value as O[Extract<keyof O, string | number>], key as `${Extract<keyof O, string | number>}`)]),
  ) as MappedStringValues<O, R>
}

/**
 * A copy with every key replaced by what `transform` returns.
 *
 * Two keys can collide once rewritten; the last one visited wins, matching what
 * an assignment loop would do.
 *
 * @category Object
 * @example
 * ```ts
 * mapKeys({ a: 1, b: 2 }, key => key.toUpperCase()) // { A: 1, B: 2 }
 * ```
 */
export function mapKeys<O extends object, K extends PropertyKey>(
  obj: O,
  transform: (key: `${Extract<keyof O, string | number>}`, value: O[Extract<keyof O, string | number>]) => K,
): Record<K, O[Extract<keyof O, string | number>]> {
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [transform(key as `${Extract<keyof O, string | number>}`, value as O[Extract<keyof O, string | number>]), value]),
  ) as Record<K, O[Extract<keyof O, string | number>]>
}

/**
 * Swap keys and values.
 *
 * Every value becomes a key, so values are coerced to strings by the assignment
 * - `{ a: 1 }` inverts to `{ '1': 'a' }`. Duplicate values collapse, last one
 * winning, which is why this is only meaningful for an object whose values are
 * unique.
 *
 * @category Object
 * @example
 * ```ts
 * invert({ a: 'x', b: 'y' }) // { x: 'a', y: 'b' }
 * ```
 */
export function invert<const O extends Record<string, string | number>>(
  obj: O,
): Record<`${O[keyof O]}`, keyof O & string>
export function invert<O extends Record<string, PropertyKey>>(obj: O): Record<string, keyof O & string>

export function invert<O extends Record<string, PropertyKey>>(obj: O): Record<string, keyof O & string> {
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [String(value), key]),
  ) as Record<string, keyof O & string>
}

/**
 * Whether an object has no own enumerable string keys.
 *
 * Named for what it checks rather than the broader "is this empty" this could
 * have been: a single helper that also answers for strings, arrays, Maps and
 * Sets reads well at the call site and badly everywhere else, because the
 * reader cannot tell which question is being asked.
 *
 * @category Object
 * @example
 * ```ts
 * isEmptyObject({})       // true
 * isEmptyObject({ a: 1 }) // false
 * ```
 */
export function isEmptyObject(obj: object): boolean {
  for (const _key in obj) {
    if (Object.hasOwn(obj, _key))
      return false
  }

  return true
}

/** One step of a path: an object key or an array index. */
export type PathStep = string | number

/**
 * Read through a path, answering `fallback` when any step is missing.
 *
 * The path is an array of steps rather than a dotted string, deliberately: a
 * dotted string cannot express a key that contains a dot, and every
 * implementation that parses one eventually has to grow an escape syntax.
 *
 * A `null` or `undefined` anywhere along the way ends the walk and yields the
 * fallback, so this never throws on a partially-populated object - which is the
 * entire reason to use it instead of `a?.b?.c`.
 *
 * @category Object
 * @example
 * ```ts
 * getPath({ a: { b: [10, 20] } }, ['a', 'b', 1], 0) // 20
 * getPath({ a: {} }, ['a', 'b', 'c'], 'default')    // 'default'
 * ```
 */
export type PathValue<S, Path extends readonly PathStep[]> =
  Path extends readonly []
    ? S
    : Path extends readonly [infer Head extends PathStep, ...infer Tail extends readonly PathStep[]]
      ? S extends null | undefined
        ? undefined
        : Head extends keyof S
          ? PathValue<S[Head], Tail>
          : `${Head}` extends keyof S
            ? PathValue<S[`${Head}`], Tail>
            : S extends readonly (infer Elem)[]
              ? Head extends number
                ? PathValue<Elem | undefined, Tail>
                : undefined
              : unknown
      : unknown

export function getPath<S, const Path extends readonly PathStep[]>(source: S, path: Path): PathValue<S, Path> | undefined
export function getPath<S, const Path extends readonly PathStep[], F>(
  source: S,
  path: Path,
  fallback: F,
): Exclude<PathValue<S, Path>, undefined> | F
export function getPath(source: unknown, path: readonly PathStep[], fallback?: unknown): unknown

export function getPath(source: unknown, path: readonly PathStep[], fallback?: unknown): unknown {
  let current = source

  for (const step of path) {
    if (current === null || current === undefined || typeof current !== 'object')
      return fallback
    if (!Object.hasOwn(current, step))
      return fallback

    current = (current as Record<PropertyKey, unknown>)[step]
  }

  return current === undefined ? fallback : current
}

/**
 * A copy with the value at `path` replaced, creating missing steps on the way.
 *
 * Only the objects along the path are copied - siblings are shared with the
 * original, which is what makes this cheap enough to use on every update. A
 * numeric step creates an array where a step is missing, so
 * `setPath({}, ['items', 0], x)` produces `{ items: [x] }` rather than
 * `{ items: { 0: x } }`.
 *
 * @category Object
 * @example
 * ```ts
 * setPath({ a: { b: 1 } }, ['a', 'b'], 2)  // { a: { b: 2 } }
 * setPath({}, ['a', 'b'], 1)               // { a: { b: 1 } }
 * ```
 */
type KeyName<K> = K extends number ? `${K}` : K
type MatchingKeys<S, K> = { [P in keyof S]-?: KeyName<P> extends KeyName<K> ? P : never }[keyof S]
type PathChild<S, K extends PropertyKey> = [MatchingKeys<S, K>] extends [never] ? undefined : S[MatchingKeys<S, K>]
type ArraySiblings<S extends readonly unknown[]> = Omit<S, keyof [...S]>

type UpdatedArray<S extends readonly unknown[], K extends PathStep, Rest extends readonly PathStep[], V> =
  Array<S[number] | SetPathResult<PathChild<S, K>, Rest, V> | undefined>
  & Omit<ArraySiblings<S>, MatchingKeys<ArraySiblings<S>, K>>
  & { [P in K]: SetPathResult<PathChild<S, P>, Rest, V> }

type ArrayPathResult<S extends readonly unknown[], K extends PathStep, Rest extends readonly PathStep[], V> =
  K extends 'length' ? Array<S[number] | undefined> & Partial<ArraySiblings<S>>
    : K extends number | `${number}`
      ? number extends S['length'] ? UpdatedArray<S, K, Rest, V>
        : `${K}` extends keyof S
          ? { [I in keyof S]: I extends `${K}` ? SetPathResult<S[I], Rest, V> : S[I] }
          : UpdatedArray<S, K, Rest, V>
      : Omit<S, MatchingKeys<S, K>> & { [P in K]: SetPathResult<PathChild<S, P>, Rest, V> }

/** Known paths describe their updated shape; arbitrary or patterned steps return unknown. */
export type SetPathResult<S, Path extends readonly PathStep[], V> =
  number extends Path['length'] ? unknown
    : Path extends readonly [] ? V
      : Path extends readonly [infer K extends PathStep, ...infer Rest extends readonly PathStep[]]
        ? K extends unknown
          // An empty object satisfies open index signatures, but not a required literal key.
          ? {} extends Record<K, never> ? unknown
            : S extends readonly unknown[] ? ArrayPathResult<S, K, Rest, V>
              : S extends object ? string extends keyof S ? unknown
                : number extends keyof S ? unknown
                  : Omit<S, MatchingKeys<S, K>> & { [P in K]: SetPathResult<PathChild<S, P>, Rest, V> }
                : K extends number ? ArrayPathResult<never[], K, Rest, V>
                  : { [P in K]: SetPathResult<undefined, Rest, V> }
          : never
        : unknown

export function setPath<O extends object, const Path extends readonly PathStep[], V>(source: O, path: Path, value: V): SetPathResult<O, Path, V>

export function setPath(source: object, path: readonly PathStep[], value: unknown): unknown {
  if (path.length === 0) return value

  const [step, ...rest] = path as [PathStep, ...PathStep[]]
  const container: Record<PropertyKey, unknown> = Array.isArray(source)
    ? copyArray(source) as unknown as Record<PropertyKey, unknown>
    : { ...source } as Record<PropertyKey, unknown>

  if (rest.length === 0) {
    defineKey(container, step, value)
    return container
  }

  const existing = Object.hasOwn(container, step) ? container[step] : undefined
  const child = (existing === null || typeof existing !== 'object')
    ? (typeof rest[0] === 'number' ? [] : {})
    : existing
  defineKey(container, step, setPath(child as object, rest, value))
  return container
}

/** Copy enumerable siblings as data properties, preserving sparse slots and length. */
function copyArray(source: unknown[]): unknown[] {
  const copy: unknown[] = new Array(source.length)

  for (const key of Reflect.ownKeys(source)) {
    if (!Object.prototype.propertyIsEnumerable.call(source, key)) continue

    defineKey(copy as unknown as Record<PropertyKey, unknown>, key, (source as unknown as Record<PropertyKey, unknown>)[key])
  }

  return copy
}

/** `target[key] = value`, as an own property even when `key` is `"__proto__"`. */
function defineKey(target: Record<PropertyKey, unknown>, key: PropertyKey, value: unknown): void {
  if (Array.isArray(target) && key === 'length') {
    Object.defineProperty(target, key, { value })
    return
  }

  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
}

const FORBIDDEN_PATH_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** A path given either as a dot-delimited string or as an array of steps. */
export type ObjectPath = string | readonly PathStep[]

function normalizePathSteps(path: ObjectPath): readonly PathStep[] {
  if (typeof path === 'string')
    return path === '' ? [] : path.split('.')

  return path
}

function isForbiddenPathStep(step: PathStep): boolean {
  return FORBIDDEN_PATH_KEYS.has(String(step))
}

function isPlainRecord(item: unknown): item is Record<string, unknown> {
  if (typeof item !== 'object' || item === null)
    return false

  const proto = Object.getPrototypeOf(item)
  if (proto === null || proto === Object.prototype)
    return true
  if (Object.getPrototypeOf(proto) !== null)
    return false

  const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
  return typeof ctor === 'function'
    && Function.prototype.toString.call(ctor) === Function.prototype.toString.call(Object)
}

/**
 * Check whether an own property exists at `path`.
 *
 * Unlike `getPath`, returns `true` even when the stored value is `undefined`,
 * `null`, `0`, `false`, or `''`. Rejects prototype-pollution segments
 * (`__proto__`, `constructor`, `prototype`) by returning `false`.
 *
 * @category Object
 * @example
 * ```ts
 * hasPath({ a: { b: undefined } }, ['a', 'b']) // true
 * hasPath({ a: { b: 1 } }, 'a.b')              // true
 * hasPath({}, '__proto__.polluted')            // false
 * ```
 */
export function hasPath(source: unknown, path: ObjectPath): boolean {
  const steps = normalizePathSteps(path)
  if (steps.length === 0)
    return false

  let current = source

  for (const step of steps) {
    if (isForbiddenPathStep(step))
      return false
    if (current === null || current === undefined || typeof current !== 'object')
      return false
    if (!Object.hasOwn(current, step))
      return false

    current = (current as Record<PropertyKey, unknown>)[step]
  }

  return true
}

function isArrayIndex(step: PathStep, length: number): number | null {
  const idx = typeof step === 'number' ? step : (/^(?:0|[1-9]\d*)$/.test(step) ? Number(step) : -1)
  return Number.isInteger(idx) && idx >= 0 && idx < length ? idx : null
}

function deleteAtSteps(source: object, steps: readonly PathStep[]): unknown {
  const [step, ...rest] = steps as [PathStep, ...PathStep[]]

  if (rest.length === 0) {
    if (Array.isArray(source)) {
      if (step === 'length') return source

      const copy = copyArray(source)
      const idx = isArrayIndex(step, copy.length)

      if (idx !== null) {
        copy.splice(idx, 1)
      }
      else {
        delete (copy as unknown as Record<PropertyKey, unknown>)[step]
      }

      return copy
    }

    const result: Record<PropertyKey, unknown> = Object.getPrototypeOf(source) === null ? Object.create(null) : {}
    const stepKey = String(step)

    for (const key of Reflect.ownKeys(source)) {
      if (key === stepKey || !Object.prototype.propertyIsEnumerable.call(source, key))
        continue

      defineKey(result, key, (source as Record<PropertyKey, unknown>)[key])
    }

    return result
  }

  const next = (source as Record<PropertyKey, unknown>)[step]
  const updatedChild = deleteAtSteps(next as object, rest)
  if (updatedChild === next) return source

  if (Array.isArray(source)) {
    const copy = copyArray(source)
    defineKey(copy as unknown as Record<PropertyKey, unknown>, step, updatedChild)
    return copy
  }

  const result: Record<PropertyKey, unknown> = Object.getPrototypeOf(source) === null ? Object.create(null) : {}

  for (const key of Reflect.ownKeys(source)) {
    if (!Object.prototype.propertyIsEnumerable.call(source, key)) continue

    defineKey(result, key, (source as Record<PropertyKey, unknown>)[key])
  }

  defineKey(result, step, updatedChild)
  return result
}

/**
 * Return a copy with the property at `path` removed without mutating `source`.
 *
 * Refuses prototype-pollution segments (`__proto__`, `constructor`, `prototype`)
 * and returns `source` unchanged when the path is invalid or absent.
 *
 * @category Object
 * @example
 * ```ts
 * deletePath({ a: { b: 1, c: 2 } }, 'a.b')     // { a: { c: 2 } }
 * deletePath({ a: [10, 20, 30] }, ['a', 1])    // { a: [10, 30] }
 * ```
 */
export function deletePath<T extends object, const K extends keyof T & string>(
  source: T,
  path: K extends `${string}.${string}` ? never : K,
): Omit<T, K>
export function deletePath<T extends object, const K extends keyof T & PathStep>(
  source: T,
  path: readonly [K],
): Omit<T, K>
export function deletePath<T extends object>(source: T, path: ObjectPath): T

export function deletePath<T extends object>(source: T, path: ObjectPath): T {
  const steps = normalizePathSteps(path)
  if (steps.length === 0 || steps.some(isForbiddenPathStep))
    return source
  if (!hasPath(source, steps))
    return source

  return deleteAtSteps(source, steps) as T
}

export interface FlattenObjectOptions {
  /** Delimiter placed between nested keys. Defaults to `'.'`. */
  delimiter?: string
  /** Maximum nesting depth to flatten (`Infinity` by default). */
  maxDepth?: number
  /** When `true`, arrays are also flattened by index (`a.0`, `a.1`). Defaults to `false`. */
  flattenArrays?: boolean
}

/**
 * Flatten a nested plain object into a single-level key/value map.
 *
 * Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) are
 * skipped, circular references are broken safely, and non-plain values
 * (`Date`, `RegExp`, `Map`, `Set`, arrays by default) are preserved as leaves.
 *
 * @category Object
 * @example
 * ```ts
 * flattenObject({ a: { b: { c: 1 } }, d: 2 }) // { 'a.b.c': 1, d: 2 }
 * ```
 */
export function flattenObject(
  obj: object,
  options?: FlattenObjectOptions | string,
): Record<string, unknown> {
  const delimiter = typeof options === 'string' ? options : (options?.delimiter ?? '.')
  const maxDepth = typeof options === 'string' ? Number.POSITIVE_INFINITY : (options?.maxDepth ?? Number.POSITIVE_INFINITY)
  const flattenArrays = typeof options === 'string' ? false : (options?.flattenArrays ?? false)
  const result: Record<string, unknown> = {}
  const active = new WeakSet<object>()

  const visit = (current: unknown, prefix: string, depth: number): void => {
    if (current === null || typeof current !== 'object') {
      if (prefix)
        defineKey(result, prefix, current)
      return
    }

    if (active.has(current)) {
      if (prefix)
        defineKey(result, prefix, current)
      return
    }

    const isArray = Array.isArray(current)
    const canDescend = depth <= maxDepth && (isPlainRecord(current) || (flattenArrays && isArray))

    if (!canDescend) {
      if (prefix)
        defineKey(result, prefix, current)
      return
    }

    if (isArray) {
      if (current.length === 0) {
        if (prefix)
          defineKey(result, prefix, [])
        return
      }

      active.add(current)
      // Enumerate present slots so a single high index cannot expand into
      // millions of synthetic entries for holes.
      for (const key of Object.getOwnPropertyNames(current)) {
        const i = isArrayIndex(key, current.length)
        if (i === null) continue

        const nextKey = prefix ? `${prefix}${delimiter}${i}` : key
        visit(current[i], nextKey, depth + 1)
      }

      active.delete(current)
      return
    }

    const keys = Object.keys(current)

    if (keys.length === 0) {
      if (prefix)
        defineKey(result, prefix, {})
      return
    }

    active.add(current)

    for (const key of keys) {
      if (FORBIDDEN_PATH_KEYS.has(key))
        continue

      const nextKey = prefix ? `${prefix}${delimiter}${key}` : key
      visit(current[key], nextKey, depth + 1)
    }

    active.delete(current)
  }

  visit(obj, '', 0)
  return result
}

function isStructuralKey(value: object, key: PropertyKey): boolean {
  return Object.prototype.propertyIsEnumerable.call(value, key)
    || (Array.isArray(value) && typeof key === 'string' && isArrayIndex(key, value.length) !== null)
}

/**
 * Deeply clone values including plain objects, arrays, `Date`, `RegExp`,
 * `Map`, `Set`, `URL`, `Error`, `ArrayBuffer`, TypedArrays, and circular
 * references.
 *
 * @category Object
 */
export function deepClone<T>(value: T): T {
  const seen = new WeakMap<object, unknown>()

  const remember = (input: object, copy: object): object => {
    seen.set(input, copy)
    return copy
  }

  const clone = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object')
      return input

    if (seen.has(input))
      return seen.get(input)

    if (input instanceof Date)
      return remember(input, new Date(input.getTime()))

    if (input instanceof RegExp) {
      const copy = new RegExp(input.source, input.flags)
      copy.lastIndex = input.lastIndex
      return remember(input, copy)
    }

    if (input instanceof URL)
      return remember(input, new URL(input.href))

    if (input instanceof ArrayBuffer)
      return remember(input, input.slice(0))

    if (ArrayBuffer.isView(input)) {
      if (input instanceof DataView) {
        const bufCopy = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength)
        return remember(input, new DataView(bufCopy))
      }
      // eslint-disable-next-line no-unused-vars
      const Ctor = input.constructor as new (buffer: ArrayBufferLike) => ArrayBufferView
      return remember(input, new Ctor(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength)))
    }

    if (input instanceof Map) {
      const copy = new Map<unknown, unknown>()
      seen.set(input, copy)

      for (const [k, v] of input.entries()) {
        copy.set(clone(k), clone(v))
      }

      return copy
    }

    if (input instanceof Set) {
      const copy = new Set<unknown>()
      seen.set(input, copy)

      for (const v of input.values()) {
        copy.add(clone(v))
      }

      return copy
    }

    if (input instanceof Error) {
      let copy: Error

      if (input instanceof AggregateError) {
        copy = new AggregateError([], input.message)
        seen.set(input, copy)
        ;(copy as AggregateError).errors = input.errors.map(err => clone(err))
      }
      else {
        // eslint-disable-next-line no-unused-vars
        const Ctor = input.constructor as new (message?: string) => Error
        copy = new Ctor(input.message)
        seen.set(input, copy)
      }

      copy.name = input.name
      if (input.stack !== undefined)
        copy.stack = input.stack
      if ('cause' in input)
        (copy as Error & { cause?: unknown }).cause = clone((input as Error & { cause?: unknown }).cause)

      for (const key of Object.keys(input)) {
        defineKey(copy as unknown as Record<PropertyKey, unknown>, key, clone((input as unknown as Record<PropertyKey, unknown>)[key]))
      }

      return copy
    }

    if (Array.isArray(input)) {
      const copy: unknown[] = new Array(input.length)
      seen.set(input, copy)

      for (const key of Reflect.ownKeys(input)) {
        if (!isStructuralKey(input, key))
          continue

        defineKey(
          copy as unknown as Record<PropertyKey, unknown>,
          key,
          clone((input as unknown as Record<PropertyKey, unknown>)[key]),
        )
      }

      return copy
    }

    const proto = Object.getPrototypeOf(input)
    const copy: Record<PropertyKey, unknown> = proto === null ? Object.create(null) : Object.create(proto)
    seen.set(input, copy)

    for (const key of Reflect.ownKeys(input)) {
      if (!isStructuralKey(input, key))
        continue

      defineKey(copy, key, clone((input as Record<PropertyKey, unknown>)[key]))
    }

    return copy
  }

  return clone(value) as T
}

/**
 * Structural deep equality comparison supporting primitives (including `NaN`),
 * plain objects, arrays, `Date`, `RegExp`, `URL`, `Map`, `Set`, `ArrayBuffer`,
 * TypedArrays, `Error`, boxed primitives, and circular references.
 *
 * @category Object
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  const seen = new WeakMap<object, WeakSet<object>>()

  const eq = (left: unknown, right: unknown): boolean => {
    if (left === right)
      return true

    if (Number.isNaN(left) && Number.isNaN(right))
      return true

    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
      return false

    const pair = seen.get(left)
    if (pair?.has(right))
      return true

    if (pair)
      pair.add(right)
    else
      seen.set(left, new WeakSet([right]))

    const finish = (result: boolean): boolean => {
      if (!result)
        seen.get(left)?.delete(right)
      return result
    }

    if (left instanceof Date || right instanceof Date) {
      if (!(left instanceof Date) || !(right instanceof Date))
        return finish(false)

      const lt = left.getTime()
      const rt = right.getTime()
      return finish(lt === rt || (Number.isNaN(lt) && Number.isNaN(rt)))
    }

    if (left instanceof RegExp || right instanceof RegExp) {
      if (!(left instanceof RegExp) || !(right instanceof RegExp))
        return finish(false)

      return finish(left.source === right.source && left.flags === right.flags)
    }

    if (left instanceof URL || right instanceof URL) {
      if (!(left instanceof URL) || !(right instanceof URL))
        return finish(false)

      return finish(left.href === right.href)
    }

    if (left instanceof ArrayBuffer || right instanceof ArrayBuffer) {
      if (!(left instanceof ArrayBuffer) || !(right instanceof ArrayBuffer))
        return finish(false)
      if (left.byteLength !== right.byteLength)
        return finish(false)

      const la = new Uint8Array(left)
      const rb = new Uint8Array(right)

      for (let i = 0; i < la.length; i++) {
        if (la[i] !== rb[i])
          return finish(false)
      }

      return true
    }

    if (ArrayBuffer.isView(left) || ArrayBuffer.isView(right)) {
      if (!ArrayBuffer.isView(left) || !ArrayBuffer.isView(right))
        return finish(false)
      if (left.constructor !== right.constructor || left.byteLength !== right.byteLength)
        return finish(false)

      const la = new Uint8Array(left.buffer, left.byteOffset, left.byteLength)
      const rb = new Uint8Array(right.buffer, right.byteOffset, right.byteLength)

      for (let i = 0; i < la.length; i++) {
        if (la[i] !== rb[i])
          return finish(false)
      }

      return true
    }

    if (left instanceof Map || right instanceof Map) {
      if (!(left instanceof Map) || !(right instanceof Map))
        return finish(false)
      if (left.size !== right.size)
        return finish(false)
      // O(N) fast path for identical/primitive keys via Map.has(), falling back to
      // deep key matching only for unmatched object keys.
      const unmatchedLeft: Array<[unknown, unknown]> = []
      const matchedRightKeys = new Set<unknown>()

      for (const [k, v] of left.entries()) {
        if (right.has(k) && eq(v, right.get(k))) {
          matchedRightKeys.add(k)
        }
        else if (k !== null && typeof k === 'object') {
          // A different but structurally equal key can carry the matching value.
          unmatchedLeft.push([k, v])
        }
        else {
          return finish(false)
        }
      }

      if (unmatchedLeft.length === 0)
        return true

      const remainingRight: Array<[unknown, unknown]> = []

      for (const entry of right.entries()) {
        if (!matchedRightKeys.has(entry[0]))
          remainingRight.push(entry)
      }

      for (const [k, v] of unmatchedLeft) {
        const matchIdx = remainingRight.findIndex(([rk, rv]) => eq(k, rk) && eq(v, rv))
        if (matchIdx === -1)
          return finish(false)

        remainingRight.splice(matchIdx, 1)
      }

      return true
    }

    if (left instanceof Set || right instanceof Set) {
      if (!(left instanceof Set) || !(right instanceof Set))
        return finish(false)
      if (left.size !== right.size)
        return finish(false)
      // O(N) fast path for identical/primitive values via Set.has(), falling back to
      // deep equality only for unmatched object members.
      const unmatchedLeft: unknown[] = []
      const matchedRight = new Set<unknown>()

      for (const item of left.values()) {
        if (right.has(item) && !matchedRight.has(item)) {
          matchedRight.add(item)
        }
        else {
          unmatchedLeft.push(item)
        }
      }

      if (unmatchedLeft.length === 0)
        return true

      const remainingRight: unknown[] = []

      for (const item of right.values()) {
        if (!matchedRight.has(item))
          remainingRight.push(item)
      }

      for (const item of unmatchedLeft) {
        const matchIdx = remainingRight.findIndex(candidate => eq(item, candidate))
        if (matchIdx === -1)
          return finish(false)

        remainingRight.splice(matchIdx, 1)
      }

      return true
    }

    // An Error's name and message, and a boxed primitive's value, are not
    // enumerable own keys, so the key comparison below saw nothing to compare
    // and called any two of them equal.
    if (left instanceof Error || right instanceof Error) {
      if (!(left instanceof Error) || !(right instanceof Error) || Object.getPrototypeOf(left) !== Object.getPrototypeOf(right))
        return finish(false)
      if (left.name !== right.name || left.message !== right.message || !eq(left.cause, right.cause))
        return finish(false)
    }

    if (left instanceof Number || left instanceof String || left instanceof Boolean
      || right instanceof Number || right instanceof String || right instanceof Boolean) {
      if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right))
        return finish(false)

      const lv = (left as { valueOf: () => unknown }).valueOf()
      const rv = (right as { valueOf: () => unknown }).valueOf()
      if (lv !== rv && !(Number.isNaN(lv) && Number.isNaN(rv)))
        return finish(false)
    }

    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right))
        return finish(false)
      if (left.length !== right.length)
        return finish(false)
      // Compare present slots and enumerable metadata below, skipping holes.
    }
    else if (!isPlainRecord(left) || !isPlainRecord(right)) {
      if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right))
        return finish(false)
    }

    const leftKeys = Reflect.ownKeys(left).filter(k => isStructuralKey(left, k))
    const rightKeys = Reflect.ownKeys(right).filter(k => isStructuralKey(right, k))
    if (leftKeys.length !== rightKeys.length)
      return finish(false)

    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key) || !isStructuralKey(right, key))
        return finish(false)
      if (!eq((left as Record<PropertyKey, unknown>)[key], (right as Record<PropertyKey, unknown>)[key]))
        return finish(false)
    }

    return true
  }

  return eq(a, b)
}
