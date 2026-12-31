import type { StacksOptions } from '@stacksjs/types/stacks'
import { defaults } from './defaults'
import { overrides } from './overrides'

// Core live config proxy shared by narrow framework consumers (such as
// `@stacksjs/security`) and the full `@stacksjs/config/runtime` entry.
// Kept free of `@stacksjs/types`' root barrel so standalone declaration
// checks stay bounded to config types instead of pulling in the whole
// framework graph.

type ConfigMethodResolver = (prop: string) => unknown

let configMethodNames: ReadonlySet<string> | null = null
let configMethodResolver: ConfigMethodResolver | null = null

/**
 * Register typed-getter methods (`get`, `has`, `set`, `string`, ...) on the
 * shared live `config` proxy. Called once by `./runtime` on load.
 * @internal
 */
export function registerConfigMethodResolver(
  names: ReadonlySet<string>,
  resolver: ConfigMethodResolver,
): void {
  configMethodNames = names
  configMethodResolver = resolver
}

/** A plain object, as opposed to an array, a class instance or null. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false

  const proto = Object.getPrototypeOf(value)

  return proto === Object.prototype || proto === null
}

/**
 * `over` laid on top of `base`, without mutating either.
 *
 * Arrays replace rather than concatenate. `firewall.countryCodes: ['RU']` has
 * to mean those countries and not those-plus-the-defaults, or a config file
 * could never remove a default entry.
 */
function overlay(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }

  for (const key of Object.keys(over)) {
    const next = over[key]
    const prev = out[key]

    // An explicit `undefined` is "not stated", not "unset this": a config file
    // that omits a key and one that writes `key: undefined` mean the same
    // thing to a reader, so they should mean the same thing here.
    if (next === undefined)
      continue

    out[key] = isPlainObject(prev) && isPlainObject(next) ? overlay(prev, next) : next
  }

  return out
}

function clonePlainValue(value: unknown, copies = new WeakMap<object, object>()): unknown {
  if (!Array.isArray(value) && !isPlainObject(value))
    return value

  const existing = copies.get(value)
  if (existing)
    return existing

  if (Array.isArray(value)) {
    const items = new Array<unknown>(value.length)
    copies.set(value, items)
    value.forEach((item, index) => { items[index] = clonePlainValue(item, copies) })
    return items
  }

  const out: Record<string, unknown> = {}
  copies.set(value, out)
  for (const key of Object.keys(value))
    out[key] = clonePlainValue(value[key], copies)
  return out
}

function applyDirectMutationDiff(
  target: Record<string, unknown>,
  baseline: Record<string, unknown>,
  current: Record<string, unknown>,
  copies = new WeakMap<object, Record<string, unknown>>(),
): void {
  copies.set(current, target)

  for (const key of Object.keys(current)) {
    const cur = current[key]
    const base = baseline[key]
    if (Object.is(cur, base))
      continue

    if (isPlainObject(cur) && isPlainObject(base)) {
      const existing = copies.get(cur)

      if (existing) {
        target[key] = existing
        continue
      }

      const childTarget = isPlainObject(target[key]) ? { ...(target[key] as Record<string, unknown>) } : {}
      applyDirectMutationDiff(childTarget, base, cur, copies)
      if (Object.keys(childTarget).length > 0)
        target[key] = childTarget
    }
    else {
      target[key] = cur
    }
  }

  for (const key of Object.keys(baseline)) {
    if (!(key in current))
      delete target[key]
  }
}

/*
 * Per-section merge cache.
 *
 * `readMerged` runs on every `config.x` read, and the section objects are
 * static once loaded, so the merge is computed once per override object and
 * reused. Keyed on the override's identity: the loader ASSIGNS
 * `overrides[key] = mod.default`, so a new object means new content and a
 * stale entry can never be served.
 *
 * A snapshot (`baseline`) of the merged object is kept beside `merged` so
 * `readOverrideForWrite()` can preserve any direct property mutations callers
 * made on `config.x.y = ...` when `configSet()` subsequently replaces the
 * override section.
 */
const mergedSections = new Map<string, { from: unknown, merged: Record<string, unknown>, baseline: Record<string, unknown> }>()

/**
 * Return the effective override object for `section`, folding in any direct
 * mutations made to a previously cached merged section so `configSet()` never
 * silently reverts them.
 * @internal
 */
export function readOverrideForWrite(section: string): unknown {
  const o = (overrides as unknown as Record<string, unknown>)[section]
  const cached = mergedSections.get(section)
  if (!cached || cached.from !== o || !isPlainObject(o))
    return o

  const reconciled: Record<string, unknown> = { ...o }
  applyDirectMutationDiff(reconciled, cached.baseline, cached.merged)
  return reconciled
}

function readMerged(prop: string): unknown {
  const o = (overrides as unknown as Record<string | symbol, unknown>)[prop]
  const d = (defaults as unknown as Record<string | symbol, unknown>)[prop]

  // Only an empty plain override with a framework default is a scaffold.
  // App namespaces can intentionally export {}, [], a Date or a Map.
  if (o === undefined || (d !== undefined && isPlainObject(o) && Object.keys(o).length === 0))
    return d

  if (!isPlainObject(o) || !isPlainObject(d))
    return o

  const cached = mergedSections.get(prop)
  if (cached && cached.from === o)
    return cached.merged

  const merged = clonePlainValue(overlay(d, o)) as Record<string, unknown>
  const baseline = clonePlainValue(merged) as Record<string, unknown>
  mergedSections.set(prop, { from: o, merged, baseline })

  return merged
}

// Use an arrow function rather than a `function` declaration so the target has
// no non-configurable `prototype` property — otherwise `Object.keys(config)`
// throws a Proxy invariant TypeError when `ownKeys` omits `'prototype'`.
const proxyTarget = (() => { /* unused */ }) as unknown as StacksOptions

/** Live reactive proxy over framework defaults and loaded `config/*.ts` overrides. */
export const config: StacksOptions = new Proxy(proxyTarget, {
  get(_t, prop: string | symbol) {
    if (typeof prop === 'string' && configMethodNames?.has(prop)) {
      if (!(prop in (overrides as object)) && !(prop in (defaults as object)))
        return configMethodResolver?.(prop)
    }

    return readMerged(prop as string)
  },
  set(_t, prop: string | symbol, value: unknown) {
    ;(overrides as unknown as Record<string | symbol, unknown>)[prop] = value
    if (typeof prop === 'string')
      mergedSections.delete(prop)

    return true
  },
  deleteProperty(_t, prop: string | symbol) {
    delete (overrides as unknown as Record<string | symbol, unknown>)[prop]
    if (typeof prop === 'string')
      mergedSections.delete(prop)

    return true
  },
  has(_t, prop) {
    return prop in overrides || prop in defaults || (typeof prop === 'string' && Boolean(configMethodNames?.has(prop)))
  },
  ownKeys() {
    return Array.from(new Set([
      ...Object.keys(overrides as object),
      ...Object.keys(defaults as object),
    ]))
  },
  getOwnPropertyDescriptor(_t, prop) {
    if (typeof prop !== 'string') return undefined
    if (!(prop in (overrides as object)) && !(prop in (defaults as object))) return undefined

    return {
      enumerable: true,
      configurable: true,
      writable: true,
      value: readMerged(prop),
    }
  },
  isExtensible() {
    return true
  },
  preventExtensions() {
    return false
  },
}) as StacksOptions
