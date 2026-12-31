import { state } from '@stacksjs/stx'

/**
 * Lightweight global toast notification system for the dashboard.
 *
 * Why this exists: every commerce/CMS composable was swallowing fetch
 * failures with `console.error`, which is invisible to the user — they'd
 * click "Save" and see nothing happen. `pushToast()` surfaces the result
 * via the `<ToastList>` rendered in the dashboard layout.
 *
 * Usage from a composable:
 *
 *   try { ... }
 *   catch (err) {
 *     pushToast('error', 'Failed to save customer', { detail: String(err) })
 *   }
 *
 * Usage from a `<script client>` block: import `useToasts` and call
 * `pushToast(...)` directly.
 *
 * The store is a `state()` signal so templates can iterate it with
 * `@foreach(toasts() as toast)` and stay reactive. Toasts live in
 * memory only — they intentionally do NOT persist across reloads,
 * since stale "Failed to save 30 minutes ago" messages would be
 * worse than no message.
 */

export type ToastType = 'success' | 'error' | 'warning' | 'info'

export interface Toast {
  readonly id: number
  readonly type: ToastType
  readonly title: string
  /** Secondary line — typically the underlying error message. */
  readonly detail?: string
  /** Auto-dismiss in ms. 0 = sticky (user must dismiss). */
  readonly durationMs: number
  /** Wall-clock timestamp at push time, for ordering / display. */
  readonly createdAt: number
}

export interface PushToastOptions {
  detail?: string
  /** Override the default auto-dismiss duration (ms). 0 to make sticky. */
  durationMs?: number
  /** Allow pushing an identical active toast without deduplicating. */
  allowDuplicate?: boolean
}

const MAX_VISIBLE_TOASTS = 5
const MIN_RESUME_MS = 500

interface ToastTimerMeta {
  remainingMs: number
  startedAt: number | null
  pausedByUser: boolean
}

function createDashboardToastStore() {
  return {
    toasts: state<Toast[]>([]),
    nextId: 1,
    timers: new Map<number, ReturnType<typeof setTimeout>>(),
    meta: new Map<number, ToastTimerMeta>(),
    visibilityListener: undefined as (() => void) | undefined,
  }
}

type DashboardToastStore = ReturnType<typeof createDashboardToastStore>

const dashboardGlobal = globalThis as typeof globalThis & {
  __stacksDashboardToastStore?: DashboardToastStore
}

// Client components are compiled into independent bundles. Keeping the store
// on globalThis makes every bundle observe the same signal while preserving it
// across hot-module reloads.
const toastStore = dashboardGlobal.__stacksDashboardToastStore
  ??= createDashboardToastStore()
if (!toastStore.timers)
  toastStore.timers = new Map()
if (!toastStore.meta)
  toastStore.meta = new Map()
const toasts = toastStore.toasts

// Errors get longer dwell because a user might need to read & screenshot.
// Success is short — it's just a "yep, that worked" pat on the back.
const DEFAULT_DURATION_MS: Record<ToastType, number> = {
  success: 4000,
  info: 4000,
  warning: 6000,
  error: 8000,
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

function clearToastTimer(id: number, deleteMeta = false): void {
  const handle = toastStore.timers.get(id)

  if (handle !== undefined) {
    clearTimeout(handle)
    toastStore.timers.delete(id)
  }

  if (deleteMeta)
    toastStore.meta.delete(id)
}

function snapshotRemainingMs(id: number): number {
  const m = toastStore.meta.get(id)
  if (!m)
    return 0

  if (m.startedAt !== null) {
    const elapsed = Math.max(0, Date.now() - m.startedAt)
    m.remainingMs = Math.max(MIN_RESUME_MS, m.remainingMs - elapsed)
    m.startedAt = null
  }

  return m.remainingMs
}

function scheduleToastDismiss(id: number, durationMs: number): void {
  clearToastTimer(id)

  if (durationMs <= 0) {
    toastStore.meta.set(id, { remainingMs: 0, startedAt: null, pausedByUser: false })
    return
  }

  const existingMeta = toastStore.meta.get(id)
  const meta: ToastTimerMeta = {
    remainingMs: durationMs,
    startedAt: null,
    pausedByUser: existingMeta?.pausedByUser ?? false,
  }
  toastStore.meta.set(id, meta)
  if (meta.pausedByUser || isDocumentHidden() || typeof globalThis.setTimeout !== 'function')
    return

  meta.startedAt = Date.now()
  const handle = globalThis.setTimeout(() => dismissToast(id), meta.remainingMs)
  toastStore.timers.set(id, handle)
}

function handleToastVisibilityChange(): void {
  if (isDocumentHidden()) {
    for (const [id] of toastStore.meta) {
      snapshotRemainingMs(id)
      clearToastTimer(id)
    }

    return
  }

  for (const [id, meta] of toastStore.meta) {
    if (!meta.pausedByUser && meta.remainingMs > 0 && !toastStore.timers.has(id))
      scheduleToastDismiss(id, meta.remainingMs)
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  if (toastStore.visibilityListener)
    document.removeEventListener('visibilitychange', toastStore.visibilityListener)
  toastStore.visibilityListener = handleToastVisibilityChange
  document.addEventListener('visibilitychange', handleToastVisibilityChange)
}

export function pushToast(type: ToastType, title: string, opts: PushToastOptions = {}): number {
  const durationMs = opts.durationMs ?? DEFAULT_DURATION_MS[type]

  if (!opts.allowDuplicate) {
    const duplicate = toasts().find(
      item => item.type === type && item.title === title && (item.detail ?? '') === (opts.detail ?? ''),
    )

    if (duplicate) {
      scheduleToastDismiss(duplicate.id, durationMs)
      return duplicate.id
    }
  }

  const id = toastStore.nextId++
  const toast: Toast = {
    id,
    type,
    title,
    detail: opts.detail,
    durationMs,
    createdAt: Date.now(),
  }
  toasts.update((arr) => {
    const next = [...arr, toast]

    if (next.length > MAX_VISIBLE_TOASTS) {
      const evicted = next.slice(0, next.length - MAX_VISIBLE_TOASTS)
      for (const old of evicted)
        clearToastTimer(old.id, true)
      return next.slice(-MAX_VISIBLE_TOASTS)
    }

    return next
  })

  scheduleToastDismiss(id, durationMs)

  return id
}

export function pauseToast(id: number): void {
  const existing = toasts().find(t => t.id === id)
  if (!existing || existing.durationMs <= 0)
    return

  if (!toastStore.meta.has(id))
    toastStore.meta.set(id, { remainingMs: existing.durationMs, startedAt: null, pausedByUser: true })
  snapshotRemainingMs(id)
  const meta = toastStore.meta.get(id)
  if (meta)
    meta.pausedByUser = true
  clearToastTimer(id)
}

export function resumeToast(id: number): void {
  const existing = toasts().find(t => t.id === id)
  if (!existing || existing.durationMs <= 0)
    return

  const meta = toastStore.meta.get(id)

  if (meta) {
    meta.pausedByUser = false
    scheduleToastDismiss(id, Math.max(MIN_RESUME_MS, meta.remainingMs))
  }
  else {
    scheduleToastDismiss(id, existing.durationMs)
  }
}

export function dismissToast(id: number): void {
  clearToastTimer(id, true)
  toasts.update(arr => arr.filter(t => t.id !== id))
}

export function clearAllToasts(): void {
  for (const id of [...toastStore.timers.keys()])
    clearToastTimer(id, true)
  toastStore.meta.clear()
  toasts.set([])
}

export function useToasts() {
  return {
    toasts,
    pushToast,
    pauseToast,
    resumeToast,
    dismissToast,
    clearAllToasts,
  }
}
