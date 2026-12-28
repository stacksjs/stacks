/**
 * Process-local registry for inline job handlers (e.g. `new Job({ name, handle })`
 * instances dispatched via `Bus.chain`, `memory` driver, or queued event
 * listeners that don't have a standalone file in `app/Jobs/`).
 *
 * Stored on `globalThis` via `Symbol.for` so `@stacksjs/queue` and
 * `@stacksjs/events` share the exact same registry across module instances.
 */

import type { JobMiddleware } from './middleware'

export interface InlineJobEntry {
  name: string
  handle?(payload: unknown, context?: unknown): unknown | Promise<unknown>
  action?: string | (() => unknown | Promise<unknown>)
  middleware?: JobMiddleware[]
  tries?: number
  timeout?: number
  backoff?: number | number[]
  encrypted?: boolean
}

const INLINE_JOBS_KEY = Symbol.for('stacks.queue.inlineJobs')

function getRegistry(): Map<string, InlineJobEntry> {
  const g = globalThis as unknown as Record<symbol, Map<string, InlineJobEntry> | undefined>
  return g[INLINE_JOBS_KEY] ??= new Map()
}

export function registerInlineJob(key: string, entry: InlineJobEntry): void {
  getRegistry().set(key, entry)
}

export function getInlineJob(key: string): InlineJobEntry | undefined {
  return getRegistry().get(key)
}

export function unregisterInlineJob(key: string): void {
  getRegistry().delete(key)
}

export function clearInlineJobs(): void {
  getRegistry().clear()
}
