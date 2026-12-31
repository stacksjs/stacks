import type {
  FakeStubs,
  HttpRequest,
  HttpResponse,
  RecordedPredicate,
  ResponseSequence,
} from '@stacksjs/http'
import type {
  NotifiableTarget,
  NotificationFakeHandle,
  NotificationPredicate,
  RecordedNotification,
} from '@stacksjs/notifications'
import type {
  DispatchedBatchRecord,
  DispatchedChain,
  DispatchedJob,
  FakeQueue,
  JobName,
  OpenJobName,
  RecordedPayload,
} from '@stacksjs/queue'
import type { DiskName, FakeStorageDisk } from '@stacksjs/storage'
import { afterEach } from 'bun:test'
import { createRequire } from 'node:module'

const lazyRequire = createRequire(import.meta.url)

let _httpMod: typeof import('@stacksjs/http') | undefined

function httpMod(): typeof import('@stacksjs/http') {
  return _httpMod ??= lazyRequire('@stacksjs/http') as typeof import('@stacksjs/http')
}

let _notificationsMod: typeof import('@stacksjs/notifications') | undefined

function notificationsMod(): typeof import('@stacksjs/notifications') {
  return _notificationsMod ??= lazyRequire('@stacksjs/notifications') as typeof import('@stacksjs/notifications')
}

let _queueMod: typeof import('@stacksjs/queue') | undefined

function queueMod(): typeof import('@stacksjs/queue') {
  return _queueMod ??= lazyRequire('@stacksjs/queue') as typeof import('@stacksjs/queue')
}

let _storageMod: typeof import('@stacksjs/storage') | undefined

function storageMod(): typeof import('@stacksjs/storage') {
  return _storageMod ??= lazyRequire('@stacksjs/storage') as typeof import('@stacksjs/storage')
}

function registerAfterEach(fn: () => void): void {
  try {
    afterEach(fn)
  }
  catch {
    // Imported outside of `bun test` (e.g. a standalone script or typecheck):
    // manual `restore*()` calls still work without throwing on module load.
  }
}

// =============================================================================
// HTTP Fake
// =============================================================================

export interface HttpFakeHandle {
  assertSent: (predicate: RecordedPredicate) => void
  assertNotSent: (predicate: RecordedPredicate) => void
  assertSentCount: (count: number) => void
  assertNothingSent: () => void
  assertSentInOrder: (predicates: RecordedPredicate[]) => void
  recorded: (predicate?: RecordedPredicate) => Array<[HttpRequest, HttpResponse]>
  preventStrayRequests: (prevent?: boolean) => HttpFakeHandle
  allowStrayRequests: (patterns?: string[]) => HttpFakeHandle
  response: (body?: unknown, status?: number, headers?: Record<string, string>) => HttpResponse
  fakeSequence: (urlPattern?: string) => ResponseSequence
  restore: () => void
}

let httpIsFaked = false

function createHttpFakeHandle(): HttpFakeHandle {
  const { Http } = httpMod()
  const handle: HttpFakeHandle = {
    assertSent: predicate => Http.assertSent(predicate),
    assertNotSent: predicate => Http.assertNotSent(predicate),
    assertSentCount: count => Http.assertSentCount(count),
    assertNothingSent: () => Http.assertNothingSent(),
    assertSentInOrder: predicates => Http.assertSentInOrder(predicates),
    recorded: predicate => Http.recorded(predicate),
    preventStrayRequests: (prevent = true) => {
      Http.preventStrayRequests(prevent)
      return handle
    },
    allowStrayRequests: (patterns) => {
      Http.allowStrayRequests(patterns)
      return handle
    },
    response: (body, status = 200, headers = {}) => Http.response(body, status, headers),
    fakeSequence: (urlPattern = '*') => Http.fakeSequence(urlPattern),
    restore: () => restoreHttp(),
  }
  return handle
}

/**
 * Intercept outbound HTTP requests via `@stacksjs/http`'s `Http.fake()` and
 * automatically restore real HTTP behavior after each test.
 */
export function httpFake(stubs?: FakeStubs): HttpFakeHandle {
  httpMod().Http.fake(stubs)
  httpIsFaked = true
  return createHttpFakeHandle()
}

/**
 * Restore real outbound HTTP requests and clear any recorded stubs/history.
 */
export function restoreHttp(): void {
  if (!httpIsFaked)
    return

  httpMod().Http.restore()
  httpIsFaked = false
}

// =============================================================================
// Storage Fake
// =============================================================================

const trackedFakedDisks = new Set<string>()
let anyStorageFaked = false

/**
 * Swap a storage disk (or the default disk) with an isolated in-memory
 * `FakeStorageDisk`, automatically restored after each test.
 */
export function storageFake(disk?: DiskName): FakeStorageDisk {
  const { Storage } = storageMod()
  const diskName = disk ?? Storage.getDefaultDisk()
  const fakeDisk = Storage.fake(disk)
  trackedFakedDisks.add(diskName)
  anyStorageFaked = true
  return fakeDisk
}

/**
 * Swap a storage disk (or the default disk) with an in-memory `FakeStorageDisk`
 * that persists across repeated `storagePersistentFake()` calls until restored.
 * Automatically restored after each test.
 */
export function storagePersistentFake(disk?: DiskName): FakeStorageDisk {
  const { Storage } = storageMod()
  const diskName = disk ?? Storage.getDefaultDisk()
  const fakeDisk = Storage.persistentFake(disk)
  trackedFakedDisks.add(diskName)
  anyStorageFaked = true
  return fakeDisk
}

/**
 * Restore a previously faked storage disk, or all faked storage disks when
 * `disk` is omitted.
 */
export function restoreStorage(disk?: DiskName): void {
  if (disk !== undefined) {
    storageMod().Storage.restore(disk)
    trackedFakedDisks.delete(disk)
    if (trackedFakedDisks.size === 0)
      anyStorageFaked = false
    return
  }

  if (!anyStorageFaked && trackedFakedDisks.size === 0)
    return

  storageMod().Storage.restore()
  trackedFakedDisks.clear()
  anyStorageFaked = false
}

// =============================================================================
// Notification Fake
// =============================================================================

let notificationsFaked = false

/**
 * Intercept notifications in memory via `Notification.fake()` and
 * automatically restore after each test.
 */
export function notificationFake(): NotificationFakeHandle {
  const handle = notificationsMod().Notification.fake()
  notificationsFaked = true
  return {
    ...handle,
    restore: () => restoreNotifications(),
  }
}

/**
 * Restore real notification delivery and clear recorded fake notifications.
 */
export function restoreNotifications(): void {
  if (!notificationsFaked)
    return

  notificationsMod().restoreNotifications()
  notificationsFaked = false
}

// =============================================================================
// Bus / Queue Fake
// =============================================================================

export interface BusFakeHandle {
  assertDispatched: {
    <N extends JobName>(name: N, callback?: (job: DispatchedJob<RecordedPayload<N>>) => boolean): void
    (name: OpenJobName, callback?: (job: DispatchedJob) => boolean): void
  }
  assertNotDispatched: {
    <N extends JobName>(name: N, callback?: (job: DispatchedJob<RecordedPayload<N>>) => boolean): void
    (name: OpenJobName, callback?: (job: DispatchedJob) => boolean): void
  }
  assertDispatchedTimes: (name: OpenJobName, times: number) => void
  assertNothingDispatched: () => void
  assertChained: (expectedChain: ReadonlyArray<OpenJobName | { name?: string }>, callback?: (chain: DispatchedChain) => boolean) => void
  assertNothingChained: () => void
  assertBatched: (callback?: (batch: DispatchedBatchRecord) => boolean) => void
  assertBatchCount: (count: number) => void
  assertNothingBatched: () => void
  assertPushed: {
    <N extends JobName>(name: N, callback?: (job: DispatchedJob<RecordedPayload<N>>) => boolean): void
    (name: OpenJobName, callback?: (job: DispatchedJob) => boolean): void
  }
  assertPushedOn: (queue: string, name: OpenJobName) => void
  assertPushedWithDelay: (name: OpenJobName, delay: number) => void
  dispatched: {
    <N extends JobName>(name: N): DispatchedJob<RecordedPayload<N>>[]
    (name?: OpenJobName): DispatchedJob[]
  }
  chained: () => DispatchedChain[]
  batched: () => DispatchedBatchRecord[]
  restore: () => void
}

let busIsFaked = false

function requireFakeQueue(): FakeQueue {
  const queue = queueMod().getFakeQueue()
  if (!queue) {
    throw new Error(
      'Queue/Bus fake assertion was called without busFake() / queueFake(). '
      + 'Call busFake() or queueFake() before dispatching jobs.',
    )
  }

  return queue
}

function createBusFakeHandle(): BusFakeHandle {
  return {
    assertDispatched: ((name: OpenJobName, callback?: (job: DispatchedJob) => boolean) =>
      requireFakeQueue().assertDispatched(name, callback)) as BusFakeHandle['assertDispatched'],
    assertNotDispatched: ((name: OpenJobName, callback?: (job: DispatchedJob) => boolean) =>
      requireFakeQueue().assertNotDispatched(name, callback)) as BusFakeHandle['assertNotDispatched'],
    assertDispatchedTimes: (name, times) => requireFakeQueue().assertDispatchedTimes(name, times),
    assertNothingDispatched: () => requireFakeQueue().assertNothingDispatched(),
    assertChained: (expectedChain, callback) => requireFakeQueue().assertChained(expectedChain, callback),
    assertNothingChained: () => requireFakeQueue().assertNothingChained(),
    assertBatched: callback => requireFakeQueue().assertBatched(callback),
    assertBatchCount: count => requireFakeQueue().assertBatchCount(count),
    assertNothingBatched: () => requireFakeQueue().assertNothingBatched(),
    assertPushed: ((name: OpenJobName, callback?: (job: DispatchedJob) => boolean) =>
      requireFakeQueue().assertPushed(name, callback)) as BusFakeHandle['assertPushed'],
    assertPushedOn: (queueName, name) => requireFakeQueue().assertPushedOn(queueName, name),
    assertPushedWithDelay: (name, delay) => requireFakeQueue().assertPushedWithDelay(name, delay),
    dispatched: ((name?: OpenJobName) => requireFakeQueue().dispatched(name)) as BusFakeHandle['dispatched'],
    chained: () => requireFakeQueue().chained(),
    batched: () => requireFakeQueue().batched(),
    restore: () => restoreBus(),
  }
}

/**
 * Intercept dispatched jobs, chains, and batches via `@stacksjs/queue`'s
 * `fake()`, automatically restoring after each test.
 */
export function busFake(): BusFakeHandle {
  queueMod().fake()
  busIsFaked = true
  return createBusFakeHandle()
}

/**
 * Alias for {@link busFake} — intercepts queued jobs, chains, and batches
 * with `afterEach` auto-restore.
 */
export function queueFake(): BusFakeHandle {
  return busFake()
}

/**
 * Restore real queue/bus dispatching and clear recorded jobs/chains/batches.
 */
export function restoreBus(): void {
  if (!busIsFaked)
    return

  queueMod().restore()
  busIsFaked = false
}

/** Alias for {@link restoreBus}. */
export function restoreQueue(): void {
  restoreBus()
}

// Re-export useful types for consumers
export type {
  DispatchedBatchRecord,
  DispatchedChain,
  DispatchedJob,
  FakeStorageDisk,
  FakeStubs,
  HttpRequest,
  HttpResponse,
  NotifiableTarget,
  NotificationFakeHandle,
  NotificationPredicate,
  RecordedNotification,
  RecordedPredicate,
  ResponseSequence,
}

registerAfterEach(() => {
  restoreHttp()
  restoreStorage()
  restoreNotifications()
  restoreBus()
})
