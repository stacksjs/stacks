import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref, watch } from '@stacksjs/stx'
import type { MaybeRef } from './_shared'
import { unref } from './_shared'

interface ScrollLockEntry {
  count: number
  originalOverflow: string
}

const lockRegistry = new WeakMap<HTMLElement, ScrollLockEntry>()

/**
 * Reactive scroll lock.
 * Returns a writable ref: set to true to lock scrolling, false to unlock.
 * Uses a shared reference count per element so nested overlays restore the
 * original `overflow` style only when the last lock releases.
 *
 * @param element - Target element to lock (defaults to document.body)
 */
export function useScrollLock(element?: MaybeRef<HTMLElement | null>): Ref<boolean> {
  const isLocked = ref(false)
  let lockedEl: HTMLElement | null = null

  function getElement(): HTMLElement | null {
    if (element) {
      return unref(element)
    }
    if (typeof document !== 'undefined') {
      return document.body
    }
    return null
  }

  function lock(): void {
    const el = getElement()
    if (!el || lockedEl === el)
      return

    if (lockedEl && lockedEl !== el)
      unlock()

    const existing = lockRegistry.get(el)
    if (existing) {
      existing.count += 1
    }
    else {
      lockRegistry.set(el, {
        count: 1,
        originalOverflow: el.style.overflow,
      })
      el.style.overflow = 'hidden'
    }
    lockedEl = el
  }

  function unlock(): void {
    const el = lockedEl
    if (!el)
      return
    lockedEl = null

    const entry = lockRegistry.get(el)
    if (!entry)
      return
    entry.count -= 1
    if (entry.count <= 0) {
      el.style.overflow = entry.originalOverflow
      lockRegistry.delete(el)
    }
  }

  watch(isLocked, (val) => {
    if (val) {
      lock()
    }
    else {
      unlock()
    }
  }, { flush: 'sync' })

  try {
    onUnmounted(() => {
      unlock()
    })
  }
  catch {
    // Not in a component context
  }

  return isLocked
}
