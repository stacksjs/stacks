/**
 * The collector registry.
 *
 * A collector is a named source of one section of a request record. It may
 * attach process-wide hooks once (`install`), which push what they hear into
 * the request in flight, and it turns that into its section when the request
 * finishes (`collect`). The built-in collectors are registered through the
 * same function an application uses for its own.
 */
import type { Collection } from './context'
import type { DebugbarProcess, DebugbarRequestKind, ResolvedDebugbarConfig } from './types'
import { currentCollection } from './context'

/** What is known about the response when a request finishes. */
export interface ResponseSnapshot {
  status: number
  headers: Headers
  kind: DebugbarRequestKind
}

export interface CollectorContext {
  config: ResolvedDebugbarConfig
  process: DebugbarProcess
  /** The request being collected right now, if any. */
  current: () => Collection | undefined
}

export interface Collector {
  /** The key this collector's section is stored under. */
  name: string
  /** The tab title. Defaults to the name. */
  label?: string
  /**
   * Attach hooks. Called once per process, and only where the debugbar is
   * enabled. Return a function that detaches them.
   */
  // eslint-disable-next-line pickier/no-unused-vars
  install?: (context: CollectorContext) => void | (() => void) | Promise<void | (() => void)>
  /**
   * Called as each collected request begins, before any of its work runs.
   * Keep it trivial: every request pays for it.
   */
  // eslint-disable-next-line pickier/no-unused-vars
  begin?: (collection: Collection) => void
  /**
   * This collector's section of a finished request. Return undefined to leave
   * the section out. Whatever it returns is written to disk as JSON.
   */
  // eslint-disable-next-line pickier/no-unused-vars
  collect?: (collection: Collection, response: ResponseSnapshot) => unknown | Promise<unknown>
}

// The same collector object can be registered again while an earlier
// asynchronous install is pending. Each registration owns its own teardown.
interface Registration {
  collector: Collector
}

const registry = new Map<string, Registration>()
const detachers = new Map<string, () => void>()
let installedContext: CollectorContext | undefined

function attach(registration: Registration, context: CollectorContext): void {
  const { collector } = registration
  if (!collector.install)
    return

  try {
    const result = collector.install(context)
    const keep = (detach: void | (() => void)): void => {
      if (typeof detach !== 'function')
        return
      // Detached while its install was still pending, or replaced since.
      if (installedContext !== context || registry.get(collector.name) !== registration)
        detach()
      else
        detachers.set(collector.name, detach)
    }
    if (result instanceof Promise)
      void result.then(keep).catch(() => {})
    else
      keep(result)
  }
  catch {
    // A collector that cannot attach leaves its section empty. It must not
    // take the server down with it.
  }
}

function detach(name: string): void {
  const stop = detachers.get(name)
  detachers.delete(name)

  try {
    stop?.()
  }
  catch { /* detaching is best effort */ }
}

/**
 * Add a collector, replacing any with the same name. Returns a function that
 * removes it.
 *
 * Safe to call anywhere, including in production: registering only records
 * the collector. Nothing is attached unless the debugbar is enabled.
 *
 * @example
 * ```ts
 * registerCollector({
 *   name: 'tenant',
 *   label: 'Tenant',
 *   collect: () => ({ id: currentTenant()?.id }),
 * })
 * ```
 */
export function registerCollector(collector: Collector): () => void {
  if (!collector || typeof collector.name !== 'string' || !/^[\w-]{1,40}$/.test(collector.name))
    throw new TypeError('A debugbar collector needs a name of letters, digits, dashes or underscores.')

  detach(collector.name)
  const registration = { collector }
  registry.set(collector.name, registration)
  if (installedContext)
    attach(registration, installedContext)

  return () => {
    if (registry.get(collector.name) !== registration)
      return

    detach(collector.name)
    registry.delete(collector.name)
  }
}

export function collectors(): Collector[] {
  return [...registry.values()].map(entry => entry.collector)
}

/** Attach every registered collector. Idempotent. */
export function installCollectors(config: ResolvedDebugbarConfig, process: DebugbarProcess): void {
  if (installedContext)
    return

  installedContext = { config, process, current: currentCollection }
  for (const registration of registry.values())
    attach(registration, installedContext)
}

/** Detach every collector's hooks. The registry itself is kept. */
export function uninstallCollectors(): void {
  installedContext = undefined
  for (const name of [...detachers.keys()])
    detach(name)
}

export function collectorsInstalled(): boolean {
  return installedContext !== undefined
}

/** Tell every collector that wants to know that a request has begun. */
export function beginCollectors(collection: Collection): void {
  if (!installedContext)
    return

  for (const { collector } of registry.values()) {
    if (!collector.begin)
      continue

    try {
      collector.begin(collection)
    }
    catch { /* a collector's bug is not the request's */ }
  }
}

/** Run every collector over a finished request. One that throws loses only its own section. */
export async function runCollectors(collection: Collection, response: ResponseSnapshot): Promise<{ sections: Record<string, unknown>, labels: Record<string, string> }> {
  const sections: Record<string, unknown> = {}
  const labels: Record<string, string> = {}

  for (const { collector } of registry.values()) {
    if (!collector.collect)
      continue

    try {
      const section = await collector.collect(collection, response)
      if (section === undefined || section === null)
        continue

      sections[collector.name] = section
      if (collector.label)
        labels[collector.name] = collector.label
    }
    catch (error) {
      sections[collector.name] = { error: error instanceof Error ? error.message : String(error) }
    }
  }

  return { sections, labels }
}
