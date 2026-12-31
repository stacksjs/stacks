import { onUnmounted, watch } from '@stacksjs/stx'
import { type MaybeRef, isRef, unref, noop } from './_shared'

type EventTarget = Window | Document | HTMLElement | Element

/**
 * Auto-cleanup event listener.
 * Registers an event listener on the target and automatically removes it on unmount.
 * Supports reactive targets via MaybeRef and infers DOM event types for
 * `Window`, `Document`, `HTMLElement`, and `Element`.
 *
 * @param target - The event target (Window, Document, HTMLElement, or a Ref to one)
 * @param event - The event name
 * @param handler - The event handler
 * @param options - AddEventListenerOptions
 * @returns A cleanup function to manually remove the listener
 */
export function useEventListener<K extends keyof WindowEventMap>(
  target: Window | MaybeRef<Window | null | undefined>,
  event: K,
  handler: (event: WindowEventMap[K]) => void,
  options?: boolean | AddEventListenerOptions,
): () => void
export function useEventListener<K extends keyof DocumentEventMap>(
  target: Document | MaybeRef<Document | null | undefined>,
  event: K,
  handler: (event: DocumentEventMap[K]) => void,
  options?: boolean | AddEventListenerOptions,
): () => void
export function useEventListener<K extends keyof HTMLElementEventMap>(
  target: HTMLElement | MaybeRef<HTMLElement | null | undefined>,
  event: K,
  handler: (event: HTMLElementEventMap[K]) => void,
  options?: boolean | AddEventListenerOptions,
): () => void
export function useEventListener<K extends keyof ElementEventMap>(
  target: Element | MaybeRef<Element | null | undefined>,
  event: K,
  handler: (event: ElementEventMap[K]) => void,
  options?: boolean | AddEventListenerOptions,
): () => void
export function useEventListener(
  target: MaybeRef<EventTarget | null | undefined> | EventTarget,
  event: string,
  handler: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions,
): () => void
export function useEventListener(
  target: MaybeRef<EventTarget | null | undefined> | EventTarget,
  event: string,
  handler: EventListenerOrEventListenerObject | ((event: never) => void),
  options?: boolean | AddEventListenerOptions,
): () => void {
  let cleanup = noop
  let stopWatch = noop
  const listener = handler as EventListenerOrEventListenerObject

  const register = (el: EventTarget | null | undefined): (() => void) => {
    if (!el) return noop

    el.addEventListener(event, listener, options)
    return () => {
      el.removeEventListener(event, listener, options)
    }
  }

  if (isRef(target)) {
    // Watch the ref so that if the target changes, we re-bind
    const handle = watch(target, (_newTarget, _oldTarget) => {
      cleanup()
      cleanup = register(unref(target) as EventTarget | null | undefined)
    })
    if (typeof handle === 'function')
      stopWatch = handle
    // Initial registration
    cleanup = register(unref(target as MaybeRef<EventTarget | null | undefined>))
  }
  else {
    cleanup = register(target as EventTarget | null | undefined)
  }

  const stop = (): void => {
    stopWatch()
    stopWatch = noop
    cleanup()
    cleanup = noop
  }

  try {
    onUnmounted(stop)
  }
  catch {
    // Not in a component context
  }

  return stop
}
