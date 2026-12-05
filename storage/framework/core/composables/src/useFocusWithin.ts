import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

/**
 * Reactive state of whether focus is contained within the target element.
 *
 * @param target - The target element (raw element, Ref, or getter)
 * @returns focused - true when focus is within the element or its descendants
 */
export function useFocusWithin(target: ElementTarget<HTMLElement>): { focused: Ref<boolean> } {
  const focused = ref(false)

  watchElementTarget(
    target,
    (el) => {
      const onFocusIn = (): void => { focused.value = true }
      const onFocusOut = (e: FocusEvent): void => {
        // Only set false if the new focus target is outside the element
        if (!el.contains(e.relatedTarget as Node))
          focused.value = false
      }

      el.addEventListener('focusin', onFocusIn, { passive: true })
      el.addEventListener('focusout', onFocusOut)

      if (typeof document !== 'undefined' && document.activeElement && el.contains(document.activeElement))
        focused.value = true

      return () => {
        el.removeEventListener('focusin', onFocusIn)
        el.removeEventListener('focusout', onFocusOut as EventListener)
        focused.value = false
      }
    },
    {
      onNull: () => {
        focused.value = false
      },
    },
  )

  return { focused }
}
