/**
 * Deep merge objects (defu replacement)
 *
 * Merges multiple objects together, with later objects taking precedence.
 * Arrays are concatenated, objects are recursively merged.
 */

// eslint-disable-next-line pickier/no-unused-vars
type DeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends Date | RegExp | Map<unknown, unknown> | Set<unknown>
    ? T
    : T extends readonly (infer U)[]
      ? DeepPartial<U>[]
      : T extends object
        ? { [P in keyof T]?: DeepPartial<T[P]> }
        : T

export function merge<T extends object>(...objects: DeepPartial<T>[]): T {
  return mergeWithVisited(objects, new WeakSet()) as T
}

function mergeWithVisited(objects: unknown[], seen: WeakSet<object>): Record<string, unknown> {
  const result: Record<string, unknown> = {}

  for (const obj of objects) {
    if (!obj || typeof obj !== 'object') continue
    if (seen.has(obj)) continue

    seen.add(obj)

    for (const key of Object.keys(obj)) {
      if (key === '__proto__' || key === 'prototype') continue

      const value = (obj as Record<string, unknown>)[key]
      if (key === 'constructor' && isPlainObject(value) && Object.hasOwn(value, 'prototype')) continue

      const existing = Object.hasOwn(result, key) ? result[key] : undefined

      if (value === undefined) continue

      if (Array.isArray(value)) {
        result[key] = Array.isArray(existing) ? [...existing, ...value] : [...value]
      }
      else if (isPlainObject(value)) {
        result[key] = mergeWithVisited([isPlainObject(existing) ? existing : {}, value], seen)
      }
      else {
        result[key] = value
      }
    }

    seen.delete(obj)
  }

  return result
}

/**
 * Create a merger function with defaults (defu-like API)
 */
export function createMerger<T extends object>(defaults: T) {
  return (...objects: DeepPartial<T>[]): T => {
    return merge<T>(defaults as DeepPartial<T>, ...objects)
  }
}

/**
 * Merge with defaults (defu API)
 */
export function mergeDefaults<T extends object>(
  obj: DeepPartial<T>,
  ...defaults: DeepPartial<T>[]
): T {
  return merge<T>({} as DeepPartial<T>, ...[...defaults].reverse(), obj)
}

/**
 * Only plain records participate in recursive merging
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false

  const prototype = Object.getPrototypeOf(value)
  if (prototype === null || prototype === Object.prototype) return true
  // A foreign realm has its own Object.prototype. A null-derived class also
  // ends at null, so check the prototype's own constructor without invoking getters.
  if (Object.getPrototypeOf(prototype) !== null) return false

  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value
  return typeof constructor === 'function'
    && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object)
}

// Aliases for defu compatibility
export const defu: typeof mergeDefaults = mergeDefaults
export const defuArrayFn: typeof merge = merge
export { merge as default }
