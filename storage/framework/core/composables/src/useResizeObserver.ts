import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseResizeObserverReturn {
  isSupported: Ref<boolean>
  stop: () => void
}

/**
 * Reactive ResizeObserver.
 * Observes the target element and calls the callback when the element is resized.
 *
 * @param target - The element to observe (raw element, Ref, or getter)
 * @param callback - ResizeObserverCallback
 * @param options - ResizeObserverOptions
 * @returns isSupported ref and stop function
 */
export function useResizeObserver(
  target: ElementTarget<HTMLElement>,
  callback: ResizeObserverCallback,
  options?: ResizeObserverOptions,
): UseResizeObserverReturn {
  const isSupported = ref(typeof window !== 'undefined' && 'ResizeObserver' in window)

  const stop = watchElementTarget(target, (el) => {
    if (!isSupported.value)
      return

    const observer = new ResizeObserver(callback)
    observer.observe(el, options)

    return () => {
      observer.disconnect()
    }
  })

  return { isSupported, stop }
}
