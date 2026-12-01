import type { Ref } from '@stacksjs/stx'
import { toRaw } from '@stacksjs/stx'

/**
 * A value that may be a raw value or a Ref.
 */
export type MaybeRef<T> = T | Ref<T>

/**
 * A value that may be a raw value, a Ref, or a getter function.
 */
export type MaybeRefOrGetter<T> = T | Ref<T> | (() => T)

/**
 * Unwrap a MaybeRef to its raw value.
 */
export function unref<T>(val: MaybeRef<T>): T {
  if (val && typeof val === 'object' && 'value' in val && 'subscribe' in val) {
    return (val as Ref<T>).value
  }
  return val as T
}

/**
 * Unwrap a MaybeRefOrGetter to its raw value.
 */
export function toValue<T>(val: MaybeRefOrGetter<T>): T {
  if (typeof val === 'function') {
    return (val as () => T)()
  }
  return unref(val)
}

/**
 * Check if a value is a Ref.
 */
export function isRef<T>(val: MaybeRef<T>): val is Ref<T> {
  return val !== null && typeof val === 'object' && 'value' in val && 'subscribe' in val
}

/**
 * No-op function for default callbacks.
 */
export function noop(): void {}

/**
 * Type helper for configurable window.
 */
export interface ConfigurableWindow {
  window?: Window
}

/**
 * Type helper for configurable document.
 */
export interface ConfigurableDocument {
  document?: Document
}

/**
 * Get the default window, SSR-safe.
 */
export function defaultWindow(): Window | undefined {
  return typeof window !== 'undefined' ? window : undefined
}

/**
 * Get the default document, SSR-safe.
 */
export function defaultDocument(): Document | undefined {
  return typeof document !== 'undefined' ? document : undefined
}

/**
 * Get the default navigator, SSR-safe.
 */
export function defaultNavigator(): Navigator | undefined {
  return typeof navigator !== 'undefined' ? navigator : undefined
}

/**
 * A deep copy of a value that may be, or contain, reactive proxies.
 *
 * stx's `ref` makes an object reactive, as Vue 3 does (stx 0.2.983 and later),
 * and a proxy is never structured-cloneable, so `structuredClone(ref.value)`
 * threw DataCloneError for every object ref. Objects, arrays, maps and sets are
 * unwrapped to their raw targets first, all the way down, so the copy keeps
 * structuredClone's fidelity for Dates and the rest, and shared or circular
 * references come out shared and circular.
 */
export function cloneSnapshot<T>(value: T): T {
  const raw = unwrapReactive(value, new Map())
  if (typeof structuredClone === 'function')
    return structuredClone(raw) as T
  return JSON.parse(JSON.stringify(raw)) as T
}

function unwrapReactive(value: unknown, seen: Map<object, unknown>): unknown {
  const raw = toRaw(value)
  if (raw === null || typeof raw !== 'object')
    return raw
  if (seen.has(raw))
    return seen.get(raw)

  if (Array.isArray(raw)) {
    const copy: unknown[] = []
    seen.set(raw, copy)
    for (const item of raw) copy.push(unwrapReactive(item, seen))
    return copy
  }
  if (raw instanceof Map) {
    const copy = new Map<unknown, unknown>()
    seen.set(raw, copy)
    for (const [key, item] of raw) copy.set(unwrapReactive(key, seen), unwrapReactive(item, seen))
    return copy
  }
  if (raw instanceof Set) {
    const copy = new Set<unknown>()
    seen.set(raw, copy)
    for (const item of raw) copy.add(unwrapReactive(item, seen))
    return copy
  }

  // Dates, typed arrays and other built-ins are never proxied here; leave them
  // for structuredClone, which copies them faithfully.
  const prototype = Object.getPrototypeOf(raw)
  if (prototype !== Object.prototype && prototype !== null)
    return raw
  const copy: Record<string, unknown> = {}
  seen.set(raw, copy)
  for (const [key, item] of Object.entries(raw)) copy[key] = unwrapReactive(item, seen)
  return copy
}
