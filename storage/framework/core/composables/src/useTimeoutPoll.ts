import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

export interface UseTimeoutPollReturn {
  isActive: Ref<boolean>
  pause: () => void
  resume: () => void
}

/**
 * Poll a function with setTimeout. Waits for the function to complete before scheduling the next.
 */
export function useTimeoutPoll(
  fn: () => Promise<void> | void,
  interval: number,
  options?: { immediate?: boolean },
): UseTimeoutPollReturn {
  const { immediate = true } = options ?? {}
  const isActive = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null
  let generation = 0

  async function poll(gen: number): Promise<void> {
    if (!isActive.value || gen !== generation) return

    try {
      await fn()
    }
    catch {
      // Swallow errors to keep polling
    }

    if (isActive.value && gen === generation)
      timer = setTimeout(() => poll(gen), interval)
  }

  function resume(): void {
    if (isActive.value) return

    isActive.value = true
    const gen = ++generation
    poll(gen)
  }

  function pause(): void {
    generation++
    isActive.value = false

    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  if (immediate)
    resume()

  try {
    onUnmounted(() => pause())
  }
  catch {
    // Not in a component context
  }

  return { isActive, pause, resume }
}
