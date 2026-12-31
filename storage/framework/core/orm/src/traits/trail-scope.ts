/**
 * Which model's static write is in progress, for the audit and activity trails.
 *
 * The trails record two kinds of write. The static `Model.create` /
 * `Model.update(id, data)` / `Model.delete(id)` are wrapped directly, because
 * bun-query-builder's lifecycle hooks do not fire for the static update. An
 * instance write (`row.update(data)`, `row.save()`, `row.delete()`, a new
 * row's `save()`) fires the hooks and nothing else, so it is recorded from
 * them. The static create and delete fire the hooks too, so the hooks skip a
 * model whose static wrapper is already recording that write.
 *
 * Keyed by model, not a plain flag: a listener running inside one model's
 * static write may write a different model through an instance, and that
 * write must still be recorded.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

const staticWrites = new AsyncLocalStorage<ReadonlySet<string>>()

/** Run a static write of `modelName`, so its own lifecycle hooks do not record it twice. */
export function runStaticTrailWrite<T>(modelName: string, fn: () => T): T {
  const current = staticWrites.getStore()
  if (current?.has(modelName))
    return fn()

  return staticWrites.run(new Set([...(current ?? []), modelName]), fn)
}

/** Whether a static wrapper of `modelName` is recording the write in progress. */
export function inStaticTrailWrite(modelName: string): boolean {
  return staticWrites.getStore()?.has(modelName) ?? false
}

/** A hydrated model instance or plain record passed into trail lifecycle hooks. */
export interface TrailModel {
  _attributes?: Record<string, unknown>
  attributes?: Record<string, unknown>
  getOriginal?: (key: string) => unknown
  [key: string]: unknown
}

/** The lifecycle hooks a trail installs for instance writes. */
export interface TrailHooks {
  afterCreate?: (model: TrailModel) => void | Promise<void>
  beforeUpdate?: (model: TrailModel, data: Record<string, unknown>) => void
  afterUpdate?: (model: TrailModel) => void | Promise<void>
  afterDelete?: (model: TrailModel) => void | Promise<void>
}

/**
 * The attributes an instance held before the write in progress: what
 * `getOriginal()` answers for each column, which is the stored row.
 */
export function originalAttributes(model: unknown): Record<string, unknown> | null {
  if (!model || typeof model !== 'object')
    return null

  const record = model as TrailModel
  const current = record._attributes ?? record.attributes
  if (!current || typeof current !== 'object')
    return null
  if (typeof record.getOriginal !== 'function')
    return { ...current }

  const original: Record<string, unknown> = {}
  for (const key of Object.keys(current))
    original[key] = record.getOriginal(key)
  return original
}
