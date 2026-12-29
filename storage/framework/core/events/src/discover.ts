/**
 * Boot-time listener auto-discovery (stacksjs/stacks#1878 E-3,
 * carrying forward F-3 from #1874).
 *
 * Background: events package exports a singleton emitter (`listen`,
 * `dispatch`, etc.), but there's no convention-over-configuration
 * path that scans `app/Listeners/**\/*.ts` and wires up every
 * listener at boot. Apps that follow the standard Stacks layout
 * have to manually `import` every listener file from somewhere or
 * their listeners silently never fire.
 *
 * This module adds `discoverListeners(dir)` that walks a directory
 * (default `app/Listeners`), imports each `.ts` / `.js` file, and
 * registers the default export as a listener if it matches a
 * documented shape:
 *
 * ```ts
 * // app/Listeners/SendWelcomeEmail.ts
 * import { defineListener } from '@stacksjs/events'
 *
 * export default defineListener({
 *   listensTo: 'user:registered',
 *   handle: async (user) => {
 *     await mail.send({ to: user.email, ... })
 *   },
 * })
 * ```
 *
 * A plain object literal still works - the scan checks the shape at runtime -
 * but `defineListener` is what checks the event name and types the payload
 * from it.
 *
 * Errors during import (syntax errors, missing default export,
 * malformed listener shape) are logged but don't halt discovery —
 * one broken listener shouldn't prevent others from registering.
 *
 * `registerAppListeners()` is the boot entry point and does both
 * halves: the `app/Events.ts` map (event name → listener names,
 * the documented way to say that three listeners share an event)
 * and this directory scan (a listener declaring its own
 * `listensTo`). Both existed on paper and neither was called by
 * anything, so an application following either convention had a
 * bus with no listeners on it — `dispatch` succeeded, silently,
 * forever. That is the worst shape a defect can take: every piece
 * looks implemented and the only symptom is nothing happening.
 */

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import process from 'node:process'
import type { EventName, StacksEvents } from './index'
import { listen, off } from './index'
import { resolveModulePath } from '@stacksjs/path/module-resolution'

/**
 * What a listener may subscribe to: an event that exists, or a glob the
 * emitter matches against every event name (`'user:*'`, `'*'`).
 *
 * The glob branch is why this is not simply `EventName`. `registerFromMap` and
 * the scan both hand their names to `emitter.on`, which matches patterns as
 * well as exact names, so a union without them would reject a subscription
 * that works.
 */
export type EventSubscription = EventName | '*' | `${string}*${string}`

/**
 * The concrete event name(s) a subscription can match: exact for a literal
 * `EventName`, narrowed to matching keys for a glob like `'user:*'` or
 * `'team:member-*'`, and `EventName` for `'*'` or unmatched globs.
 */
export type MatchingEventName<T extends EventSubscription> =
  T extends EventName
    ? T
    : T extends `${infer Pre}*${infer Post}`
      ? ([Extract<EventName, `${Pre}${string}${Post}`>] extends [never]
          ? EventName
          : Extract<EventName, `${Pre}${string}${Post}`>)
      : EventName

/**
 * The payload a subscription carries.
 *
 * Exact for an exact event name, and narrowed to the union of matching event
 * payloads for globs like `'user:*'` or `'team:member-*'`.
 */
export type SubscriptionPayload<T extends EventSubscription> =
  StacksEvents[MatchingEventName<T>]

/**
 * Shape of a listener module's default export.
 *
 * `listensTo` was `string | string[]`, with a comment explaining that the loose
 * type bought "cross-pkg flexibility". What it actually bought was a listener
 * file that compiles while subscribing to an event that does not exist: the
 * scan registers it, the emitter never matches it, and the file looks like it
 * is doing its job forever. The names are checked now, and the payload follows
 * from the name rather than being `unknown` for the handler to assert its way
 * out of.
 */
/**
 * Queue configuration options for asynchronous event listeners (`ShouldQueue`).
 */
export interface QueuedListenerOptions<TPayload = unknown, TEvent extends EventName = EventName> {
  /** When `true`, dispatching the event enqueues this listener via `@stacksjs/queue`. */
  shouldQueue?: boolean
  /** Target queue name (defaults to `'default'`). */
  queue?: string
  /** Delay in seconds before the queued listener executes. */
  delay?: number
  /** Maximum retry attempts when queued. */
  tries?: number
  /** Backoff delay(s) in seconds between retries. */
  backoff?: number | readonly number[]
  /** Wait until the surrounding database transaction commits before queueing. */
  afterCommit?: boolean
  /**
   * Optional runtime predicate deciding whether this listener should be queued
   * for a given event payload. Returning `false` skips execution altogether.
   */
  shouldQueueWhen?: (_payload: TPayload, _eventName?: TEvent) => boolean | Promise<boolean>
}

/**
 * Marker interface matching Laravel's `ShouldQueue` contract for event listeners.
 */
export interface ShouldQueue<TPayload = unknown, TEvent extends EventName = EventName> extends QueuedListenerOptions<TPayload, TEvent> {
  shouldQueue: true
}

export interface ListenerModule<T extends EventSubscription = EventSubscription> extends QueuedListenerOptions<SubscriptionPayload<T>, MatchingEventName<T>> {
  /**
   * Event name to subscribe to, or several. Required.
   *
   * An array is the common case once a listener does one thing for a family
   * of events - "write this down", "call the subscriber's server" - and
   * accepting only a string forced those to be split into one near-identical
   * file per event, or to go unregistered. Unregistered is what happened: a
   * listener declaring an array failed the shape check and was skipped with a
   * warning nobody reads at boot.
   */
  listensTo: T | readonly T[]
  /**
   * Listener function. Required.
   *
   * Called with the payload and, second, the name of the event that fired.
   * The second argument is what makes one handler over several events
   * possible without the emitter's payload having to carry its own name.
   */
  handle: (_payload: SubscriptionPayload<T>, _eventName?: MatchingEventName<T>) => void | false | Promise<void | false>
  /** Optional human-readable name for logging and queue display. Defaults to filename. */
  name?: string
}

/**
 * Define a listener module, with the event names checked and the payload
 * inferred from them.
 *
 * The same helper `defineEvents` is for `app/Events.ts`, for the other half of
 * the convention: a plain object literal cannot infer `T` from `listensTo`, so
 * without this the handler's payload widens to the union of everything the bus
 * carries and the event names go unchecked.
 *
 * @example
 * ```ts
 * // app/Listeners/SendWelcomeEmail.ts
 * import { defineListener } from '@stacksjs/events'
 *
 * export default defineListener({
 *   listensTo: 'user:registered',
 *   handle: async (user) => {
 *     // `user` is the registration payload, not `unknown`
 *     await mail.send({ to: user.email })
 *   },
 * })
 * ```
 */
export function defineListener<const T extends EventSubscription>(
  listener: ListenerModule<T>,
): ListenerModule<T> {
  return listener
}

interface QueuedListenerJobBuilder {
  onQueue: (name: string) => QueuedListenerJobBuilder
  delay: (seconds: number) => QueuedListenerJobBuilder
  tries: (count: number) => QueuedListenerJobBuilder
  backoff: (delays: readonly number[]) => QueuedListenerJobBuilder
  afterCommit: () => QueuedListenerJobBuilder
  withoutCommit: () => QueuedListenerJobBuilder
  dispatch: () => Promise<unknown>
}

interface OptionalQueueModule {
  isFaked: () => boolean
  getFakeQueue: () => {
    dispatch: (name: string, payload: unknown, options?: {
      queue?: string
      delay?: number
      tries?: number
      backoff?: number | readonly number[]
    }) => unknown
  } | null | undefined
  resolveQueueDriver: () => string
  job: (name: string, payload: unknown) => QueuedListenerJobBuilder
  Job: new <T>(options: {
    name: string
    queue?: string
    tries?: number
    backoff?: number | readonly number[]
    afterCommit?: boolean
    handle: (data: T) => Promise<void> | void
  }) => {
    dispatch: (data: T) => Promise<unknown>
    dispatchAfter: (delaySeconds: number, data: T) => Promise<unknown>
  }
}

interface QueuedListenerLike {
  name?: string
  handle: (_payload: never, _eventName?: never) => unknown | Promise<unknown>
  shouldQueue?: boolean
  queue?: string
  delay?: number
  tries?: number
  backoff?: number | readonly number[]
  afterCommit?: boolean
  shouldQueueWhen?: (_payload: never, _eventName?: never) => boolean | Promise<boolean>
}

/**
 * Enqueue a `shouldQueue: true` listener onto `@stacksjs/queue`, preserving
 * `Context`, respecting `shouldQueueWhen`, `afterCommit`, and `queue.fake()`.
 */
async function dispatchQueuedListener(
  listener: QueuedListenerLike,
  payload: unknown,
  eventName: EventName,
  modulePath?: string,
): Promise<void> {
  if (typeof listener.shouldQueueWhen === 'function') {
    const allowed = await listener.shouldQueueWhen(payload as never, eventName as never)
    if (!allowed)
      return
  }

  const listenerName = listener.name
    || (modulePath ? basename(modulePath, extname(modulePath)) : 'QueuedListener')

  let queueMod: OptionalQueueModule
  try {
    // Keep the optional peer specifier non-literal so `bun build --minify`
    // does not statically bundle `@stacksjs/queue` (and its email/cloud deps)
    // into apps that only use in-process events or the ORM.
    const queuePkg = ['@stacksjs', 'queue'].join('/')
    queueMod = await import(queuePkg) as OptionalQueueModule
  }
  catch {
    // Graceful fallback if `@stacksjs/queue` is unavailable in a minimal runtime
    await listener.handle(payload as never, eventName as never)
    return
  }

  if (queueMod.isFaked()) {
    queueMod.getFakeQueue()?.dispatch(
      listenerName,
      {
        event: eventName,
        payload,
        ...(modulePath ? { listenerPath: modulePath } : {}),
      },
      {
        queue: listener.queue,
        delay: listener.delay,
        tries: listener.tries,
        backoff: listener.backoff,
      },
    )
    return
  }

  const driver = queueMod.resolveQueueDriver()

  // Cross-process durable drivers serialize a deploy-portable relative listener
  // path (when inside app/Listeners or defaults/app/Listeners) so workers can
  // validate containment and resolve across release directories / containers.
  if (modulePath && (driver === 'database' || driver === 'redis' || driver === 'sqs')) {
    let serializedListenerPath = modulePath
    try {
      const { relative, resolve, sep } = await import('node:path')
      const { appPath, frameworkPath } = await import('@stacksjs/path')
      const absModule = resolve(modulePath)
      const roots = [resolve(appPath('Listeners')), resolve(frameworkPath('defaults/app/Listeners'))]
      for (const root of roots) {
        if (absModule.startsWith(`${root}${sep}`)) {
          serializedListenerPath = relative(root, absModule).split('\\').join('/')
          break
        }
      }
    }
    catch {
      // Keep original path; worker-side containment check still validates it.
    }

    const builder = queueMod.job('__stacks_queued_listener__' as never, {
      listenerPath: serializedListenerPath,
      event: eventName,
      payload,
    } as never)
    if (listener.queue) builder.onQueue(listener.queue)
    if (listener.delay && listener.delay > 0) builder.delay(listener.delay)
    if (listener.tries) builder.tries(listener.tries)
    if (listener.backoff !== undefined) {
      builder.backoff(Array.isArray(listener.backoff) ? listener.backoff : [listener.backoff])
    }
    if (listener.afterCommit === true) builder.afterCommit()
    else if (listener.afterCommit === false) builder.withoutCommit()

    await builder.dispatch()
    return
  }

  // Inline / memory / sync drivers use `new Job(...)`, which automatically
  // captures Context, respects active DB transactions / `afterCommit`, and
  // registers an inline fallback handler for the memory worker.
  const queuedJob = new queueMod.Job<{ payload: unknown, event: EventName }>({
    name: listenerName,
    queue: listener.queue,
    tries: listener.tries,
    backoff: listener.backoff,
    afterCommit: listener.afterCommit,
    handle: async (data) => {
      await listener.handle(data.payload as never, data.event as never)
    },
  })

  if (listener.delay && listener.delay > 0) {
    await queuedJob.dispatchAfter(listener.delay, { payload, event: eventName })
  }
  else {
    await queuedJob.dispatch({ payload, event: eventName })
  }
}

function createListenerCallback(
  listener: QueuedListenerLike,
  eventName: string,
  modulePath?: string,
): (_payload: unknown) => unknown | Promise<unknown> {
  if (listener.shouldQueue === true) {
    return (payload: unknown) => dispatchQueuedListener(listener, payload, eventName as EventName, modulePath)
  }
  return (payload: unknown) => listener.handle(payload as never, eventName as never)
}

/**
 * Programmatically register a `defineListener(...)` module onto the singleton
 * event bus, honoring `shouldQueue`, `shouldQueueWhen`, `queue`, `delay`,
 * `tries`, `backoff`, and `afterCommit`. Returns an unsubscribe function.
 */
export function registerListener<T extends EventSubscription>(
  listener: ListenerModule<T>,
  modulePath?: string,
): () => void {
  const bindings: Array<{ event: string, handler: (..._args: unknown[]) => unknown | Promise<unknown> }> = []
  for (const event of eventsOf(listener.listensTo)) {
    const isPattern = event === '*' || event.includes('*')
    const baseCallback = createListenerCallback(listener, event, modulePath)
    const handler = isPattern
      ? (firedEvent: unknown, payload: unknown) => {
          if (listener.shouldQueue === true) {
            return dispatchQueuedListener(
              listener,
              payload,
              String(firedEvent) as EventName,
              modulePath,
            )
          }
          return listener.handle(payload as never, String(firedEvent) as MatchingEventName<T>)
        }
      : baseCallback
    listen(event as never, handler as never)
    bindings.push({ event, handler })
  }
  return () => {
    for (const { event, handler } of bindings) {
      off(event as never, handler as never)
    }
  }
}

interface DiscoverOptions {
  /**
   * Absolute path to the listeners directory. Defaults to
   * `<cwd>/app/Listeners`.
   */
  dir?: string
  /**
   * File extensions to import. Defaults to `['.ts', '.js']`.
   */
  extensions?: string[]
  /**
   * Custom logger. Defaults to `console.warn` / `console.error`, and to
   * stderr for `info`, for visibility without adding a logging dependency.
   */
  log?: {
    warn?: (msg: string) => void
    error?: (msg: string) => void
    info?: (msg: string) => void
  }
}

/**
 * Where an informational line goes when nobody passed a logger: stderr.
 *
 * The listeners are booted before every application command now, and a
 * command's stdout is its output: `buddy maps:golden --json` is a JSON
 * document, read by a pipe or a script. `console.info` writes to stdout, so
 * "[events] registered 39 listeners" landed ahead of that document and it
 * stopped parsing. A diagnostic belongs with the other diagnostics, which is
 * where `console.warn` and `console.error` already put the rest of this file's.
 *
 * Only a terminal gets it. Everything registering is the expected case, and in
 * a pipe the line repeats under every command a script or coding agent runs.
 */
function diagnostic(msg: string): void {
  if (process.stderr.isTTY)
    process.stderr.write(`${msg}\n`)
}

/**
 * Walk the listeners directory and register every default-exported
 * listener that matches the `ListenerModule` shape. Returns the
 * count of successfully registered listeners.
 *
 * @example
 * ```ts
 * // In your framework boot path:
 * import { discoverListeners } from '@stacksjs/events'
 *
 * await discoverListeners()  // defaults to app/Listeners
 * // or
 * await discoverListeners({ dir: '/custom/path' })
 * ```
 */
export async function discoverListeners(options: DiscoverOptions = {}): Promise<number> {
  const dir = options.dir ?? join(process.cwd(), 'app', 'Listeners')
  const extensions = options.extensions ?? ['.ts', '.js']
  const logger = {
    warn: options.log?.warn ?? ((msg: string) => console.warn(msg)),
    error: options.log?.error ?? ((msg: string) => console.error(msg)),
    info: options.log?.info ?? diagnostic,
  }

  if (!existsSync(dir)) {
    // Not an error — many projects don't have a listeners directory.
    // Stay silent so boot logs don't fill with "no listeners found"
    // for every CLI command.
    return 0
  }

  const files = collectFiles(dir, extensions)
  if (files.length === 0) return 0

  let registered = 0
  for (const filepath of files) {
    try {
      const mod = await import(filepath)
      const exported = mod?.default ?? mod

      /*
       * A function default export is not a malformed listener.
       *
       * `app/Listeners/` also holds CLI listeners - the framework ships one,
       * `Console.ts`, which takes the CLI and registers command handlers - and
       * those export a function. Warning about it made every application warn
       * about a file the framework itself put there, on every boot, which is
       * how people learn to stop reading boot output.
       */
      if (typeof exported === 'function')
        continue

      if (!isListenerModule(exported)) {
        logger.warn(`[events/discover] ${filepath}: default export doesn't match ListenerModule shape ({ listensTo, handle }), skipping`)
        continue
      }

      for (const event of eventsOf(exported.listensTo)) {
        // Registered once per (event, module), so a listener that also appears
        // in `app/Events.ts` does not run twice. Two identical inbox rows read
        // as a product bug; two identical audit rows read as two events.
        if (!claim(event, filepath))
          continue

        // The name is passed as a second argument so one handler can serve
        // several events. Exact listeners receive `(payload)`, whereas wildcard
        // and glob listeners receive `(firedEvent, payload)`. When `shouldQueue: true`,
        // the handler dispatches onto `@stacksjs/queue` instead of running inline.
        const isPattern = event === '*' || event.includes('*')
        const baseCallback = createListenerCallback(exported, event, filepath)
        listen(
          event as never,
          (isPattern
            ? (firedEvent: unknown, payload: unknown) => {
                if (exported.shouldQueue === true) {
                  return dispatchQueuedListener(
                    exported,
                    payload,
                    String(firedEvent) as EventName,
                    filepath,
                  )
                }
                return exported.handle(payload as never, String(firedEvent) as EventName)
              }
            : baseCallback) as never,
        )
        registered++
      }
    }
    catch (err) {
      logger.error(`[events/discover] failed to import ${filepath}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (registered > 0)
    logger.info(`[events/discover] registered ${registered} listener${registered === 1 ? '' : 's'} from ${dir}`)

  return registered
}

/**
 * Recursively collect every file under `dir` with an allowed
 * extension. Symlinks are followed via `fs.statSync` which throws
 * on broken links — those propagate to the caller, who can decide
 * whether to retry or fail.
 */
function collectFiles(dir: string, extensions: string[], visited: Set<string> = new Set()): string[] {
  let canonicalDir: string
  try {
    canonicalDir = realpathSync(dir)
  }
  catch {
    return []
  }
  if (visited.has(canonicalDir))
    return []
  visited.add(canonicalDir)

  const out: string[] = []
  const entries = readdirSync(dir)
  for (const name of entries) {
    const full = join(dir, name)
    let st
    try {
      st = statSync(full)
    }
    catch {
      continue
    }
    if (st.isDirectory()) {
      out.push(...collectFiles(full, extensions, visited))
    }
    else if (st.isFile() && extensions.includes(extname(name))) {
      out.push(full)
    }
  }
  return out
}

function isListenerModule(v: unknown): v is ListenerModule {
  const listensTo = (v as { listensTo?: unknown } | null)?.listensTo

  return (
    !!v
    && typeof v === 'object'
    && (typeof listensTo === 'string' || Array.isArray(listensTo))
    && typeof (v as { handle?: unknown }).handle === 'function'
  )
}

/**
 * One event, or several, as a list either way. Blank names are dropped.
 *
 * Takes `unknown` rather than the declared type because this runs on a module
 * that was just imported off disk: `isListenerModule` has checked the shape at
 * runtime, and nothing has checked that the file was compiled at all.
 */
function eventsOf(listensTo: unknown): string[] {
  const names = Array.isArray(listensTo) ? listensTo : [listensTo]

  return names.map(name => String(name).trim()).filter(Boolean)
}

/**
 * Every (event, listener) pair registered so far this process.
 *
 * Boot is not a single call: `app/Events.ts` names listeners explicitly, a
 * listener may also declare its own `listensTo`, and dev servers re-run boot on
 * reload. Without this, a listener that does both is registered twice and every
 * event it handles happens twice - and a double-written row is far harder to
 * notice than a missing one, because the feature looks like it works.
 *
 * Keyed by event and by module identity rather than by the handler function:
 * the wrapper below is a fresh closure each time, so function identity would
 * never match.
 */
const CLAIMED_SLOT = Symbol.for('stacks.events.claimedListeners')

/*
 * On `globalThis`, like the emitter it guards. Two installed copies of this
 * package share one emitter already (see EMITTER_SLOT in ./index); with a
 * registry per copy, each copy's boot would add the same listeners again to
 * that one emitter and every event would be handled twice.
 */
const claimed: Set<string> = ((globalThis as Record<symbol, unknown>)[CLAIMED_SLOT] as Set<string> | undefined)
  ?? ((globalThis as Record<symbol, unknown>)[CLAIMED_SLOT] = new Set<string>()) as Set<string>

function claim(event: string, moduleId: string): boolean {
  const key = `${event}\0${moduleId}`

  if (claimed.has(key))
    return false

  claimed.add(key)

  return true
}

/** For tests, and for a dev server that genuinely wants to start over. */
export function resetListenerRegistry(): void {
  claimed.clear()
  delete bootHost()[BOOT_SLOT]
  bootHost()[DISPATCH_OBSERVER] = observeFirstDispatch
}

const BOOT_SLOT = Symbol.for('stacks.events.appListenersBoot')
const DISPATCH_OBSERVER = Symbol.for('stacks.events.dispatchObserver')

interface BootHost {
  [BOOT_SLOT]?: Promise<number>
  [DISPATCH_OBSERVER]?: (_event: string) => void
}

function bootHost(): BootHost {
  return globalThis as unknown as BootHost
}

/**
 * Whether this process has started registering the application's listeners.
 * True from the moment {@link bootAppListeners} is called, not when it
 * finishes, so a listener that dispatches while it is being imported does not
 * read as a process that never booted.
 */
export function appListenersBooted(): boolean {
  return bootHost()[BOOT_SLOT] !== undefined
}

/**
 * Register the application's listeners in this process, once.
 *
 * Every entry point that runs application code calls this - the HTTP server
 * (through `injectGlobalAutoImports`), the scheduler, the queue worker, a
 * seeder, an application command - and a process that goes through two of
 * them (a dev server that also runs the scheduler, a command that calls the
 * seeder) still registers once: the first call's promise is what every later
 * call gets. The per-listener registry below that makes the same guarantee
 * for anything that calls {@link registerAppListeners} directly.
 *
 * Returns how many listeners the first call registered. When the application
 * declares listeners and none could be registered, it says so here, at
 * startup, rather than leaving the first missing notification to say it.
 */
export function bootAppListeners(options: RegisterOptions = {}): Promise<number> {
  const host = bootHost()
  const existing = host[BOOT_SLOT]
  if (existing)
    return existing

  const booting = (async () => {
    const base = options.base ?? process.cwd()
    const registered = await registerAppListeners(options)

    if (registered === 0) {
      const declared = await declaredListenerCount(base)
      if (declared > 0) {
        const warn = options.log?.warn ?? ((msg: string) => console.warn(msg))
        warn(`[events] app/Events.ts declares ${declared} listener${declared === 1 ? '' : 's'}, but none could be registered in this process, so the events they handle will reach nobody. See the errors above.`)
      }
    }

    return registered
  })().catch((error) => {
    if (host[BOOT_SLOT] === booting)
      delete host[BOOT_SLOT]
    throw error
  })

  host[BOOT_SLOT] = booting
  return booting
}

/**
 * How many listener names `app/Events.ts` maps, or 0 when there is no map or
 * it cannot be read. Only the map is counted: `app/Listeners/` holds CLI
 * listeners too (the framework's own `Console.ts`), so a file there says
 * nothing about events.
 */
async function declaredListenerCount(base: string): Promise<number> {
  const eventsFile = ['ts', 'js']
    .map(extension => join(base, 'app', `Events.${extension}`))
    .find(candidate => existsSync(candidate))

  if (!eventsFile)
    return 0

  try {
    const mod = await import(eventsFile)
    const map = (mod?.default ?? mod) as Record<string, unknown>
    if (!map || typeof map !== 'object')
      return 0

    return Object.values(map)
      .flatMap(names => Array.isArray(names) ? names : [names])
      .filter(name => typeof name === 'string' && name.trim() !== '')
      .length
  }
  catch {
    return 0
  }
}

/*
 * The first dispatch in a process that never booted its listeners, and only
 * that one, checks whether the application declares any and warns once if it
 * does. This is how a new entry point that forgets to boot is found the first
 * time it runs, rather than two weeks later by someone wondering why an alert
 * never came. A process that boots first (every framework entry point does)
 * pays nothing: the observer removes itself on its first call either way.
 */
function observeFirstDispatch(event: string): void {
  const host = bootHost()
  delete host[DISPATCH_OBSERVER]

  if (appListenersBooted())
    return

  const base = process.cwd()
  void declaredListenerCount(base).then((declared) => {
    // Booted while the map was being read: the dispatch raced the boot, it did
    // not skip it.
    if (declared === 0 || appListenersBooted())
      return

    console.warn(
      `[events] "${event}" was dispatched, but this process never registered the application's listeners, `
      + `so nothing handles it or any later event (app/Events.ts declares ${declared}). `
      + 'An entry point that runs application code must call injectGlobalAutoImports() from @stacksjs/server, '
      + 'or bootAppListeners() from @stacksjs/events, before its first dispatch.',
    )
  })
}

if (!bootHost()[DISPATCH_OBSERVER] && !appListenersBooted())
  bootHost()[DISPATCH_OBSERVER] = observeFirstDispatch

interface RegisterOptions extends DiscoverOptions {
  /** Project root. Defaults to `process.cwd()`. */
  base?: string
}

/**
 * Register every listener the application declares, from both conventions.
 *
 * This is the function a boot path calls. It reads `app/Events.ts` - the map of
 * event name to listener names that the file's own comment documents - and then
 * scans `app/Listeners/` for anything that declares its own `listensTo`.
 *
 * Both halves are needed and neither subsumes the other. The map is how an
 * application says three listeners share one event and in what order; the scan
 * is how a listener that stands alone avoids a second edit in a second file.
 * The registry above stops a listener that does both from running twice.
 *
 * Returns how many (event, listener) pairs were registered. Never throws: a
 * broken listener file must not stop a server from starting, because the
 * alternative is an application that will not boot over a typo in a notifier.
 */
export async function registerAppListeners(options: RegisterOptions = {}): Promise<number> {
  const base = options.base ?? process.cwd()
  const logger = {
    warn: options.log?.warn ?? ((msg: string) => console.warn(msg)),
    error: options.log?.error ?? ((msg: string) => console.error(msg)),
    info: options.log?.info ?? diagnostic,
  }

  let registered = 0

  registered += await registerFromMap(base, logger)
  registered += await discoverListeners({ ...options, dir: options.dir ?? join(base, 'app', 'Listeners'), log: { ...logger, info: () => {} } })

  if (registered > 0)
    logger.info(`[events] registered ${registered} listener${registered === 1 ? '' : 's'}`)

  return registered
}

/**
 * The `app/Events.ts` half.
 *
 * A listener name is resolved against `app/Listeners/` first and `app/Actions/`
 * second, which is the order the default `app/Events.ts` comment describes and
 * the order that matches what applications actually do: `SendWelcomeEmail` is
 * an action, `Notify` is a listener, and both appear in the same map.
 */
async function registerFromMap(
  base: string,
  logger: { warn: (_m: string) => void, error: (_m: string) => void },
): Promise<number> {
  const eventsFile = ['ts', 'js']
    .map(extension => join(base, 'app', `Events.${extension}`))
    .find(candidate => existsSync(candidate))

  if (!eventsFile)
    return 0

  let map: Record<string, unknown>

  try {
    const mod = await import(eventsFile)
    map = (mod?.default ?? mod) as Record<string, unknown>
  }
  catch (err) {
    logger.error(`[events] failed to read ${eventsFile}: ${err instanceof Error ? err.message : String(err)}`)

    return 0
  }

  if (!map || typeof map !== 'object')
    return 0

  let registered = 0

  for (const [event, names] of Object.entries(map)) {
    for (const name of Array.isArray(names) ? names : [names]) {
      if (typeof name !== 'string' || !name.trim())
        continue

      const resolved = await resolveListener(base, name.trim())

      if (!resolved) {
        // Warned rather than ignored. A name in this map that resolves to
        // nothing is a listener somebody believes is running, and the whole
        // reason this function exists is that a silent no-op here is
        // indistinguishable from a quiet week.
        logger.warn(`[events] ${event}: no listener or action called ${name}`)
        continue
      }

      if (!claim(event, resolved.id))
        continue

      const handle = resolved.handle
      const validations = resolved.validations
      const queuedMeta = resolved.queued
      const isPattern = event === '*' || event.includes('*')
      const invokeResolved = (actualEvent: string, payload: unknown): unknown => {
        warnOnPayloadMismatch(actualEvent, name, payload, validations, logger)
        if (queuedMeta?.shouldQueue === true) {
          return dispatchQueuedListener(
            { ...queuedMeta, name: queuedMeta.name ?? name, handle },
            payload,
            actualEvent as EventName,
            resolved.id,
          )
        }
        return handle(payload, actualEvent)
      }
      listen(
        event as never,
        (isPattern
          ? (firedEvent: unknown, payload: unknown) => invokeResolved(String(firedEvent), payload)
          : (payload: unknown) => invokeResolved(event, payload)) as never,
      )
      registered++
    }
  }

  return registered
}

/** An action's `validations:`, as much of it as this module needs. */
type PayloadValidations = Record<string, { rule?: { validate?: (_value: unknown) => { valid: boolean } } }>

/**
 * Say something when a dispatched payload does not match what the action says
 * it takes.
 *
 * An action declaring `invocation: 'event'` describes its payload with
 * `validations`, and that is what types `handle`'s parameter. Nothing ran them,
 * though - the router validates a REQUEST, and there is no request on this
 * path - so the declaration typed the payload and checked nothing, and a
 * dispatcher that sent `{ userId }` where the action reads `id` produced
 * `undefined` inside the handler with nothing said anywhere.
 *
 * Warns rather than throws, deliberately. A mismatch is a bug worth surfacing,
 * and a listener is not the place to decide that a registration flow should
 * fail: the dispatcher has already committed the thing the event is announcing.
 */
function warnOnPayloadMismatch(
  event: string,
  name: string,
  payload: unknown,
  validations: PayloadValidations | undefined,
  logger: { warn: (_message: string) => void },
): void {
  if (!validations || typeof payload !== 'object' || payload === null)
    return

  const bag = payload as Record<string, unknown>
  const bad: string[] = []

  for (const [key, entry] of Object.entries(validations)) {
    const rule = entry?.rule
    const validate = rule?.validate
    if (typeof validate !== 'function')
      continue

    try {
      if (!validate.call(rule, bag[key]).valid)
        bad.push(key)
    }
    catch {
      // A rule that throws on an unexpected value is telling us the same
      // thing, and is not a reason to take the dispatch down with it.
      bad.push(key)
    }
  }

  if (bad.length)
    logger.warn(`[events] ${event}: payload does not match what ${name} declares (${bad.join(', ')})`)
}

/**
 * The generated name registries: listener name to file, and action path to
 * module specifier. Resolve only the selected name: an unused entry may name
 * a default retired since the app last generated these maps.
 *
 * `buddy generate` writes `storage/framework/auto-imports/{listeners,actions}.ts`
 * from the same directories this module used to walk - and they are the same
 * maps `EventListeners` is `keyof`'d from, so a name that type-checks in
 * `app/Events.ts` is a name that resolves here.
 *
 * Returns null when they are absent, and every caller falls back to walking the
 * directories, so a project that has not run `buddy generate` still works.
 * Keyed on `base` because `registerAppListeners({ base })` may be pointed at a
 * different project - the tests do exactly that.
 */
const registryCache = new Map<string, Promise<Record<string, string> | null>>()

async function loadNameRegistry(base: string, file: string, exportName: string): Promise<Record<string, string> | null> {
  const key = `${base}:${file}`
  const cached = registryCache.get(key)
  if (cached)
    return cached

  const loading = (async () => {
    const dir = join(base, 'storage', 'framework', 'auto-imports')
    const registryPath = join(dir, `${file}.ts`)
    if (!existsSync(registryPath))
      return null

    const module = await import(registryPath) as Record<string, unknown>
    const map = module[exportName] as Record<string, string> | undefined
    if (!map)
      throw new Error(`Invalid ${exportName} registry: ${registryPath}`)

    return map
  })().catch((error) => {
    if (registryCache.get(key) === loading)
      registryCache.delete(key)
    throw error
  })

  registryCache.set(key, loading)

  return loading
}

/**
 * A listener name to the file it resolves to, from the registries.
 *
 * `app/Events.ts` names listeners WITHOUT the `Actions/` prefix - the map holds
 * `'SendWelcomeEmail'`, and the action registry holds
 * `'Actions/SendWelcomeEmail'` - so the action half is looked up with the
 * prefix put back on. Listeners win over actions, which is the order
 * `resolveListener` documents and the order applications rely on.
 */
async function registeredListenerFile(base: string, name: string): Promise<string | null> {
  const listeners = await loadNameRegistry(base, 'listeners', 'listeners')
  const actions = await loadNameRegistry(base, 'actions', 'actions')

  if (!listeners && !actions)
    return null

  const specifier = listeners?.[name] ?? actions?.[`Actions/${name}`]
  return specifier ? resolveModulePath(specifier, join(base, 'storage/framework/auto-imports')) : null
}

/** For tests, and for a dev server that regenerated the registries. */
export function resetNameRegistries(): void {
  registryCache.clear()
}

/**
 * Where a listener name is looked up, in override order.
 *
 * The application's own `app/` first, the framework defaults behind it - the
 * same order everything else in Stacks resolves in. Only `app/` was searched
 * before, which made every one of the 80+ default actions unnameable from
 * `app/Events.ts`: `'Auth/LoginAction'` warned "no listener or action called"
 * and the event went unhandled, even though the file is exactly where the
 * override model says it is.
 *
 * A vendored checkout has the defaults on disk under `storage/framework`; an
 * installed app has them inside the published `@stacksjs/defaults` package, so
 * both are tried and whichever exists is read.
 */
function listenerRoots(base: string): string[] {
  const roots = [
    join(base, 'app'),
    join(base, 'storage', 'framework', 'defaults', 'app'),
  ]

  try {
    const pkgJson = Bun.resolveSync('@stacksjs/defaults/package.json', base)
    roots.push(join(pkgJson.slice(0, pkgJson.lastIndexOf('/')), 'app'))
  }
  catch {
    // No published defaults package; a vendored checkout has them on disk.
  }

  return roots.filter(root => existsSync(root))
}

/**
 * A listener name, as something callable.
 *
 * Accepts both shapes an application already has: a listener module with
 * `handle`, and an `Action` instance, whose `handle` is the same idea under a
 * different constructor. Refusing actions would break the framework's own
 * default `app/Events.ts`, which names two of them.
 */
async function resolveListener(
  base: string,
  name: string,
): Promise<{
  id: string
  handle: (_payload: unknown, _event?: string) => unknown
  validations?: PayloadValidations
  queued?: QueuedListenerOptions<unknown> & { name?: string }
} | null> {
  const candidates: string[] = []

  // The registry first: it is exact, it is the same list the compiler checked
  // the name against, and it works inside a compiled binary where probing
  // source directories finds nothing.
  const registered = await registeredListenerFile(base, name)
  if (registered)
    candidates.push(registered)

  for (const root of listenerRoots(base)) {
    for (const directory of ['Listeners', 'Actions']) {
      for (const extension of ['ts', 'js'])
        candidates.push(join(root, directory, `${name}.${extension}`))
    }
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate))
      continue

    try {
      const mod = await import(candidate)
      const exported = mod?.default ?? mod
      const handle = (exported as { handle?: unknown })?.handle

      if (typeof handle !== 'function')
        continue

      const modRecord = exported as QueuedListenerOptions<unknown> & { name?: string, validations?: PayloadValidations }
      return {
        id: candidate,
        handle: handle.bind(exported) as (_payload: unknown, _event?: string) => unknown,
        validations: modRecord?.validations,
        queued: modRecord?.shouldQueue === true
          ? {
              name: modRecord.name,
              shouldQueue: true,
              queue: modRecord.queue,
              delay: modRecord.delay,
              tries: modRecord.tries,
              backoff: modRecord.backoff,
              afterCommit: modRecord.afterCommit,
              shouldQueueWhen: modRecord.shouldQueueWhen,
            }
          : undefined,
      }
    }
    catch {
      // Tried the next candidate. The warning for "nothing resolved" is the
      // caller's, so a module that throws on import is reported once rather
      // than once per extension.
      continue
    }
  }

  return null
}
