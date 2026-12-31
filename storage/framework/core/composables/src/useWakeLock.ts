import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

export interface UseWakeLockReturn {
  isSupported: Ref<boolean>
  isActive: Ref<boolean>
  request: () => Promise<void>
  release: () => Promise<void>
}

/**
 * Reactive Screen Wake Lock API.
 * Prevents the screen from dimming/locking.
 */
export function useWakeLock(): UseWakeLockReturn {
  const isSupported = ref(typeof navigator !== 'undefined' && 'wakeLock' in navigator)
  const isActive = ref(false)
  let sentinel: WakeLockSentinel | null = null
  let unmounted = false
  let requestSeq = 0

  async function release(): Promise<void> {
    requestSeq++
    const current = sentinel
    sentinel = null
    isActive.value = false

    if (current) {
      try {
        await current.release()
      }
      catch {
        // Ignore errors when sentinel was already released by the browser
      }
    }
  }

  async function request(): Promise<void> {
    if (!isSupported.value || unmounted) return

    const seq = ++requestSeq

    if (sentinel) {
      const prev = sentinel
      sentinel = null
      isActive.value = false
      await prev.release().catch(() => {})
    }

    try {
      const next = await navigator.wakeLock.request('screen')
      // If release() or unmount happened while the request was pending, immediately release
      if (unmounted || seq !== requestSeq) {
        await next.release().catch(() => {})
        return
      }

      sentinel = next
      isActive.value = true
      next.addEventListener('release', () => {
        if (sentinel === next) {
          isActive.value = false
          sentinel = null
        }
      })
    }
    catch {
      if (seq === requestSeq)
        isActive.value = false
    }
  }

  try {
    onUnmounted(() => {
      unmounted = true
      void release()
    })
  }
  catch {
    // Not in a component context
  }

  return { isSupported, isActive, request, release }
}
