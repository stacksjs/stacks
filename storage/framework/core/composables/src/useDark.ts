import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref, watch } from '@stacksjs/stx'
import { useColorMode } from './useColorMode'

/**
 * Reactive preferred color scheme detection.
 * Returns a ref that tracks the user's OS-level dark mode preference.
 */
export function usePreferredDark(): Ref<boolean> {
  const matches = ref(false)

  if (typeof window !== 'undefined' && window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    matches.value = mq.matches
    const onChange = (e: MediaQueryListEvent) => {
      matches.value = e.matches
    }
    mq.addEventListener('change', onChange)

    try {
      onUnmounted(() => {
        mq.removeEventListener('change', onChange)
      })
    }
    catch {
      // Not in a component context
    }
  }

  return matches
}

/** Where `useDark` kept its choice before it shared `useColorMode`'s. */
const FORMER_STORAGE_KEY = 'color-scheme'

function formerChoice(): 'dark' | 'light' | undefined {
  try {
    const stored = globalThis.localStorage?.getItem(FORMER_STORAGE_KEY)
    return stored === 'dark' || stored === 'light' ? stored : undefined
  }
  catch {
    // Storage unavailable or blocked
    return undefined
  }
}

/**
 * Whether the page is dark, as a boolean to read and set.
 *
 * This is `useColorMode` seen through one question, so the two always agree:
 * it follows the system until the visitor chooses, and a choice is stored where
 * `useColorMode` finds it.
 */
export function useDark(): Ref<boolean> {
  const { mode, store } = useColorMode({ initialValue: formerChoice() ?? 'auto' })
  const isDark = ref(mode.value === 'dark')

  watch(mode, (current) => {
    isDark.value = current === 'dark'
  }, { flush: 'sync' })

  watch(isDark, (dark) => {
    // Following the system is not a choice, so it is not stored as one.
    if (dark !== (mode.value === 'dark'))
      store.value = dark ? 'dark' : 'light'
  }, { flush: 'sync' })

  return isDark
}
