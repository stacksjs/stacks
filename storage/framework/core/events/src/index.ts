/**
 * Stacks event engine — a native, type-safe, async-aware pub/sub.
 *
 * Originally adapted from `mitt`; rewritten in-house to:
 *   - Surface async handler errors on the same channel as sync ones
 *     (mitt swallowed unhandled rejections)
 *   - Support glob patterns (`user:*`, `*.created`) alongside `'*'` wildcard
 *   - Add `once`, `removeAllListeners`, `listenerCount` for parity with
 *     Node's EventEmitter ergonomics
 *   - Add `dispatchAsync` that AWAITS handlers and returns their results,
 *     so callers can express "fire this event AND wait until every
 *     listener finishes" (booking:cancelled → wait for refund + email
 *     before responding to the user)
 *
 * The legacy `mitt` export is preserved for backward compat — calling it
 * gets you the same emitter you'd get from `createEmitter()`.
 */


import { AsyncLocalStorage } from 'node:async_hooks'

export type EventType = string | symbol

/**
 * An event listener.
 *
 * `false` is part of the contract, not a leak: `dispatchBeforeEvent` in the ORM
 * awaits every handler and cancels the write if any returned exactly `false` -
 * which is how `'user:saving'` refuses a save. The type said `void`, so the
 * documented way to cancel one did not compile and the only way to write it was
 * to annotate around the type.
 *
 * Anything else a handler returns is ignored, as before.
 */
/**
 * A map of event name to payload.
 *
 * `Record<EventType, unknown>` was the constraint, and it requires an index
 * signature - which a precise event map deliberately does not have, because an
 * index signature is exactly what made every misspelled event name legal. The
 * constraint only ever needed the keys to be event names.
 */
export type EventMap = object

export type Handler<T = unknown> = (_event: T) => void | false | Promise<void | false>
/** The same contract as {@link Handler}, for a listener registered on `'*'`. */
export type WildcardHandler<T = Record<string, unknown>> = (_type: keyof T, _event: unknown) => void | false | Promise<void | false>

type GlobEventKey<TKeys, TPattern extends string> =
  TPattern extends `${infer Pre}*${infer Post}`
    ? ([Extract<TKeys, `${Pre}${string}${Post}`>] extends [never] ? TKeys : Extract<TKeys, `${Pre}${string}${Post}`>)
    : TKeys

export type GlobHandler<Events extends EventMap, TPattern extends string> = (
  _type: GlobEventKey<keyof Events, TPattern>,
  _event: [GlobEventKey<keyof Events, TPattern>] extends [never]
    ? unknown
    : [keyof Events] extends [GlobEventKey<keyof Events, TPattern>]
        ? unknown
        : Events[GlobEventKey<keyof Events, TPattern>],
) => void | false | Promise<void | false>

type EventPayloadArgs<Events extends EventMap, Key extends keyof Events> =
  undefined extends Events[Key] ? [_event?: Events[Key]] : [_event: Events[Key]]

export type EventHandlerList<T = unknown> = Array<Handler<T>>
export type WildCardEventHandlerList<T = Record<string, unknown>> = Array<WildcardHandler<T>>

export type EventHandlerMap<Events extends EventMap> = Map<
  keyof Events | '*',
  EventHandlerList<Events[keyof Events]> | WildCardEventHandlerList<Events>
>

/** What one handler made of an event: what it returned, or what it threw. */
export type HandlerOutcome = { ok: true, value: unknown } | { ok: false, error: Error }

export interface Emitter<Events extends EventMap> {
  /** Underlying handler map. Mutating it directly is supported but rarely needed. */
  all: EventHandlerMap<Events>

  /**
   * Register a handler for `type` (or `'*'` for every event, or a
   * glob like `'user:*'`). Optional `{ priority }` controls dispatch
   * order — higher runs first, default 0
   * (stacksjs/stacks#1878 E-2).
   */
  on: (<Key extends keyof Events>(_type: Key, _handler: Handler<Events[Key]>, _options?: { priority?: number }) => void) &
    ((_type: '*', _handler: WildcardHandler<Events>, _options?: { priority?: number }) => void) &
    (<TPattern extends `${string}*${string}`>(_type: TPattern, _handler: GlobHandler<Events, TPattern>, _options?: { priority?: number }) => void)

  /** Register a handler that auto-removes after the first invocation. */
  once: Emitter<Events>['on']

  /** Remove a single handler, or every handler for a type when handler is omitted. */
  off: (<Key extends keyof Events>(_type: Key, _handler?: Handler<Events[Key]>) => void) &
    ((_type: '*', _handler?: WildcardHandler<Events>) => void) &
    (<TPattern extends `${string}*${string}`>(_type: TPattern, _handler?: GlobHandler<Events, TPattern>) => void)

  /** Fire-and-forget. Async handler errors are logged but never propagated. */
  emit: <Key extends keyof Events>(_type: Key, ..._args: EventPayloadArgs<Events, Key>) => void

  /**
   * Awaitable dispatch — resolves once every matching handler (exact +
   * pattern + wildcard) has finished. Use when downstream work has to
   * complete before the caller continues (e.g. a booking cancel that
   * must persist + refund + notify before returning a 200).
   *
   * Errors are LOGGED but swallowed into the results array as
   * `undefined`. Use `emitAndCollect` when you need to inspect them.
   */
  emitAsync: <Key extends keyof Events>(_type: Key, ..._args: EventPayloadArgs<Events, Key>) => Promise<unknown[]>

  /**
   * Like `emitAsync` but returns per-handler `Result<T, Error>` so
   * callers can inspect partial failures. Use when downstream work
   * must be observable — e.g. fan-out where some sinks might fail
   * but the call shouldn't throw (stacksjs/stacks#1878 E-1).
   */
  emitAndCollect: <Key extends keyof Events>(_type: Key, ..._args: EventPayloadArgs<Events, Key>) => Promise<Array<{ ok: true, value: unknown } | { ok: false, error: Error }>>

  /**
   * `emitAndCollect`, answering in place when it can: the outcomes themselves
   * when every handler returned a value, and a promise of them from the first
   * handler that returned a promise. Handlers run in the same order either
   * way, one after the other. For a caller that is itself synchronous unless
   * something makes it wait, such as a model write asking its `creating`
   * listeners whether to go ahead.
   */
  emitAndCollectInPlace: <Key extends keyof Events>(_type: Key, ..._args: EventPayloadArgs<Events, Key>) => HandlerOutcome[] | Promise<HandlerOutcome[]>

  /** Drop every handler for a type (or every handler everywhere when omitted). */
  removeAllListeners: (_type?: keyof Events | '*') => void

  /** How many handlers are registered for a type — exact match only, no patterns. */
  listenerCount: (_type: keyof Events | '*') => number

  /**
   * Buffer matching events emitted during `callback` and dispatch them in order
   * once `callback` resolves. If `callback` throws, buffered events are discarded.
   */
  defer: <T>(_callback: () => T | Promise<T>, _eventsToDefer?: readonly (keyof Events | (string & {}) | symbol)[]) => Promise<T>

  /** Configure the per-event listener leak warning threshold (`0` disables warnings; default `100`). */
  setMaxListeners?: (_n: number) => void

  /** Return the current per-event listener leak warning threshold. */
  getMaxListeners?: () => number
}

interface DeferrableEmitter {
  emit: (type: never, event: never) => void
  emitAsync: (type: never, event: never) => Promise<unknown>
  emitAndCollect: (type: never, event: never) => Promise<unknown>
  emitAndCollectInPlace: (type: never, event: never) => unknown
}

interface DeferredDispatch {
  sequence: number
  emitter: DeferrableEmitter
  type: EventType
  event: unknown
  mode: 'emit' | 'emitAsync' | 'emitAndCollect' | 'emitAndCollectInPlace'
}

interface DeferFrame {
  order: { next: number }
  closed?: boolean
  filter: Set<EventType> | null
  targetEmitter: DeferrableEmitter | null
  queue: DeferredDispatch[]
}

const DEFER_STORAGE_SLOT = Symbol.for('stacks.events.deferStorage')

function getDeferStorage(): AsyncLocalStorage<DeferFrame[]> {
  const g = globalThis as unknown as Record<symbol, AsyncLocalStorage<DeferFrame[]> | undefined>
  return g[DEFER_STORAGE_SLOT] ??= new AsyncLocalStorage<DeferFrame[]>()
}

function frameMatches(frame: DeferFrame, target: DeferrableEmitter, type: EventType): boolean {
  if (frame.closed) return false
  if (frame.targetEmitter !== null && frame.targetEmitter !== target)
    return false
  if (frame.filter === null)
    return true
  return frame.filter.has(type)
}

function findMatchingDeferFrame(
  frames: DeferFrame[] | undefined,
  target: DeferrableEmitter,
  type: EventType,
): DeferFrame | undefined {
  if (!frames || frames.length === 0)
    return undefined
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i]!
    if (frameMatches(frame, target, type))
      return frame
  }
  return undefined
}

const SYNC_VETO_SUFFIX_RE = /(?:^|[:.])(?:creating|updating|deleting|saving|restoring|forceDeleting)$/

function isSynchronousVetoEvent(type: EventType): boolean {
  return typeof type === 'string' && SYNC_VETO_SUFFIX_RE.test(type)
}

function tryDeferDispatch(
  target: DeferrableEmitter,
  type: EventType,
  event: unknown,
  mode: DeferredDispatch['mode'],
): boolean {
  const frames = getDeferStorage().getStore()
  const frame = findMatchingDeferFrame(frames, target, type)
  if (!frame)
    return false
  // Do not silently swallow synchronous veto lifecycle hooks (e.g. `user:creating`)
  // under a wildcard `Event.defer(...)` — only defer them if explicitly named in `eventsToDefer`.
  if (mode === 'emitAndCollectInPlace' && frame.filter === null && isSynchronousVetoEvent(type))
    return false
  const order = frame.order ??= { next: 0 }
  frame.queue.push({ sequence: order.next++, emitter: target, type, event, mode })
  return true
}

async function runDeferredScope<T>(
  callback: () => T | Promise<T>,
  eventsToDefer: readonly EventType[] | undefined,
  targetEmitter: DeferrableEmitter | null,
): Promise<T> {
  const storage = getDeferStorage()
  const parentFrames = storage.getStore() ?? []
  const frame: DeferFrame = {
    order: parentFrames.at(-1)?.order ?? { next: 0 },
    filter: eventsToDefer && eventsToDefer.length > 0 ? new Set(eventsToDefer) : null,
    targetEmitter,
    queue: [],
  }

  const queue = frame.queue
  let result: T
  try {
    result = await storage.run([...parentFrames, frame], callback)
  }
  finally {
    // Detached work inherits the frame through AsyncLocalStorage. Stop
    // accepting events and release buffered payloads even on rollback.
    frame.closed = true
    frame.queue = []
  }

  // Flush buffered events in order under the parent defer context:
  // if an outer defer frame also covers an event, promote it there;
  // otherwise dispatch it now.
  await storage.run(parentFrames, async () => {
    // Selective or concurrent child scopes can promote an earlier event
    // after a later one has already been buffered directly in this frame.
    queue.sort((a, b) => a.sequence - b.sequence)
    for (const item of queue) {
      const parentMatch = findMatchingDeferFrame(parentFrames, item.emitter, item.type)
      if (parentMatch) {
        parentMatch.queue.push(item)
        continue
      }
      if (item.mode === 'emitAsync') {
        await item.emitter.emitAsync(item.type as never, item.event as never)
      }
      else if (item.mode === 'emitAndCollect') {
        await item.emitter.emitAndCollect(item.type as never, item.event as never)
      }
      else if (item.mode === 'emitAndCollectInPlace') {
        await item.emitter.emitAndCollectInPlace(item.type as never, item.event as never)
      }
      else {
        item.emitter.emit(item.type as never, item.event as never)
      }
    }
  })

  return result
}

/**
 * Buffer events dispatched while `callback` runs and flush them in order once
 * `callback` resolves. If `callback` throws or rejects, all buffered events are
 * discarded. Supports nested `deferEvents` scopes via `AsyncLocalStorage`.
 *
 * Pass `eventsToDefer` to defer only specific event names (all other events
 * dispatch immediately); omit it to defer every event.
 */
export async function deferEvents<T>(
  callback: () => T | Promise<T>,
  eventsToDefer?: readonly (EventName | (string & {}) | symbol)[],
): Promise<T> {
  return await runDeferredScope(callback, eventsToDefer, null)
}

const ONCE_CONSUMED = Symbol('once consumed')
const ASYNC_HANDLER_TAG = Symbol.for('stacks.events.handler.error')

/**
 * Explicit priorities (stacksjs/stacks#1878 E-2), per event bucket and then
 * per occurrence of a handler. They used to be written onto the handler function, so one
 * handler registered for two events had one priority for both: the last
 * `on()` set it everywhere, including on a registration that passed none.
 * Keyed on the bucket array, so the handler lists keep holding the
 * handlers themselves and `off()` keeps comparing identities.
 */
type Priorities = WeakMap<object, Map<unknown, number[]>>

/**
 * Sort a bucket's handlers by priority descending (higher runs first), 0
 * when none was given. Stable so handlers with the same priority preserve
 * insertion order — matters for the "audit log fires after the change but
 * before analytics" case where ordering within a priority bucket is
 * load-bearing. Returns a copy, so a handler that changes the bucket
 * mid-dispatch does not change this dispatch.
 */
function sortByPriority<T>(priorities: Priorities, bucket: T[]): T[] {
  const handlers = bucket.slice()
  const given = priorities.get(bucket)
  if (handlers.length < 2 || !given) return handlers
  // Decorate-sort-undecorate keeps the sort stable (Array.sort is
  // stable in modern engines but the decorate avoids relying on it).
  const occurrences = new Map<T, number>()
  return handlers
    .map((h, i) => {
      const values = given.get(h)
      if (!values) return { h, i, p: 0 }
      const index = occurrences.get(h) ?? 0
      occurrences.set(h, index + 1)
      return { h, i, p: values[index] ?? 0 }
    })
    .sort((a, b) => b.p - a.p || a.i - b.i)
    .map(x => x.h)
}

/**
 * Linear-time glob matcher for event pattern keys (`user:*`, `*.created`,
 * `*:created`, etc.). `*` matches any sequence of zero or more characters;
 * every other character — including `.` and regex metacharacters — is matched
 * literally. Uses a two-pointer scan so pathological patterns like
 * `*a*a*a*a*a*a*b` cannot cause catastrophic regex backtracking (ReDoS).
 */
export function matchGlobPattern(pattern: string, value: string): boolean {
  let p = 0
  let v = 0
  let starIdx = -1
  let matchIdx = 0
  const pLen = pattern.length
  const vLen = value.length

  while (v < vLen) {
    if (p < pLen && pattern[p] === '*') {
      while (p < pLen && pattern[p] === '*') p++
      if (p === pLen) return true
      starIdx = p - 1
      matchIdx = v
    }
    else if (p < pLen && pattern[p] === value[v]) {
      p++
      v++
    }
    else if (starIdx !== -1) {
      p = starIdx + 1
      matchIdx++
      v = matchIdx
    }
    else {
      return false
    }
  }

  while (p < pLen && pattern[p] === '*') p++
  return p === pLen
}

function logAsyncError(label: string, type: EventType, err: unknown) {
  // eslint-disable-next-line no-console
  console.error(`[Events] ${label} for '${String(type)}':`, err)
}

function failed(err: unknown): HandlerOutcome {
  try {
    return { ok: false, error: err instanceof Error ? err : new Error(String(err)) }
  }
  catch {
    // Rejection reasons can be null-prototype objects or throw on coercion.
    return { ok: false, error: new Error('Event handler failed', { cause: err }) }
  }
}

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return !!v && typeof (v as PromiseLike<unknown>).then === 'function'
}

/**
 * Create a fresh Stacks event emitter. Most consumers want the singleton
 * exported below — call this directly only when you need an isolated bus
 * (tests, child workers, plugin sandboxes).
 */
// eslint-disable-next-line pickier/no-unused-vars
type TaggedHandler = ((...args: unknown[]) => unknown) & { [ASYNC_HANDLER_TAG]?: TaggedHandler }
type InternalExactHandler = (event: unknown) => unknown
type InternalWildcardHandler = (type: EventType, event: unknown) => unknown

export function createEmitter<Events extends EventMap>(
  all?: EventHandlerMap<Events>,
): Emitter<Events> {
  const map: EventHandlerMap<Events> = all ?? new Map<
    keyof Events | '*',
    EventHandlerList<Events[keyof Events]> | WildCardEventHandlerList<Events>
  >()
  const rawMap = map as unknown as Map<EventType, TaggedHandler[]>
  const priorities: Priorities = new WeakMap()
  // Track glob pattern keys (`user:*`, `*.created`, etc.) separately so emit()
  // does not scan the entire handler map O(K) when no patterns exist.
  // Wrap map.set/delete/clear so direct mutations via `emitter.all` stay in sync.
  const patternKeys = new Set<string>()
  const isPatternKey = (key: unknown): key is string => typeof key === 'string' && key !== '*' && key.includes('*')
  for (const key of map.keys()) {
    if (isPatternKey(key))
      patternKeys.add(key)
  }
  const origSet = map.set.bind(map)
  const origDelete = map.delete.bind(map)
  const origClear = map.clear.bind(map)
  map.set = ((
    key: keyof Events | '*',
    value: EventHandlerList<Events[keyof Events]> | WildCardEventHandlerList<Events>,
  ) => {
    if (isPatternKey(key))
      patternKeys.add(key)
    return origSet(key, value)
  }) as typeof map.set
  map.delete = ((key: keyof Events | '*') => {
    if (typeof key === 'string')
      patternKeys.delete(key)
    return origDelete(key)
  }) as typeof map.delete
  map.clear = (() => {
    patternKeys.clear()
    return origClear()
  }) as typeof map.clear
  let maxListeners = 100
  const warnedBuckets = new Set<EventType>()

  // Match a glob-pattern key (`user:*`, `*.created`, `*:created`) against a
  // concrete event type in linear time (no RegExp compilation or backtracking).
  const matchPattern = (key: string, type: string): boolean => matchGlobPattern(key, type)

  function on(type: EventType, handler: TaggedHandler, options?: { priority?: number }) {
    // The sort happens at emit-time, not register-time, so the bucket keeps
    // the handlers in the order they were registered.
    let list = rawMap.get(type)
    if (list) list.push(handler)
    else rawMap.set(type, list = [handler])
    if (typeof type === 'string' && type !== '*' && type.includes('*'))
      patternKeys.add(type)
    if (maxListeners > 0 && list.length > maxListeners && !warnedBuckets.has(type)) {
      warnedBuckets.add(type)
      // eslint-disable-next-line no-console
      console.warn(`[Events] Possible listener leak detected: ${list.length} listeners registered for '${String(type)}' (limit ${maxListeners}). Use emitter.setMaxListeners(n) to raise or disable this warning.`)
    }
    let given = priorities.get(list)
    const priority = options?.priority
    if (!given && priority !== undefined && Number.isFinite(priority)) {
      priorities.set(list, given = new Map())
      // Backfill default registrations once, when priority sorting starts.
      for (let i = 0; i < list.length - 1; i++) {
        const entry = list[i]
        if (!given.has(entry)) given.set(entry, [])
        given.get(entry)!.push(0)
      }
    }
    if (given) {
      if (!given.has(handler)) given.set(handler, [])
      given.get(handler)!.push(priority !== undefined && Number.isFinite(priority) ? priority : 0)
    }
  }

  function once(type: EventType, handler: TaggedHandler, options?: { priority?: number }) {
    // Removing the registration cannot invalidate snapshots already taken
    // by a nested or concurrent dispatch. Only the first invocation counts.
    let consumed = false
    const wrapped: TaggedHandler = (...args: unknown[]) => {
      if (consumed) return ONCE_CONSUMED
      consumed = true
      off(type, wrapped)
      return handler(...args)
    }
    // Tag so off-by-original-handler still works when caller stashed the
    // original reference. Maintain a back-pointer for lookup.
    wrapped[ASYNC_HANDLER_TAG] = handler
    on(type, wrapped, options)
  }

  function off(type: EventType, handler?: TaggedHandler) {
    const list = rawMap.get(type)
    if (!list) return
    if (!handler) {
      rawMap.delete(type)
      if (typeof type === 'string') patternKeys.delete(type)
      warnedBuckets.delete(type)
      return
    }
    const given = priorities.get(list)
    for (let i = list.length - 1; i >= 0; i--) {
      const h = list[i]
      if (h === handler || h?.[ASYNC_HANDLER_TAG] === handler) {
        list.splice(i, 1)
        if (!list.includes(h)) given?.delete(h)
      }
    }
    if (list.length === 0) {
      rawMap.delete(type)
      if (typeof type === 'string') patternKeys.delete(type)
      warnedBuckets.delete(type)
    }
  }

  function removeAllListeners(type?: keyof Events | '*') {
    if (type === undefined) {
      map.clear()
      patternKeys.clear()
      warnedBuckets.clear()
    }
    else {
      map.delete(type)
      if (typeof type === 'string') patternKeys.delete(type)
      warnedBuckets.delete(type as EventType)
    }
  }

  function setMaxListeners(n: number): void {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0)
      throw new RangeError('[Events] maxListeners must be a finite non-negative number')
    maxListeners = Math.floor(n)
    warnedBuckets.clear()
  }

  function getMaxListeners(): number {
    return maxListeners
  }

  function listenerCount(type: keyof Events | '*'): number {
    return map.get(type)?.length ?? 0
  }

  function exactBucket(type: EventType): InternalExactHandler[] | undefined {
    // Glob and wildcard registrations always receive (name, payload), even
    // when the event name itself happens to be the subscription key.
    if (type === '*' || isPatternKey(type)) return undefined
    return rawMap.get(type) as InternalExactHandler[] | undefined
  }

  function emit(type: EventType, evt?: unknown) {
    if (tryDeferDispatch(self, type, evt, 'emit'))
      return

    // Snapshot the relevant handler arrays so a handler that mutates the
    // map (e.g. via `once` removal) doesn't trip iteration. Sort by
    // priority (stacksjs/stacks#1878 E-2) — higher runs first; same
    // priority preserves insertion order via stable sort.
    const exactRaw = exactBucket(type)
    const wildcardRaw = rawMap.get('*') as InternalWildcardHandler[] | undefined
    const exactHandlers = exactRaw ? sortByPriority(priorities, exactRaw) : undefined
    const wildcardHandlers = wildcardRaw ? sortByPriority(priorities, wildcardRaw) : undefined
    const patternBuckets: Array<{ keyStr: string, handlers: InternalWildcardHandler[] }> = []
    if (typeof type === 'string' && patternKeys.size > 0) {
      for (const key of patternKeys) {
        const patternHandlers = rawMap.get(key) as InternalWildcardHandler[] | undefined
        if (!patternHandlers || patternHandlers.length === 0) continue
        if (matchPattern(key, type)) {
          patternBuckets.push({
            keyStr: key,
            handlers: sortByPriority(priorities, patternHandlers),
          })
        }
      }
    }

    if (exactHandlers) {
      for (const handler of exactHandlers) {
        try {
          // No undefined-skip — events with no payload (e.g. signals like
          // `ping`, `ready`) are first-class. The previous `if (evt !==
          // undefined)` guard inherited from mitt silently dropped those.
          const result = handler(evt)
          if (isPromiseLike(result))
            Promise.resolve(result).catch(err => logAsyncError(`Async handler error`, type, err))
        }
        catch (err) {
          logAsyncError(`Handler error`, type, err)
        }
      }
    }

    // Pattern match: 'user:*', '*.created', etc. Pattern
    // handlers are also priority-sorted (#1878 E-2).
    for (const { keyStr, handlers: patternHandlers } of patternBuckets) {
      for (const handler of patternHandlers) {
        try {
          const result = handler(type, evt)
          if (isPromiseLike(result))
            Promise.resolve(result).catch(err => logAsyncError(`Async pattern handler '${keyStr}' error`, type, err))
        }
        catch (err) {
          logAsyncError(`Pattern handler '${keyStr}' error`, type, err)
        }
      }
    }

    if (wildcardHandlers) {
      for (const handler of wildcardHandlers) {
        try {
          const result = handler(type, evt)
          if (isPromiseLike(result))
            Promise.resolve(result).catch(err => logAsyncError(`Async wildcard handler error`, type, err))
        }
        catch (err) {
          logAsyncError(`Wildcard handler error`, type, err)
        }
      }
    }
  }

  async function emitAsync(type: EventType, evt?: unknown): Promise<unknown[]> {
    if (tryDeferDispatch(self, type, evt, 'emitAsync'))
      return []

    const results: unknown[] = []

    const exactRaw = exactBucket(type)
    const wildcardRaw = rawMap.get('*') as InternalWildcardHandler[] | undefined
    const exactSnapshot = exactRaw ? sortByPriority(priorities, exactRaw) : undefined
    const wildcardSnapshot = wildcardRaw ? sortByPriority(priorities, wildcardRaw) : undefined
    const patternSnapshots: InternalWildcardHandler[][] = []
    if (typeof type === 'string' && patternKeys.size > 0) {
      for (const key of patternKeys) {
        const patternHandlers = rawMap.get(key) as InternalWildcardHandler[] | undefined
        if (!patternHandlers || patternHandlers.length === 0) continue
        if (matchPattern(key, type))
          patternSnapshots.push(sortByPriority(priorities, patternHandlers))
      }
    }

    const runAll = async (handlers: InternalExactHandler[] | InternalWildcardHandler[] | undefined, isWildcard: boolean) => {
      if (!handlers) return
      for (const handler of handlers) {
        try {
          const result: unknown = isWildcard ? (handler as InternalWildcardHandler)(type, evt) : (handler as InternalExactHandler)(evt)
          if (result === ONCE_CONSUMED) continue
          results.push(isPromiseLike(result) ? await result : result)
        }
        catch (err) {
          logAsyncError(`Awaited handler error`, type, err)
          results.push(undefined)
        }
      }
    }

    await runAll(exactSnapshot, false)
    for (const handlers of patternSnapshots)
      await runAll(handlers, true)
    await runAll(wildcardSnapshot, true)

    return results
  }

  /**
   * Variant of `emitAsync` that returns per-handler `Result<T, Error>`
   * so callers can inspect partial failures
   * (stacksjs/stacks#1878 E-1). Pre-fix the only "I want to know what
   * happened" emit path was `emitAsync` which swallowed failures into
   * `undefined` — callers couldn't tell a returned `undefined` from
   * an error.
   *
   * @example
   * ```ts
   * const results = await emitAndCollect('booking:cancelled', payload)
   * const failed = results.filter(r => !r.ok)
   * if (failed.length > 0) alertSlack({ payload, failed })
   * ```
   */
  async function emitAndCollect(type: EventType, evt?: unknown): Promise<HandlerOutcome[]> {
    if (tryDeferDispatch(self, type, evt, 'emitAndCollect'))
      return []

    const results: HandlerOutcome[] = []

    const exactRaw = exactBucket(type)
    const wildcardRaw = rawMap.get('*') as InternalWildcardHandler[] | undefined
    const exactSnapshot = exactRaw ? sortByPriority(priorities, exactRaw) : undefined
    const wildcardSnapshot = wildcardRaw ? sortByPriority(priorities, wildcardRaw) : undefined
    const patternSnapshots: InternalWildcardHandler[][] = []
    if (typeof type === 'string' && patternKeys.size > 0) {
      for (const key of patternKeys) {
        const patternHandlers = rawMap.get(key) as InternalWildcardHandler[] | undefined
        if (!patternHandlers || patternHandlers.length === 0) continue
        if (matchPattern(key, type))
          patternSnapshots.push(sortByPriority(priorities, patternHandlers))
      }
    }

    const runAll = async (handlers: InternalExactHandler[] | InternalWildcardHandler[] | undefined, isWildcard: boolean) => {
      if (!handlers) return
      for (const handler of handlers) {
        try {
          const result: unknown = isWildcard ? (handler as InternalWildcardHandler)(type, evt) : (handler as InternalExactHandler)(evt)
          if (result === ONCE_CONSUMED) continue
          const value = isPromiseLike(result) ? await result : result
          results.push({ ok: true, value })
        }
        catch (err) {
          results.push(failed(err))
        }
      }
    }

    await runAll(exactSnapshot, false)
    for (const handlers of patternSnapshots)
      await runAll(handlers, true)
    await runAll(wildcardSnapshot, true)

    return results
  }

  function emitAndCollectInPlace(type: EventType, evt?: unknown): HandlerOutcome[] | Promise<HandlerOutcome[]> {
    if (tryDeferDispatch(self, type, evt, 'emitAndCollectInPlace'))
      return []

    // Every matching handler, in dispatch order: exact, then patterns, then '*'.
    const calls: Array<() => unknown> = []
    const queue = (handlers: InternalExactHandler[] | InternalWildcardHandler[] | undefined, isWildcard: boolean): void => {
      if (!handlers) return
      for (const handler of sortByPriority(priorities, handlers))
        calls.push(isWildcard ? () => (handler as InternalWildcardHandler)(type, evt) : () => (handler as InternalExactHandler)(evt))
    }
    queue(exactBucket(type), false)
    if (typeof type === 'string' && patternKeys.size > 0) {
      for (const key of patternKeys) {
        const patternHandlers = rawMap.get(key) as InternalWildcardHandler[] | undefined
        if (!patternHandlers || patternHandlers.length === 0) continue
        if (matchPattern(key, type)) queue(patternHandlers, true)
      }
    }
    queue(rawMap.get('*') as InternalWildcardHandler[] | undefined, true)

    const outcomes: HandlerOutcome[] = []

    // From the first handler that has to be waited for, the rest are waited
    // for too, each after the one before it, as `emitAndCollect` does.
    const later = async (from: number, pending: PromiseLike<unknown>): Promise<HandlerOutcome[]> => {
      try {
        outcomes.push({ ok: true, value: await pending })
      }
      catch (err) {
        outcomes.push(failed(err))
      }
      for (let index = from + 1; index < calls.length; index++) {
        try {
          const result = calls[index]!()
          if (result === ONCE_CONSUMED) continue
          outcomes.push({ ok: true, value: isPromiseLike(result) ? await result : result })
        }
        catch (err) {
          outcomes.push(failed(err))
        }
      }
      return outcomes
    }

    for (let index = 0; index < calls.length; index++) {
      try {
        const result = calls[index]!()
        if (result === ONCE_CONSUMED) continue
        if (isPromiseLike(result))
          return later(index, result)
        outcomes.push({ ok: true, value: result })
      }
      catch (err) {
        outcomes.push(failed(err))
      }
    }
    return outcomes
  }

  function defer<T>(
    callback: () => T | Promise<T>,
    eventsToDefer?: readonly (keyof Events | (string & {}) | symbol)[],
  ): Promise<T> {
    return runDeferredScope(callback, eventsToDefer as readonly EventType[] | undefined, self)
  }

  const self: Emitter<Events> = {
    all: map,
    on,
    once,
    off,
    emit,
    emitAsync,
    emitAndCollect,
    emitAndCollectInPlace,
    removeAllListeners,
    listenerCount,
    defer,
    setMaxListeners,
    getMaxListeners,
  } as Emitter<Events>

  return self
}

/**
 * Backward-compatible alias for the legacy `mitt()` export. Behaves
 * identically to {@link createEmitter}.
 */
export const mitt: typeof createEmitter = createEmitter

// Default export keeps `import mitt from '@stacksjs/events'` shape working.
export default createEmitter

/**
 * Build a scoped wrapper around an emitter (stacksjs/stacks#1878 E-5).
 * Every dispatch and listen call is prefixed with `${prefix}:` so
 * different tenants / plugins / subsystems can share the same
 * underlying bus without colliding on event names.
 *
 * Listeners registered through the scoped wrapper only receive events
 * dispatched through the SAME wrapper — they don't see unprefixed
 * events on the underlying bus. Apps that need to subscribe across
 * scopes use the underlying emitter directly with a glob pattern.
 *
 * @example
 * ```ts
 * import { events, scope } from '@stacksjs/events'
 *
 * const tenantA = scope(events, 'tenant:42')
 * tenantA.on('user:created', user => sendWelcome(user))
 * tenantA.emit('user:created', { id: 1 })
 * // ↑ fires the listener; on the underlying bus the event is
 * // emitted as 'tenant:42:user:created'.
 *
 * // Listener on the raw bus DOES see the prefixed form:
 * events.on('tenant:42:user:created', auditTrail)
 * // Listener on the raw bus DOES NOT see the bare 'user:created' —
 * // the prefix is mandatory.
 * ```
 */
export type ScopedEventMap<Events extends EventMap, Prefix extends string> = {
  [K in keyof Events & string as K extends `${Prefix}:${infer Rest}` ? Rest : never]: Events[K]
}

type ResolvedScopedEvents<Events extends EventMap, Prefix extends string> =
  [keyof ScopedEventMap<Events, Prefix>] extends [never]
    ? Record<string, unknown>
    : ScopedEventMap<Events, Prefix>

export interface ScopedEmitter<Events extends EventMap, Prefix extends string> {
  on: <Key extends keyof ResolvedScopedEvents<Events, Prefix> & string>(
    type: Key,
    handler: Handler<ResolvedScopedEvents<Events, Prefix>[Key]>,
    options?: { priority?: number },
  ) => void
  once: ScopedEmitter<Events, Prefix>['on']
  off: <Key extends keyof ResolvedScopedEvents<Events, Prefix> & string>(
    type: Key,
    handler?: Handler<ResolvedScopedEvents<Events, Prefix>[Key]>,
  ) => void
  emit: <Key extends keyof ResolvedScopedEvents<Events, Prefix> & string>(
    type: Key,
    ...args: EventPayloadArgs<ResolvedScopedEvents<Events, Prefix>, Key>
  ) => void
  emitAsync: <Key extends keyof ResolvedScopedEvents<Events, Prefix> & string>(
    type: Key,
    ...args: EventPayloadArgs<ResolvedScopedEvents<Events, Prefix>, Key>
  ) => Promise<unknown[]>
  emitAndCollect: <Key extends keyof ResolvedScopedEvents<Events, Prefix> & string>(
    type: Key,
    ...args: EventPayloadArgs<ResolvedScopedEvents<Events, Prefix>, Key>
  ) => Promise<Array<{ ok: true, value: unknown } | { ok: false, error: Error }>>
  listenerCount: (type: keyof ResolvedScopedEvents<Events, Prefix> & string) => number
}

export function scope<Events extends EventMap, Prefix extends string>(
  underlying: Emitter<Events>,
  prefix: Prefix,
): ScopedEmitter<Events, Prefix> {
  const scopedType = (type: string): string => `${prefix}:${type}`
  return {
    on(type, handler, options) {
      ;(underlying.on as unknown as (t: string, h: Handler<never>, o?: { priority?: number }) => void)(scopedType(type), handler, options)
    },
    once(type, handler, options) {
      ;(underlying.once as unknown as (t: string, h: Handler<never>, o?: { priority?: number }) => void)(scopedType(type), handler, options)
    },
    off(type, handler) {
      ;(underlying.off as unknown as (t: string, h?: Handler<never>) => void)(scopedType(type), handler)
    },
    emit(type: string, event?: unknown) {
      ;(underlying.emit as unknown as (t: string, e?: unknown) => void)(scopedType(type), event)
    },
    emitAsync(type: string, event?: unknown) {
      return (underlying.emitAsync as unknown as (t: string, e?: unknown) => Promise<unknown[]>)(scopedType(type), event)
    },
    emitAndCollect(type: string, event?: unknown) {
      return (underlying.emitAndCollect as unknown as (t: string, e?: unknown) => Promise<HandlerOutcome[]>)(scopedType(type), event)
    },
    listenerCount(type) {
      return (underlying.listenerCount as unknown as (t: string) => number)(scopedType(type))
    },
  }
}

/**
 * Concrete payload shape for the auth-related events. Keeping these
 * narrow (instead of `Record<string, any>`) means listeners don't need to
 * cast or guess what fields are present — the handler signature reflects
 * what RegisterAction / LoginAction actually dispatch.
 */
export interface UserRegisteredEvent {
  id?: number | string
  email: string
  name?: string
  /** Convenience alias of `email` for SendWelcomeEmail-style listeners. */
  to?: string
  /** The `auth.registration.terms` version the person agreed to, when terms are configured. */
  termsVersion?: string
  /** When they agreed to it (ISO 8601), when terms are configured. */
  termsAcceptedAt?: string
  /** The social provider the account was created through (`github`, `google`, …); absent for a password sign-up. */
  provider?: string
}

export interface UserLoggedInEvent {
  id: number | string
  email: string
}

export interface UserLoggedOutEvent {
  id: number | string
  /** Signed out of every device at once: every token, session and remember-me token revoked. */
  everywhere?: boolean
}

export interface UserPasswordEvent {
  id: number | string
  email: string
}

/**
 * A change to how an account signs in: two-factor turned on or off, recovery
 * codes regenerated, a passkey added or removed. Dispatched after the change
 * is stored, so a listener can tell the account holder by email, which is how
 * they learn of a change they did not make.
 */
export interface UserSecurityEvent {
  id: number | string
  email: string
}

/**
 * A sign-in provider was connected to the account, or disconnected from it.
 * `automatic` is a link made at sign-in because the provider's verified
 * address matched the account's: the account holder did not ask for it, so
 * an app tells them. `providerEmail` is the address the provider gave.
 */
export interface UserSocialAccountEvent {
  id: number | string
  email: string
  provider: string
  providerEmail: string | null
  automatic: boolean
}

/**
 * The account's email address changed, after the new address confirmed it.
 * `email` is the new address; the previous one has already been told.
 */
export interface UserEmailChangedEvent {
  id: number | string
  email: string
  previousEmail: string
}

/**
 * A sign-in, or a password or second-factor check, that failed
 * (stacksjs/stacks#3608). `locked` is an attempt refused because the account
 * is locked out after too many failures, whatever was typed. `disabled` is
 * the right password, or another proof of who it is, for an account that is
 * disabled (stacksjs/stacks#3605).
 */
export interface UserLoginFailedEvent {
  /** The account the attempt was for, or null when no account has that email. */
  id: number | string | null
  /** The email as typed, normalized. Null where the account is named by id: a second-factor code, a sign-in link. */
  email: string | null
  reason: 'invalid-credentials' | 'locked' | 'invalid-two-factor-code' | 'disabled'
}

/**
 * An account disabled, or enabled again (stacksjs/stacks#3605). Disabling
 * ends every session, token and API key it holds; while it is disabled no
 * sign-in lets it in.
 */
export interface UserAccountStatusEvent {
  /** The account. */
  id: number | string
}

/** A role given to a user, or taken away. */
export interface UserRoleEvent {
  /** The user. */
  id: number | string
  role: string
  guard: string
  /** The team or tenant the role is held in (`team:7`), when it is not held everywhere. */
  scope?: string
}

/** A permission given to a user directly, or taken away. */
export interface UserPermissionEvent {
  /** The user. */
  id: number | string
  permission: string
  guard: string
}

/** A permission given to a role, or taken away. Everyone who holds the role gains or loses it. */
export interface RolePermissionEvent {
  role: string
  permission: string
  guard: string
}

/** A personal access token created, or revoked. */
export interface UserTokenEvent {
  /** The user the token belongs to. */
  id: number | string
  tokenId: number | string
  name?: string
}

/** An API key created, or revoked. Its owner may be a user, a team or anything else that holds keys. */
export interface ApiKeyEvent {
  keyId: number | string
  name: string
  owner: { type: string, id: number | string }
}

/**
 * What an application declares about its own events.
 *
 * Model events are the bulk of them and their payloads are the model rows,
 * which only the application's own compilation can name. `@stacksjs/types`
 * cannot carry them: it is reached by the ORM's type-test project, where naming
 * a model drags all 97 model modules into a compilation that resolves
 * `@stacksjs/orm` to a built dist and cannot compile them at all.
 *
 * So the precise map is generated into the application's declarations
 * (`storage/framework/types/model-events.d.ts`, written by
 * `buddy generate:types`) and augments this:
 *
 * ```ts
 * declare module '@stacksjs/events' {
 *   interface AppEvents {
 *     'user:created': ModelRow<typeof User>
 *   }
 * }
 * ```
 *
 * Declare your own events the same way. An application that declares nothing
 * keeps exactly the behaviour it had before.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AppEvents {}

/**
 * Application-wide event types. Listeners and dispatchers below are
 * pre-typed to this map; user-defined event names land here via
 * `ModelEvents` (model-emitted events) + the explicit auth events listed.
 */
export interface AuthEvents {
  'user:registered': UserRegisteredEvent
  'user:logged-in': UserLoggedInEvent
  'user:logged-out': UserLoggedOutEvent
  'user:password-reset': UserPasswordEvent
  'user:password-changed': UserPasswordEvent
  'user:email-changed': UserEmailChangedEvent
  'user:two-factor-enabled': UserSecurityEvent
  'user:two-factor-disabled': UserSecurityEvent
  'user:recovery-codes-regenerated': UserSecurityEvent
  'user:passkey-added': UserSecurityEvent
  'user:passkey-removed': UserSecurityEvent
  'user:social-linked': UserSocialAccountEvent
  'user:social-unlinked': UserSocialAccountEvent
  'user:login-failed': UserLoginFailedEvent
  'user:role-assigned': UserRoleEvent
  'user:role-removed': UserRoleEvent
  'user:permission-granted': UserPermissionEvent
  'user:permission-revoked': UserPermissionEvent
  'role:permission-granted': RolePermissionEvent
  'role:permission-revoked': RolePermissionEvent
  'user:token-created': UserTokenEvent
  'user:token-revoked': UserTokenEvent
  'api-key:created': ApiKeyEvent
  'api-key:revoked': ApiKeyEvent
  'user:disabled': UserAccountStatusEvent
  'user:enabled': UserAccountStatusEvent
}

export interface MailSuppressedEvent {
  address: string
  type: 'bounce' | 'complaint' | 'unsubscribe' | 'manual'
  provider: string
}

/** A team invitation accepted by its recipient (stacksjs/stacks#3730). */
export interface TeamInvitationAcceptedEvent {
  teamId: number
  invitationId: number
  userId: number
  email: string
  role: string
  /** Who sent the invitation, when it was recorded. */
  invitedBy: number | null
}

/** A manager changed a member's role or status. A side that did not change is `null` (stacksjs/stacks#3730). */
export interface TeamMemberUpdatedEvent {
  teamId: number
  memberId: number
  userId: number
  role: { from: string, to: string } | null
  status: { from: string, to: string } | null
  /** The manager who made the change, when the request was signed in. */
  by: number | null
}

/** A team member's role changed by a team manager or admin (stacksjs/stacks#3730). */
export interface TeamMemberRoleChangedEvent {
  teamId: number
  userId: number
  from: string
  to: string
  changedBy: number | null
}

/** A team member was removed (`left: false`) or left voluntarily (`left: true`) (stacksjs/stacks#3730). */
export interface TeamMemberRemovedEvent {
  teamId: number
  userId: number
  role: string
  removedBy: number | null
  /** Alias for `removedBy`: the manager who removed them, or the member who left. */
  by: number | null
  left: boolean
}

/** Team ownership was transferred from one member to another (stacksjs/stacks#3730). */
export interface TeamOwnershipTransferredEvent {
  teamId: number
  from: number
  to: number
  /** The role the previous owner has now. */
  previousOwnerRole: string
}

export interface TeamEvents {
  'team:invitation-accepted': TeamInvitationAcceptedEvent
  'team:member-updated': TeamMemberUpdatedEvent
  'team:member-role-changed': TeamMemberRoleChangedEvent
  'team:member-removed': TeamMemberRemovedEvent
  'team:ownership-transferred': TeamOwnershipTransferredEvent
}

/**
 * Application-wide event types, in precedence order.
 *
 * `ModelEvents` from `@stacksjs/types` is deliberately NOT in here. It was
 * hand-maintained, and it named its events in kebab-case - `'cart-item:created'`
 * - while `define-model.ts` dispatches `definition.name.toLowerCase()`, which
 * for a model named `CartItem` is `'cartitem:created'`. Every compound-named
 * model therefore had a documented, type-checked event that is never emitted:
 * `listen('cart-item:created', …)` compiled and could not fire. `AppEvents` is
 * derived from the models themselves and gets the name right, so keeping the
 * old map in the union would only re-admit the 130-odd names that do not exist.
 *
 * There is no trailing index signature, deliberately. One used to be here, and
 * it made every event name legal: `dispatch('user:creatd', …)` type-checked and
 * reached nobody, which is the failure an event bus is most prone to and least
 * able to report - a dispatch to a name nothing listens for looks exactly like
 * a dispatch that had nothing to do. Declare an application's own events on
 * `AppEvents` and the typo becomes a compile error.
 */
export type StacksEvents = AppEvents & AuthEvents & TeamEvents & { 'mail:suppressed': MailSuppressedEvent }

/**
 * Every event name this application can dispatch or listen for.
 *
 * `& string` because `keyof` on an object type also yields `number | symbol`
 * for an index signature, and an event name in `app/Events.ts` is a string key.
 */
export type EventName = keyof StacksEvents & string

/**
 * Augmentation target: every listener name `app/Events.ts` may reference.
 *
 * The keys are listener names as they are written in the map - `'NotifyUser'`,
 * `'Auth/LoginAction'` - which is a name relative to `app/Listeners/` or
 * `app/Actions/` (or the framework defaults behind them), without the
 * extension. Filled by `storage/framework/types/registries.d.ts`, which reads
 * the same name maps `resolveListener` resolves through - so the type and the
 * resolution cannot disagree about what exists, because there is one list.
 *
 * An interface rather than a union alias because a union cannot be reopened,
 * and this one has to be: the framework declares it empty and the application's
 * generated declarations fill it in.
 *
 * @example
 * ```ts
 * declare module '@stacksjs/events' {
 *   interface EventListeners {
 *     'SendWelcomeEmail': true
 *   }
 * }
 * ```
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface EventListeners {}

/**
 * A listener name, as narrow as the application has made it.
 *
 * Falls back to `string` while `EventListeners` is empty. That is not a
 * loophole left open: `generate:types` has not run yet in a project that has
 * just been created, and rejecting every listener name until it does would make
 * a fresh app fail to compile over a file it has never been told to generate.
 * Once the registry exists, a misspelled listener is a compile error.
 */
export type ListenerName = keyof EventListeners extends never
  ? string
  : keyof EventListeners & string

/**
 * The `app/Events.ts` map: an event name to the listeners that handle it.
 *
 * Both halves are checked. The key must be an event that exists - a name only
 * `AppEvents` or `AuthEvents` declares - and the value must name listeners that
 * are on disk. Neither used to be: the type was `{ [key: string]: string[] }`,
 * which accepts `{ 'user:registerd': ['SendWelcomEmail'] }` in full, and both
 * halves of that fail at runtime by doing nothing at all.
 */
export type Events = {
  readonly [K in EventName]?: readonly ListenerName[]
}

/**
 * Define the application's event-to-listener map, with the literal names kept.
 *
 * Identical in effect to `satisfies Events`, and preferred for the same reason
 * every other `define*` helper in the framework is: the constraint is applied
 * where the object is written, so the error points at the misspelled event name
 * rather than at whatever consumed the map later.
 *
 * `const` on the type parameter is what makes it *narrower* than `satisfies`:
 * the returned type keeps `readonly ['SendWelcomeEmail']` rather than widening
 * to `ListenerName[]`, so `keyof typeof events` and `events['user:registered']`
 * are exactly what the file declares.
 *
 * @example
 * ```ts
 * // app/Events.ts
 * import { defineEvents } from '@stacksjs/events'
 *
 * export default defineEvents({
 *   'user:registered': ['SendWelcomeEmail'],
 *   'user:created': ['NotifyUser'],
 * })
 * ```
 *
 * The `Record<Exclude<keyof T, EventName>, never>` half of the constraint is
 * what rejects an event name that does not exist, and it is not redundant with
 * `Events`. Excess-property checking is a freshness rule on the object literal,
 * and it stops applying as soon as inference has something to work with: a map
 * of one bad key is caught by it, and the same bad key sitting next to one good
 * one is not, because `T` infers happily and a type with extra properties is
 * assignable to a mapped type whose keys are all optional. Requiring every key
 * outside `EventName` to hold something no listener list can be makes the check
 * structural, so it holds however many entries the map has - and the shape it
 * demands is an object with one impossible property, so the compiler's message
 * is the sentence naming the fix rather than `not assignable to never`.
 */
export function defineEvents<
  const T extends Events & Record<
    Exclude<keyof T, EventName>,
    { 'this event name is not declared on AppEvents or AuthEvents': never }
  >,
>(events: T): T {
  return events
}

/**
 * The application's emitter, one per *process* rather than one per copy of this
 * package.
 *
 * A module-level `createEmitter()` makes the emitter a singleton of the module,
 * and a module is only a singleton if there is exactly one copy of it. There
 * routinely is not: an app depending on `@stacksjs/events` alongside `stacks`
 * and `@stacksjs/buddy`, each with their own range, installs two or three, and
 * bun hoists one while the others sit nested. Every copy is a separate emitter.
 *
 * Nothing errors when that happens, which is what makes it dangerous rather
 * than merely wasteful: the boot that registers listeners imports one copy, the
 * code that dispatches imports another, and the dispatch returns normally
 * having reached nobody. There is no error, no warning, and no way to tell the
 * outcome apart from "nothing was listening".
 *
 * It is easy to be sure this has happened when it has not - the same symptom
 * appears when a *probe* is loaded from outside the application's resolution
 * root, and that is a mistake in the probe. What is not in question is that the
 * hazard is real whenever more than one copy is installed, and that no consumer
 * can be expected to notice it.
 *
 * Keyed on a `Symbol.for`, so the shared slot is the same one whichever copy
 * gets there first and no copy can shadow another with its own property.
 */
const EMITTER_SLOT = Symbol.for('stacks.events.emitter')

interface EmitterHost {
  [EMITTER_SLOT]?: Emitter<StacksEvents>
}

const host = globalThis as unknown as EmitterHost

const events: Emitter<StacksEvents> = host[EMITTER_SLOT] ?? (host[EMITTER_SLOT] = createEmitter<StacksEvents>())

type Dispatch = Emitter<StacksEvents>['emit']
type Listen = Emitter<StacksEvents>['on']
type Off = Emitter<StacksEvents>['off']
type DispatchAsync = Emitter<StacksEvents>['emitAsync']
type DispatchAndCollect = Emitter<StacksEvents>['emitAndCollect']
type DispatchAndCollectInPlace = Emitter<StacksEvents>['emitAndCollectInPlace']

const emitter: Emitter<StacksEvents> = events
const useEvents: Emitter<StacksEvents> = events

/*
 * A hook the listener boot (./discover) fills in, called with the event name
 * on each dispatch until it removes itself.
 *
 * It exists for one question: did this process dispatch an event before, or
 * without, registering the application's listeners? A scheduler that opened
 * incidents for two weeks without a single notification going out answered
 * "yes" with no log line at all, because a dispatch to an emitter nobody is
 * listening on returns exactly like one that was handled. The hook lets the
 * boot say so once. Kept on `globalThis` for the same reason the emitter is,
 * and deleted after its first decision, so a steady-state dispatch pays one
 * property read.
 */
const DISPATCH_OBSERVER = Symbol.for('stacks.events.dispatchObserver')

interface ObserverHost {
  [DISPATCH_OBSERVER]?: (_event: string) => void
}

function observe(type: unknown): void {
  const observer = (globalThis as unknown as ObserverHost)[DISPATCH_OBSERVER]
  if (observer)
    observer(String(type))
}

const dispatch: Dispatch = ((type: keyof StacksEvents, event?: unknown) => {
  observe(type)
  return (emitter.emit as (t: keyof StacksEvents, e?: unknown) => void)(type, event)
}) as Dispatch
const dispatchAsync: DispatchAsync = ((type: keyof StacksEvents, event?: unknown) => {
  observe(type)
  return (emitter.emitAsync as (t: keyof StacksEvents, e?: unknown) => Promise<unknown[]>)(type, event)
}) as DispatchAsync
const dispatchAndCollect: DispatchAndCollect = ((type: keyof StacksEvents, event?: unknown) => {
  observe(type)
  return (emitter.emitAndCollect as (t: keyof StacksEvents, e?: unknown) => Promise<Array<{ ok: true, value: unknown } | { ok: false, error: Error }>>)(type, event)
}) as DispatchAndCollect
/** `dispatchAndCollect`, answering in place when every listener did (see `emitAndCollectInPlace`). */
const dispatchAndCollectInPlace: DispatchAndCollectInPlace = ((type: keyof StacksEvents, event?: unknown) => {
  observe(type)
  return (emitter.emitAndCollectInPlace as (t: keyof StacksEvents, e?: unknown) => HandlerOutcome[] | Promise<HandlerOutcome[]>)(type, event)
}) as DispatchAndCollectInPlace
const useEvent: Dispatch = dispatch
const all: EventHandlerMap<StacksEvents> = emitter.all
const listen: Listen = emitter.on
const useListen: Listen = emitter.on
const once: Listen = emitter.once
const off: Off = emitter.off

/**
 * Laravel-style `Event` facade exposing `Event.defer(...)` alongside `dispatch`,
 * `listen`, `once`, and `off`.
 */
export interface EventFacade {
  defer: typeof deferEvents
  dispatch: Dispatch
  dispatchAsync: DispatchAsync
  dispatchAndCollect: DispatchAndCollect
  dispatchAndCollectInPlace: DispatchAndCollectInPlace
  listen: Listen
  on: Listen
  once: Listen
  off: Off
}

export const Event: EventFacade = {
  defer: deferEvents,
  dispatch,
  dispatchAsync,
  dispatchAndCollect,
  dispatchAndCollectInPlace,
  listen,
  on: listen,
  once,
  off,
}

export {
  all,
  dispatch,
  dispatchAndCollect,
  dispatchAndCollectInPlace,
  dispatchAsync,
  emitter,
  events,
  listen,
  off,
  once,
  useEvent,
  useEvents,
  useListen,
}

// Boot-time listener auto-discovery (stacksjs/stacks#1878 E-3,
// closing F-3 from #1874). Scans `app/Listeners/**/*.ts` for
// default-exported `{ listensTo, handle }` modules and registers them.
export { appListenersBooted, bootAppListeners, defineListener, discoverListeners, registerAppListeners, registerListener, resetListenerRegistry, resetNameRegistries } from './discover'
export type { EventSubscription, ListenerModule, QueuedListenerOptions, ShouldQueue, SubscriptionPayload } from './discover'

// Singleton-friendly scope alias (#1878 E-5). Use to create a
// per-tenant / per-plugin wrapper that auto-prefixes event names.
export function scopedEvents<Prefix extends string>(prefix: Prefix): ScopedEmitter<StacksEvents, Prefix> {
  return scope(events, prefix)
}
