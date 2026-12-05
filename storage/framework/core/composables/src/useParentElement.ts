import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

/**
 * Get the parent element of a given element reactively.
 */
export function useParentElement(element?: ElementTarget<HTMLElement>): Ref<HTMLElement | null> {
  const parent = ref<HTMLElement | null>(null) as Ref<HTMLElement | null>

  watchElementTarget(
    element,
    (el) => {
      parent.value = el.parentElement ?? null
    },
    {
      onNull: () => {
        parent.value = null
      },
    },
  )

  return parent
}
