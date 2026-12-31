import { afterEach } from 'bun:test'
import type { StacksEvents } from '@stacksjs/events'
import { events } from '@stacksjs/events'

/**
 * Event fakes for feature tests (stacksjs/stacks#2581).
 *
 * `docs/testing/feature-tests.md` has documented `eventFake()` and
 * `getDispatchedEvents()` for a long time against a package that exported
 * neither. They are worth having rather than deleting: asserting that
 * registering a user FIRES `UserRegistered` is a different test from asserting
 * what the listener then did, and without a fake the two are stuck together.
 *
 * `@stacksjs/queue` already has the same pair for jobs (`fake()`,
 * `getFakeQueue()`, `restore()`), so this follows it.
 */

/** Known Stacks event names with autocomplete, plus custom test event strings. */
// eslint-disable-next-line ts/no-empty-object-type
export type FakeableEventName = (keyof StacksEvents & string) | (string & {})

export type EventPayloadFor<K extends string> = K extends keyof StacksEvents ? StacksEvents[K] : unknown

/** One event as it was dispatched. */
export interface DispatchedEvent<TPayload = unknown, TType extends string = string> {
  type: TType
  payload: TPayload
}

export type EventPredicate<TPayload = unknown, TType extends string = string> = (
  payload: TPayload,
  event: DispatchedEvent<TPayload, TType>,
) => boolean

type FilterMode =
  | { kind: 'all' }
  | { kind: 'only', types: Set<string> }
  | { kind: 'except', types: Set<string> }

interface SavedFakeState {
  displaced: Array<[unknown, unknown]> | null
  recorded: DispatchedEvent[]
  filter: FilterMode
  liveMapSnapshot: Array<[unknown, unknown]>
}

/**
 * The handlers a fake displaced, kept so `restoreEvents()` can put them back.
 *
 * `null` means no fake is active. It is not `[]`: an application with no
 * listeners registered would be indistinguishable from one that was never
 * faked, and restoring then would be a silent no-op that leaves the recorder
 * installed.
 */
// The map's key and value types are generated from every model in the app, so
// they are carried as `unknown` and cast back on restore. Nothing reads the
// handlers in between - they are moved, not called.
let displaced: Array<[unknown, unknown]> | null = null
let recorded: DispatchedEvent[] = []
let cleanupHookRegistered = false

function ensureCleanupHook(): void {
  if (cleanupHookRegistered)
    return

  cleanupHookRegistered = true

  try {
    afterEach(() => {
      restoreEvents()
    })
  }
  catch {
    // Allow importing @stacksjs/testing outside `bun test` without crashing.
    cleanupHookRegistered = false
  }
}

let activeFilter: FilterMode = { kind: 'all' }

function shouldFakeEvent(type: string): boolean {
  if (activeFilter.kind === 'all')
    return true
  if (activeFilter.kind === 'only')
    return activeFilter.types.has(type)

  return !activeFilter.types.has(type)
}

/** The recorder, kept as one value so it can be removed by identity. */
const record = (type: string | symbol, payload: unknown): void => {
  const name = String(type)
  if (shouldFakeEvent(name))
    recorded.push({ type: name, payload })
}

function normalizeEventList(list: string | readonly string[]): Set<string> {
  return new Set(Array.isArray(list) ? list : [list])
}

function cloneHandlerMap(): Array<[unknown, unknown]> {
  const snapshot: Array<[unknown, unknown]> = []

  for (const [key, handlers] of events.all.entries()) {
    snapshot.push([key, Array.isArray(handlers) ? [...handlers] : handlers])
  }

  return snapshot
}

function installFake(filter: FilterMode, resetIfActive: boolean): void {
  ensureCleanupHook()
  if (displaced && !resetIfActive)
    return

  if (displaced && resetIfActive) {
    restoreEvents()
  }

  // `events.all` is the live map `emit` reads from, so removing an entry from
  // it genuinely stops that handler firing.
  displaced = cloneHandlerMap()
  activeFilter = filter
  recorded = []
  events.all.clear()

  // Re-attach handlers for events that should NOT be suppressed.
  if (filter.kind !== 'all') {
    for (const [key, handlers] of displaced) {
      if (key === '*')
        continue

      const eventName = String(key)

      if (!shouldFakeEvent(eventName)) {
        events.all.set(key as never, (Array.isArray(handlers) ? [...handlers] : handlers) as never)
      }
    }
  }

  events.on('*', record)
}

/**
 * Record every dispatched event (or only the specified `eventsToFake`) and stop
 * the real listeners for faked events from running.
 *
 * Suppression is the point, not a side effect. A feature test asserting that
 * an event fired should not also send the welcome email, write the audit row,
 * and reindex the model - those are the listeners' own tests. The handlers are
 * taken off the shared emitter and put back by `restoreEvents()`, which is
 * wired to `afterEach` automatically so a test that forgets cannot leak a
 * silenced event bus into the next one.
 */
export function eventFake(eventsToFake?: FakeableEventName | readonly FakeableEventName[]): void {
  ensureCleanupHook()

  if (eventsToFake === undefined) {
    installFake({ kind: 'all' }, true)
    return
  }

  installFake({ kind: 'only', types: normalizeEventList(eventsToFake) }, true)
}

/**
 * Fake all events EXCEPT the specified event type(s). Listeners for
 * `eventsToRun` remain attached and execute normally while all other events are
 * suppressed and recorded.
 */
export function eventFakeExcept(eventsToRun: FakeableEventName | readonly FakeableEventName[]): void {
  installFake({ kind: 'except', types: normalizeEventList(eventsToRun) }, true)
}

/**
 * Fake events only for the duration of `fn` (sync or async), automatically
 * restoring the previous event listener state when `fn` completes or throws.
 */
export function eventFakeFor<T>(fn: () => T, eventsToFake?: FakeableEventName | readonly FakeableEventName[]): T {
  const previous: SavedFakeState = {
    displaced: displaced ? displaced.map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]) : null,
    recorded: [...recorded],
    filter: activeFilter,
    liveMapSnapshot: cloneHandlerMap(),
  }

  // Restore to real listeners before installing the scoped fake so `displaced`
  // reflects the true underlying handlers.
  if (displaced) {
    restoreEvents()
  }

  const filter: FilterMode = eventsToFake === undefined
    ? { kind: 'all' }
    : { kind: 'only', types: normalizeEventList(eventsToFake) }

  installFake(filter, true)

  const restorePrevious = (): void => {
    events.off('*', record)
    events.all.clear()

    for (const [key, handlers] of previous.liveMapSnapshot) {
      events.all.set(key as never, (Array.isArray(handlers) ? [...handlers] : handlers) as never)
    }

    displaced = previous.displaced
    recorded = previous.recorded
    activeFilter = previous.filter
  }

  try {
    const result = fn()
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).finally(restorePrevious) as unknown as T
    }

    restorePrevious()
    return result
  }
  catch (error) {
    restorePrevious()
    throw error
  }
}

/** Whether a fake is currently installed. */
export function eventsAreFaked(): boolean {
  return displaced !== null
}

/**
 * Events dispatched since `eventFake()`, optionally filtered by type.
 *
 * Returns a copy, so a test holding the result across further dispatches sees
 * what it asked for rather than a list that keeps growing under it.
 */
export function getDispatchedEvents(): DispatchedEvent[]
export function getDispatchedEvents<K extends FakeableEventName>(type: K): DispatchedEvent<EventPayloadFor<K>, K>[]

export function getDispatchedEvents(type?: FakeableEventName): DispatchedEvent[] {
  if (!displaced) {
    throw new Error(
      'getDispatchedEvents() was called without eventFake(). '
      + 'Nothing is recording, so an empty result would look like "the event did not fire".',
    )
  }

  return type === undefined ? [...recorded] : recorded.filter(event => event.type === type)
}

/** Whether an event of this type was dispatched at least once. */
export function hasDispatchedEvent(type: FakeableEventName): boolean {
  return getDispatchedEvents(type).length > 0
}

/**
 * Assert that `event` was dispatched. Optionally assert an exact dispatch count
 * or pass a predicate `(payload, event) => boolean` that at least one dispatch
 * must satisfy.
 */
export function assertEventDispatched<K extends FakeableEventName>(
  event: K,
  predicateOrTimes?: number | EventPredicate<EventPayloadFor<K>, K>,
): void {
  const matches = getDispatchedEvents(event)

  if (typeof predicateOrTimes === 'number') {
    if (!Number.isInteger(predicateOrTimes) || predicateOrTimes < 0)
      throw new TypeError(`assertEventDispatched expects a non-negative integer count, got ${predicateOrTimes}`)

    if (matches.length !== predicateOrTimes) {
      throw new Error(
        `Expected event "${event}" to be dispatched ${predicateOrTimes} time(s), but it was dispatched ${matches.length} time(s).`,
      )
    }

    return
  }

  if (typeof predicateOrTimes === 'function') {
    if (!matches.some(entry => predicateOrTimes(entry.payload, entry))) {
      throw new Error(
        `Expected event "${event}" to be dispatched matching predicate, but none of ${matches.length} dispatch(es) matched.`,
      )
    }

    return
  }

  if (matches.length === 0) {
    throw new Error(`Expected event "${event}" to be dispatched, but it was not.`)
  }
}

/**
 * Assert that `event` was NOT dispatched (or no dispatch satisfied `predicate`).
 */
export function assertEventNotDispatched<K extends FakeableEventName>(
  event: K,
  predicate?: EventPredicate<EventPayloadFor<K>, K>,
): void {
  const matches = getDispatchedEvents(event)
  const offending = predicate ? matches.filter(entry => predicate(entry.payload, entry)) : matches

  if (offending.length > 0) {
    throw new Error(
      predicate
        ? `Expected event "${event}" matching predicate not to be dispatched, but ${offending.length} dispatch(es) matched.`
        : `Expected event "${event}" not to be dispatched, but it was dispatched ${offending.length} time(s).`,
    )
  }
}

/**
 * Assert that no faked events were dispatched at all.
 */
export function assertNothingDispatched(): void {
  const all = getDispatchedEvents()

  if (all.length > 0) {
    const types = [...new Set(all.map(e => e.type))].join(', ')
    throw new Error(`Expected no events to be dispatched, but ${all.length} event(s) were dispatched: ${types}.`)
  }
}

/**
 * Assert that a listener is registered for `event`. Works both before and after
 * `eventFake()` (inspecting the displaced real listeners while faked).
 */
export function assertEventListening(
  event: FakeableEventName,
  listener?: ((...args: never[]) => unknown) | string,
): void {
  let handlers: Array<(...args: never[]) => unknown> = []

  if (displaced) {
    const entry = displaced.find(([key]) => String(key) === event)
    if (entry && Array.isArray(entry[1]))
      handlers = entry[1] as Array<(...args: never[]) => unknown>
  }
  else {
    const live = events.all.get(event as never)
    if (Array.isArray(live))
      handlers = live as Array<(...args: never[]) => unknown>
  }

  if (listener === undefined) {
    if (handlers.length === 0)
      throw new Error(`Expected at least one listener to be registered for event "${event}", but none were found.`)

    return
  }

  if (typeof listener === 'function') {
    if (!handlers.includes(listener)) {
      throw new Error(
        `Expected listener "${listener.name || '(anonymous)'}" to be registered for event "${event}", but it was not.`,
      )
    }

    return
  }

  if (!handlers.some(h => h.name === listener)) {
    throw new Error(
      `Expected listener named "${listener}" to be registered for event "${event}", but none matched.`,
    )
  }
}

/** Put the real listeners back and forget what was recorded. */
export function restoreEvents(): void {
  if (!displaced)
    return

  events.off('*', record)
  events.all.clear()
  for (const [type, handlers] of displaced)
    events.all.set(type as never, (Array.isArray(handlers) ? [...handlers] : handlers) as never)

  displaced = null
  recorded = []
  activeFilter = { kind: 'all' }
}

