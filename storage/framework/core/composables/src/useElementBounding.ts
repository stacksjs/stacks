import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { resolveElementTarget, watchElementTarget } from './_dom-target'

export interface UseElementBoundingReturn {
  x: Ref<number>
  y: Ref<number>
  top: Ref<number>
  right: Ref<number>
  bottom: Ref<number>
  left: Ref<number>
  width: Ref<number>
  height: Ref<number>
  update: () => void
}

/**
 * Reactive element bounding rect.
 * Tracks the element's position and size, updating on resize, scroll, and mutations.
 *
 * @param target - The element to observe (raw element, Ref, or getter)
 * @returns Reactive bounding rect properties and update function
 */
export function useElementBounding(
  target: ElementTarget<HTMLElement>,
): UseElementBoundingReturn {
  const x = ref(0)
  const y = ref(0)
  const top = ref(0)
  const right = ref(0)
  const bottom = ref(0)
  const left = ref(0)
  const width = ref(0)
  const height = ref(0)

  const update = (): void => {
    const el = resolveElementTarget(target)
    if (!el)
      return

    const rect = el.getBoundingClientRect()
    x.value = rect.x
    y.value = rect.y
    top.value = rect.top
    right.value = rect.right
    bottom.value = rect.bottom
    left.value = rect.left
    width.value = rect.width
    height.value = rect.height
  }

  if (typeof window !== 'undefined') {
    watchElementTarget(target, (el) => {
      const cleanups: Array<() => void> = []

      update()

      const onResize = (): void => update()
      window.addEventListener('resize', onResize, { passive: true })
      cleanups.push(() => window.removeEventListener('resize', onResize))

      const onScroll = (): void => update()
      window.addEventListener('scroll', onScroll, { passive: true })
      cleanups.push(() => window.removeEventListener('scroll', onScroll))

      if ('ResizeObserver' in window && typeof window.ResizeObserver === 'function') {
        const resizeObserver = new ResizeObserver(update)
        resizeObserver.observe(el)
        cleanups.push(() => resizeObserver.disconnect())
      }

      if ('MutationObserver' in window && typeof window.MutationObserver === 'function') {
        const mutationObserver = new MutationObserver(update)
        mutationObserver.observe(el, {
          childList: true,
          subtree: true,
          attributes: true,
        })
        cleanups.push(() => mutationObserver.disconnect())
      }

      return () => {
        for (const fn of cleanups)
          fn()
      }
    })
  }

  return { x, y, top, right, bottom, left, width, height, update }
}
