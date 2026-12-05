import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseMutationObserverReturn {
  isSupported: Ref<boolean>
  stop: () => void
}

/**
 * Reactive MutationObserver.
 * Observes the target element and calls the callback when mutations occur.
 *
 * @param target - The element to observe (raw element, Ref, or getter)
 * @param callback - MutationCallback
 * @param options - MutationObserverInit options
 * @returns isSupported ref and stop function
 */
export function useMutationObserver(
  target: ElementTarget<HTMLElement>,
  callback: MutationCallback,
  options?: MutationObserverInit,
): UseMutationObserverReturn {
  const isSupported = ref(typeof window !== 'undefined' && 'MutationObserver' in window)

  const stop = watchElementTarget(target, (el) => {
    if (!isSupported.value)
      return

    const observer = new MutationObserver(callback)
    observer.observe(el, options ?? { childList: true, subtree: true })

    return () => {
      observer.disconnect()
    }
  })

  return { isSupported, stop }
}
