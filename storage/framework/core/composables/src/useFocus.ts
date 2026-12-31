import type { Ref } from '@stacksjs/stx'
import { ref, watch } from '@stacksjs/stx'
import type { ElementTarget } from './_dom-target'
import { resolveElementTarget, watchElementTarget } from './_dom-target'

export interface UseFocusOptions {
  /** Focus the element on creation. Default: false */
  initialValue?: boolean
}

export interface UseFocusReturn {
  /** Whether the element is focused */
  focused: Ref<boolean>
  /** Programmatically focus the target element */
  focus: () => void
  /** Programmatically blur the target element */
  blur: () => void
}

/**
 * Reactive element focus state.
 * Setting `focused.value = true` (or calling `focus()`) focuses the element,
 * and setting `focused.value = false` (or calling `blur()`) blurs it.
 */
export function useFocus(
  target: ElementTarget<HTMLElement>,
  options: UseFocusOptions = {},
): UseFocusReturn {
  const { initialValue = false } = options
  const focused = ref(initialValue)
  let syncingFromEvent = false

  watchElementTarget(
    target,
    (el) => {
      const onFocus = (): void => {
        syncingFromEvent = true
        focused.value = true
        syncingFromEvent = false
      }
      const onBlur = (): void => {
        syncingFromEvent = true
        focused.value = false
        syncingFromEvent = false
      }

      el.addEventListener('focus', onFocus, { passive: true })
      el.addEventListener('blur', onBlur, { passive: true })

      // Check if already focused (SSR-guarded)
      if (typeof document !== 'undefined' && document.activeElement === el) {
        syncingFromEvent = true
        focused.value = true
        syncingFromEvent = false
      }

      // Apply initial focus or pending focused state when element mounts
      if (initialValue || focused.value)
        el.focus()

      return () => {
        el.removeEventListener('focus', onFocus)
        el.removeEventListener('blur', onBlur)
      }
    },
    {
      onNull: () => {
        syncingFromEvent = true
        focused.value = false
        syncingFromEvent = false
      },
    },
  )

  // Watch focused to programmatically focus/blur
  watch(focused, (val) => {
    if (syncingFromEvent)
      return

    const element = resolveElementTarget(target)
    if (!element)
      return

    if (val)
      element.focus()
    else
      element.blur()
  }, { flush: 'sync' })

  function focus(): void {
    if (focused.value) {
      resolveElementTarget(target)?.focus()
    }
    else {
      focused.value = true
    }
  }

  function blur(): void {
    if (!focused.value) {
      resolveElementTarget(target)?.blur()
    }
    else {
      focused.value = false
    }
  }

  return { focused, focus, blur }
}
