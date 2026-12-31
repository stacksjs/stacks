import type { LoadedConfig } from '@stacksjs/types'
import { config, readOverrideForWrite } from './runtime'

type PrevDepth = [never, 0, 1, 2, 3, 4]

type IsConfigLeaf<T> =
  NonNullable<T> extends string | number | boolean | bigint | symbol | Date | RegExp | ((...args: never[]) => unknown) | readonly unknown[] | Map<unknown, unknown> | Set<unknown>
    ? true
    : NonNullable<T> extends object
      ? (string extends keyof NonNullable<T> ? true : false)
      : true

/**
 * Valid dot-notation configuration paths derived statically from `LoadedConfig`
 * (depth-capped at 4 segments so recursive inference stays fast).
 */
export type ConfigDotPath<T = LoadedConfig, D extends number = 4> =
  [D] extends [never]
    ? never
    : T extends object
      ? {
          [K in keyof T & string]:
            IsConfigLeaf<T[K]> extends true
              ? K
              : K | `${K}.${ConfigDotPath<NonNullable<T[K]>, PrevDepth[D]>}`
        }[keyof T & string]
      : never

/**
 * Value type at dot-notation path `P` inside `T`.
 */
export type ConfigPathValue<T, P extends string> =
  P extends `${infer Head}.${infer Tail}`
    ? Head extends keyof NonNullable<T>
      ? undefined extends T
        ? ConfigPathValue<NonNullable<T>[Head], Tail> | undefined
        : ConfigPathValue<NonNullable<T>[Head], Tail>
      : unknown
    : P extends keyof NonNullable<T>
      ? undefined extends T
        ? NonNullable<T>[P] | undefined
        : NonNullable<T>[P]
      : unknown

// eslint-disable-next-line ts/no-empty-object-type
export type KnownConfigPath = ConfigDotPath<LoadedConfig> | (string & {})

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const MISSING = Symbol('@stacksjs/config:missing')

/**
 * Thrown by typed configuration getters (`configString`, `configInteger`,
 * `configFloat`, `configBoolean`, `configArray`) when a resolved value does
 * not match the expected runtime type.
 */
export class ConfigTypeError extends TypeError {
  public readonly key: string
  public readonly expected: string
  public readonly actual: string

  constructor(key: string, expected: string, actual: string) {
    super(`[config] Configuration value for key "${key}" must be ${expected}, ${actual} given.`)
    this.name = 'ConfigTypeError'
    this.key = key
    this.expected = expected
    this.actual = actual
  }
}

/**
 * Typed dot-path accessor methods exposed on the live `config` proxy.
 */
export interface ConfigTypedGetters {
  get: typeof configGet
  has: typeof configHas
  set: typeof configSet
  string: typeof configString
  integer: typeof configInteger
  float: typeof configFloat
  boolean: typeof configBoolean
  array: typeof configArray
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false

  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function describeValueType(value: unknown): string {
  if (value === null)
    return 'null'
  if (Array.isArray(value))
    return 'array'

  if (typeof value === 'number') {
    if (Number.isNaN(value))
      return 'NaN'
    if (!Number.isFinite(value))
      return 'non-finite number'

    return Number.isInteger(value) ? 'integer' : 'float'
  }

  return typeof value
}

function parseReadSegments(path: string): string[] | null {
  if (typeof path !== 'string' || path.length === 0)
    return null

  const segments = path.split('.')

  for (const segment of segments) {
    if (segment.length === 0 || FORBIDDEN_SEGMENTS.has(segment))
      return null
  }

  return segments
}

function parseWriteSegments(path: string): string[] {
  if (typeof path !== 'string' || path.length === 0)
    throw new Error('[config] Configuration key path must be a non-empty string.')

  const segments = path.split('.')

  for (const segment of segments) {
    if (segment.length === 0)
      throw new Error(`[config] Invalid configuration key path "${path}": empty segment.`)
    if (FORBIDDEN_SEGMENTS.has(segment))
      throw new Error(`[config] Forbidden configuration key segment "${segment}" in path "${path}".`)
  }

  return segments
}

function readPath(path: string): unknown {
  const segments = parseReadSegments(path)
  if (!segments)
    return MISSING

  const root = config as unknown as Record<string, unknown>
  const first = segments[0]!
  if (!Object.hasOwn(root, first))
    return MISSING

  let current: unknown = root[first]

  for (let i = 1; i < segments.length; i++) {
    if (current === null || typeof current !== 'object')
      return MISSING

    const segment = segments[i]!
    if (!Object.hasOwn(current as object, segment))
      return MISSING

    current = (current as Record<string, unknown>)[segment]
  }

  return current === undefined ? MISSING : current
}

function cloneAndSet(
  current: unknown,
  effective: unknown,
  segments: readonly string[],
  index: number,
  value: unknown,
): Record<string, unknown> | unknown[] {
  const key = segments[index]!
  // Arrays replace defaults wholesale, so even a list inherited entirely
  // from defaults needs a copy of every item when writing one index.
  if (Array.isArray(effective)) {
    const items = effective.slice()
    const position = Number(key)
    if (!Number.isInteger(position) || position < 0 || position >= 0xFFFFFFFF || String(position) !== key)
      throw new Error(`[config] Invalid array index "${key}".`)

    items[position] = index === segments.length - 1
      ? value
      : cloneAndSet(items[position], items[position], segments, index + 1, value)
    return items
  }

  const base: Record<string, unknown> = isPlainObject(current) ? { ...current } : {}

  if (index === segments.length - 1) {
    base[key] = value
    return base
  }

  base[key] = cloneAndSet(base[key], isPlainObject(effective) ? effective[key] : undefined, segments, index + 1, value)
  return base
}

function resolveDefault<T>(defaultValue: T | (() => T)): T {
  return typeof defaultValue === 'function' ? (defaultValue as () => T)() : defaultValue
}

/**
 * Retrieve a configuration value by dot-notation path.
 * Returns `defaultValue` (or `undefined`) when the key is missing or blocked.
 */
export function configGet<P extends ConfigDotPath<LoadedConfig>>(path: P): ConfigPathValue<LoadedConfig, P>
export function configGet<P extends ConfigDotPath<LoadedConfig>, TDefault>(
  path: P,
  defaultValue: TDefault | (() => TDefault),
): Exclude<ConfigPathValue<LoadedConfig, P>, undefined> | TDefault
export function configGet<T = unknown>(path: string, defaultValue?: T | (() => T)): T

export function configGet<T = unknown>(path: string, defaultValue?: T | (() => T)): T {
  const value = readPath(path)
  if (value === MISSING)
    return (defaultValue === undefined ? undefined : resolveDefault(defaultValue)) as T

  return value as T
}

/**
 * Determine whether a non-undefined configuration value exists at the given dot-notation path.
 */
export function configHas(path: KnownConfigPath): boolean {
  return readPath(path) !== MISSING
}

/**
 * Set a configuration value at the given dot-notation path on the live runtime config.
 * Rejects prototype-pollution segments (`__proto__`, `constructor`, `prototype`).
 */
export function configSet<P extends KnownConfigPath>(
  path: P,
  value: P extends ConfigDotPath<LoadedConfig> ? ConfigPathValue<LoadedConfig, P> : unknown,
): void {
  const segments = parseWriteSegments(path)
  const root = config as unknown as Record<string, unknown>
  const section = segments[0]!

  if (segments.length === 1) {
    root[section] = value
    return
  }

  const existingOverride = readOverrideForWrite(section)
  root[section] = cloneAndSet(existingOverride, root[section], segments, 1, value)
}

/**
 * Get a string configuration value, throwing `ConfigTypeError` if the resolved value is not a string.
 */
export function configString(path: KnownConfigPath, defaultValue?: string | (() => string)): string {
  const raw = readPath(path)
  const value = raw === MISSING
    ? (defaultValue === undefined ? undefined : resolveDefault(defaultValue))
    : raw

  if (typeof value !== 'string')
    throw new ConfigTypeError(path, 'a string', describeValueType(value))

  return value
}

/**
 * Get an integer configuration value, throwing `ConfigTypeError` if the resolved value is not an integer.
 */
export function configInteger(path: KnownConfigPath, defaultValue?: number | (() => number)): number {
  const raw = readPath(path)
  const value = raw === MISSING
    ? (defaultValue === undefined ? undefined : resolveDefault(defaultValue))
    : raw

  if (typeof value !== 'number' || !Number.isInteger(value))
    throw new ConfigTypeError(path, 'an integer', describeValueType(value))

  return value
}

/**
 * Get a finite numeric configuration value, throwing `ConfigTypeError` if the resolved value is not a finite number.
 */
export function configFloat(path: KnownConfigPath, defaultValue?: number | (() => number)): number {
  const raw = readPath(path)
  const value = raw === MISSING
    ? (defaultValue === undefined ? undefined : resolveDefault(defaultValue))
    : raw

  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new ConfigTypeError(path, 'a finite number', describeValueType(value))

  return value
}

/**
 * Get a boolean configuration value, throwing `ConfigTypeError` if the resolved value is not a boolean.
 */
export function configBoolean(path: KnownConfigPath, defaultValue?: boolean | (() => boolean)): boolean {
  const raw = readPath(path)
  const value = raw === MISSING
    ? (defaultValue === undefined ? undefined : resolveDefault(defaultValue))
    : raw

  if (typeof value !== 'boolean')
    throw new ConfigTypeError(path, 'a boolean', describeValueType(value))

  return value
}

/**
 * Get an array configuration value, throwing `ConfigTypeError` if the resolved value is not an array.
 */
export function configArray<T = unknown>(path: KnownConfigPath, defaultValue?: T[] | (() => T[])): T[] {
  const raw = readPath(path)
  const value = raw === MISSING
    ? (defaultValue === undefined ? undefined : resolveDefault(defaultValue))
    : raw

  if (!Array.isArray(value))
    throw new ConfigTypeError(path, 'an array', describeValueType(value))

  return value as T[]
}
