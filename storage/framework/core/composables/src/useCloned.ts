import type { Ref } from '@stacksjs/stx'
import { ref, watch } from '@stacksjs/stx'
import { cloneSnapshot } from './_shared'

export interface UseClonedOptions<T> {
  clone?: (val: T) => T
}

export interface UseClonedReturn<T> {
  cloned: Ref<T>
  sync: () => void
}

/**
 * Deep clone a ref value. Returns a cloned ref that syncs when the source changes.
 *
 * @param source - The source ref to clone
 * @param options - Optional custom clone function
 */
export function useCloned<T>(source: Ref<T>, options: UseClonedOptions<T> = {}): UseClonedReturn<T> {
  const cloneFn = options.clone ?? cloneSnapshot

  const cloned = ref<T>(cloneFn(source.value)) as Ref<T>

  function sync(): void {
    cloned.value = cloneFn(source.value)
  }

  watch(source, () => {
    sync()
  })

  return { cloned, sync }
}
