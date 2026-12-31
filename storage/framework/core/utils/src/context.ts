import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Augmentation target for visible application Context keys.
 *
 * Applications can augment `AppContext` via `declare module '@stacksjs/utils'`
 * so `Context.add()`, `Context.get()`, `Context.pull()`, and `Context.only()`
 * infer exact value types with zero codegen.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AppContext {}

/**
 * Augmentation target for hidden application Context keys (excluded from logs).
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AppHiddenContext {}

/** Element type of an array context stack key, or `unknown` for non-array keys. */
export type ContextStackElement<T> = T extends readonly (infer U)[] ? U : unknown

/** Visible context snapshot shape narrowed against augmented `AppContext`. */
export type ContextAll = [keyof AppContext] extends [never]
  ? Record<string, unknown>
  : Partial<AppContext> & Record<string, unknown>

/** Hidden context snapshot shape narrowed against augmented `AppHiddenContext`. */
export type ContextHiddenAll = [keyof AppHiddenContext] extends [never]
  ? Record<string, unknown>
  : Partial<AppHiddenContext> & Record<string, unknown>

/** Visible context key with autocomplete from augmented `AppContext`. */
// eslint-disable-next-line ts/no-empty-object-type
export type ContextKey = (keyof AppContext & string) | (string & {})

/** Hidden context key with autocomplete from augmented `AppHiddenContext`. */
// eslint-disable-next-line ts/no-empty-object-type
export type HiddenContextKey = (keyof AppHiddenContext & string) | (string & {})

/**
 * Internal backing store for a single Context scope (HTTP request, queued job,
 * or fallback global scope when outside an explicit `Context.scope()`).
 */
export interface ContextStore {
  data: Record<string, unknown>
  hidden: Record<string, unknown>
}

/**
 * Serializable snapshot produced by `Context.dehydrate()` and restored via
 * `Context.hydrate(snapshot)` — e.g. when propagating request context into
 * background queue jobs.
 */
export interface ContextSnapshot {
  data: Partial<AppContext> & Record<string, unknown>
  hidden: Partial<AppHiddenContext> & Record<string, unknown>
}

export type ContextLifecycleCallback = (context: ContextRepository) => void

/**
 * Process-global symbols so physically separate copies of `@stacksjs/utils`,
 * `@stacksjs/router`, and `@stacksjs/logging` share the exact same
 * AsyncLocalStorage instance without circular package dependencies.
 */
export const CONTEXT_STORAGE_KEY: symbol = Symbol.for('stacks.utils.contextStorage')
export const CONTEXT_FALLBACK_KEY: symbol = Symbol.for('stacks.utils.contextFallback')
const CONTEXT_DEHYDRATING_KEY: symbol = Symbol.for('stacks.utils.contextDehydrating')
const CONTEXT_HYDRATED_KEY: symbol = Symbol.for('stacks.utils.contextHydrated')

function getGlobalRegistry(): Record<symbol, unknown> {
  return globalThis as unknown as Record<symbol, unknown>
}

function getContextStorage(): AsyncLocalStorage<ContextStore> {
  const g = getGlobalRegistry()
  let storage = g[CONTEXT_STORAGE_KEY] as AsyncLocalStorage<ContextStore> | undefined

  if (!storage) {
    storage = new AsyncLocalStorage<ContextStore>()
    g[CONTEXT_STORAGE_KEY] = storage
  }

  return storage
}

const UNSAFE_CONTEXT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function createNullRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

function assertSafeContextKey(key: string): void {
  if (UNSAFE_CONTEXT_KEYS.has(key))
    throw new TypeError(`Unsafe context key "${key}" is not allowed.`)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object')
    return false

  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function cloneValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value))
      return []

    seen.add(value)
    const out = value.map(item => cloneValue(item, seen))
    seen.delete(value)
    return out
  }

  if (isPlainObject(value)) {
    if (seen.has(value))
      return {}

    seen.add(value)
    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_CONTEXT_KEYS.has(k))
        continue

      out[k] = cloneValue(v, seen)
    }

    seen.delete(value)
    return out
  }

  return value
}

function getFallbackStore(): ContextStore {
  const g = getGlobalRegistry()
  let fallback = g[CONTEXT_FALLBACK_KEY] as ContextStore | undefined

  if (!fallback) {
    fallback = { data: createNullRecord(), hidden: createNullRecord() }
    g[CONTEXT_FALLBACK_KEY] = fallback
  }

  return fallback
}

function getDehydratingCallbacks(): ContextLifecycleCallback[] {
  const g = getGlobalRegistry()
  let list = g[CONTEXT_DEHYDRATING_KEY] as ContextLifecycleCallback[] | undefined

  if (!list) {
    list = []
    g[CONTEXT_DEHYDRATING_KEY] = list
  }

  return list
}

function getHydratedCallbacks(): ContextLifecycleCallback[] {
  const g = getGlobalRegistry()
  let list = g[CONTEXT_HYDRATED_KEY] as ContextLifecycleCallback[] | undefined

  if (!list) {
    list = []
    g[CONTEXT_HYDRATED_KEY] = list
  }

  return list
}

function cloneRecord(record: Record<string, unknown>, nullProto = false): Record<string, unknown> {
  const out: Record<string, unknown> = nullProto ? createNullRecord() : {}

  for (const [k, v] of Object.entries(record)) {
    if (UNSAFE_CONTEXT_KEYS.has(k))
      continue

    out[k] = cloneValue(v)
  }

  return out
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function resolveDefault<T>(defaultValue?: T | (() => T)): T {
  return typeof defaultValue === 'function'
    ? (defaultValue as () => T)()
    : (defaultValue as T)
}

function isStackMatch(item: unknown, target: unknown, strict: boolean): boolean {
  if (typeof target === 'function')
    return Boolean((target as (value: unknown) => unknown)(item))
  // eslint-disable-next-line eqeqeq
  return strict ? Object.is(item, target) : item == target
}

/**
 * Context repository operating on either a bound `ContextStore` (for isolated
 * clones during `dehydrate()`) or dynamically on the active AsyncLocalStorage
 * scope (falling back to the process-level fallback store outside a scope).
 */
export class ContextRepository {
  private readonly boundStore?: ContextStore

  constructor(boundStore?: ContextStore) {
    this.boundStore = boundStore
  }

  private store(): ContextStore {
    if (this.boundStore)
      return this.boundStore

    return getContextStorage().getStore() ?? getFallbackStore()
  }

  /**
   * Run `fn` inside a fresh isolated context scope. Nested scopes do not leak
   * back into their parent scope or concurrent async tasks.
   */
  scope<T>(fn: () => T, initial?: Partial<ContextSnapshot>): T {
    const fresh: ContextStore = {
      data: initial?.data ? cloneRecord(initial.data, true) : createNullRecord(),
      hidden: initial?.hidden ? cloneRecord(initial.hidden, true) : createNullRecord(),
    }
    return getContextStorage().run(fresh, fn)
  }

  /** Alias for `scope(fn, initial?)`. */
  run<T>(fn: () => T, initial?: Partial<ContextSnapshot>): T {
    return this.scope(fn, initial)
  }

  /** Add one key/value pair or a record of visible context values. */
  add<K extends keyof AppContext & string>(key: K, value: AppContext[K]): this
  add(values: Partial<AppContext> & Record<string, unknown>): this
  add(key: ContextKey, value: unknown): this
  add(key: string | Record<string, unknown>, value?: unknown): this {
    const target = this.store().data

    if (typeof key === 'string') {
      assertSafeContextKey(key)
      target[key] = value
    }
    else if (key && typeof key === 'object') {
      for (const [k, v] of Object.entries(key)) {
        assertSafeContextKey(k)
        target[k] = v
      }
    }

    return this
  }

  /** Add a visible context value only if the key does not already exist. */
  addIf<K extends keyof AppContext & string>(key: K, value: AppContext[K]): this
  addIf(key: ContextKey, value: unknown): this
  addIf(key: string, value: unknown): this {
    assertSafeContextKey(key)

    if (!this.has(key)) {
      this.store().data[key] = value
    }

    return this
  }

  /** Add one key/value pair or a record of hidden context values (excluded from logs). */
  addHidden<K extends keyof AppHiddenContext & string>(key: K, value: AppHiddenContext[K]): this
  addHidden(values: Partial<AppHiddenContext> & Record<string, unknown>): this
  addHidden(key: HiddenContextKey, value: unknown): this
  addHidden(key: string | Record<string, unknown>, value?: unknown): this {
    const target = this.store().hidden

    if (typeof key === 'string') {
      assertSafeContextKey(key)
      target[key] = value
    }
    else if (key && typeof key === 'object') {
      for (const [k, v] of Object.entries(key)) {
        assertSafeContextKey(k)
        target[k] = v
      }
    }

    return this
  }

  /** Add a hidden context value only if the hidden key does not already exist. */
  addHiddenIf<K extends keyof AppHiddenContext & string>(key: K, value: AppHiddenContext[K]): this
  addHiddenIf(key: HiddenContextKey, value: unknown): this
  addHiddenIf(key: string, value: unknown): this {
    assertSafeContextKey(key)

    if (!this.hasHidden(key)) {
      this.store().hidden[key] = value
    }

    return this
  }

  /** Push one or more values onto a visible stack key. */
  push<K extends keyof AppContext & string>(key: K, ...values: Array<ContextStackElement<AppContext[K]>>): this
  push(key: ContextKey, ...values: unknown[]): this
  push(key: string, ...values: unknown[]): this {
    assertSafeContextKey(key)
    const target = this.store().data

    if (!hasOwn(target, key)) {
      target[key] = []
    }

    if (!Array.isArray(target[key])) {
      throw new TypeError(`Unable to push value onto context stack for key [${key}]: existing value is not an array.`)
    }

    ;(target[key] as unknown[]).push(...values)
    return this
  }

  /** Push one or more values onto a hidden stack key. */
  pushHidden<K extends keyof AppHiddenContext & string>(key: K, ...values: Array<ContextStackElement<AppHiddenContext[K]>>): this
  pushHidden(key: HiddenContextKey, ...values: unknown[]): this
  pushHidden(key: string, ...values: unknown[]): this {
    assertSafeContextKey(key)
    const target = this.store().hidden

    if (!hasOwn(target, key)) {
      target[key] = []
    }

    if (!Array.isArray(target[key])) {
      throw new TypeError(`Unable to push value onto hidden context stack for key [${key}]: existing value is not an array.`)
    }

    ;(target[key] as unknown[]).push(...values)
    return this
  }

  /** Pop and return the last item from a visible stack key. */
  pop<K extends keyof AppContext & string>(key: K): ContextStackElement<AppContext[K]> | undefined
  pop<T = unknown>(key: ContextKey): T | undefined
  pop<T = unknown>(key: string): T | undefined {
    const target = this.store().data
    if (!hasOwn(target, key))
      return undefined

    if (!Array.isArray(target[key])) {
      throw new TypeError(`Unable to pop value from context stack for key [${key}]: existing value is not an array.`)
    }

    return (target[key] as T[]).pop()
  }

  /** Pop and return the last item from a hidden stack key. */
  popHidden<K extends keyof AppHiddenContext & string>(key: K): ContextStackElement<AppHiddenContext[K]> | undefined
  popHidden<T = unknown>(key: HiddenContextKey): T | undefined
  popHidden<T = unknown>(key: string): T | undefined {
    const target = this.store().hidden
    if (!hasOwn(target, key))
      return undefined

    if (!Array.isArray(target[key])) {
      throw new TypeError(`Unable to pop value from hidden context stack for key [${key}]: existing value is not an array.`)
    }

    return (target[key] as T[]).pop()
  }

  /** Determine if a visible stack contains the given value (or matches predicate). */
  stackContains<K extends keyof AppContext & string>(
    key: K,
    value: ContextStackElement<AppContext[K]> | ((item: ContextStackElement<AppContext[K]>) => unknown),
    strict?: boolean,
  ): boolean
  stackContains(key: ContextKey, value: unknown, strict?: boolean): boolean
  stackContains(key: string, value: unknown, strict = false): boolean {
    const stack = this.store().data[key]
    if (!Array.isArray(stack))
      return false

    return stack.some(item => isStackMatch(item, value, strict))
  }

  /** Determine if a hidden stack contains the given value (or matches predicate). */
  hiddenStackContains<K extends keyof AppHiddenContext & string>(
    key: K,
    value: ContextStackElement<AppHiddenContext[K]> | ((item: ContextStackElement<AppHiddenContext[K]>) => unknown),
    strict?: boolean,
  ): boolean
  hiddenStackContains(key: HiddenContextKey, value: unknown, strict?: boolean): boolean
  hiddenStackContains(key: string, value: unknown, strict = false): boolean {
    const stack = this.store().hidden[key]
    if (!Array.isArray(stack))
      return false

    return stack.some(item => isStackMatch(item, value, strict))
  }

  /** Retrieve a visible context value, or `defaultValue` when missing. */
  get<K extends keyof AppContext & string>(key: K): AppContext[K] | undefined
  get<K extends keyof AppContext & string, D>(key: K, defaultValue: () => D): Exclude<AppContext[K], undefined> | D
  get<K extends keyof AppContext & string, D>(key: K, defaultValue: D): Exclude<AppContext[K], undefined> | D
  get<T>(key: ContextKey, defaultValue: () => T): T
  get<T>(key: ContextKey, defaultValue: T): T
  get<T = unknown>(key: ContextKey, defaultValue?: T | (() => T)): T
  get<T = unknown>(key: string, defaultValue?: T | (() => T)): T {
    const data = this.store().data
    if (hasOwn(data, key))
      return data[key] as T
    return resolveDefault(defaultValue)
  }

  /** Retrieve a hidden context value, or `defaultValue` when missing. */
  getHidden<K extends keyof AppHiddenContext & string>(key: K): AppHiddenContext[K] | undefined
  getHidden<K extends keyof AppHiddenContext & string, D>(key: K, defaultValue: () => D): Exclude<AppHiddenContext[K], undefined> | D
  getHidden<K extends keyof AppHiddenContext & string, D>(key: K, defaultValue: D): Exclude<AppHiddenContext[K], undefined> | D
  getHidden<T>(key: HiddenContextKey, defaultValue: () => T): T
  getHidden<T>(key: HiddenContextKey, defaultValue: T): T
  getHidden<T = unknown>(key: HiddenContextKey, defaultValue?: T | (() => T)): T
  getHidden<T = unknown>(key: string, defaultValue?: T | (() => T)): T {
    const hidden = this.store().hidden
    if (hasOwn(hidden, key))
      return hidden[key] as T
    return resolveDefault(defaultValue)
  }

  /** Retrieve and remove a visible context value. */
  pull<K extends keyof AppContext & string>(key: K): AppContext[K] | undefined
  pull<K extends keyof AppContext & string, D>(key: K, defaultValue: () => D): Exclude<AppContext[K], undefined> | D
  pull<K extends keyof AppContext & string, D>(key: K, defaultValue: D): Exclude<AppContext[K], undefined> | D
  pull<T>(key: ContextKey, defaultValue: () => T): T
  pull<T>(key: ContextKey, defaultValue: T): T
  pull<T = unknown>(key: ContextKey, defaultValue?: T | (() => T)): T
  pull<T = unknown>(key: string, defaultValue?: T | (() => T)): T {
    const value = this.get<T>(key, defaultValue)
    this.forget(key)
    return value
  }

  /** Retrieve and remove a hidden context value. */
  pullHidden<K extends keyof AppHiddenContext & string>(key: K): AppHiddenContext[K] | undefined
  pullHidden<K extends keyof AppHiddenContext & string, D>(key: K, defaultValue: () => D): Exclude<AppHiddenContext[K], undefined> | D
  pullHidden<K extends keyof AppHiddenContext & string, D>(key: K, defaultValue: D): Exclude<AppHiddenContext[K], undefined> | D
  pullHidden<T>(key: HiddenContextKey, defaultValue: () => T): T
  pullHidden<T>(key: HiddenContextKey, defaultValue: T): T
  pullHidden<T = unknown>(key: HiddenContextKey, defaultValue?: T | (() => T)): T
  pullHidden<T = unknown>(key: string, defaultValue?: T | (() => T)): T {
    const value = this.getHidden<T>(key, defaultValue)
    this.forgetHidden(key)
    return value
  }

  /** Determine if a visible key exists in context. */
  has(key: ContextKey): boolean {
    return hasOwn(this.store().data, key)
  }

  /** Determine if a hidden key exists in context. */
  hasHidden(key: HiddenContextKey): boolean {
    return hasOwn(this.store().hidden, key)
  }

  /** Determine if a visible key is missing from context. */
  missing(key: ContextKey): boolean {
    return !this.has(key)
  }

  /** Determine if a hidden key is missing from context. */
  missingHidden(key: HiddenContextKey): boolean {
    return !this.hasHidden(key)
  }

  /** Return a subset of visible context containing only the given keys. */
  only<const K extends ContextKey>(keys: readonly K[]): { [P in K]?: P extends keyof AppContext ? AppContext[P] : unknown } {
    const data = this.store().data
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      if (hasOwn(data, key))
        out[key] = data[key]
    }
    return out as { [P in K]?: P extends keyof AppContext ? AppContext[P] : unknown }
  }

  /** Return visible context excluding the given keys. */
  except<const K extends ContextKey>(keys: readonly K[]): [keyof AppContext] extends [never] ? Record<string, unknown> : Omit<Partial<AppContext>, K> & Record<string, unknown> {
    const excluded = new Set<string>(keys)
    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(this.store().data)) {
      if (!excluded.has(k))
        out[k] = v
    }

    return out as [keyof AppContext] extends [never] ? Record<string, unknown> : Omit<Partial<AppContext>, K> & Record<string, unknown>
  }

  /** Return a subset of hidden context containing only the given keys. */
  onlyHidden<const K extends HiddenContextKey>(keys: readonly K[]): { [P in K]?: P extends keyof AppHiddenContext ? AppHiddenContext[P] : unknown } {
    const hidden = this.store().hidden
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      if (hasOwn(hidden, key))
        out[key] = hidden[key]
    }
    return out as { [P in K]?: P extends keyof AppHiddenContext ? AppHiddenContext[P] : unknown }
  }

  /** Return hidden context excluding the given keys. */
  exceptHidden<const K extends HiddenContextKey>(keys: readonly K[]): [keyof AppHiddenContext] extends [never] ? Record<string, unknown> : Omit<Partial<AppHiddenContext>, K> & Record<string, unknown> {
    const excluded = new Set<string>(keys)
    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(this.store().hidden)) {
      if (!excluded.has(k))
        out[k] = v
    }

    return out as [keyof AppHiddenContext] extends [never] ? Record<string, unknown> : Omit<Partial<AppHiddenContext>, K> & Record<string, unknown>
  }

  /** Return all visible context keys as a shallow copy. */
  all(): ContextAll {
    return cloneRecord(this.store().data) as ContextAll
  }

  /** Return all hidden context keys as a shallow copy. */
  allHidden(): ContextHiddenAll {
    return cloneRecord(this.store().hidden) as ContextHiddenAll
  }

  /** Determine if both visible and hidden context stores are empty. */
  isEmpty(): boolean {
    const s = this.store()
    return Object.keys(s.data).length === 0 && Object.keys(s.hidden).length === 0
  }

  /** Remove one or more visible context keys. */
  forget(keys: ContextKey | readonly ContextKey[]): this {
    const data = this.store().data
    const list = Array.isArray(keys) ? keys : [keys]

    for (const key of list) {
      delete data[key]
    }

    return this
  }

  /** Remove one or more hidden context keys. */
  forgetHidden(keys: HiddenContextKey | readonly HiddenContextKey[]): this {
    const hidden = this.store().hidden
    const list = Array.isArray(keys) ? keys : [keys]

    for (const key of list) {
      delete hidden[key]
    }

    return this
  }

  /** Clear all visible and hidden keys from the active context store. */
  flush(): this {
    const s = this.store()
    s.data = createNullRecord()
    s.hidden = createNullRecord()
    return this
  }

  /** Execute `onTrue` when `condition` is truthy, otherwise `onFalse` if given. */
  when<T = unknown>(
    condition: T | ((ctx: this) => T),
    onTrue: (ctx: this, value: NonNullable<T>) => unknown,
    onFalse?: (ctx: this, value: T) => unknown,
  ): this {
    const resolved = typeof condition === 'function'
      ? (condition as (ctx: this) => T)(this)
      : condition

    if (resolved) {
      onTrue(this, resolved as NonNullable<T>)
    }
    else if (onFalse) {
      onFalse(this, resolved)
    }

    return this
  }

  /** Execute `onFalse` when `condition` is falsy, otherwise `onTrue` if given. */
  unless<T = unknown>(
    condition: T | ((ctx: this) => T),
    onFalse: (ctx: this, value: T) => unknown,
    onTrue?: (ctx: this, value: NonNullable<T>) => unknown,
  ): this {
    const resolved = typeof condition === 'function'
      ? (condition as (ctx: this) => T)(this)
      : condition

    if (!resolved) {
      onFalse(this, resolved)
    }
    else if (onTrue) {
      onTrue(this, resolved as NonNullable<T>)
    }

    return this
  }

  /**
   * Register a hook invoked with a cloned ContextRepository right before
   * `dehydrate()` returns a snapshot (e.g. to attach extra metadata or strip
   * non-serializable keys for queue jobs). Returns an unsubscribe function.
   */
  dehydrating(callback: ContextLifecycleCallback): () => void {
    const callbacks = getDehydratingCallbacks()
    callbacks.push(callback)
    return () => {
      const idx = callbacks.indexOf(callback)
      if (idx !== -1)
        callbacks.splice(idx, 1)
    }
  }

  /**
   * Register a hook invoked right after `hydrate(snapshot)` restores context
   * into the active scope (e.g. inside a queue worker). Returns an unsubscribe
   * function.
   */
  hydrated(callback: ContextLifecycleCallback): () => void {
    const callbacks = getHydratedCallbacks()
    callbacks.push(callback)
    return () => {
      const idx = callbacks.indexOf(callback)
      if (idx !== -1)
        callbacks.splice(idx, 1)
    }
  }

  /** Remove all registered `dehydrating` and `hydrated` lifecycle hooks. */
  clearCallbacks(): void {
    getDehydratingCallbacks().length = 0
    getHydratedCallbacks().length = 0
  }

  /**
   * Capture a serializable `{ data, hidden }` snapshot of the active context.
   * `dehydrating` callbacks run against an isolated clone so they never mutate
   * the live context.
   */
  dehydrate(): ContextSnapshot {
    const s = this.store()
    const clonedStore: ContextStore = {
      data: cloneRecord(s.data, true),
      hidden: cloneRecord(s.hidden, true),
    }
    const clone = new ContextRepository(clonedStore)

    for (const cb of [...getDehydratingCallbacks()]) {
      cb(clone)
    }

    return {
      data: cloneRecord(clonedStore.data) as ContextSnapshot['data'],
      hidden: cloneRecord(clonedStore.hidden) as ContextSnapshot['hidden'],
    }
  }

  /**
   * Restore a dehydrated `{ data, hidden }` snapshot into the active context
   * store and trigger registered `hydrated` lifecycle hooks.
   */
  hydrate(snapshot: ContextSnapshot | null | undefined): this {
    const s = this.store()
    s.data = snapshot?.data ? cloneRecord(snapshot.data, true) : createNullRecord()
    s.hidden = snapshot?.hidden ? cloneRecord(snapshot.hidden, true) : createNullRecord()

    for (const cb of [...getHydratedCallbacks()]) {
      cb(this)
    }

    return this
  }
}

/**
 * Unified request/job Context facade (Laravel 11/12 parity).
 *
 * Visible keys added via `Context.add(...)` are automatically merged into
 * structured log entries via `@stacksjs/logging`; hidden keys added via
 * `Context.addHidden(...)` stay out of logs while still propagating through
 * `dehydrate()` / `hydrate()`.
 */
export const Context: ContextRepository = new ContextRepository()
