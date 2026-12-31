import type { SettingsRegistry } from './index'
import type {
  DefineSettingsOptions,
  InferSettingsValues,
  KnownSettingsGroup,
  SettingFieldSchema,
  SettingsCache,
  SettingsCustomSchema,
  SettingsDefinition,
  SettingsEventDispatcher,
  SettingsFieldMap,
  SettingsReadOptions,
  SettingsReadOptionsArg,
  SettingsRecord,
  SettingsSchemaInput,
  SettingsStore,
  SettingsUpdateEvent,
  SettingsUpdateListener,
  SettingsWriteOptions,
  SettingsWriteOptionsArg,
} from './types'
import { isDeepStrictEqual } from 'node:util'
import { decryptSettingPayload, encryptSettingPayload, isEncryptedPayload, REDACTED_VALUE } from './crypto'
import { MemorySettingsStore } from './stores'
import { SettingsError, SettingsValidationError } from './types'

const DEFAULT_CACHE_TTL_MS = 60_000
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

interface CacheEntry {
  value: unknown
  expiresAt: number
}

class MemorySettingsCache implements SettingsCache {
  private readonly entries: Map<string, CacheEntry> = new Map()

  get<T = unknown>(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined

    if (entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }

    return entry.value as T
  }

  set(key: string, value: unknown, ttlMs = DEFAULT_CACHE_TTL_MS): void {
    const expiresAt = ttlMs > 0 ? Date.now() + ttlMs : 0
    this.entries.set(key, { value, expiresAt })
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }
}

function isCustomSchema<T extends Record<string, unknown>>(
  schema: SettingsSchemaInput<T>,
): schema is SettingsCustomSchema<T> {
  return (
    typeof schema === 'object'
    && schema !== null
    && 'defaults' in schema
    && typeof (schema as SettingsCustomSchema<T>).defaults === 'object'
    && (
      typeof (schema as SettingsCustomSchema<T>).parse === 'function'
      || typeof (schema as SettingsCustomSchema<T>).safeParse === 'function'
      || typeof (schema as SettingsCustomSchema<T>).validate === 'function'
    )
  )
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value

  return structuredClone(value)
}

function serializeValue(group: string, key: string, value: unknown): string {
  // JSON silently drops undefined properties and replaces non-finite numbers
  // with null. Never report a successful write that reads back differently.
  try {
    const serialized = JSON.stringify(value)
    if (serialized !== undefined && isDeepStrictEqual(value, JSON.parse(serialized))) {
      return serialized
    }
  }
  catch {
    // Cycles and BigInt are validation errors too.
  }

  throw new SettingsValidationError(group, [`"${key}" must be JSON-serializable without data loss`])
}

function getDefaults<T extends Record<string, unknown>>(def: SettingsDefinition<string, T>): T {
  if (isCustomSchema(def.schema)) {
    return cloneValue(def.schema.defaults)
  }

  const out: Record<string, unknown> = {}

  for (const [key, field] of Object.entries(def.schema as SettingsFieldMap)) {
    out[key] = cloneValue(field.default)
  }

  return out as T
}

function validateField(key: string, value: unknown, field: SettingFieldSchema): string | null {
  if (value === null) {
    return field.nullable ? null : `"${key}" cannot be null`
  }

  switch (field.type) {
    case 'string':
      if (typeof value !== 'string') return `"${key}" must be a string`

      {
        // Characters, as the message says and a database column counts them:
        // `.length` counts UTF-16 units, so ten emoji failed a max of 10.
        const characters = [...value].length
        if (field.min !== undefined && characters < field.min)
          return `"${key}" must be at least ${field.min} characters`
        if (field.max !== undefined && characters > field.max)
          return `"${key}" must be at most ${field.max} characters`
      }
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `"${key}" must be a finite number`
      if (field.min !== undefined && value < field.min)
        return `"${key}" must be >= ${field.min}`
      if (field.max !== undefined && value > field.max)
        return `"${key}" must be <= ${field.max}`
      break
    case 'boolean':
      if (typeof value !== 'boolean') return `"${key}" must be a boolean`
      break
    case 'array':
      if (!Array.isArray(value)) return `"${key}" must be an array`
      if (field.min !== undefined && value.length < field.min)
        return `"${key}" must contain at least ${field.min} items`
      if (field.max !== undefined && value.length > field.max)
        return `"${key}" must contain at most ${field.max} items`
      break
    case 'json':
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol')
        return `"${key}" must be JSON-serializable`
      break
  }

  if ('enum' in field && field.enum && !(field.enum as readonly unknown[]).includes(value)) {
    return `"${key}" must be one of: ${(field.enum as readonly unknown[]).map(v => JSON.stringify(v)).join(', ')}`
  }

  if (field.validate) {
    const verdict = field.validate(value as never)
    if (verdict === false) return `"${key}" failed validation`
    if (typeof verdict === 'string') return `"${key}": ${verdict}`
  }

  return null
}

function validateGroupValues<T extends Record<string, unknown>>(
  def: SettingsDefinition<string, T>,
  merged: Record<string, unknown>,
  writtenKeys: string[],
): T {
  if (isCustomSchema(def.schema)) {
    if (typeof def.schema.safeParse === 'function') {
      const parsed = def.schema.safeParse(merged)

      if (!parsed.success) {
        const msg = parsed.error instanceof Error ? parsed.error.message : String(parsed.error)
        throw new SettingsValidationError(def.group, [msg])
      }

      return parsed.data
    }

    if (typeof def.schema.parse === 'function') {
      try {
        return def.schema.parse(merged)
      }
      catch (err) {
        throw new SettingsValidationError(def.group, [err instanceof Error ? err.message : String(err)])
      }
    }

    if (typeof def.schema.validate === 'function') {
      const res = def.schema.validate(merged)

      if (res && typeof res === 'object' && 'valid' in res) {
        const outcome = res as { valid: boolean, errors?: unknown, data?: T }

        if (!outcome.valid) {
          const issues = Array.isArray(outcome.errors)
            ? outcome.errors.map(String)
            : [outcome.errors ? String(outcome.errors) : 'Schema validation failed']
          throw new SettingsValidationError(def.group, issues)
        }

        return (outcome.data ?? merged) as T
      }

      return res as T
    }

    return merged as T
  }

  const fieldMap = def.schema as SettingsFieldMap
  const issues: string[] = []

  for (const key of writtenKeys) {
    if (UNSAFE_KEYS.has(key) || !Object.hasOwn(fieldMap, key)) {
      issues.push(`unknown setting "${key}"`)
      continue
    }

    const field = fieldMap[key]!
    const problem = validateField(key, merged[key], field)
    if (problem) issues.push(problem)
  }

  if (issues.length > 0) {
    throw new SettingsValidationError(def.group, issues)
  }

  return merged as T
}

async function emitDefaultStacksEvent(eventName: 'settings.updated', payload: SettingsUpdateEvent): Promise<void> {
  try {
    const mod = await import('@stacksjs/events') as { events?: { emit?: (name: string, data: unknown) => void } }
    mod.events?.emit?.(eventName, payload)
  }
  catch {
    // `@stacksjs/events` is an optional peer dependency.
  }
}

export class SettingsManager {
  private readonly definitions: Map<string, SettingsDefinition<string, Record<string, unknown>>> = new Map()
  private store: SettingsStore
  private cache: SettingsCache
  private cacheRevision = 0
  private cacheNamespace = ''
  private readonly writes = new Map<string, Promise<void>>()
  private encryptionKey?: string | Uint8Array
  private readonly listeners: Set<SettingsUpdateListener> = new Set()
  private eventDispatcher: SettingsEventDispatcher | null = emitDefaultStacksEvent

  constructor(store?: SettingsStore, cache?: SettingsCache) {
    this.store = store ?? new MemorySettingsStore()
    this.cache = cache ?? new MemorySettingsCache()
  }

  /** Register a settings group definition. */
  register<Group extends string, T extends Record<string, unknown>, TenantScoped extends boolean = boolean>(
    def: SettingsDefinition<Group, T, TenantScoped>,
  ): SettingsDefinition<Group, T, TenantScoped> {
    this.definitions.set(def.group, def)
    return def
  }

  /** Look up a registered definition by name. */
  definition<G extends keyof SettingsRegistry & string>(
    group: G,
  ): SettingsDefinition<G, SettingsRegistry[G]> | undefined
  definition<T extends Record<string, unknown> = Record<string, unknown>>(
    group: KnownSettingsGroup,
  ): SettingsDefinition<string, T> | undefined
  definition<T extends Record<string, unknown> = Record<string, unknown>>(
    group: string,
  ): SettingsDefinition<string, T> | undefined {
    return this.definitions.get(group) as SettingsDefinition<string, T> | undefined
  }

  /** List all registered settings group names. */
  groups(): KnownSettingsGroup[] {
    return [...this.definitions.keys()]
  }

  /** Swap the backing persistence store (and clear any stale cache). */
  useStore(store: SettingsStore): void {
    this.store = store
    // useStore is synchronous. Isolate new reads even while an adapter clears.
    const namespace = crypto.randomUUID()
    this.cacheNamespace = namespace
    this.cacheRevision++
    const cache = this.cache

    if (cache.clear) {
      void this.clearCache().then(() => {
        if (this.cacheNamespace === namespace) this.cacheNamespace = ''
      }).catch(() => {
        // Keep the isolated namespace if the old entries could not be cleared.
      })
    }
  }

  /** Return the active settings store. */
  getStore(): SettingsStore {
    return this.store
  }

  /** Swap the cache-aside adapter. */
  useCache(cache: SettingsCache): void {
    this.cacheRevision++
    // A new adapter can wrap the same backing cache. Keep invalidated
    // namespaces inaccessible across reattachment.
    this.cache = cache
  }

  /** Configure an explicit encryption key (falls back to `process.env.APP_KEY`). */
  setEncryptionKey(key: string | Uint8Array | undefined): void {
    this.encryptionKey = key
  }

  /** Override or disable (`null`) the `'settings.updated'` event dispatcher. */
  useEventDispatcher(dispatcher: SettingsEventDispatcher | null): void {
    this.eventDispatcher = dispatcher
  }

  /** Register an audit callback fired whenever settings are updated or forgotten. */
  onUpdated(listener: SettingsUpdateListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Clear cache entries (useful in tests or manual cache flushes). */
  async clearCache(): Promise<void> {
    this.cacheRevision++
    if (this.cache.clear) await this.cache.clear()
    else this.cacheNamespace = crypto.randomUUID()
  }

  /** Reset store, cache, definitions, key, and listeners (primarily for tests). */
  reset(): void {
    this.cacheRevision++
    this.cacheNamespace = ''
    this.writes.clear()
    this.definitions.clear()
    this.store = new MemorySettingsStore()
    this.cache = new MemorySettingsCache()
    this.encryptionKey = undefined
    this.listeners.clear()
    this.eventDispatcher = emitDefaultStacksEvent
  }

  private resolveDefinition<T extends Record<string, unknown>>(
    groupOrDef: string | SettingsDefinition<string, T>,
  ): SettingsDefinition<string, T> {
    if (typeof groupOrDef !== 'string') {
      if (!this.definitions.has(groupOrDef.group)) {
        this.definitions.set(groupOrDef.group, groupOrDef)
      }

      return groupOrDef
    }

    const found = this.definitions.get(groupOrDef)
    if (!found) {
      throw new SettingsError(`Settings group "${groupOrDef}" is not registered. Call defineSettings() or Settings.register() first.`)
    }

    return found as SettingsDefinition<string, T>
  }

  private resolveTenantId(def: SettingsDefinition<string, Record<string, unknown>>, tenantId?: string): string {
    if (def.tenantScoped) {
      if (!tenantId || !tenantId.trim()) {
        throw new SettingsError(`Settings group "${def.group}" is tenant-scoped and requires a non-empty tenantId.`)
      }

      return tenantId.trim()
    }

    return tenantId ? tenantId.trim() : ''
  }

  private resolveKey(override?: string | Uint8Array): string | Uint8Array | undefined {
    return override ?? this.encryptionKey ?? (typeof process !== 'undefined' ? process.env.APP_KEY : undefined)
  }

  private cacheKey(group: string, tenantId: string): string {
    return JSON.stringify([this.cacheNamespace, tenantId, group])
  }

  private aadContext(tenantId: string, group: string, key: string): string {
    return `${tenantId}:${group}:${key}`
  }

  /** Read all typed settings for a group (merging stored values over schema defaults). */
  async all<Group extends string, T extends Record<string, unknown>, TenantScoped extends boolean>(
    groupOrDef: SettingsDefinition<Group, T, TenantScoped>,
    ...args: SettingsReadOptionsArg<TenantScoped>
  ): Promise<T>
  async all<G extends keyof SettingsRegistry & string>(
    groupOrDef: G,
    options?: SettingsReadOptions,
  ): Promise<SettingsRegistry[G]>
  async all<T extends Record<string, unknown> = Record<string, unknown>>(
    groupOrDef: KnownSettingsGroup,
    options?: SettingsReadOptions,
  ): Promise<T>
  async all<T extends Record<string, unknown>>(
    groupOrDef: string | SettingsDefinition<string, T>,
    options: SettingsReadOptions = {},
  ): Promise<T> {
    const def = this.resolveDefinition(groupOrDef)
    const tenantId = this.resolveTenantId(def, options.tenantId)
    const store = this.store
    const cKey = this.cacheKey(def.group, tenantId)
    const cache = this.cache
    const revision = this.cacheRevision

    if (!options.bypassCache && def.cacheTtl > 0) {
      const cached = await cache.get<T>(cKey)
      if (cached !== undefined) {
        return cloneValue(cached)
      }
    }

    const result = await this.readStore(store, def, tenantId, this.resolveKey(options.encryptionKey))

    if (revision === this.cacheRevision && def.cacheTtl > 0) {
      await cache.set(cKey, cloneValue(result), def.cacheTtl)
      // An asynchronous cache fill may itself finish after invalidation.
      if (revision !== this.cacheRevision) await cache.delete(cKey)
    }

    return cloneValue(result)
  }

  private async readStore<T extends Record<string, unknown>>(
    store: SettingsStore,
    def: SettingsDefinition<string, T>,
    tenantId: string,
    encKey?: string | Uint8Array,
  ): Promise<T> {
    const merged = getDefaults(def) as Record<string, unknown>
    const records = await store.getGroup(def.group, tenantId)

    for (const record of records) {
      if (UNSAFE_KEYS.has(record.name)) continue

      let rawJson = record.payload

      if (record.encrypted || isEncryptedPayload(rawJson)) {
        rawJson = await decryptSettingPayload(rawJson, encKey, this.aadContext(tenantId, def.group, record.name))
      }

      try {
        merged[record.name] = JSON.parse(rawJson)
      }
      catch {
        merged[record.name] = rawJson
      }
    }

    return merged as T
  }

  // Serialize read/validate/write per tenant and group. Release before invoking
  // listeners, which may themselves update the same settings.
  private async withWriteLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(key)
    const { promise, resolve } = Promise.withResolvers<void>()
    this.writes.set(key, promise)
    try {
      if (previous) await previous
      return await operation()
    }
    finally {
      if (this.writes.get(key) === promise) this.writes.delete(key)
      resolve()
    }
  }

  /** Read a single setting key or the entire group. */
  async get<Group extends string, T extends Record<string, unknown>, TenantScoped extends boolean, K extends keyof T>(
    groupOrDef: SettingsDefinition<Group, T, TenantScoped>,
    key: K,
    ...args: SettingsReadOptionsArg<TenantScoped>
  ): Promise<T[K]>
  async get<Group extends string, T extends Record<string, unknown>>(
    groupOrDef: SettingsDefinition<Group, T, false>,
    key?: undefined,
    options?: SettingsReadOptions,
  ): Promise<T>
  async get<Group extends string, T extends Record<string, unknown>, TenantScoped extends boolean>(
    groupOrDef: SettingsDefinition<Group, T, TenantScoped>,
    key: undefined,
    ...args: SettingsReadOptionsArg<TenantScoped>
  ): Promise<T>
  async get<G extends keyof SettingsRegistry & string, K extends keyof SettingsRegistry[G] & string>(
    groupOrDef: G,
    key: K,
    options?: SettingsReadOptions,
  ): Promise<SettingsRegistry[G][K]>
  async get<G extends keyof SettingsRegistry & string>(
    groupOrDef: G,
    key?: undefined,
    options?: SettingsReadOptions,
  ): Promise<SettingsRegistry[G]>
  async get<V = unknown, G extends string = string>(
    groupOrDef: G extends keyof SettingsRegistry ? never : G,
    key: string,
    options?: SettingsReadOptions,
  ): Promise<V>
  async get<T extends Record<string, unknown> = Record<string, unknown>, G extends string = string>(
    groupOrDef: G extends keyof SettingsRegistry ? never : G,
    key?: undefined,
    options?: SettingsReadOptions,
  ): Promise<T>
  async get(
    groupOrDef: string | SettingsDefinition<string, Record<string, unknown>>,
    key?: string,
    options: SettingsReadOptions = {},
  ): Promise<unknown> {
    const groupValues = await this.all(groupOrDef as SettingsDefinition<string, Record<string, unknown>, false>, options)

    if (key === undefined) {
      return groupValues
    }

    const def = this.resolveDefinition(groupOrDef)
    if (!isCustomSchema(def.schema) && !Object.hasOwn(def.schema, key)) {
      throw new SettingsError(`Unknown setting key "${key}" in group "${def.group}".`)
    }

    return groupValues[key]
  }

  /** Validate, encrypt secret fields, persist, invalidate cache, and notify audit hooks. */
  async set<Group extends string, T extends Record<string, unknown>, TenantScoped extends boolean>(
    groupOrDef: SettingsDefinition<Group, T, TenantScoped>,
    values: Partial<T>,
    ...args: SettingsWriteOptionsArg<TenantScoped>
  ): Promise<T>
  async set<G extends keyof SettingsRegistry & string>(
    groupOrDef: G,
    values: Partial<SettingsRegistry[G]>,
    options?: SettingsWriteOptions,
  ): Promise<SettingsRegistry[G]>
  async set<T extends Record<string, unknown> = Record<string, unknown>, G extends string = string>(
    groupOrDef: G extends keyof SettingsRegistry ? never : G,
    values: Partial<T>,
    options?: SettingsWriteOptions,
  ): Promise<T>
  async set<T extends Record<string, unknown>>(
    groupOrDef: string | SettingsDefinition<string, T>,
    values: Partial<T>,
    options: SettingsWriteOptions = {},
  ): Promise<T> {
    const def = this.resolveDefinition(groupOrDef)
    const tenantId = this.resolveTenantId(def, options.tenantId)
    const store = this.store
    const keys = Object.keys(values)
    if (keys.length === 0) {
      return this.all(def as SettingsDefinition<string, T, false>, { tenantId, encryptionKey: options.encryptionKey })
    }

    let snapshot: Partial<T>

    try {
      snapshot = cloneValue(values)
    }
    catch {
      throw new SettingsValidationError(def.group, ['Values must be JSON-serializable'])
    }

    const encKey = this.resolveKey(options.encryptionKey)
    const actor = options.actor
    const scope = JSON.stringify([tenantId, def.group])
    const { validated, now } = await this.withWriteLock(scope, async () => {
      const current = await this.readStore(store, def, tenantId, encKey)
      const candidate: Record<string, unknown> = { ...current }

      for (const key of keys) {
        if (UNSAFE_KEYS.has(key)) {
          throw new SettingsValidationError(def.group, [`unsafe setting key "${key}"`])
        }

        candidate[key] = snapshot[key]
      }

      const validated = validateGroupValues(def, candidate, keys)
      const now = new Date().toISOString()
      const records: SettingsRecord[] = []

      for (const key of keys) {
        const value = (validated as Record<string, unknown>)[key]
        const serialized = serializeValue(def.group, key, value)
        const isSecret = def.encryptedSet.has(key)
        const payload = isSecret
          ? await encryptSettingPayload(serialized, encKey, this.aadContext(tenantId, def.group, key))
          : serialized
        records.push({
          group: def.group,
          name: key,
          tenantId,
          payload,
          encrypted: isSecret,
          updatedAt: now,
        })
      }

      await store.setMany(records)
      this.cacheRevision++
      await this.cache.delete(this.cacheKey(def.group, tenantId))
      return { validated, now }
    })

    await this.emitAuditEvent({
      group: def.group,
      ...(tenantId ? { tenantId } : {}),
      action: 'set',
      keys,
      values: this.redactValues(def, validated, keys),
      ...(actor ? { actor } : {}),
      timestamp: now,
    })

    return cloneValue(validated)
  }

  /** Forget a single setting key (reverting it to its schema default) or an entire group. */
  async forget<Group extends string, T extends Record<string, unknown>>(
    groupOrDef: SettingsDefinition<Group, T, false>,
    key?: Extract<keyof T, string>,
    options?: SettingsWriteOptions,
  ): Promise<void>
  async forget<Group extends string, T extends Record<string, unknown>, TenantScoped extends boolean>(
    groupOrDef: SettingsDefinition<Group, T, TenantScoped>,
    key: Extract<keyof T, string> | undefined,
    ...args: SettingsWriteOptionsArg<TenantScoped>
  ): Promise<void>
  async forget<G extends keyof SettingsRegistry & string>(
    groupOrDef: G,
    key?: Extract<keyof SettingsRegistry[G], string>,
    options?: SettingsWriteOptions,
  ): Promise<void>
  async forget<G extends string = string>(
    groupOrDef: G extends keyof SettingsRegistry ? never : G,
    key?: string,
    options?: SettingsWriteOptions,
  ): Promise<void>
  async forget(
    groupOrDef: string | SettingsDefinition<string, Record<string, unknown>>,
    key?: string,
    options: SettingsWriteOptions = {},
  ): Promise<void> {
    const def = this.resolveDefinition(groupOrDef)
    const tenantId = this.resolveTenantId(def, options.tenantId)
    const store = this.store
    const now = new Date().toISOString()

    const actor = options.actor
    const scope = JSON.stringify([tenantId, def.group])
    const forgottenKeys = await this.withWriteLock(scope, async () => {
      let keys: string[]

      if (key !== undefined) {
        await store.delete(def.group, key, tenantId)
        keys = [key]
      }
      else {
        const existing = await store.getGroup(def.group, tenantId)
        keys = existing.map(r => r.name)
        await store.deleteGroup(def.group, tenantId)
      }

      this.cacheRevision++
      await this.cache.delete(this.cacheKey(def.group, tenantId))
      return keys
    })

    const redactedValues: Record<string, unknown> = {}

    for (const k of forgottenKeys) {
      redactedValues[k] = def.encryptedSet.has(k) ? REDACTED_VALUE : undefined
    }

    await this.emitAuditEvent({
      group: def.group,
      ...(tenantId ? { tenantId } : {}),
      action: 'forget',
      keys: forgottenKeys,
      values: redactedValues,
      ...(actor ? { actor } : {}),
      timestamp: now,
    })
  }

  private redactValues(
    def: SettingsDefinition<string, Record<string, unknown>>,
    values: Record<string, unknown>,
    keys: string[],
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {}

    for (const key of keys) {
      out[key] = def.encryptedSet.has(key) ? REDACTED_VALUE : cloneValue(values[key])
    }

    return out
  }

  private async emitAuditEvent(event: SettingsUpdateEvent): Promise<void> {
    for (const listener of [...this.listeners]) {
      await listener(cloneValue(event))
    }

    if (this.eventDispatcher) {
      await this.eventDispatcher('settings.updated', event)
    }
  }
}

export const Settings: SettingsManager = new SettingsManager()

/**
 * Define and register a strongly-typed runtime settings group.
 */
export function defineSettings<
  Group extends string,
  const S extends SettingsFieldMap | SettingsCustomSchema,
  const TenantScoped extends boolean = false,
>(
  group: Group,
  options: DefineSettingsOptions<S, TenantScoped>,
): SettingsDefinition<Group, InferSettingsValues<S>, TenantScoped> {
  const trimmedGroup = group.trim()
  if (!trimmedGroup) {
    throw new SettingsError('Settings group name must be a non-empty string.')
  }

  const encrypted = [...new Set(options.encrypted ?? [])]
  const def: SettingsDefinition<Group, InferSettingsValues<S>, TenantScoped> = {
    group: trimmedGroup as Group,
    schema: options.schema as unknown as SettingsSchemaInput<InferSettingsValues<S>>,
    encrypted,
    encryptedSet: new Set(encrypted),
    cacheTtl: options.cacheTtl ?? DEFAULT_CACHE_TTL_MS,
    tenantScoped: (options.tenantScoped ?? false) as TenantScoped,
  }

  Settings.register(def)
  return def
}
