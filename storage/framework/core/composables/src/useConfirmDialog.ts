import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'
import { createEventHook } from './createEventHook'

export type ConfirmDialogResult<C = unknown> =
  | { data?: C, isCanceled: false }
  | { data?: undefined, isCanceled: true }

export interface UseConfirmDialogReturn<T = unknown, C = unknown> {
  /** Whether the dialog is currently revealed */
  isRevealed: Ref<boolean>
  /** Reveal the dialog, optionally passing data */
  reveal: (data?: T) => Promise<ConfirmDialogResult<C>>
  /** Confirm the dialog, optionally passing result data */
  confirm: (data?: C) => void
  /** Cancel the dialog */
  cancel: () => void
  /** Hook called when confirm is invoked */
  onConfirm: (fn: (data?: C) => void) => { off: () => void }
  /** Hook called when cancel is invoked */
  onCancel: (fn: () => void) => { off: () => void }
  /** Hook called when reveal is invoked */
  onReveal: (fn: (data?: T) => void) => { off: () => void }
}

/**
 * Create a confirm dialog composable with reveal/confirm/cancel flow.
 */
export function useConfirmDialog<T = unknown, C = unknown>(): UseConfirmDialogReturn<T, C> {
  const isRevealed = ref(false) as Ref<boolean>
  const confirmHook = createEventHook<C | undefined>()
  const cancelHook = createEventHook<void>()
  const revealHook = createEventHook<T | undefined>()

  let resolvePromise: ((_result: ConfirmDialogResult<C>) => void) | null = null

  function reveal(data?: T): Promise<ConfirmDialogResult<C>> {
    isRevealed.value = true
    revealHook.trigger(data)

    return new Promise<ConfirmDialogResult<C>>((resolve) => {
      resolvePromise = resolve
    })
  }

  function confirm(data?: C): void {
    isRevealed.value = false
    confirmHook.trigger(data)
    resolvePromise?.({ data, isCanceled: false })
    resolvePromise = null
  }

  function cancel(): void {
    isRevealed.value = false
    cancelHook.trigger(undefined as void)
    resolvePromise?.({ isCanceled: true })
    resolvePromise = null
  }

  return {
    isRevealed,
    reveal,
    confirm,
    cancel,
    onConfirm: confirmHook.on,
    onCancel: cancelHook.on,
    onReveal: revealHook.on,
  }
}
