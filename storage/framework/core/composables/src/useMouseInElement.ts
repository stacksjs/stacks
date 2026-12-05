import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseMouseInElementReturn {
  x: Ref<number>
  y: Ref<number>
  elementX: Ref<number>
  elementY: Ref<number>
  elementPositionX: Ref<number>
  elementPositionY: Ref<number>
  elementHeight: Ref<number>
  elementWidth: Ref<number>
  isOutside: Ref<boolean>
}

/**
 * Reactive mouse position relative to an element.
 */
export function useMouseInElement(target: ElementTarget<HTMLElement>): UseMouseInElementReturn {
  const x = ref(0)
  const y = ref(0)
  const elementX = ref(0)
  const elementY = ref(0)
  const elementPositionX = ref(0)
  const elementPositionY = ref(0)
  const elementHeight = ref(0)
  const elementWidth = ref(0)
  const isOutside = ref(true)

  if (typeof window === 'undefined')
    return { x, y, elementX, elementY, elementPositionX, elementPositionY, elementHeight, elementWidth, isOutside }

  watchElementTarget(
    target,
    (el) => {
      const handler = (event: MouseEvent): void => {
        x.value = event.pageX
        y.value = event.pageY

        const rect = el.getBoundingClientRect()
        elementPositionX.value = rect.left + (window.scrollX ?? 0)
        elementPositionY.value = rect.top + (window.scrollY ?? 0)
        elementHeight.value = rect.height
        elementWidth.value = rect.width

        elementX.value = event.pageX - elementPositionX.value
        elementY.value = event.pageY - elementPositionY.value

        isOutside.value = elementX.value < 0
          || elementY.value < 0
          || elementX.value > elementWidth.value
          || elementY.value > elementHeight.value
      }

      window.addEventListener('mousemove', handler, { passive: true })

      return () => {
        window.removeEventListener('mousemove', handler)
        isOutside.value = true
      }
    },
    {
      onNull: () => {
        isOutside.value = true
      },
    },
  )

  return { x, y, elementX, elementY, elementPositionX, elementPositionY, elementHeight, elementWidth, isOutside }
}
