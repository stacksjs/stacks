/**
 * In-process memory queue driver for local development and tests.
 *
 * Provides a full FIFO + delayed queue lifecycle (`push`, `pop`, `peek`,
 * `size`, `clear`, `fail`, `retry`, `ack`, `release`) backed by a
 * process-global store so every module import shares the same queues.
 */

import type { BackoffSettings } from '../backoff'
import type { JobMiddleware } from '../middleware'
import { unregisterInlineJob } from '../inline-registry'

interface InlineJobOwner {
  /** Per-dispatch key only. Named handlers and chains manage their own lifetime. */
  ownedInlineJobKey?: string
}

function disposeHandler(item: InlineJobOwner): void {
  if (item.ownedInlineJobKey) unregisterInlineJob(item.ownedInlineJobKey)
}

export interface MemoryQueueItem extends InlineJobOwner, BackoffSettings {
  id: string
  queue: string
  payload: string
  middleware?: JobMiddleware[]
  attempts: number
  /** Claims that ended with the job held back by its middleware, unrun. */
  releases: number
  maxTries?: number
  timeout?: number
  availableAt: number
  reservedAt: number | null
  createdAt: number
}

export interface MemoryFailedJob extends InlineJobOwner {
  id: string
  uuid: string
  queue: string
  payload: string
  middleware?: JobMiddleware[]
  exception: string
  attempts: number
  failedAt: Date
}

export interface MemoryPushOptions extends InlineJobOwner, BackoffSettings {
  /** Process-local callbacks, kept outside the serialized envelope. */
  middleware?: JobMiddleware[]
  queue?: string
  /** Delay in seconds before the job becomes eligible for pop(). */
  delay?: number
  maxTries?: number
  timeout?: number
}

export interface MemoryQueueConfig {
  maxSize?: number
  maxFailed?: number
}

interface MemoryStoreState {
  items: Map<string, MemoryQueueItem>
  failed: MemoryFailedJob[]
  nextId: number
  nextFailedId: number
}

const DEFAULT_MAX_FAILED = 1000
const MEMORY_STORE_KEY = Symbol.for('stacks.queue.memoryStore')

function getGlobalStore(): MemoryStoreState {
  const g = globalThis as unknown as Record<symbol, MemoryStoreState | undefined>

  if (!g[MEMORY_STORE_KEY]) {
    g[MEMORY_STORE_KEY] = {
      items: new Map(),
      failed: [],
      nextId: 1,
      nextFailedId: 1,
    }
  }

  return g[MEMORY_STORE_KEY]!
}

export class MemoryQueue {
  private readonly defaultQueue: string
  private readonly maxSize: number
  private readonly maxFailed: number
  private readonly store: MemoryStoreState

  constructor(queueName = 'default', options: MemoryQueueConfig & { isolated?: boolean } = {}) {
    this.defaultQueue = queueName || 'default'
    this.maxSize = options.maxSize ?? 10_000
    this.maxFailed = options.maxFailed ?? DEFAULT_MAX_FAILED
    this.store = options.isolated
      ? { items: new Map(), failed: [], nextId: 1, nextFailedId: 1 }
      : getGlobalStore()
  }

  /**
   * Push a serialized or raw payload onto the memory queue.
   */
  push(payload: unknown, options: MemoryPushOptions = {}): MemoryQueueItem {
    const queue = options.queue || this.defaultQueue

    if (this.store.items.size >= this.maxSize) {
      throw new Error(`[queue/memory] Queue capacity exceeded (maxSize=${this.maxSize})`)
    }

    const now = Date.now()
    const delayMs = typeof options.delay === 'number' && Number.isFinite(options.delay) && options.delay > 0
      ? options.delay * 1000
      : 0
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)

    const item: MemoryQueueItem = {
      id: String(this.store.nextId++),
      queue,
      payload: serialized,
      middleware: options.middleware?.slice(),
      ownedInlineJobKey: options.ownedInlineJobKey,
      attempts: 0,
      releases: 0,
      maxTries: options.maxTries,
      timeout: options.timeout,
      backoff: options.backoff,
      backoffConfig: options.backoffConfig,
      availableAt: now + delayMs,
      reservedAt: null,
      createdAt: now,
    }

    this.store.items.set(item.id, item)
    return { ...item }
  }

  /**
   * Atomically claim (reserve) the oldest available item on `queue`.
   * Returns `null` if no unreserved item is ready (`availableAt <= now`).
   */
  pop(queue?: string, now: number = Date.now()): MemoryQueueItem | null {
    const target = queue || this.defaultQueue
    let candidate: MemoryQueueItem | null = null
    let candidateAvailable = Number.POSITIVE_INFINITY

    for (const item of this.store.items.values()) {
      if (item.queue !== target) continue
      if (item.reservedAt !== null) continue
      if (item.availableAt > now) continue
      // FIFO by availableAt, then insertion order (Map preserves insertion order)
      if (item.availableAt < candidateAvailable) {
        candidateAvailable = item.availableAt
        candidate = item
      }
    }

    if (!candidate) return null

    candidate.reservedAt = now
    candidate.attempts += 1
    return { ...candidate }
  }

  /**
   * Inspect the next available item without reserving or incrementing attempts.
   */
  peek(queue?: string, now: number = Date.now()): MemoryQueueItem | null {
    const target = queue || this.defaultQueue
    let candidate: MemoryQueueItem | null = null
    let candidateAvailable = Number.POSITIVE_INFINITY

    for (const item of this.store.items.values()) {
      if (item.queue !== target) continue
      if (item.reservedAt !== null) continue
      if (item.availableAt > now) continue

      if (item.availableAt < candidateAvailable) {
        candidateAvailable = item.availableAt
        candidate = item
      }
    }
    return candidate ? { ...candidate } : null
  }

  /**
   * Acknowledge successful completion of a reserved job, deleting it from the queue.
   */
  ack(id: string): boolean {
    const item = this.store.items.get(String(id))
    if (!item) return false

    disposeHandler(item)
    return this.store.items.delete(String(id))
  }

  /**
   * Release a reserved job back onto the queue, optionally delayed by `delaySeconds`.
   * `heldBack` marks a job that never ran, so the claim is not one of its tries.
   */
  release(id: string, delaySeconds = 0, now: number = Date.now(), options: { heldBack?: boolean } = {}): boolean {
    const item = this.store.items.get(String(id))
    if (!item) return false
    const delayMs = Number.isFinite(delaySeconds) && delaySeconds > 0 ? delaySeconds * 1000 : 0
    item.reservedAt = null
    if (options.heldBack)
      item.releases += 1
    item.availableAt = now + delayMs
    return true
  }

  /**
   * Move a job out of the active queue and record it in the failed jobs list.
   */
  fail(id: string, error: Error | string): MemoryFailedJob | null {
    const key = String(id)
    const item = this.store.items.get(key)
    if (!item) return null

    this.store.items.delete(key)

    const failedRecord: MemoryFailedJob = {
      id: String(this.store.nextFailedId++),
      uuid: crypto.randomUUID(),
      queue: item.queue,
      payload: item.payload,
      middleware: item.middleware,
      ownedInlineJobKey: item.ownedInlineJobKey,
      exception: error instanceof Error ? (error.stack || error.message) : String(error),
      attempts: item.attempts,
      failedAt: new Date(),
    }

    this.store.failed.push(failedRecord)

    if (this.store.failed.length > this.maxFailed) {
      this.store.failed.splice(0, this.store.failed.length - this.maxFailed).forEach(disposeHandler)
    }

    return { ...failedRecord }
  }

  /**
   * Re-enqueue a failed job by its failed-job `id` or `uuid`.
   */
  retry(failedId: string): MemoryQueueItem | null {
    const idx = this.store.failed.findIndex(
      entry => entry.id === String(failedId) || entry.uuid === String(failedId),
    )
    if (idx === -1) return null

    const failed = this.store.failed[idx]
    if (!failed) return null

    const item = this.push(failed.payload, {
      queue: failed.queue,
      middleware: failed.middleware,
      ownedInlineJobKey: failed.ownedInlineJobKey,
    })
    this.store.failed.splice(idx, 1)
    return item
  }

  /**
   * Re-enqueue all failed jobs. Returns the count re-queued.
   */
  retryAll(): number {
    const all = [...this.store.failed]
    let count = 0

    for (const failed of all) {
      if (this.retry(failed.id)) count++
    }

    return count
  }

  /**
   * Return a copy of failed jobs (optionally filtered by queue name).
   */
  failedJobs(queue?: string): MemoryFailedJob[] {
    if (queue) {
      return this.store.failed.filter(f => f.queue === queue).map(f => ({ ...f }))
    }

    return this.store.failed.map(f => ({ ...f }))
  }

  /**
   * Permanently delete a failed job by `id` or `uuid`.
   */
  forgetFailed(failedId: string): boolean {
    const idx = this.store.failed.findIndex(
      entry => entry.id === String(failedId) || entry.uuid === String(failedId),
    )
    if (idx === -1) return false

    this.store.failed.splice(idx, 1).forEach(disposeHandler)
    return true
  }

  /**
   * Delete failed jobs older than `hours` hours (or all when `hours <= 0`).
   * Returns the number of pruned failed jobs.
   */
  pruneFailed(hours = 24, now: number = Date.now()): number {
    if (!Number.isFinite(hours))
      return 0
    const cutoff = now - hours * 3600 * 1000
    return this.removeFailed(entry => hours <= 0 || entry.failedAt.getTime() < cutoff)
  }

  private removeFailed(matches: (entry: MemoryFailedJob) => boolean): number {
    const before = this.store.failed.length
    this.store.failed = this.store.failed.filter((entry) => {
      if (!matches(entry)) return true

      disposeHandler(entry)
      return false
    })
    return before - this.store.failed.length
  }

  /**
   * Number of jobs currently in the queue (including delayed, excluding failed).
   * Pass `queue` to inspect a specific queue, or omit to inspect this instance's default queue.
   */
  size(queue?: string): number {
    const target = queue || this.defaultQueue
    let count = 0

    for (const item of this.store.items.values()) {
      if (item.queue === target) count++
    }

    return count
  }

  /**
   * Number of unreserved jobs ready right now.
   */
  readySize(queue?: string, now: number = Date.now()): number {
    const target = queue || this.defaultQueue
    let count = 0
    for (const item of this.store.items.values()) {
      if (item.queue === target && item.reservedAt === null && item.availableAt <= now)
        count++
    }
    return count
  }

  /**
   * Number of currently reserved (in-flight) jobs.
   */
  reservedSize(queue?: string): number {
    const target = queue || this.defaultQueue
    let count = 0

    for (const item of this.store.items.values()) {
      if (item.queue === target && item.reservedAt !== null)
        count++
    }

    return count
  }

  /**
   * List all queue names that currently have at least one item.
   */
  queues(): string[] {
    const names = new Set<string>()

    for (const item of this.store.items.values()) {
      names.add(item.queue)
    }

    return [...names]
  }

  /**
   * Return all items currently in the specified queue (or default queue).
   */
  all(queue?: string): MemoryQueueItem[] {
    const target = queue || this.defaultQueue
    const result: MemoryQueueItem[] = []

    for (const item of this.store.items.values()) {
      if (item.queue === target)
        result.push({ ...item })
    }

    return result
  }

  /**
   * Clear pending/reserved items (and optionally failed jobs) for a specific queue or all queues.
   */
  clear(queue?: string, includeFailed = true): void {
    for (const [id, item] of this.store.items) {
      if (!queue || item.queue === queue) this.ack(id)
    }

    if (includeFailed) this.removeFailed(entry => !queue || entry.queue === queue)
  }
}

/**
 * Get a `MemoryQueue` view backed by the process-global memory store.
 */
export function getMemoryQueue(queueName = 'default', config?: MemoryQueueConfig): MemoryQueue {
  return new MemoryQueue(queueName, config)
}

/**
 * Clear all items and failed jobs from the process-global memory queue store.
 */
export function resetMemoryQueues(): void {
  const store = getGlobalStore()
  getMemoryQueue().clear()
  store.nextId = 1
  store.nextFailedId = 1
}
