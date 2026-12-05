import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { watchElementTarget } from './_dom-target'

export interface UseMousePressedReturn {
  pressed: Ref<boolean>
  sourceType: Ref<'mouse' | 'touch' | null>
}

/**
 * Reactive mouse/touch pressed state.
 */
export function useMousePressed(target?: ElementTarget<HTMLElement | Window>): UseMousePressedReturn {
  const pressed = ref(false)
  const sourceType = ref<'mouse' | 'touch' | null>(null) as Ref<'mouse' | 'touch' | null>

  if (typeof window === 'undefined')
    return { pressed, sourceType }

  const resolvedTarget: ElementTarget<HTMLElement | Window> = target === undefined ? window : target

  watchElementTarget(resolvedTarget, (el) => {
    const onMouseDown = (): void => {
      pressed.value = true
      sourceType.value = 'mouse'
    }

    const onTouchStart = (): void => {
      pressed.value = true
      sourceType.value = 'touch'
    }

    const onUp = (): void => {
      pressed.value = false
    }

    el.addEventListener('mousedown', onMouseDown, { passive: true })
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    window.addEventListener('mouseup', onUp, { passive: true })
    window.addEventListener('touchend', onUp, { passive: true })
    window.addEventListener('touchcancel', onUp, { passive: true })

    return () => {
      el.removeEventListener('mousedown', onMouseDown)
      el.removeEventListener('touchstart', onTouchStart)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('touchend', onUp)
      window.removeEventListener('touchcancel', onUp)
      pressed.value = false
    }
  })

  return { pressed, sourceType }
}
