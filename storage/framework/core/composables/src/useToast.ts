import type { Ref } from '@stacksjs/stx'
import { ref } from '@stacksjs/stx'

export type ToastTone = 'default' | 'success' | 'warning' | 'error'

export interface ToastItem {
  id: number
  message: string
  tone: ToastTone
  durationMs: number
}

const DEFAULT_TOAST_EVENT = 'stacks:toast'
let nextId = 1

export function dispatchToast(message: string, tone: ToastTone = 'default', durationMs = 3600): void {
  const clean = String(message ?? '').trim()
  if (!clean || typeof globalThis.dispatchEvent !== 'function')
    return
  globalThis.dispatchEvent(new CustomEvent<ToastItem>(DEFAULT_TOAST_EVENT, {
    detail: { id: nextId++, message: clean, tone, durationMs },
  }))
}

/**
 * Reactive global toast queue backed by a lightweight CustomEvent bus.
 */
export function useToast(maxVisible = 3): {
  toasts: Ref<ToastItem[]>
  show: (message: string, tone?: ToastTone, durationMs?: number) => void
  dismiss: (id: number) => void
} {
  const toasts = ref<ToastItem[]>([])

  function dismiss(id: number): void {
    toasts.value = toasts.value.filter(item => item.id !== id)
  }

  function push(item: ToastItem): void {
    toasts.value = [...toasts.value.slice(-(maxVisible - 1)), item]
    if (item.durationMs > 0)
      setTimeout(() => dismiss(item.id), item.durationMs)
  }

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener(DEFAULT_TOAST_EVENT, ((event: CustomEvent<ToastItem>) => {
      if (event.detail?.message)
        push(event.detail)
    }) as EventListener)
  }

  return {
    toasts,
    show: (message, tone = 'default', durationMs = 3600) => dispatchToast(message, tone, durationMs),
    dismiss,
  }
}
