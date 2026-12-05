import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseElementSizeOptions {
  initialSize?: { width: number, height: number }
}

export interface UseElementSizeReturn {
  width: Ref<number>
  height: Ref<number>
  stop: () => void
}

/**
 * Reactive element dimensions.
 * Uses ResizeObserver to track the width and height of an element.
 *
 * @param target - The element to observe (raw element, Ref, or getter)
 * @param options - Configuration with optional initial size
 * @returns Reactive width, height, and a stop function
 */
export function useElementSize(
  target: ElementTarget<HTMLElement>,
  options?: UseElementSizeOptions,
): UseElementSizeReturn {
  const width = ref(options?.initialSize?.width ?? 0)
  const height = ref(options?.initialSize?.height ?? 0)

  const isSupported = typeof window !== 'undefined' && 'ResizeObserver' in window

  const stop = watchElementTarget(target, (el) => {
    if (!isSupported)
      return

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentBoxSize) {
          const boxSize = (Array.isArray(entry.contentBoxSize)
            ? entry.contentBoxSize[0]
            : entry.contentBoxSize) as ResizeObserverSize
          width.value = boxSize.inlineSize
          height.value = boxSize.blockSize
        }
        else {
          width.value = entry.contentRect.width
          height.value = entry.contentRect.height
        }
      }
    })

    observer.observe(el)

    return () => {
      observer.disconnect()
    }
  })

  return { width, height, stop }
}
