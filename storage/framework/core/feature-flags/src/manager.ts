import type {
  DiscoverableFeature,
  FeatureAllValues,
  FeatureAssignment,
  FeatureAssignmentOptions,
  FeatureDefinition,
  FeatureDefinitionOptions,
  FeatureDefinitionsMap,
  FeatureDriver,
  FeatureDriverFactory,
  FeatureEvaluation,
  FeatureEvaluationListener,
  FeatureEvaluationSource,
  FeatureFlagManagerOptions,
  FeatureInfo,
  FeatureLoadInput,
  FeatureLookupPair,
  FeatureLookupResult,
  FeatureMissingBehavior,
  FeatureResolver,
  FeatureRollout,
  FeatureRolloutOptions,
  FeatureScope,
  FeatureValue,
  FeatureValueFor,
  KnownFeatureName,
} from './types'
import type { StoredFeature } from './assignment'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readdir } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  assertPlainFeatureValue,
  decodeStored,
  encodeAssignment,
  expiryTime,
  hasLapsed,
  ROLLOUT_SCOPE,
} from './assignment'
import { MemoryFeatureFlagDriver } from './drivers/memory'
import { FeatureFlagStoreError, FeatureNotDefinedError, FeatureRolloutRefusedError } from './errors'
import { featureScopeKey } from './scope'
import { featureBucket } from './strategies'
import { normalizeFeatureValue } from './value'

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

function prepareDefinition(name: string, definition: FeatureDefinition): FeatureDefinition {
  return typeof definition === 'function' ? definition : assertPlainFeatureValue(name, normalizeFeatureValue(definition))
}

function definitionOptions(options: FeatureDefinitionOptions): FeatureDefinitionOptions {
  const result: FeatureDefinitionOptions = {}
  if (typeof options.description === 'string' && options.description.trim()) result.description = options.description.trim()
  if (typeof options.rollout === 'boolean') result.rollout = options.rollout
  return result
}

type FeatureCache = Map<string, FeatureValue>

interface CacheScope {
  epoch: number
  entries: FeatureCache
}

interface Settled {
  value: FeatureValue
  source: FeatureEvaluationSource
}

function toAssignment<TValue extends FeatureValue = FeatureValue>(scopeKey: string, record: StoredFeature): FeatureAssignment<TValue> {
  return { scopeKey, value: record.value as TValue, expiresAt: record.expiresAt === null ? null : new Date(record.expiresAt) }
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

  value<N extends KnownFeatureName>(name: N): Promise<FeatureValueFor<N>> {
    return this.manager.value(name, this.scope) as Promise<FeatureValueFor<N>>
  }

  values<const TNames extends readonly KnownFeatureName[]>(names: TNames): Promise<{ [K in TNames[number]]: FeatureValueFor<K> }> {
    return this.manager.values(names, this.scope) as Promise<{ [K in TNames[number]]: FeatureValueFor<K> }>
  }

  all(): Promise<FeatureAllValues> {
    return this.manager.all(this.scope)
  }

  active(name: KnownFeatureName): Promise<boolean> {
    return this.manager.active(name, this.scope)
  }

  inactive(name: KnownFeatureName): Promise<boolean> {
    return this.manager.inactive(name, this.scope)
  }

  activate<N extends KnownFeatureName>(name: N, value: FeatureValueFor<N> = true as FeatureValueFor<N>, options?: FeatureAssignmentOptions): Promise<void> {
    return this.manager.activate(name, value, this.scope, options)
  }

  deactivate(name: KnownFeatureName, options?: FeatureAssignmentOptions): Promise<void> {
    return this.manager.deactivate(name, this.scope, options)
  }

  /** The decision stored for this scope, or null when its value comes from a rollout or the definition. */
  assignment<N extends KnownFeatureName>(name: N): Promise<FeatureAssignment<FeatureValueFor<N>> | null> {
    return this.manager.assignment(name, this.scope)
  }

  forget(name: KnownFeatureName): Promise<void> {
    return this.manager.forget(name, this.scope)
  }

  load(names: readonly KnownFeatureName[]): Promise<void> {
    return this.manager.load(names, this.scope)
  }

  loadMissing(names: readonly KnownFeatureName[]): Promise<void> {
    return this.manager.loadMissing(names, this.scope)
  }

  when<N extends KnownFeatureName, Active, Inactive>(
    name: N,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
  ): Promise<Active | Inactive>
  when<N extends KnownFeatureName, Active>(
    name: N,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
  ): Promise<Active | undefined>
  when<N extends KnownFeatureName, Active, Inactive = undefined>(
    name: N,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
    onInactive?: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
  ): Promise<Active | Inactive | undefined> {
    if (onInactive)
      return this.manager.when(name, onActive, onInactive, this.scope)

    return this.manager.when(name, onActive, undefined, this.scope)
  }

  unless<N extends KnownFeatureName, Inactive, Active>(
    name: N,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
  ): Promise<Inactive | Active>
  unless<N extends KnownFeatureName, Inactive>(
    name: N,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
  ): Promise<Inactive | undefined>
  unless<N extends KnownFeatureName, Inactive, Active = undefined>(
    name: N,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
    onActive?: (value: FeatureValueFor<N>) => Active | Promise<Active>,
  ): Promise<Inactive | Active | undefined> {
    if (onActive)
      return this.manager.unless(name, onInactive, onActive, this.scope)

    return this.manager.unless(name, onInactive, undefined, this.scope)
  }
}

export class FeatureFlagManager {
  private readonly definitions = new Map<string, FeatureDefinition>()
  private readonly details = new Map<string, FeatureDefinitionOptions>()
  private readonly overrides = new Map<string, FeatureValue>()
  private readonly pending = new Map<string, Promise<Settled>>()
  private readonly listeners = new Set<FeatureEvaluationListener>()
  private cacheEpoch = 0
  private readonly cacheStorage = new AsyncLocalStorage<CacheScope>()
  private readonly instanceCache: CacheScope = { epoch: 0, entries: new Map() }
  private readonly resolveScope: (scope: FeatureScope) => string
  private driverSource: FeatureDriver | FeatureDriverFactory
  private driverPromise?: Promise<FeatureDriver>
  private missingBehavior: FeatureMissingBehavior
  private readonly now: () => number
  private readonly discoverDir?: string
  private discovered = false
  private discovering?: Promise<void>

  constructor(options: FeatureFlagManagerOptions = {}) {
    this.driverSource = options.driver ?? new MemoryFeatureFlagDriver()
    this.missingBehavior = options.missing ?? 'false'
    this.resolveScope = options.scopeResolver ?? featureScopeKey
    this.now = options.now ?? Date.now
    if (options.discover)
      this.discoverDir = typeof options.discover === 'string' ? options.discover : join(process.cwd(), 'app/Features')
  }

  /**
   * Run the configured discovery once. Every read waits for it, so a flag
   * defined in `app/Features` is known before it is first evaluated. A file
   * that fails to import fails the read, and the next read tries again.
   */
  async ready(): Promise<void> {
    if (this.discovered || !this.discoverDir) return

    if (!this.discovering) {
      const run = this.discover(this.discoverDir).then(() => {
        this.discovered = true
      })
      this.discovering = run
      run.catch(() => {
        if (this.discovering === run) this.discovering = undefined
      })
    }

    await this.discovering
  }

  private scopeKeyOf(scope: FeatureScope): string {
    const scopeKey = this.resolveScope(scope)
    if (scopeKey === ROLLOUT_SCOPE)
      throw new TypeError('That scope key is reserved for rollouts.')

    return scopeKey
  }

  // Replace maps on invalidation so a delayed read can only populate its own
  // snapshot. Other live requests notice a manager write on their next read.
  private activeCache(): FeatureCache {
    const scope = this.cacheStorage.getStore() ?? this.instanceCache

    if (scope.epoch !== this.cacheEpoch) {
      scope.entries = new Map()
      scope.epoch = this.cacheEpoch
    }

    return scope.entries
  }

  /**
   * Run `fn` with an isolated per-request in-memory memoization cache backed by
   * `AsyncLocalStorage`, preventing repeated DB queries within a request and
   * isolating concurrent requests from one another.
   */
  runWithFeatureCache<T>(fn: () => T): T {
    return this.cacheStorage.run({ epoch: this.cacheEpoch, entries: new Map() }, fn)
  }

  /**
   * Clear the active in-memory memoization cache without modifying persisted
   * driver storage.
   */
  flushCache(): void {
    const scope = this.cacheStorage.getStore() ?? this.instanceCache
    scope.entries = new Map()
  }

  /** Replace the storage driver. Existing definitions are retained. */
  use(driver: FeatureDriver | FeatureDriverFactory): this {
    this.driverSource = driver
    this.driverPromise = undefined
    this.pending.clear()
    this.cacheEpoch++
    return this
  }

  missing(behavior: FeatureMissingBehavior): this {
    this.missingBehavior = behavior
    return this
  }

  define<Scope = FeatureScope, N extends KnownFeatureName = KnownFeatureName>(
    name: N,
    definition: FeatureDefinition<Scope, FeatureValueFor<N>>,
    options?: FeatureDefinitionOptions,
  ): this
  define(definitions: FeatureDefinitionsMap): this
  define<Scope = FeatureScope>(
    nameOrDefinitions: string | FeatureDefinitionsMap,
    definition?: FeatureDefinition<Scope>,
    options: FeatureDefinitionOptions = {},
  ): this {
    if (typeof nameOrDefinitions === 'string') {
      if (definition === undefined)
        throw new TypeError(`A definition is required for feature '${nameOrDefinitions}'.`)

      const name = featureName(nameOrDefinitions)
      this.definitions.set(name, prepareDefinition(name, definition as FeatureDefinition))
      this.details.set(name, definitionOptions(options))
      return this
    }

    for (const [rawName, value] of Object.entries(nameOrDefinitions)) {
      const name = featureName(rawName)
      this.definitions.set(name, prepareDefinition(name, value))
      this.details.set(name, {})
    }

    return this
  }

  /** A defined flag's name, description and whether it may be rolled out; undefined when not defined. */
  info(name: KnownFeatureName): FeatureInfo | undefined {
    const normalized = featureName(name)
    if (!this.definitions.has(normalized)) return undefined

    const details = this.details.get(normalized) ?? {}
    return { name: normalized, description: details.description ?? null, rollout: details.rollout !== false }
  }

  /** Every defined flag, after discovery, by name. */
  async flags(): Promise<FeatureInfo[]> {
    await this.ready()
    return this.definedNames().sort().map(name => this.info(name)!)
  }

  defined(name: KnownFeatureName): boolean {
    return this.definitions.has(featureName(name))
  }

  definedNames(): string[] {
    return [...this.definitions.keys()]
  }

  clearDefinitions(): this {
    this.definitions.clear()
    this.details.clear()
    return this
  }

  /**
   * Non-destructive global kill-switch: immediately forces `name` to `false`
   * across every scope without mutating or purging stored per-scope cohort rows.
   */
  forceOff(name: KnownFeatureName): this {
    this.overrides.set(featureName(name), false)
    return this
  }

  /**
   * Non-destructive global force-on override: immediately forces `name` to
   * `value` (default `true`) across every scope without mutating stored rows.
   */
  forceOn<N extends KnownFeatureName>(name: N, value: FeatureValueFor<N> = true as FeatureValueFor<N>): this {
    this.overrides.set(featureName(name), normalizeFeatureValue(value))
    return this
  }

  /** Remove a global kill-switch/force-on override so normal evaluation & stored cohorts resume. */
  clearOverride(name: KnownFeatureName): this {
    this.overrides.delete(featureName(name))
    return this
  }

  /** Inspect the active global override for `name`, if any. */
  getOverride<N extends KnownFeatureName>(name: N): FeatureValueFor<N> | undefined {
    const normalized = featureName(name)
    if (!this.overrides.has(normalized)) return undefined

    return normalizeFeatureValue(this.overrides.get(normalized)!) as FeatureValueFor<N>
  }

  /** Clear all active global overrides. */
  clearOverrides(): this {
    this.overrides.clear()
    return this
  }

  for<Scope>(scope: Scope): ScopedFeatureFlags<Scope> {
    return new ScopedFeatureFlags(this, scope)
  }

  async value<N extends KnownFeatureName>(name: N, scope: FeatureScope = null): Promise<FeatureValueFor<N>> {
    if (this.discoverDir && !this.discovered) await this.ready()
    const normalizedName = featureName(name)
    const scopeKey = this.scopeKeyOf(scope)

    // Global kill-switch / force-on overrides take precedence BEFORE cache and
    // per-scope DB rows so ops can toggle a flag instantly without destroying
    // sticky cohort assignments.
    if (this.overrides.has(normalizedName)) {
      const overridden = normalizeFeatureValue(this.overrides.get(normalizedName)!)
      await this.notify({ name: normalizedName, scope, scopeKey, value: overridden, source: 'override' })
      return overridden as FeatureValueFor<N>
    }

    const key = evaluationKey(normalizedName, scopeKey)

    const cache = this.activeCache()

    if (cache.has(key)) {
      const settled = await this.settle(normalizedName, scopeKey, cache.get(key)!, cache)

      if (settled) {
        await this.notify({ name: normalizedName, scope, scopeKey, value: settled.value, source: settled.source })
        return settled.value as FeatureValueFor<N>
      }
    }

    const inFlight = this.pending.get(key)
    if (inFlight) return normalizeFeatureValue((await inFlight).value) as FeatureValueFor<N>

    const evaluation = this.evaluate(normalizedName, scope, scopeKey, key)
    this.pending.set(key, evaluation)
    let result: Settled

    try {
      result = await evaluation
    }
    finally {
      if (this.pending.get(key) === evaluation) this.pending.delete(key)
    }
    // A listener may write this very flag. Release the pending read first.
    await this.notify({ name: normalizedName, scope, scopeKey, ...result })
    return result.value as FeatureValueFor<N>
  }

  private async evaluate(name: string, scope: FeatureScope, scopeKey: string, key: string): Promise<Settled> {
    const cache = this.activeCache()
    const driver = await this.driver()
    let stored: FeatureValue | undefined

    if (driver.getMany && !cache.has(evaluationKey(name, ROLLOUT_SCOPE))) {
      // The scope's row and the flag's rollout in one read.
      const fetched = await driver.getMany([{ name, scope: scopeKey }, { name, scope: ROLLOUT_SCOPE }])
      this.cacheFetched(fetched, cache)
      stored = fetched[0]?.value
    }
    else {
      stored = await driver.get(name, scopeKey)
      if (stored !== undefined) cache.set(key, normalizeFeatureValue(stored))
    }

    const settled = await this.settle(name, scopeKey, stored, cache, driver)
    return settled ?? this.resolveDefinition(driver, cache, name, scope, scopeKey, key)
  }

  /**
   * What a scope's stored row and the flag's rollout make of it, or undefined
   * when the definition decides. A decision for the scope comes first, then
   * the rollout, then a value the definition resolved earlier. A decision or
   * rollout past its date is dropped on the way.
   */
  private async settle(name: string, scopeKey: string, raw: FeatureValue | undefined, cache: FeatureCache, driver?: FeatureDriver): Promise<Settled | undefined> {
    let record = raw === undefined ? undefined : decodeStored(raw)

    if (record?.assigned) {
      if (!hasLapsed(record, this.now())) return { value: record.value, source: 'stored' }

      record = await this.dropLapsed(name, scopeKey, raw!, cache, driver)
      if (record?.assigned) return { value: record.value, source: 'stored' }
    }

    const rollout = await this.activeRollout(name, cache, driver)
    if (rollout && featureBucket(`${name}\0${scopeKey}`) < rollout.percentage!)
      return { value: rollout.value, source: 'rollout' }

    return record ? { value: record.value, source: 'stored' } : undefined
  }

  /** The flag's rollout when one is stored and still running; read once per cache scope. */
  private async activeRollout(name: string, cache: FeatureCache, driver?: FeatureDriver): Promise<StoredFeature | undefined> {
    const key = evaluationKey(name, ROLLOUT_SCOPE)
    let raw: FeatureValue

    if (cache.has(key)) {
      raw = cache.get(key)!
    }
    else {
      raw = normalizeFeatureValue((await (driver ?? await this.driver()).get(name, ROLLOUT_SCOPE)) ?? null)
      cache.set(key, raw)
    }

    if (raw === null) return undefined

    const record = decodeStored(raw)
    const current = hasLapsed(record, this.now()) ? await this.dropLapsed(name, ROLLOUT_SCOPE, raw, cache, driver) : record
    return current?.assigned && current.percentage !== undefined ? current : undefined
  }

  /**
   * Delete a decision whose date has passed, unless it was replaced since it
   * was read: a fresh decision another process stored in the meantime stays.
   */
  private async dropLapsed(name: string, scopeKey: string, lapsed: FeatureValue, cache: FeatureCache, source?: FeatureDriver): Promise<StoredFeature | undefined> {
    const key = evaluationKey(name, scopeKey)
    cache.delete(key)
    const driver = source ?? await this.driver()

    if (driver.deleteIfUnchanged) {
      await driver.deleteIfUnchanged(name, scopeKey, lapsed)
    }
    else {
      // Older custom drivers only support a best-effort check.
      const current = await driver.get(name, scopeKey)
      if (current !== undefined && JSON.stringify(current) === JSON.stringify(lapsed))
        await driver.delete(name, scopeKey)
    }

    const replacement = await driver.get(name, scopeKey)
    if (replacement === undefined) return undefined

    const record = decodeStored(replacement)
    if (hasLapsed(record, this.now())) return undefined

    cache.set(key, normalizeFeatureValue(replacement))
    return record
  }

  private async resolveDefinition(
    driver: FeatureDriver,
    cache: FeatureCache,
    name: string,
    scope: FeatureScope,
    scopeKey: string,
    key: string,
  ): Promise<Settled> {
    const definition = this.definitions.get(name)

    if (definition === undefined) {
      if (this.missingBehavior === 'throw') throw new FeatureNotDefinedError(name)

      return { value: false, source: 'missing' }
    }

    const resolved = typeof definition === 'function'
      ? await (definition as FeatureResolver)(scope, { name, scope, scopeKey })
      : definition
    // Through add() when the driver has it: another process may have stored
    // this scope's value since the read above, and the first one stored is
    // the one every caller keeps (a decision, if that is what was stored).
    let value = assertPlainFeatureValue(name, normalizeFeatureValue(resolved))

    if (driver.add) {
      const kept = normalizeFeatureValue(await driver.add(name, scopeKey, value))
      cache.set(key, kept)
      value = decodeStored(kept).value
    }
    else {
      await driver.set(name, scopeKey, value)
      cache.set(key, normalizeFeatureValue(value))
    }

    return { value, source: 'resolver' }
  }

  private normalizeLoadEntries(
    features: FeatureLoadInput,
    defaultScope: FeatureScope,
  ): Array<{ name: string, scope: FeatureScope, scopeKey: string, key: string }> {
    const entries: Array<{ name: string, scope: FeatureScope, scopeKey: string, key: string }> = []
    const seen = new Set<string>()

    const push = (rawName: string, scope: FeatureScope): void => {
      const name = featureName(rawName)
      const scopeKey = this.scopeKeyOf(scope)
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

  /** Pairs for the rollouts of `names` not yet in the cache, to fetch alongside their values. */
  private rolloutPairs(names: Iterable<string>, refresh = false): FeatureLookupPair[] {
    const cache = this.activeCache()
    return [...new Set(names)]
      .filter(name => refresh || !cache.has(evaluationKey(name, ROLLOUT_SCOPE)))
      .map(name => ({ name, scope: ROLLOUT_SCOPE }))
  }

  /** Cache fetched rows; a rollout that is not stored is cached as null so it is not fetched again. */
  private cacheFetched(fetched: readonly FeatureLookupResult[], cache: FeatureCache): void {
    for (const item of fetched) {
      if (item.value !== undefined)
        cache.set(evaluationKey(item.name, item.scope), normalizeFeatureValue(item.value))
      else if (item.scope === ROLLOUT_SCOPE)
        cache.set(evaluationKey(item.name, item.scope), null)
      else
        cache.delete(evaluationKey(item.name, item.scope))
    }
  }

  private async preloadEntries(
    entries: Array<{ name: string, scope: FeatureScope, scopeKey: string, key: string }>,
    refresh = false,
  ): Promise<void> {
    if (entries.length === 0) return

    const entriesToFetch = entries.filter(entry => !this.overrides.has(entry.name))
    if (entriesToFetch.length === 0) return

    const cache = this.activeCache()
    const driver = await this.driver()
    const pairs = entriesToFetch.map(entry => ({ name: entry.name, scope: entry.scopeKey }))
    const fetched = await this.batchFetch(driver, [...pairs, ...this.rolloutPairs(entriesToFetch.map(entry => entry.name), refresh)])
    this.cacheFetched(fetched, cache)

    for (let i = 0; i < entriesToFetch.length; i++) {
      const entry = entriesToFetch[i]!
      if (await this.settle(entry.name, entry.scopeKey, fetched[i]?.value, cache, driver)) continue

      await this.resolveDefinition(driver, cache, entry.name, entry.scope, entry.scopeKey, entry.key)
    }
  }

  /**
   * Eagerly load features into the in-memory memoization cache using a single
   * batched driver lookup. Supports both `['flag-a', 'flag-b']` (for `scope`)
   * and `{ 'flag-a': [user1, user2], 'flag-b': [user1, user2] }` multi-scope maps.
   */
  async load(features: FeatureLoadInput, scope: FeatureScope = null): Promise<void> {
    await this.ready()
    const entries = this.normalizeLoadEntries(features, scope)
    await this.preloadEntries(entries, true)
  }

  /**
   * Eagerly load only features that are not already present in the in-memory
   * memoization cache.
   */
  async loadMissing(features: FeatureLoadInput, scope: FeatureScope = null): Promise<void> {
    await this.ready()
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
        this.define(name, (scope, context) => instance.resolve(scope, context), {
          description: instance.description ?? (candidate as { description?: string }).description,
          rollout: instance.rollout ?? (candidate as { rollout?: boolean }).rollout,
        })
        registered.push(name)
        return
      }

      if (isDiscoverableObject(candidate)) {
        const rawName = (typeof candidate.name === 'string' && candidate.name.trim())
          ? candidate.name.trim()
          : toKebabCase(fallbackName)
        const name = featureName(rawName)
        this.define(name, (scope, context) => candidate.resolve(scope, context), {
          description: candidate.description,
          rollout: candidate.rollout,
        })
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

  async values<const TNames extends readonly KnownFeatureName[]>(
    names: TNames,
    scope: FeatureScope = null,
  ): Promise<{ [K in TNames[number]]: FeatureValueFor<K> }> {
    await this.ready()
    const unique = [...new Set(names.map(featureName))]
    if (unique.length === 0) return {} as { [K in TNames[number]]: FeatureValueFor<K> }

    const cache = this.activeCache()
    const scopeKey = this.scopeKeyOf(scope)
    const uncached = unique.filter(name => !this.overrides.has(name) && !cache.has(evaluationKey(name, scopeKey)))

    if (uncached.length > 0) {
      const driver = await this.driver()
      const fetched = await this.batchFetch(driver, [
        ...uncached.map(name => ({ name, scope: scopeKey })),
        ...this.rolloutPairs(unique.filter(name => !this.overrides.has(name))),
      ])
      this.cacheFetched(fetched, cache)
    }

    const pairs = await Promise.all(unique.map(async name => [name, await this.value(name, scope)] as const))
    return Object.fromEntries(pairs) as { [K in TNames[number]]: FeatureValueFor<K> }
  }

  async all(scope: FeatureScope = null): Promise<FeatureAllValues> {
    await this.ready()
    const scopeKey = this.scopeKeyOf(scope)
    const cache = this.activeCache()
    const stored = await (await this.driver()).stored(scopeKey)
    const now = this.now()
    const names = new Set<string>()

    for (const [name, raw] of Object.entries(stored)) {
      // A lapsed decision on a flag nothing defines any more is gone, not false.
      const record = decodeStored(raw)
      if (record.assigned && hasLapsed(record, now) && !this.definitions.has(name) && !this.overrides.has(name)) continue

      cache.set(evaluationKey(name, scopeKey), normalizeFeatureValue(raw))
      names.add(name)
    }

    for (const name of this.overrides.keys()) names.add(name)
    for (const name of this.definitions.keys()) names.add(name)

    const result: Record<string, FeatureValue> = {}
    for (const name of names) setResult(result, name, await this.value(name, scope))
    return result as FeatureAllValues
  }

  async active(name: KnownFeatureName, scope: FeatureScope = null): Promise<boolean> {
    return Boolean(await this.value(name, scope))
  }

  async inactive(name: KnownFeatureName, scope: FeatureScope = null): Promise<boolean> {
    return !(await this.active(name, scope))
  }

  /**
   * Decide `name` for `scope`. The decision outranks a rollout and the
   * definition until it is forgotten or, with `expiresAt`, until that date.
   */
  async activate<N extends KnownFeatureName>(
    name: N,
    value: FeatureValueFor<N> = true as FeatureValueFor<N>,
    scope: FeatureScope = null,
    options: FeatureAssignmentOptions = {},
  ): Promise<void> {
    const normalizedName = featureName(name)
    const scopeKey = this.scopeKeyOf(scope)
    const stored = encodeAssignment(
      assertPlainFeatureValue(normalizedName, normalizeFeatureValue(value)),
      expiryTime(options.expiresAt, this.now()),
    )
    const driver = this.driver()
    await this.awaitPending(normalizedName, scopeKey)
    await (await driver).set(normalizedName, scopeKey, stored)
    if (driver !== this.driverPromise) return

    this.cacheEpoch++
    this.activeCache().set(evaluationKey(normalizedName, scopeKey), stored)
  }

  deactivate(name: KnownFeatureName, scope: FeatureScope = null, options: FeatureAssignmentOptions = {}): Promise<void> {
    return this.activate(name, false as FeatureValueFor<typeof name>, scope, options)
  }

  /** The decision stored for `scope`, read from the driver; null when none is in force. */
  async assignment<N extends KnownFeatureName>(name: N, scope: FeatureScope = null): Promise<FeatureAssignment<FeatureValueFor<N>> | null> {
    const normalizedName = featureName(name)
    const scopeKey = this.scopeKeyOf(scope)
    const raw = await (await this.driver()).get(normalizedName, scopeKey)
    if (raw === undefined) return null

    const record = decodeStored(raw)
    return record.assigned && !hasLapsed(record, this.now()) ? toAssignment<FeatureValueFor<N>>(scopeKey, record) : null
  }

  /**
   * Every scope with a decision in force for `name`, by scope key. Needs a
   * driver with `scopes()`; the memory and database drivers have it.
   */
  async assignments<N extends KnownFeatureName>(name: N): Promise<FeatureAssignment<FeatureValueFor<N>>[]> {
    const normalizedName = featureName(name)
    const driver = await this.driver()
    if (!driver.scopes)
      throw new FeatureFlagStoreError('This feature flag driver cannot list the scopes of a feature.')

    const now = this.now()
    const result: FeatureAssignment<FeatureValueFor<N>>[] = []

    for (const [scopeKey, raw] of Object.entries(await driver.scopes(normalizedName))) {
      if (scopeKey === ROLLOUT_SCOPE) continue

      const record = decodeStored(raw)
      if (record.assigned && !hasLapsed(record, now)) result.push(toAssignment<FeatureValueFor<N>>(scopeKey, record))
    }

    return result.sort((a, b) => a.scopeKey.localeCompare(b.scopeKey))
  }

  /**
   * Turn `name` on for `percentage` of scopes, chosen by the same stable
   * bucket `percentage()` uses, until it is cleared or `expiresAt` passes.
   * Scopes inside it get `value`; a decision for a scope still outranks it,
   * and scopes outside it keep whatever the definition gives them. Raising
   * the share keeps every scope already in. Nothing is stored per scope, so
   * lowering it or clearing it takes scopes out again.
   */
  async rollout<N extends KnownFeatureName>(name: N, percentage: number, options: FeatureRolloutOptions<FeatureValueFor<N>> = {}): Promise<void> {
    const normalizedName = featureName(name)
    const source = this.driverSource
    await this.ready()
    if (source !== this.driverSource)
      throw new FeatureFlagStoreError('The feature flag driver changed during rollout discovery.')
    if (this.details.get(normalizedName)?.rollout === false)
      throw new FeatureRolloutRefusedError(normalizedName)
    if (typeof percentage !== 'number' || !Number.isFinite(percentage) || percentage < 0 || percentage > 100)
      throw new RangeError(`Percentage must be between 0 and 100. Received ${percentage}.`)

    const stored = encodeAssignment(
      assertPlainFeatureValue(normalizedName, normalizeFeatureValue(options.value === undefined ? true : options.value)),
      expiryTime(options.expiresAt, this.now()),
      percentage,
    )
    const driver = this.driver()
    await (await driver).set(normalizedName, ROLLOUT_SCOPE, stored)
    if (driver !== this.driverPromise) return

    this.cacheEpoch++
    this.activeCache().set(evaluationKey(normalizedName, ROLLOUT_SCOPE), stored)
  }

  /** The rollout running for `name`, read from the driver; null when none is. */
  async rolloutOf<N extends KnownFeatureName>(name: N): Promise<FeatureRollout<FeatureValueFor<N>> | null> {
    const normalizedName = featureName(name)
    const raw = await (await this.driver()).get(normalizedName, ROLLOUT_SCOPE)
    if (raw === undefined) return null

    const record = decodeStored(raw)
    if (!record.assigned || record.percentage === undefined || hasLapsed(record, this.now())) return null

    return { percentage: record.percentage, value: record.value as FeatureValueFor<N>, expiresAt: record.expiresAt === null ? null : new Date(record.expiresAt) }
  }

  /** Stop the rollout of `name`; scopes outside a decision go back to the definition. */
  async clearRollout(name: KnownFeatureName): Promise<void> {
    const normalizedName = featureName(name)
    const driver = this.driver()
    await (await driver).delete(normalizedName, ROLLOUT_SCOPE)
    if (driver !== this.driverPromise) return

    this.cacheEpoch++
    this.activeCache().set(evaluationKey(normalizedName, ROLLOUT_SCOPE), null)
  }

  async forget(name: KnownFeatureName, scope: FeatureScope = null): Promise<void> {
    const normalizedName = featureName(name)
    const scopeKey = this.scopeKeyOf(scope)
    const driver = this.driver()
    await this.awaitPending(normalizedName, scopeKey)
    await (await driver).delete(normalizedName, scopeKey)
    if (driver !== this.driverPromise) return

    this.cacheEpoch++
  }

  async purge(names?: KnownFeatureName | readonly KnownFeatureName[]): Promise<void> {
    const normalized = names === undefined
      ? undefined
      : (Array.isArray(names) ? names : [names]).map(featureName)
    const driver = this.driver()
    await Promise.allSettled(this.pending.values())
    await (await driver).deleteForAllScopes(normalized)
    if (driver === this.driverPromise) this.cacheEpoch++
  }

  async flush(): Promise<void> {
    const driver = this.driver()
    await Promise.allSettled(this.pending.values())
    await (await driver).clear()
    if (driver === this.driverPromise) this.cacheEpoch++
  }

  when<N extends KnownFeatureName, Active, Inactive>(
    name: N,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
    scope?: FeatureScope,
  ): Promise<Active | Inactive>
  when<N extends KnownFeatureName, Active>(
    name: N,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
    onInactive?: undefined,
    scope?: FeatureScope,
  ): Promise<Active | undefined>
  async when<N extends KnownFeatureName, Active, Inactive = undefined>(
    name: N,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
    onInactive?: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
    scope: FeatureScope = null,
  ): Promise<Active | Inactive | undefined> {
    const value = await this.value(name, scope)
    return Boolean(value) ? onActive(value) : onInactive?.(value)
  }

  unless<N extends KnownFeatureName, Inactive, Active>(
    name: N,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
    onActive: (value: FeatureValueFor<N>) => Active | Promise<Active>,
    scope?: FeatureScope,
  ): Promise<Inactive | Active>
  unless<N extends KnownFeatureName, Inactive>(
    name: N,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
    onActive?: undefined,
    scope?: FeatureScope,
  ): Promise<Inactive | undefined>
  async unless<N extends KnownFeatureName, Inactive, Active = undefined>(
    name: N,
    onInactive: (value: FeatureValueFor<N>) => Inactive | Promise<Inactive>,
    onActive?: (value: FeatureValueFor<N>) => Active | Promise<Active>,
    scope: FeatureScope = null,
  ): Promise<Inactive | Active | undefined> {
    const value = await this.value(name, scope)
    return Boolean(value) ? onActive?.(value) : onInactive(value)
  }

  onEvaluated(listener: FeatureEvaluationListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private async notify(evaluation: FeatureEvaluation): Promise<void> {
    await Promise.allSettled([...this.listeners].map(async listener => {
      await listener({ ...evaluation, value: normalizeFeatureValue(evaluation.value) })
    }))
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
