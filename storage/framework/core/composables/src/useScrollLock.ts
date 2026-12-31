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
  let lockedEls: HTMLElement[] = []

  function getElements(): HTMLElement[] {
    if (element) {
      const target = unref(element)
      return target ? [target] : []
    }

    if (typeof document === 'undefined')
      return []

    const targets: HTMLElement[] = []
    if (document.body)
      targets.push(document.body)
    // In Arc appearance and Inset themes, `body` is already overflow:hidden and
    // scrolling happens inside the dashboard's inner scroll container.
    const innerScroll = typeof document.querySelector === 'function'
      ? document.querySelector<HTMLElement>('[data-stx-scroll="dashboard"]')
      : null
    if (innerScroll && !targets.includes(innerScroll))
      targets.push(innerScroll)
    return targets
  }

  function lock(): void {
    const targets = getElements()
    if (targets.length === 0)
      return

    if (lockedEls.length > 0)
      unlock()

    for (const el of targets) {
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
    }

    lockedEls = targets
  }

  function unlock(): void {
    if (lockedEls.length === 0)
      return

    const targets = lockedEls
    lockedEls = []

    for (const el of targets) {
      const entry = lockRegistry.get(el)
      if (!entry)
        continue

      entry.count -= 1

      if (entry.count <= 0) {
        el.style.overflow = entry.originalOverflow
        lockRegistry.delete(el)
      }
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
