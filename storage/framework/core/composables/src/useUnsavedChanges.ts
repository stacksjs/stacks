import type { Ref } from '@stacksjs/stx'
import { computed, onUnmounted, ref } from '@stacksjs/stx'
import type { MaybeRefOrGetter } from './_shared'
import { toValue } from './_shared'

/**
 * Any dirty-state source accepted by {@link useUnsavedChanges}:
 * - boolean Ref (e.g. `form.isDirty` from `useForm()`)
 * - getter function `() => boolean`
 * - reactive form-like object `{ isDirty: Ref<boolean> | (() => boolean) | boolean }`
 * - plain boolean
 */
export type UnsavedChangesSource =
  | MaybeRefOrGetter<boolean>
  | { readonly isDirty: MaybeRefOrGetter<boolean> }

export interface UnsavedChangesWindowLike {
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
  confirm?: (message?: string) => boolean
}

export interface UseUnsavedChangesOptions {
  /** Prompt message used by `confirmLeave()` and `beforeunload`. */
  message?: string
  /** Optional reactive/boolean toggle to temporarily enable or disable blocking. Defaults to `true`. */
  enabled?: MaybeRefOrGetter<boolean>
  /** Custom confirmation handler (defaults to `window.confirm`). */
  confirm?: (message: string) => boolean
  /** Injectable window target (for SSR/tests). Defaults to global `window`. */
  window?: UnsavedChangesWindowLike
}

export interface UseUnsavedChangesReturn {
  /** Reactive boolean indicating whether navigation/unload is currently blocked. */
  isBlocked: Ref<boolean>
  /**
   * Prompt the user before an in-app route transition.
   * Returns `true` if safe to leave (not dirty, allowed via `allowNextNavigation()`, or user confirmed).
   */
  confirmLeave: (message?: string) => boolean
  /**
   * Bypass the next navigation or unload guard check once (e.g. right before programmatic redirect after save).
   */
  allowNextNavigation: () => void
  /** Detach the `beforeunload` listener cleanly (also called automatically on unmount). */
  cleanup: () => void
}

const DEFAULT_UNSAVED_MESSAGE = 'You have unsaved changes. Are you sure you want to leave?'

function readDirty(source: UnsavedChangesSource): boolean {
  if (source !== null && typeof source === 'object' && 'isDirty' in source)
    return Boolean(toValue(source.isDirty))

  return Boolean(toValue(source))
}

/**
 * Guard against accidentally discarding unsaved changes on browser unload or
 * in-app navigation. Works directly with `useForm().isDirty`, signal getters,
 * boolean Refs, or form objects (`useUnsavedChanges(form)`).
 *
 * Completely safe in SSR/Node where `window` is undefined.
 */
export function useUnsavedChanges(
  isDirty: UnsavedChangesSource,
  options: UseUnsavedChangesOptions = {},
): UseUnsavedChangesReturn {
  const defaultMessage = options.message ?? DEFAULT_UNSAVED_MESSAGE
  const enabledOption = options.enabled ?? true
  const win: UnsavedChangesWindowLike | undefined = options.window
    ?? (typeof window !== 'undefined' ? window : undefined)

  const bypassNext = ref<boolean>(false) as Ref<boolean>
  const cleanedUp = ref<boolean>(false) as Ref<boolean>

  const isEnabled = (): boolean => !cleanedUp.value && Boolean(toValue(enabledOption))

  const computeBlocked = (): boolean => {
    if (bypassNext.value || !isEnabled())
      return false

    return readDirty(isDirty)
  }

  const reactiveBlocked = computed<boolean>(computeBlocked) as Ref<boolean>
  const isBlocked: Ref<boolean> = (typeof isDirty === 'function' || typeof enabledOption === 'function')
    ? ({
        get value(): boolean {
          return computeBlocked()
        },
      } as Ref<boolean>)
    : reactiveBlocked

  const onBeforeUnload = (event: Event): string | undefined => {
    if (!isEnabled())
      return undefined

    if (bypassNext.value) {
      bypassNext.value = false
      return undefined
    }

    if (!readDirty(isDirty))
      return undefined

    event.preventDefault()
    // Standard cross-browser trigger for the native leave-site confirmation prompt.
    try {
      ;(event as BeforeUnloadEvent).returnValue = defaultMessage
    }
    catch {
      // Some synthetic Event instances define returnValue as non-writable.
    }

    return defaultMessage
  }

  if (win)
    win.addEventListener('beforeunload', onBeforeUnload)

  function confirmLeave(message?: string): boolean {
    if (!isEnabled())
      return true

    if (bypassNext.value) {
      bypassNext.value = false
      return true
    }

    if (!readDirty(isDirty))
      return true

    const promptMessage = message ?? defaultMessage
    if (options.confirm)
      return Boolean(options.confirm(promptMessage))
    if (typeof win?.confirm === 'function')
      return Boolean(win.confirm(promptMessage))

    return false
  }

  function allowNextNavigation(): void {
    bypassNext.value = true
  }

  function cleanup(): void {
    if (cleanedUp.value)
      return

    cleanedUp.value = true
    if (win)
      win.removeEventListener('beforeunload', onBeforeUnload)
  }

  try {
    onUnmounted(() => cleanup())
  }
  catch {
    // Not in a component context
  }

  return {
    isBlocked,
    confirmLeave,
    allowNextNavigation,
    cleanup,
  }
}
