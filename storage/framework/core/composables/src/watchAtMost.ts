import type { Ref } from '@stacksjs/stx'
import { ref, watch } from '@stacksjs/stx'

/**
 * Watch a source, but only trigger the callback at most `count` times.
 */
export function watchAtMost<T>(
  source: Ref<T>,
  callback: (value: T) => void,
  count: number,
): { stop: () => void, remaining: Ref<number> } {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
  const remaining = ref(safeCount)

  if (safeCount <= 0) {
    return { stop: () => {}, remaining }
  }

  const unwatch = watch(source, (newValue) => {
    if (remaining.value > 0) {
      remaining.value--
      if (remaining.value <= 0)
        unwatch()
      callback(newValue)
    }
  })

  return { stop: unwatch, remaining }
}
