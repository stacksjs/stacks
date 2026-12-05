import type {
  DiscoverableFeature,
  FeatureDefinition,
  FeatureDriver,
  FeatureDriverFactory,
  FeatureEvaluation,
  FeatureFlagManagerOptions,
  FeatureLoadInput,
  FeatureLookupPair,
  FeatureLookupResult,
  FeatureResolver,
  FeatureScope,
  FeatureValue,
} from './types'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readdir } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MemoryFeatureFlagDriver } from './drivers/memory'
import { FeatureNotDefinedError } from './errors'
import { featureScopeKey } from './scope'
import { normalizeFeatureValue } from './value'

type EvaluationListener = (evaluation: FeatureEvaluation) => void | Promise<void>

function toKebabCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .toLowerCase()
}

function isDiscoverableObject(value: unknown): value is DiscoverableFeature {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { resolve?: unknown }).resolve === 'function'
}

function isDiscoverableClass(
  value: unknown,
): value is (new () => DiscoverableFeature) & { featureName?: string, resolve?: DiscoverableFeature['resolve'] } {
  if (typeof value !== 'function') return false
  const proto = (value as { prototype?: Record<string, unknown> }).prototype
  return (proto !== undefined && typeof proto.resolve === 'function')
    || typeof (value as { resolve?: unknown }).resolve === 'function'
}

async function collectFeatureFiles(dir: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  }
  catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw err
  }

  const files: string[] = []
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...await collectFeatureFiles(fullPath))
      continue
    }
    if (!entry.isFile()) continue
    const ext = extname(entry.name)
    if (!['.ts', '.js', '.mjs'].includes(ext)) continue
    if (entry.name.endsWith('.d.ts') || /\.(?:test|spec)\.[cm]?[jt]s$/.test(entry.name)) continue
    files.push(fullPath)
  }

  return files.sort()
}

function featureName(name: string): string {
  if (typeof name !== 'string' || name.trim().length === 0)
    throw new TypeError('Feature flag names must be non-empty strings.')
  if (name !== name.trim())
    throw new TypeError('Feature flag names cannot start or end with whitespace.')
  if (new TextEncoder().encode(name).byteLength > 191)
    throw new TypeError('Feature flag names cannot exceed 191 UTF-8 bytes.')
  return name
}

function evaluationKey(name: string, scopeKey: string): string {
  return JSON.stringify([name, scopeKey])
}

function prepareDefinition(definition: FeatureDefinition): FeatureDefinition {
  return typeof definition === 'function' ? definition : normalizeFeatureValue(definition)
}

function setResult(result: Record<string, FeatureValue>, name: string, value: FeatureValue): void {
  Object.defineProperty(result, name, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

export class ScopedFeatureFlags<Scope = FeatureScope> {
  constructor(
    private readonly manager: FeatureFlagManager,
    readonly scope: Scope,
  ) {}

  value(name: string): Promise<FeatureValue> {
    return this.manager.value(name, this.scope)
  }

  values(names: readonly string[]): Promise<Record<string, FeatureValue>> {
    return this.manager.values(names, this.scope)
  }

  all(): Promise<Record<string, FeatureValue>> {
    return this.manager.all(this.scope)
  }

  active(name: string): Promise<boolean> {
    return this.manager.active(name, this.scope)
  }

  inactive(name: string): Promise<boolean> {
    return this.manager.inactive(name, this.scope)
  }

  activate(name: string, value: FeatureValue = true): Promise<void> {
    return this.manager.activate(name, value, this.scope)
  }

  deactivate(name: string): Promise<void> {
    return this.manager.deactivate(name, this.scope)
  }

  forget(name: string): Promise<void> {
    return this.manager.forget(name, this.scope)
  }

  load(names: readonly string[]): Promise<void> {
    return this.manager.load(names, this.scope)
  }

  loadMissing(names: readonly string[]): Promise<void> {
    return this.manager.loadMissing(names, this.scope)
  }

  when<Active, Inactive = undefined>(
    name: string,
    onActive: (value: FeatureValue) => Active | Promise<Active>,
    onInactive?: (value: FeatureValue) => Inactive | Promise<Inactive>,
  ): Promise<Active | Inactive | undefined> {
    return this.manager.when(name, onActive, onInactive, this.scope)
  }

  unless<Inactive, Active = undefined>(
    name: string,
    onInactive: (value: FeatureValue) => Inactive | Promise<Inactive>,
    onActive?: (value: FeatureValue) => Active | Promise<Active>,
  ): Promise<Inactive | Active | undefined> {
    return this.manager.unless(name, onInactive, onActive, this.scope)
  }
}

export class FeatureFlagManager {
  private readonly definitions = new Map<string, FeatureDefinition>()
  private readonly overrides = new Map<string, FeatureValue>()
  private readonly pending = new Map<string, Promise<FeatureValue>>()
  private readonly listeners = new Set<EvaluationListener>()
  private readonly cacheStorage = new AsyncLocalStorage<Map<string, FeatureValue>>()
  private readonly instanceCache = new Map<string, FeatureValue>()
  private readonly resolveScope: (scope: FeatureScope) => string
  private driverSource: FeatureDriver | FeatureDriverFactory
  private driverPromise?: Promise<FeatureDriver>
  private missingBehavior: 'false' | 'throw'

  constructor(options: FeatureFlagManagerOptions = {}) {
    this.driverSource = options.driver ?? new MemoryFeatureFlagDriver()
    this.missingBehavior = options.missing ?? 'false'
    this.resolveScope = options.scopeResolver ?? featureScopeKey
  }

  private activeCache(): Map<string, FeatureValue> {
    return this.cacheStorage.getStore() ?? this.instanceCache
  }

  /**
   * Run `fn` with an isolated per-request in-memory memoization cache backed by
   * `AsyncLocalStorage`, preventing repeated DB queries within a request and
   * isolating concurrent requests from one another.
   */
  runWithFeatureCache<T>(fn: () => T): T {
    return this.cacheStorage.run(new Map<string, FeatureValue>(), fn)
  }

  /**
   * Clear the active in-memory memoization cache without modifying persisted
   * driver storage.
   */
  flushCache(): void {
    const store = this.cacheStorage.getStore()
    if (store) store.clear()
    else this.instanceCache.clear()
  }

  /** Replace the storage driver. Existing definitions are retained. */
  use(driver: FeatureDriver | FeatureDriverFactory): this {
    this.driverSource = driver
    this.driverPromise = undefined
    this.pending.clear()
    this.flushCache()
    return this
  }

  missing(behavior: 'false' | 'throw'): this {
    this.missingBehavior = behavior
    return this
  }

  define<Scope = FeatureScope>(name: string, definition: FeatureDefinition<Scope>): this
  define(definitions: Record<string, FeatureDefinition>): this
  define<Scope = FeatureScope>(
    nameOrDefinitions: string | Record<string, FeatureDefinition>,
    definition?: FeatureDefinition<Scope>,
  ): this {
    if (typeof nameOrDefinitions === 'string') {
      if (definition === undefined)
        throw new TypeError(`A definition is required for feature '${nameOrDefinitions}'.`)
      this.definitions.set(featureName(nameOrDefinitions), prepareDefinition(definition as FeatureDefinition))
      return this
    }

    for (const [name, value] of Object.entries(nameOrDefinitions))
      this.definitions.set(featureName(name), prepareDefinition(value))
    return this
  }

  defined(name: string): boolean {
    return this.definitions.has(featureName(name))
  }

  definedNames(): string[] {
    return [...this.definitions.keys()]
  }

  clearDefinitions(): this {
    this.definitions.clear()
    return this
  }

  /**
   * Non-destructive global kill-switch: immediately forces `name` to `false`
   * across every scope without mutating or purging stored per-scope cohort rows.
   */
  forceOff(name: string): this {
    this.overrides.set(featureName(name), false)
    return this
  }

  /**
   * Non-destructive global force-on override: immediately forces `name` to
   * `value` (default `true`) across every scope without mutating stored rows.
   */
  forceOn(name: string, value: FeatureValue = true): this {
    this.overrides.set(featureName(name), normalizeFeatureValue(value))
    return this
  }

  /** Remove a global kill-switch/force-on override so normal evaluation & stored cohorts resume. */
  clearOverride(name: string): this {
    this.overrides.delete(featureName(name))
    return this
  }

  /** Inspect the active global override for `name`, if any. */
  getOverride(name: string): FeatureValue | undefined {
    const normalized = featureName(name)
    if (!this.overrides.has(normalized)) return undefined
    return normalizeFeatureValue(this.overrides.get(normalized)!)
  }

  /** Clear all active global overrides. */
  clearOverrides(): this {
    this.overrides.clear()
    return this
  }

  for<Scope>(scope: Scope): ScopedFeatureFlags<Scope> {
    return new ScopedFeatureFlags(this, scope)
  }

  async value(name: string, scope: FeatureScope = null): Promise<FeatureValue> {
    const normalizedName = featureName(name)
    const scopeKey = this.resolveScope(scope)

    // Global kill-switch / force-on overrides take precedence BEFORE cache and
    // per-scope DB rows so ops can toggle a flag instantly without destroying
    // sticky cohort assignments.
    if (this.overrides.has(normalizedName)) {
      const overridden = normalizeFeatureValue(this.overrides.get(normalizedName)!)
      await this.notify({ name: normalizedName, scope, scopeKey, value: overridden, source: 'override' })
      return overridden
    }

    const key = evaluationKey(normalizedName, scopeKey)

    const cache = this.activeCache()
    if (cache.has(key)) {
      const cached = normalizeFeatureValue(cache.get(key)!)
      await this.notify({ name: normalizedName, scope, scopeKey, value: cached, source: 'stored' })
      return cached
    }

    const inFlight = this.pending.get(key)
    if (inFlight) return inFlight

    const evaluation = this.evaluate(normalizedName, scope, scopeKey, key)
    this.pending.set(key, evaluation)
    try {
      return await evaluation
    }
    finally {
      if (this.pending.get(key) === evaluation) this.pending.delete(key)
    }
  }

  private async evaluate(name: string, scope: FeatureScope, scopeKey: string, key: string): Promise<FeatureValue> {
    const driver = await this.driver()
    const stored = await driver.get(name, scopeKey)
    if (stored !== undefined) {
      const value = normalizeFeatureValue(stored)
      this.activeCache().set(key, value)
      await this.notify({ name, scope, scopeKey, value, source: 'stored' })
      return normalizeFeatureValue(value)
    }

    const definition = this.definitions.get(name)
    if (definition === undefined) {
      if (this.missingBehavior === 'throw') throw new FeatureNotDefinedError(name)
      const value = false
      await this.notify({ name, scope, scopeKey, value, source: 'missing' })
      return value
    }

    const resolved = typeof definition === 'function'
      ? await (definition as FeatureResolver)(scope, { name, scope, scopeKey })
      : definition
    // Through add() when the driver has it: another process may have stored
    // this scope's value since the read above, and the first one stored is
    // the one every caller keeps.
    let value = normalizeFeatureValue(resolved)
    if (driver.add) value = normalizeFeatureValue(await driver.add(name, scopeKey, value))
    else await driver.set(name, scopeKey, value)
    this.activeCache().set(key, value)
    await this.notify({ name, scope, scopeKey, value, source: 'resolver' })
    return normalizeFeatureValue(value)
  }

  private normalizeLoadEntries(
    features: FeatureLoadInput,
    defaultScope: FeatureScope,
  ): Array<{ name: string, scope: FeatureScope, scopeKey: string, key: string }> {
    const entries: Array<{ name: string, scope: FeatureScope, scopeKey: string, key: string }> = []
    const seen = new Set<string>()

    const push = (rawName: string, scope: FeatureScope): void => {
      const name = featureName(rawName)
      const scopeKey = this.resolveScope(scope)
      const key = evaluationKey(name, scopeKey)
      if (!seen.has(key)) {
        seen.add(key)
        entries.push({ name, scope, scopeKey, key })
      }
    }

    if (Array.isArray(features)) {
      for (const name of features) {
        push(name, defaultScope)
      }
    }
    else {
      for (const [name, scopes] of Object.entries(features)) {
        if (Array.isArray(scopes)) {
          for (const scope of scopes) {
            push(name, scope)
          }
        }
        else {
          push(name, scopes)
        }
      }
    }

    return entries
  }

  private async batchFetch(
    driver: FeatureDriver,
    pairs: readonly FeatureLookupPair[],
  ): Promise<FeatureLookupResult[]> {
    if (pairs.length === 0) return []
    if (driver.getMany) {
      return await driver.getMany(pairs)
    }
    return await Promise.all(
      pairs.map(async ({ name, scope }) => ({
        name,
        scope,
        value: await driver.get(name, scope),
      })),
    )
  }

  private async preloadEntries(
    entries: Array<{ name: string, scope: FeatureScope, scopeKey: string, key: string }>,
  ): Promise<void> {
    if (entries.length === 0) return

    const entriesToFetch = entries.filter(entry => !this.overrides.has(entry.name))
    if (entriesToFetch.length === 0) return

    const driver = await this.driver()
    const cache = this.activeCache()
    const fetched = await this.batchFetch(
      driver,
      entriesToFetch.map(entry => ({ name: entry.name, scope: entry.scopeKey })),
    )

    for (let i = 0; i < entriesToFetch.length; i++) {
      const entry = entriesToFetch[i]!
      const stored = fetched[i]?.value

      if (stored !== undefined) {
        cache.set(entry.key, normalizeFeatureValue(stored))
        continue
      }

      const definition = this.definitions.get(entry.name)
      if (definition === undefined) {
        if (this.missingBehavior === 'throw') throw new FeatureNotDefinedError(entry.name)
        continue
      }

      const resolved = typeof definition === 'function'
        ? await (definition as FeatureResolver)(entry.scope, {
            name: entry.name,
            scope: entry.scope,
            scopeKey: entry.scopeKey,
          })
        : definition

      let value = normalizeFeatureValue(resolved)
      if (driver.add) value = normalizeFeatureValue(await driver.add(entry.name, entry.scopeKey, value))
      else await driver.set(entry.name, entry.scopeKey, value)
      cache.set(entry.key, value)
    }
  }

  /**
   * Eagerly load features into the in-memory memoization cache using a single
   * batched driver lookup. Supports both `['flag-a', 'flag-b']` (for `scope`)
   * and `{ 'flag-a': [user1, user2], 'flag-b': [user1, user2] }` multi-scope maps.
   */
  async load(features: FeatureLoadInput, scope: FeatureScope = null): Promise<void> {
    const entries = this.normalizeLoadEntries(features, scope)
    await this.preloadEntries(entries)
  }

  /**
   * Eagerly load only features that are not already present in the in-memory
   * memoization cache.
   */
  async loadMissing(features: FeatureLoadInput, scope: FeatureScope = null): Promise<void> {
    const cache = this.activeCache()
    const entries = this.normalizeLoadEntries(features, scope)
      .filter(entry => !cache.has(entry.key))
    await this.preloadEntries(entries)
  }

  /**
   * Scan a directory (defaults to `app/Features`) for class-based or object-based
   * feature definitions exporting `{ name?, resolve(scope) }` and register them.
   * Returns the names of all discovered and registered features.
   */
  async discover(dir?: string): Promise<string[]> {
    const targetDir = resolve(dir ?? join(process.cwd(), 'app/Features'))
    const files = await collectFeatureFiles(targetDir)
    const registered: string[] = []

    const registerCandidate = (candidate: unknown, fallbackName: string): void => {
      if (isDiscoverableClass(candidate)) {
        const instance = typeof candidate.prototype?.resolve === 'function'
          ? new candidate()
          : candidate as unknown as DiscoverableFeature
        const rawName = (typeof instance.name === 'string' && instance.name.trim())
          ? instance.name.trim()
          : (typeof candidate.featureName === 'string' && candidate.featureName.trim())
              ? candidate.featureName.trim()
              : toKebabCase(candidate.name || fallbackName)
        const name = featureName(rawName)
        this.define(name, (scope, context) => instance.resolve(scope, context))
        registered.push(name)
        return
      }

      if (isDiscoverableObject(candidate)) {
        const rawName = (typeof candidate.name === 'string' && candidate.name.trim())
          ? candidate.name.trim()
          : toKebabCase(fallbackName)
        const name = featureName(rawName)
        this.define(name, (scope, context) => candidate.resolve(scope, context))
        registered.push(name)
      }
    }

    for (const filePath of files) {
      const mod = await import(pathToFileURL(filePath).href) as Record<string, unknown>
      const fileStem = basename(filePath, extname(filePath))

      if ('default' in mod && mod.default !== undefined) {
        registerCandidate(mod.default, fileStem)
      }

      for (const [exportKey, exportValue] of Object.entries(mod)) {
        if (exportKey === 'default') continue
        if (exportValue === mod.default) continue
        registerCandidate(exportValue, exportKey)
      }
    }

    return registered
  }

  async values(names: readonly string[], scope: FeatureScope = null): Promise<Record<string, FeatureValue>> {
    const unique = [...new Set(names.map(featureName))]
    if (unique.length === 0) return {}

    const cache = this.activeCache()
    const scopeKey = this.resolveScope(scope)
    const uncached = unique.filter(name => !this.overrides.has(name) && !cache.has(evaluationKey(name, scopeKey)))

    if (uncached.length > 0) {
      const driver = await this.driver()
      const fetched = await this.batchFetch(
        driver,
        uncached.map(name => ({ name, scope: scopeKey })),
      )
      for (const item of fetched) {
        if (item.value !== undefined) {
          cache.set(evaluationKey(item.name, item.scope), normalizeFeatureValue(item.value))
        }
      }
    }

    const pairs = await Promise.all(unique.map(async name => [name, await this.value(name, scope)] as const))
    return Object.fromEntries(pairs)
  }

  async all(scope: FeatureScope = null): Promise<Record<string, FeatureValue>> {
    const scopeKey = this.resolveScope(scope)
    const stored = await (await this.driver()).stored(scopeKey)
    const result: Record<string, FeatureValue> = {}
    for (const [name, value] of Object.entries(stored)) {
      setResult(result, name, this.overrides.has(name)
        ? normalizeFeatureValue(this.overrides.get(name)!)
        : normalizeFeatureValue(value))
    }
    for (const [name, value] of this.overrides.entries()) {
      setResult(result, name, normalizeFeatureValue(value))
    }
    for (const name of this.definitions.keys()) {
      if (!Object.hasOwn(result, name)) setResult(result, name, await this.value(name, scope))
    }
    return result
  }

  async active(name: string, scope: FeatureScope = null): Promise<boolean> {
    return Boolean(await this.value(name, scope))
  }

  async inactive(name: string, scope: FeatureScope = null): Promise<boolean> {
    return !(await this.active(name, scope))
  }

  async activate(name: string, value: FeatureValue = true, scope: FeatureScope = null): Promise<void> {
    const normalizedName = featureName(name)
    const scopeKey = this.resolveScope(scope)
    const normalizedValue = normalizeFeatureValue(value)
    await this.awaitPending(normalizedName, scopeKey)
    await (await this.driver()).set(normalizedName, scopeKey, normalizedValue)
    this.activeCache().set(evaluationKey(normalizedName, scopeKey), normalizedValue)
  }

  deactivate(name: string, scope: FeatureScope = null): Promise<void> {
    return this.activate(name, false, scope)
  }

  async forget(name: string, scope: FeatureScope = null): Promise<void> {
    const normalizedName = featureName(name)
    const scopeKey = this.resolveScope(scope)
    await this.awaitPending(normalizedName, scopeKey)
    await (await this.driver()).delete(normalizedName, scopeKey)
    this.activeCache().delete(evaluationKey(normalizedName, scopeKey))
  }

  async purge(names?: string | readonly string[]): Promise<void> {
    const normalized = names === undefined
      ? undefined
      : (Array.isArray(names) ? names : [names]).map(featureName)
    await Promise.allSettled(this.pending.values())
    await (await this.driver()).deleteForAllScopes(normalized)

    const cache = this.activeCache()
    if (!normalized) {
      cache.clear()
      return
    }
    const targetNames = new Set(normalized)
    for (const key of cache.keys()) {
      try {
        const [cachedName] = JSON.parse(key) as [string, string]
        if (targetNames.has(cachedName)) {
          cache.delete(key)
        }
      }
      catch {
        // Ignore unexpected keys.
      }
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.pending.values())
    await (await this.driver()).clear()
    this.flushCache()
    this.instanceCache.clear()
  }

  async when<Active, Inactive = undefined>(
    name: string,
    onActive: (value: FeatureValue) => Active | Promise<Active>,
    onInactive?: (value: FeatureValue) => Inactive | Promise<Inactive>,
    scope: FeatureScope = null,
  ): Promise<Active | Inactive | undefined> {
    const value = await this.value(name, scope)
    return Boolean(value) ? onActive(value) : onInactive?.(value)
  }

  async unless<Inactive, Active = undefined>(
    name: string,
    onInactive: (value: FeatureValue) => Inactive | Promise<Inactive>,
    onActive?: (value: FeatureValue) => Active | Promise<Active>,
    scope: FeatureScope = null,
  ): Promise<Inactive | Active | undefined> {
    const value = await this.value(name, scope)
    return Boolean(value) ? onActive?.(value) : onInactive(value)
  }

  onEvaluated(listener: EvaluationListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private async notify(evaluation: FeatureEvaluation): Promise<void> {
    await Promise.allSettled([...this.listeners].map(listener => Promise.resolve().then(() => listener(evaluation))))
  }

  private async awaitPending(name: string, scopeKey: string): Promise<void> {
    const pending = this.pending.get(evaluationKey(name, scopeKey))
    if (pending) {
      try {
        await pending
      }
      catch {
        // An explicit operator override must still work when evaluation fails.
      }
    }
  }

  private driver(): Promise<FeatureDriver> {
    if (!this.driverPromise) {
      const promise = Promise.resolve(
        typeof this.driverSource === 'function' ? this.driverSource() : this.driverSource,
      )
      this.driverPromise = promise
      void promise.catch(() => {
        if (this.driverPromise === promise) this.driverPromise = undefined
      })
    }
    return this.driverPromise
  }
}

export function createFeatureFlags(options?: FeatureFlagManagerOptions): FeatureFlagManager {
  return new FeatureFlagManager(options)
}
