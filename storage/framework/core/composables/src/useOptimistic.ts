import type { Ref } from '@stacksjs/stx'
import { computed, ref, watch } from '@stacksjs/stx'
import type { MaybeRefOrGetter } from './_shared'
import { isRef, toValue } from './_shared'

interface PendingOptimisticAction<TAction> {
  id: number
  action: TAction
}

export interface OptimisticMutateOptions<T, TAction, TResult> {
  /**
   * Derive the next authoritative state from the current base state and the
   * resolved mutation result. If omitted, commits by applying `reducer(base, action)`
   * unless the external `source` ref was updated during the mutation.
   */
  commit?: (base: T, result: TResult, action: TAction) => T
  /** Called if the mutation throws, after automatic rollback completes. */
  onError?: (error: Error, action: TAction) => void
  /** Called if the mutation succeeds, after commit completes. */
  onSuccess?: (result: TResult, action: TAction) => void
}

export interface OptimisticHandle<T> {
  /** Commit this pending optimistic update (optionally supplying the authoritative value). */
  commit: (nextAuthoritative?: T) => void
  /** Discard this pending optimistic update without affecting other in-flight actions. */
  rollback: () => void
}

export interface UseOptimisticReturn<T, TAction> {
  /** Optimistic UI state computed from authoritative state + all currently pending actions. */
  state: Ref<T>
  /** True while one or more optimistic actions are still in-flight. */
  isPending: Ref<boolean>
  /** Number of concurrent pending optimistic actions. */
  pendingCount: Ref<number>
  /** Last error thrown by a failed optimistic mutation (cleared on next mutation). */
  error: Ref<Error | null>
  /**
   * Apply `action` optimistically immediately, run `mutationFn`, commit on
   * success, and automatically roll back just this action on error.
   */
  mutate: <TResult = unknown>(
    action: TAction,
    mutationFn: () => Promise<TResult>,
    options?: OptimisticMutateOptions<T, TAction, TResult>,
  ) => Promise<TResult>
  /**
   * Manually push an optimistic action and receive `{ commit, rollback }` controls.
   */
  addOptimistic: (action: TAction) => OptimisticHandle<T>
  /** Discard every currently pending optimistic action and revert to authoritative state. */
  rollbackAll: () => void
}

/**
 * Declarative optimistic UI state composable.
 *
 * Applies optimistic updates immediately during async mutations, supports
 * concurrent overlapping actions independently, commits authoritative state on
 * success, and automatically rolls back failed actions without clobbering
 * other in-flight updates.
 *
 * @example
 * ```ts
 * const todos = ref([{ id: 1, title: 'Ship v1', done: false }])
 * const optimistic = useOptimistic(todos, (list, id: number) =>
 *   list.map(t => (t.id === id ? { ...t, done: !t.done } : t)),
 * )
 *
 * await optimistic.mutate(1, () => api.toggleTodo(1))
 * ```
 */
export function useOptimistic<T, TAction = Partial<T>>(
  source: MaybeRefOrGetter<T>,
  reducer: (state: T, action: TAction) => T,
): UseOptimisticReturn<T, TAction> {
  const sourceIsRef = isRef(source)
  const sourceIsGetter = typeof source === 'function'

  const internalBase = ref<T>(toValue(source)) as Ref<T>
  const pending = ref<PendingOptimisticAction<TAction>[]>([]) as Ref<PendingOptimisticAction<TAction>[]>
  const error = ref<Error | null>(null) as Ref<Error | null>

  let nextId = 1
  let externalUpdateVersion = 0
  let writingSource = false

  if (sourceIsRef) {
    watch(source, (next) => {
      if (writingSource)
        return
      externalUpdateVersion += 1
      internalBase.value = next as T
    })
  }

  function readBase(): T {
    if (sourceIsRef)
      return source.value
    if (sourceIsGetter)
      return (source as () => T)()
    return internalBase.value
  }

  function writeBase(next: T): void {
    internalBase.value = next
    if (sourceIsRef) {
      writingSource = true
      try {
        source.value = next
      }
      finally {
        writingSource = false
      }
    }
  }

  function removePending(id: number): boolean {
    const idx = pending.value.findIndex(item => item.id === id)
    if (idx === -1)
      return false
    pending.value = [...pending.value.slice(0, idx), ...pending.value.slice(idx + 1)]
    return true
  }

  const state = computed<T>(() => {
    let current = readBase()
    for (const item of pending.value)
      current = reducer(current, item.action)
    return current
  }) as Ref<T>

  const pendingCount = computed<number>(() => pending.value.length) as Ref<number>
  const isPending = computed<boolean>(() => pending.value.length > 0) as Ref<boolean>

  function addOptimistic(action: TAction): OptimisticHandle<T> {
    const id = nextId++
    pending.value = [...pending.value, { id, action }]

    let settled = false

    return {
      commit(nextAuthoritative?: T): void {
        if (settled) return
        settled = true
        removePending(id)
        if (nextAuthoritative !== undefined)
          writeBase(nextAuthoritative)
        else
          writeBase(reducer(readBase(), action))
      },
      rollback(): void {
        if (settled) return
        settled = true
        removePending(id)
      },
    }
  }

  async function mutate<TResult = unknown>(
    action: TAction,
    mutationFn: () => Promise<TResult>,
    options: OptimisticMutateOptions<T, TAction, TResult> = {},
  ): Promise<TResult> {
    const id = nextId++
    const versionBefore = externalUpdateVersion
    const baseBefore = readBase()
    error.value = null
    pending.value = [...pending.value, { id, action }]

    try {
      const result = await mutationFn()
      removePending(id)

      if (options.commit) {
        writeBase(options.commit(readBase(), result, action))
      }
      else {
        const externalChanged = sourceIsRef
          ? externalUpdateVersion !== versionBefore
          : (sourceIsGetter ? readBase() !== baseBefore : false)
        if (!externalChanged)
          writeBase(reducer(readBase(), action))
      }

      options.onSuccess?.(result, action)
      return result
    }
    catch (err) {
      removePending(id)
      const normalized = err instanceof Error ? err : new Error(String(err))
      error.value = normalized
      options.onError?.(normalized, action)
      throw normalized
    }
  }

  function rollbackAll(): void {
    pending.value = []
  }

  return {
    state,
    isPending,
    pendingCount,
    error,
    mutate,
    addOptimistic,
    rollbackAll,
  }
}
