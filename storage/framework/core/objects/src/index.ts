import type { DeepMerge } from '@stacksjs/types'
import { notNullish } from '@stacksjs/utils'
import { isObject } from '@stacksjs/validation'

export * from './transform'

/**
 * Map key/value pairs for an object, and construct a new one
 *
 *
 * @category Object
 *
 * Transform:
 * @example
 * ```
 * objectMap({ a: 1, b: 2 }, (k, v) => [k.toString().toUpperCase(), v.toString()])
 * // { A: '1', B: '2' }
 * ```
 *
 * Swap key/value:
 * @example
 * ```
 * objectMap({ a: 1, b: 2 }, (k, v) => [v, k])
 * // { 1: 'a', 2: 'b' }
 * ```
 *
 * Filter keys:
 * @example
 * ```
 * objectMap({ a: 1, b: 2 }, (k, v) => k === 'a' ? undefined : [k, v])
 * // { b: 2 }
 * ```
 */
export function objectMap<O extends object, NK extends PropertyKey = Extract<keyof O, string>, NV = O[keyof O]>(
  obj: O,
  fn: (key: Extract<keyof O, string>, value: O[keyof O]) => [NK, NV],
): Record<NK, NV>
export function objectMap<O extends object, NK extends PropertyKey = Extract<keyof O, string>, NV = O[keyof O]>(
  obj: O,
  fn: (key: Extract<keyof O, string>, value: O[keyof O]) => [NK, NV] | undefined,
): Partial<Record<NK, NV>>
export function objectMap<O extends object, NK extends PropertyKey = Extract<keyof O, string>, NV = O[keyof O]>(
  obj: O,
  fn: (key: Extract<keyof O, string>, value: O[keyof O]) => [NK, NV] | undefined,
): Partial<Record<NK, NV>> {
  return Object.fromEntries(
    Object.entries(obj)
      .map(([k, v]) => fn(k as Extract<keyof O, string>, v as O[keyof O]))
      .filter(notNullish),
  ) as Partial<Record<NK, NV>>
}

/**
 * Type guard for any key, `k`.
 * Marks `k` as a key of `T` if `k` is in `obj`.
 *
 * @category Object
 * @param obj object to query for key `k`
 * @param k key to check existence in `obj`
 */
export function isKeyOf<T extends object>(obj: T, k: PropertyKey): k is keyof T {
  return k in obj
}

/**
 * Strict typed `Object.keys`
 *
 * @category Object
 */
export type ObjectStringKey<T extends object> = `${Extract<keyof T, string | number>}`
export type ObjectStringEntry<T extends object> = {
  [K in Extract<keyof T, string | number>]: [`${K}`, T[K]]
}[Extract<keyof T, string | number>]

export function objectKeys<T extends object>(obj: T): Array<ObjectStringKey<T>> {
  return Object.keys(obj) as Array<ObjectStringKey<T>>
}

/**
 * Strict typed `Object.entries`
 *
 * @category Object
 */
export function objectEntries<T extends object>(obj: T): Array<ObjectStringEntry<T>> {
  return Object.entries(obj) as Array<ObjectStringEntry<T>>
}

/**
 * Deep merge :P
 *
 * A `"__proto__"` key in a source is skipped. `JSON.parse`, and the router's
 * request input, keep one as an ordinary own key, and following it walked into
 * `Object.prototype`: `deepMerge({}, JSON.parse('{"__proto__":{"isAdmin":true}}'))`
 * made `isAdmin` true on every object in the process. Only the target's own
 * properties are merged into, so an inherited one is never followed either.
 *
 * Only plain objects are merged key by key. A Date, Map, Set or class instance
 * in a source is a value and is assigned; it used to be merged into a fresh
 * `{}` and arrive empty. A string, array or number in the target gives way to
 * a source's object; one that was truthy used to stay.
 *
 * @category Object
 */
export function deepMerge<T extends object>(target: T): T
export function deepMerge<T extends object, S extends object>(target: T, source: S): DeepMerge<T, S>
export function deepMerge<T extends object, S1 extends object, S2 extends object>(
  target: T,
  source1: S1,
  source2: S2,
): DeepMerge<DeepMerge<T, S1>, S2>
export function deepMerge<T extends object, S1 extends object, S2 extends object, S3 extends object>(
  target: T,
  source1: S1,
  source2: S2,
  source3: S3,
): DeepMerge<DeepMerge<DeepMerge<T, S1>, S2>, S3>
export function deepMerge<T extends object = object, S extends object = T>(
  target: T,
  ...sources: S[]
): DeepMerge<T, S>
export function deepMerge<T extends object = object, S extends object = T>(
  target: T,
  ...sources: S[]
): DeepMerge<T, S> {
  for (const source of sources) {
    if (isMergeableObject(target) && isMergeableObject(source))
      mergeGraph(target as Record<string, unknown>, source as Record<string, unknown>, new WeakMap(), new WeakMap())
  }

  return target as DeepMerge<T, S>
}

/**
 * Merge `from` into `into`:
 * - Blocks `__proto__` and `prototype` keys (and `constructor.prototype` gadgets) so
 *   untrusted payloads can never pollute prototypes while preserving safe own data keys.
 * - Tracks `ancestors` for cycle breaking and `clones` only for freshly created nodes
 *   (when target had no pre-existing plain object at `key`), so shared source DAG nodes
 *   remain shared on clean targets without leaking unrelated pre-existing target keys
 *   across sibling properties.
 */
function mergeGraph(
  into: Record<string, unknown>,
  from: Record<string, unknown>,
  ancestors: WeakMap<object, object>,
  clones: WeakMap<object, object>,
  visited = new WeakMap<object, WeakSet<object>>(),
): void {
  // Shared branches can reconverge at every level. Distinct targets still
  // need separate overlays to retain their own pre-existing fields.
  const destinations = visited.get(from)
  if (destinations?.has(into)) return

  if (destinations) destinations.add(into)
  else visited.set(from, new WeakSet([into]))

  ancestors.set(from, into)

  try {
    for (const key of Object.keys(from)) {
      if (key === '__proto__' || key === 'prototype') continue

      const value = from[key]
      if (key === 'constructor' && isPlainObject(value) && Object.hasOwn(value, 'prototype')) continue

      let merged = value

      if (isPlainObject(value)) {
        const ancestorMapped = ancestors.get(value)

        if (ancestorMapped) {
          merged = ancestorMapped
        }
        else {
          const existing = Object.hasOwn(into, key) ? into[key] : undefined

          if (isPlainObject(existing)) {
            mergeGraph(existing, value, ancestors, clones, visited)
            merged = existing
          }
          else {
            const cachedClone = clones.get(value)

            if (cachedClone) {
              merged = cachedClone
            }
            else {
              const child: Record<string, unknown> = {}
              clones.set(value, child)
              mergeGraph(child, value, ancestors, clones, visited)
              merged = child
            }
          }
        }
      }

      if (Object.hasOwn(into, key)) into[key] = merged
      else Object.defineProperty(into, key, { value: merged, writable: true, enumerable: true, configurable: true })
    }
  }
  finally {
    ancestors.delete(from)
  }
}

function isMergeableObject(item: unknown): item is object {
  return isObject(item) && !Array.isArray(item)
}

/** An object literal, a null-prototype object or parsed JSON: an object made of its keys. */
function isPlainObject(item: unknown): item is Record<string, unknown> {
  if (typeof item !== 'object' || item === null)
    return false

  const proto = Object.getPrototypeOf(item)
  if (proto === null || proto === Object.prototype) return true
  if (Object.getPrototypeOf(proto) !== null) return false

  const constructor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
  return typeof constructor === 'function'
    && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object)
}

/**
 * Create a new subset object by providing keys.
 *
 * @category Object
 */
export function objectPick<O extends object, T extends keyof O>(obj: O, keys: readonly T[], omitUndefined = false): Pick<O, T> {
  return Object.fromEntries(
    keys.filter(key => Object.hasOwn(obj, key) && (!omitUndefined || obj[key] !== undefined)).map(key => [key, obj[key]]),
  ) as Pick<O, T>
}

/**
 * Clear undefined fields from an object. It mutates the object.
 *
 * @category Object
 */
export function clearUndefined<T extends object>(obj: T): T {
  ;(Object.keys(obj) as Array<keyof T>).forEach(key => obj[key] === undefined && delete obj[key])
  return obj
}

/**
 * Determines whether an object has a property with the specified name
 *
 * @category Object
 */
export function hasOwnProperty<T, K extends PropertyKey>(obj: T, v: K): obj is T & Record<K, unknown> {
  return obj == null ? false : Object.prototype.hasOwnProperty.call(obj, v)
}
