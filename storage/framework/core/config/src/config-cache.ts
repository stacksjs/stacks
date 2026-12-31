import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { projectPath } from '@stacksjs/path'
import { config } from './runtime'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const OMIT = Symbol('@stacksjs/config:omit')

export interface ConfigCacheWriteResult {
  path: string
  snapshot: Record<string, unknown>
  sections: number
  bytes: number
}

/**
 * Resolve the default path for the compiled JSON configuration cache file:
 * `<projectRoot>/storage/framework/cache/config.json`.
 */
export function defaultConfigCachePath(projectRoot?: string): string {
  const root = projectRoot ?? projectPath()
  return resolve(root, 'storage', 'framework', 'cache', 'config.json')
}

function serializeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null)
    return null

  const kind = typeof value
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol')
    return OMIT

  if (kind === 'string' || kind === 'boolean')
    return value

  if (typeof value === 'number')
    return Number.isFinite(value) ? value : null

  if (typeof value === 'bigint')
    return value.toString()

  if (kind !== 'object')
    return OMIT

  const obj = value as object
  if (seen.has(obj))
    return OMIT

  if (obj instanceof Date)
    return Number.isNaN(obj.getTime()) ? null : obj.toISOString()

  if (obj instanceof RegExp)
    return obj.toString()

  seen.add(obj)

  try {
    if (Array.isArray(obj)) {
      const items: unknown[] = []

      for (const item of obj) {
        const serialized = serializeValue(item, seen)
        if (serialized !== OMIT)
          items.push(serialized)
      }

      return items
    }

    if (obj instanceof Set) {
      const items: unknown[] = []

      for (const item of obj) {
        const serialized = serializeValue(item, seen)
        if (serialized !== OMIT)
          items.push(serialized)
      }

      return items
    }

    if (obj instanceof Map) {
      const out: Record<string, unknown> = {}

      for (const [k, v] of obj.entries()) {
        if (typeof k !== 'string' || FORBIDDEN_KEYS.has(k))
          continue

        const serialized = serializeValue(v, seen)
        if (serialized !== OMIT)
          out[k] = serialized
      }

      return out
    }

    const out: Record<string, unknown> = {}

    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(key))
        continue

      let raw: unknown

      try {
        raw = (obj as Record<string, unknown>)[key]
      }
      catch {
        continue
      }

      const serialized = serializeValue(raw, seen)
      if (serialized !== OMIT)
        out[key] = serialized
    }

    return out
  }
  finally {
    seen.delete(obj)
  }
}

function sanitizeParsed(value: unknown): unknown {
  if (value === null || typeof value !== 'object')
    return value

  if (Array.isArray(value))
    return value.map(sanitizeParsed)

  const out: Record<string, unknown> = {}

  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key))
      continue

    out[key] = sanitizeParsed((value as Record<string, unknown>)[key])
  }

  return out
}

/**
 * Produce a JSON-safe plain snapshot of the given config object (or the live
 * runtime `config` proxy when omitted), stripping functions, symbols,
 * undefined values, and circular references.
 */
export function serializeConfigSnapshot(cfg?: Record<string, unknown>): Record<string, unknown> {
  const source = cfg ?? (config as unknown as Record<string, unknown>)
  if (source === null || (typeof source !== 'object' && typeof source !== 'function') || Array.isArray(source))
    return {}

  // Read top-level sections directly so the live `config` Proxy (whose target
  // is a function to avoid engine IC sealing) serializes cleanly both when
  // omitted and when passed explicitly as `serializeConfigSnapshot(config)`.
  const seen = new WeakSet<object>()
  seen.add(source as object)
  const out: Record<string, unknown> = {}

  for (const key of Object.keys(source)) {
    if (FORBIDDEN_KEYS.has(key))
      continue

    let raw: unknown

    try {
      raw = source[key]
    }
    catch {
      continue
    }

    const serialized = serializeValue(raw, seen)
    if (serialized !== OMIT)
      out[key] = serialized
  }

  return out
}

/**
 * Serialize and atomically write the configuration snapshot to disk.
 */
export function writeConfigCache(cfg?: Record<string, unknown>, filePath?: string): ConfigCacheWriteResult {
  const target = filePath ?? defaultConfigCachePath()
  const snapshot = serializeConfigSnapshot(cfg)
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`

  mkdirSync(dirname(target), { recursive: true })
  const tempPath = `${target}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`

  try {
    writeFileSync(tempPath, payload, 'utf-8')
    renameSync(tempPath, target)
  }
  catch (error) {
    try {
      rmSync(tempPath, { force: true })
    }
    catch {
      // Ignore cleanup failures
    }

    throw error
  }

  return {
    path: target,
    snapshot,
    sections: Object.keys(snapshot).length,
    bytes: Buffer.byteLength(payload, 'utf-8'),
  }
}

/**
 * Check whether a configuration cache file currently exists on disk.
 */
export function hasConfigCache(filePath?: string): boolean {
  const target = filePath ?? defaultConfigCachePath()
  if (!existsSync(target))
    return false

  try {
    return statSync(target).isFile()
  }
  catch {
    return false
  }
}

/**
 * Read and parse the cached configuration snapshot from disk.
 * Returns `null` when the cache file is absent or unreadable/malformed.
 */
export function readConfigCache(filePath?: string): Record<string, unknown> | null {
  const target = filePath ?? defaultConfigCachePath()
  if (!hasConfigCache(target))
    return null

  try {
    const raw = readFileSync(target, 'utf-8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return null

    return sanitizeParsed(parsed) as Record<string, unknown>
  }
  catch {
    return null
  }
}

/**
 * Remove the configuration cache file if present.
 * Returns `true` if a cache file existed and was deleted, `false` otherwise.
 */
export function clearConfigCache(filePath?: string): boolean {
  const target = filePath ?? defaultConfigCachePath()
  if (!hasConfigCache(target))
    return false

  rmSync(target, { force: true })
  return true
}
