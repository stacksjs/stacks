/**
 * What application code calls: messages and measures.
 *
 * Every function here is a no-op outside a collected request, so calls can be
 * left in code that also runs in production, in a queue worker or in a test.
 */
import type { MeasureEntry, MeasureGroup, MessageEntry, MessageLevel } from './types'
import { currentCollection } from './context'
import { redact } from './redact'

function describe(value: unknown): string {
  if (typeof value === 'string')
    return value
  if (value instanceof Error)
    return `${value.name}: ${value.message}`

  try {
    return JSON.stringify(redact(value)) ?? String(value)
  }
  catch {
    return String(value)
  }
}

/**
 * Add a line to the Messages tab.
 *
 * @example
 * ```ts
 * debugbar.addMessage('cart recalculated', 'cart')
 * debugbar.info('resolved tenant', { id: tenant.id })
 * ```
 */
export function addMessage(message: unknown, label?: string, level: MessageLevel = 'info', context?: unknown): void {
  const collection = currentCollection()
  if (!collection)
    return

  collection.push<MessageEntry>('messages', {
    level,
    label,
    message: describe(message).slice(0, 4000),
    context: context === undefined ? undefined : redact(context),
    at: collection.elapsed(),
  })
}

export function debug(message: unknown, context?: unknown): void {
  addMessage(message, undefined, 'debug', context)
}

export function info(message: unknown, context?: unknown): void {
  addMessage(message, undefined, 'info', context)
}

export function warn(message: unknown, context?: unknown): void {
  addMessage(message, undefined, 'warning', context)
}

export function error(message: unknown, context?: unknown): void {
  addMessage(message, undefined, 'error', context)
}

type OpenMeasures = Map<string, Array<{ label: string, start: number }>>

/** Start a named span on the timeline. End it with {@link stopMeasure}. */
export function startMeasure(name: string, label?: string): void {
  const collection = currentCollection()
  if (!collection)
    return

  let open = collection.get<OpenMeasures>('measures:open')

  if (!open) {
    open = new Map()
    collection.set('measures:open', open)
  }

  const stack = open.get(name) ?? []
  stack.push({ label: label ?? name, start: collection.elapsed() })
  open.set(name, stack)
}

export function stopMeasure(name: string): void {
  const collection = currentCollection()
  const open = collection?.get<OpenMeasures>('measures:open')
  const stack = open?.get(name)
  const started = stack?.pop()
  if (!collection || !open || !started)
    return

  if (!stack?.length)
    open.delete(name)
  collection.push<MeasureEntry>('measures', {
    label: started.label,
    start: started.start,
    duration: collection.elapsed() - started.start,
    group: 'measure',
  })
}

/** Add a span whose start and duration are already known, in milliseconds. */
export function addMeasure(label: string, start: number, duration: number, group: MeasureGroup = 'measure'): void {
  currentCollection()?.push<MeasureEntry>('measures', { label, start, duration, group })
}

/**
 * Time `fn` and put it on the timeline. Returns what `fn` returns, and
 * records the span whether it resolves or throws.
 *
 * @example
 * ```ts
 * const rates = await debugbar.measure('shipping rates', () => carrier.rates(cart))
 * ```
 */
export function measure<T>(label: string, fn: () => T): T {
  const collection = currentCollection()
  if (!collection)
    return fn()

  const start = collection.elapsed()
  const finish = (): void => {
    collection.push<MeasureEntry>('measures', { label, start, duration: collection.elapsed() - start, group: 'measure' })
  }
  let result: T

  try {
    result = fn()
  }
  catch (thrown) {
    finish()
    throw thrown
  }

  if (result instanceof Promise)
    return result.finally(finish) as T

  finish()
  return result
}
