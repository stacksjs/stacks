import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'
import { defaultDocument, defaultWindow } from './_shared'

export interface UseInfiniteScrollOptions {
  /** Distance in pixels from the bottom to trigger. Default: 100 */
  distance?: number
  /** Direction to detect. Default: 'bottom' */
  direction?: 'top' | 'bottom' | 'left' | 'right'
}

/**
 * Infinite scroll detection.
 * Calls the `onLoadMore` callback when the user scrolls near the edge.
 */
export function useInfiniteScroll(
  target: ElementTarget<HTMLElement | Window>,
  onLoadMore: () => void | Promise<void>,
  options: UseInfiniteScrollOptions = {},
): { isLoading: Ref<boolean> } {
  const { distance = 100, direction = 'bottom' } = options
  const isLoading = ref(false)

  watchElementTarget(target, (el) => {
    const win = defaultWindow()
    const doc = defaultDocument()
    let active = true

    const handler = async (): Promise<void> => {
      if (!active || isLoading.value)
        return

      let shouldLoad = false

      if ((win && el === win) || (doc && el === doc.documentElement)) {
        const scrollTop = (win?.scrollY ?? 0) || (doc?.documentElement?.scrollTop ?? 0)
        const scrollHeight = doc?.documentElement?.scrollHeight ?? 0
        const clientHeight = win?.innerHeight ?? doc?.documentElement?.clientHeight ?? 0

        if (direction === 'bottom')
          shouldLoad = scrollHeight - scrollTop - clientHeight <= distance
        else if (direction === 'top')
          shouldLoad = scrollTop <= distance
      }
      else {
        const element = el as HTMLElement
        if (direction === 'bottom')
          shouldLoad = element.scrollHeight - element.scrollTop - element.clientHeight <= distance
        else if (direction === 'top')
          shouldLoad = element.scrollTop <= distance
        else if (direction === 'right')
          shouldLoad = element.scrollWidth - element.scrollLeft - element.clientWidth <= distance
        else if (direction === 'left')
          shouldLoad = element.scrollLeft <= distance
      }

      if (shouldLoad) {
        isLoading.value = true

        try {
          await onLoadMore()
        }
        finally {
          isLoading.value = false
        }
      }
    }

    const scrollTarget = (doc && el === doc.documentElement && win) ? win : el
    scrollTarget.addEventListener('scroll', handler, { passive: true })

    return () => {
      active = false
      scrollTarget.removeEventListener('scroll', handler)
    }
  })

  return { isLoading }
}
