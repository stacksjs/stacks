import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { resolveElementTarget, watchElementTarget } from './_dom-target'

export interface UsePointerLockReturn {
  isSupported: Ref<boolean>
  isLocked: Ref<boolean>
  lock: (target?: HTMLElement) => Promise<void>
  unlock: () => void
  element: Ref<Element | null>
}

/**
 * Reactive Pointer Lock API.
 */
export function usePointerLock(
  target?: ElementTarget<HTMLElement>,
): UsePointerLockReturn {
  const isSupported = ref(typeof document !== 'undefined' && 'pointerLockElement' in document)
  const isLocked = ref(false)
  const element = ref<Element | null>(null) as Ref<Element | null>

  if (typeof document !== 'undefined') {
    const handler = (): void => {
      isLocked.value = !!document.pointerLockElement
      element.value = document.pointerLockElement
    }

    document.addEventListener('pointerlockchange', handler)
    document.addEventListener('pointerlockerror', handler)

    try {
      onUnmounted(() => {
        document.removeEventListener('pointerlockchange', handler)
        document.removeEventListener('pointerlockerror', handler)
      })
    }
    catch {
      // Not in a component context
    }

    if (target !== undefined) {
      watchElementTarget(target, (el) => {
        return () => {
          if (typeof document !== 'undefined' && document.pointerLockElement === el)
            document.exitPointerLock()
        }
      })
    }
  }

  async function lock(el?: HTMLElement): Promise<void> {
    if (!isSupported.value || typeof document === 'undefined')
      return

    const targetEl = el ?? resolveElementTarget(target)
    if (targetEl)
      await targetEl.requestPointerLock()
  }

  function unlock(): void {
    if (!isSupported.value || typeof document === 'undefined')
      return

    if (document.pointerLockElement)
      document.exitPointerLock()
  }

  return { isSupported, isLocked, lock, unlock, element }
}
