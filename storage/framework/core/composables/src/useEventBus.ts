import { onUnmounted } from '@stacksjs/stx'

/**
 * Typed symbol key carrying a phantom payload type `T` so `useEventBus(key)`
 * infers `T` automatically without repeating the generic at every call site.
 */
export interface EventBusKey<T> extends Symbol {
  readonly __eventBusPayload?: T
}

export type EventBusListener<T = unknown> = (_event: T) => void

export type EventBusEmitArgs<T> =
  [T] extends [never]
    ? [event: never]
    : [T] extends [void]
      ? [event?: void]
      : [undefined] extends [T]
        ? [event?: T]
        : [event: T]

export interface UseEventBusReturn<T = unknown> {
  on: (listener: EventBusListener<T>) => () => void
  once: (listener: EventBusListener<T>) => () => void
  emit(event: T): void
  emit(...args: EventBusEmitArgs<T>): void
  off: (listener: EventBusListener<T>) => void
  reset: () => void
}

const buses = new Map<string | symbol, Set<EventBusListener<never>>>()

/**
 * A reactive event bus for cross-component communication.
 *
 * @param key - A unique key identifying the event bus channel (or a typed {@link EventBusKey})
 */
export function useEventBus<T>(key: EventBusKey<T>): UseEventBusReturn<T>
export function useEventBus<T = unknown>(key: string | symbol): UseEventBusReturn<T>

export function useEventBus<T = unknown>(key: string | symbol | EventBusKey<T>): UseEventBusReturn<T> {
  const mapKey = key as string | symbol
  if (!buses.has(mapKey))
    buses.set(mapKey, new Set())

  const listeners = buses.get(mapKey)!
  const localListeners: EventBusListener<T>[] = []

  function on(listener: EventBusListener<T>): () => void {
    listeners.add(listener)
    localListeners.push(listener)
    return () => off(listener)
  }

  function once(listener: EventBusListener<T>): () => void {
    const wrapper: EventBusListener<T> = (event) => {
      off(wrapper)
      listener(event)
    }
    return on(wrapper)
  }

  function emit(event: T): void
  function emit(...args: EventBusEmitArgs<T>): void

  function emit(...args: unknown[]): void {
    const event = args[0] as never

    for (const listener of [...listeners]) {
      if (listeners.has(listener))
        listener(event)
    }
  }

  function off(listener: EventBusListener<T>): void {
    listeners.delete(listener)
    const idx = localListeners.indexOf(listener)
    if (idx !== -1)
      localListeners.splice(idx, 1)
  }

  function reset(): void {
    listeners.clear()
    localListeners.length = 0
  }

  try {
    onUnmounted(() => {
      for (const listener of localListeners)
        listeners.delete(listener)
      localListeners.length = 0
    })
  }
  catch {
    // Not in a component context
  }

  return { on, once, emit, off, reset }
}
