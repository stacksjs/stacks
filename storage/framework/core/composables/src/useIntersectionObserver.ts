import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseIntersectionObserverReturn {
  isSupported: Ref<boolean>
  stop: () => void
}

/**
 * Reactive IntersectionObserver.
 * Observes the target element and calls the callback when intersection changes.
 *
 * @param target - The element to observe (raw element, Ref, or getter)
 * @param callback - IntersectionObserverCallback
 * @param options - IntersectionObserverInit options
 * @returns isSupported ref and stop function
 */
export function useIntersectionObserver(
  target: ElementTarget<HTMLElement>,
  callback: IntersectionObserverCallback,
  options?: IntersectionObserverInit,
): UseIntersectionObserverReturn {
  const isSupported = ref(typeof window !== 'undefined' && 'IntersectionObserver' in window)

  const stop = watchElementTarget(target, (el) => {
    if (!isSupported.value)
      return

    const observer = new IntersectionObserver(callback, options)
    observer.observe(el)

    return () => {
      observer.disconnect()
    }
  })

  return { isSupported, stop }
}
