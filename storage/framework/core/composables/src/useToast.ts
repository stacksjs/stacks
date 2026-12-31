import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

export type ToastTone = 'default' | 'success' | 'warning' | 'error'

export interface ToastItem {
  id: number
  message: string
  tone: ToastTone
  durationMs: number
}

export interface UseToastReturn {
  toasts: Ref<ToastItem[]>
  show: (message: string, tone?: ToastTone, durationMs?: number) => void
  dismiss: (id: number) => void
  dispose: () => void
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
export function useToast(maxVisible = 3): UseToastReturn {
  const toasts = ref<ToastItem[]>([])
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  const cap = Math.max(1, Math.floor(maxVisible))
  let disposed = false

  function clearToastTimer(id: number): void {
    const timer = timers.get(id)

    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(id)
    }
  }

  function dismiss(id: number): void {
    clearToastTimer(id)
    toasts.value = toasts.value.filter(item => item.id !== id)
  }

  function push(item: ToastItem): void {
    if (disposed)
      return

    const kept = cap <= 1 ? [] : toasts.value.slice(-(cap - 1))
    // Clear timers for evicted toasts
    const keptIds = new Set(kept.map(t => t.id))

    for (const existing of toasts.value) {
      if (!keptIds.has(existing.id))
        clearToastTimer(existing.id)
    }

    toasts.value = [...kept, item]

    if (item.durationMs > 0) {
      const timer = setTimeout(() => {
        timers.delete(item.id)
        dismiss(item.id)
      }, item.durationMs)
      timers.set(item.id, timer)
    }
  }

  const listener = ((event: CustomEvent<ToastItem>) => {
    if (event.detail?.message)
      push(event.detail)
  }) as EventListener

  if (typeof globalThis.addEventListener === 'function')
    globalThis.addEventListener(DEFAULT_TOAST_EVENT, listener)

  function dispose(): void {
    if (disposed)
      return

    disposed = true
    if (typeof globalThis.removeEventListener === 'function')
      globalThis.removeEventListener(DEFAULT_TOAST_EVENT, listener)
    for (const timer of timers.values())
      clearTimeout(timer)
    timers.clear()
  }

  try {
    onUnmounted(dispose)
  }
  catch {
    // Not in a component context
  }

  return {
    toasts,
    show: (message, tone = 'default', durationMs = 3600) => dispatchToast(message, tone, durationMs),
    dismiss,
    dispose,
  }
}
