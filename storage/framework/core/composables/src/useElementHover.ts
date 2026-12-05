import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

/**
 * Reactive element hover state.
 *
 * @param target - The target element (raw element, Ref, or getter)
 * @returns A ref that is true when the element is being hovered
 */
export function useElementHover(target: ElementTarget<HTMLElement>): Ref<boolean> {
  const isHovered = ref(false)

  watchElementTarget(
    target,
    (el) => {
      const onEnter = (): void => { isHovered.value = true }
      const onLeave = (): void => { isHovered.value = false }

      el.addEventListener('mouseenter', onEnter, { passive: true })
      el.addEventListener('mouseleave', onLeave, { passive: true })

      return () => {
        el.removeEventListener('mouseenter', onEnter)
        el.removeEventListener('mouseleave', onLeave)
        isHovered.value = false
      }
    },
    {
      onNull: () => {
        isHovered.value = false
      },
    },
  )

  return isHovered
}
