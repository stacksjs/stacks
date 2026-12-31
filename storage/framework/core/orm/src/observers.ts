/**
 * Class & Object Model Observers (`Model.observe(...)` / `observe(Model, ...)`).
 *
 * Mirrors Laravel Eloquent Observers:
 * - Register either a plain object or a class/constructor (instantiated once).
 * - Supports all 11 lifecycle hooks:
 *   `retrieved`, `creating`, `created`, `updating`, `updated`,
 *   `saving`, `saved`, `deleting`, `deleted`, `restoring`, `restored`.
 * - Before-hooks (`creating`, `updating`, `saving`, `deleting`, `restoring`)
 *   cancel the operation when they return `false` (or `Promise<false>`).
 * - Respects `withoutEvents(...)` / `*Quietly()` suppression automatically.
 */

import { settle, wait } from '@stacksjs/query-builder'
import type { ModelFieldsRegistry } from '@stacksjs/types'

import type { ModelRow } from './model-types'

export type ObserverHookName =
  | 'retrieved'
  | 'creating'
  | 'created'
  | 'updating'
  | 'updated'
  | 'saving'
  | 'saved'
  | 'deleting'
  | 'deleted'
  | 'restoring'
  | 'restored'

export type ObserverBeforeHookName = 'creating' | 'updating' | 'saving' | 'deleting' | 'restoring'
export type ObserverAfterHookName = 'retrieved' | 'created' | 'updated' | 'saved' | 'deleted' | 'restored'

export interface ModelObserver<T = Record<string, unknown>> {
  retrieved?: (model: T) => void | Promise<void>
  creating?: (model: T) => void | boolean | Promise<void | boolean>
  created?: (model: T) => void | Promise<void>
  updating?: (model: T) => void | boolean | Promise<void | boolean>
  updated?: (model: T) => void | Promise<void>
  saving?: (model: T) => void | boolean | Promise<void | boolean>
  saved?: (model: T) => void | Promise<void>
  deleting?: (model: T) => void | boolean | Promise<void | boolean>
  deleted?: (model: T) => void | Promise<void>
  restoring?: (model: T) => void | boolean | Promise<void | boolean>
  restored?: (model: T) => void | Promise<void>
}

export type ModelObserverConstructor<T = Record<string, unknown>> = new () => ModelObserver<T>
export type ModelObserverInput<T = Record<string, unknown>> = ModelObserver<T> | ModelObserverConstructor<T>

const BEFORE_HOOKS = new Set<ObserverHookName>(['creating', 'updating', 'saving', 'deleting', 'restoring'])
const OBSERVER_STORE_KEY = Symbol.for('stacks.orm.modelObservers')

/**
 * Internal sentinel error thrown from bun-query-builder hooks when an observer
 * before-hook returns `false`, caught at the Stacks ORM boundary to cleanly
 * abort the database write and return `false` / `null`.
 */
export class ObserverCancelledError extends Error {
  readonly model: string
  readonly hook: ObserverHookName

  constructor(model: string, hook: ObserverHookName) {
    super(`[ORM] ${model}.${hook} observer cancelled the operation`)
    this.name = 'ObserverCancelledError'
    this.model = model
    this.hook = hook
  }
}

/**
 * A `<model>:creating` / `:saving` / `:updating` / `:deleting` listener that
 * answered `false`. Unlike a class observer's `false`, which the model answers
 * with `false`, this fails the write.
 */
export class ModelEventCancelledError extends Error {
  constructor(readonly model: string, readonly event: string) {
    super(`[ORM] ${model}:${event} event cancelled the operation`)
    this.name = 'ModelEventCancelledError'
  }
}

function getObserverStore(): Map<string, ModelObserver<Record<string, unknown>>[]> {
  const host = globalThis as unknown as Record<symbol, Map<string, ModelObserver<Record<string, unknown>>[]> | undefined>
  return host[OBSERVER_STORE_KEY] ??= new Map<string, ModelObserver<Record<string, unknown>>[]>()
}

function resolveObserverKey(modelOrDef: unknown): string | null {
  if (!modelOrDef) return null
  if (typeof modelOrDef === 'string') return modelOrDef

  if (typeof modelOrDef === 'object' || typeof modelOrDef === 'function') {
    const obj = modelOrDef as {
      getDefinition?: () => { name?: string, table?: string }
      definition?: { name?: string, table?: string }
      _definition?: { name?: string, table?: string }
      name?: string
      table?: string
    }
    const def = obj.getDefinition?.() ?? obj.definition ?? obj._definition ?? obj
    const name = def?.name || def?.table
    if (typeof name === 'string' && name.length > 0) return name
  }

  return null
}

function instantiateObserver<T>(observerOrClass: ModelObserverInput<T>): ModelObserver<T> {
  if (typeof observerOrClass === 'function') {
    const Ctor = observerOrClass as ModelObserverConstructor<T>
    return new Ctor()
  }

  if (observerOrClass && typeof observerOrClass === 'object') {
    return observerOrClass
  }

  throw new TypeError('[ORM] observe() requires an observer object or class constructor')
}

/**
 * Register a class or object observer for a model.
 *
 * Returns an unregister function.
 */
export function observe<TModel extends { readonly getDefinition?: () => unknown }>(
  model: TModel,
  observerOrClass: ModelObserverInput<ModelRow<TModel>>,
): () => void
export function observe<K extends keyof ModelFieldsRegistry & string>(
  model: K,
  observerOrClass: ModelObserverInput<ModelFieldsRegistry[K]>,
): () => void
export function observe<T = Record<string, unknown>>(
  model: unknown,
  observerOrClass: ModelObserverInput<T>,
): () => void
export function observe<T = Record<string, unknown>>(
  model: unknown,
  observerOrClass: ModelObserverInput<T>,
): () => void {
  const key = resolveObserverKey(model)
  if (!key)
    throw new Error('[ORM] observe() requires a defined Stacks model or model name')

  const instance = instantiateObserver(observerOrClass) as ModelObserver<Record<string, unknown>>
  const store = getObserverStore()
  let list = store.get(key)
  if (!list) {
    list = []
    store.set(key, list)
  }
  list.push(instance)

  return () => {
    const current = store.get(key)
    if (!current) return

    const idx = current.indexOf(instance)
    if (idx !== -1) current.splice(idx, 1)
    if (current.length === 0) store.delete(key)
  }
}

/** Return registered observers for a model or definition. */
export function getObservers<K extends keyof ModelFieldsRegistry & string>(modelOrDef: K): readonly ModelObserver<ModelFieldsRegistry[K]>[]
export function getObservers(modelOrDef: unknown): readonly ModelObserver[]

export function getObservers(modelOrDef: unknown): readonly ModelObserver[] {
  const key = resolveObserverKey(modelOrDef)
  if (!key) return []

  return getObserverStore().get(key) ?? []
}

/** Clear registered observers for a specific model, or for all models if omitted. */
export function clearObservers(model?: (keyof ModelFieldsRegistry & string) | object): void
export function clearObservers(model?: unknown): void

export function clearObservers(model?: unknown): void {
  const store = getObserverStore()

  if (model === undefined) {
    store.clear()
    return
  }

  const key = resolveObserverKey(model)
  if (key) store.delete(key)
}

/**
 * Run all observers registered for `modelOrDef` on lifecycle `hook`.
 *
 * Returns `false` if a before-hook returned `false` (cancelling the operation),
 * otherwise `true`. Stays synchronous when all matching observers are synchronous.
 */
export function runObserverHook(
  modelOrDef: unknown,
  hook: ObserverHookName,
  instance: unknown,
  isSuppressed?: () => boolean,
): boolean | Promise<boolean> {
  if (isSuppressed?.()) return true

  const observers = getObservers(modelOrDef)
  if (observers.length === 0) return true

  const isBefore = BEFORE_HOOKS.has(hook)
  const snapshot = [...observers]

  return settle(function* (): Generator<unknown, boolean, unknown> {
    for (const observer of snapshot) {
      const fn = observer[hook]
      if (typeof fn !== 'function') continue

      const result = yield* wait((fn as (m: unknown) => unknown).call(observer, instance))
      if (isBefore && result === false)
        return false
    }
    return true
  })
}
