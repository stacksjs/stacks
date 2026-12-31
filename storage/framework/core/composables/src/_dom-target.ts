import { onUnmounted, watch } from '@stacksjs/stx'
import type { MaybeRefOrGetter } from './_shared'
import { isRef, noop, toValue } from './_shared'

export type ElementTarget<T = HTMLElement> = MaybeRefOrGetter<T | null | undefined>

function unwrapRaw<T>(val: T): T {
  let current: unknown = val

  while (current !== null && typeof current === 'object') {
    const raw = (current as { __v_raw?: unknown }).__v_raw
    if (!raw || raw === current)
      break

    current = raw
  }

  return current as T
}

export function resolveElementTarget<T>(target: ElementTarget<T>): T | null | undefined {
  const plain = unwrapRaw(toValue(target))
  if (plain && typeof plain === 'object' && '$el' in (plain as Record<string, unknown>))
    return unwrapRaw((plain as unknown as { $el: T }).$el)

  return plain
}

export interface WatchElementTargetOptions {
  /** Called whenever the resolved target becomes `null` or `undefined` (after previous cleanup runs). */
  onNull?: () => void
}

/**
 * Watch a DOM element target (raw element, template `Ref`, or getter) and run
 * `setup(el)` whenever the target mounts or changes.
 *
 * Cleans up the previous target's listeners/observers before attaching to a new
 * target, and cleans up everything on `onUnmounted` or when the returned `stop`
 * function is invoked.
 */
export function watchElementTarget<T>(
  target: ElementTarget<T>,
  setup: (el: T) => (() => void) | void,
  options?: WatchElementTargetOptions,
): () => void {
  let cleanup: () => void = noop
  let stopped = false
  let initialized = false
  let currentEl: T | null | undefined

  const runCleanup = (): void => {
    const fn = cleanup
    cleanup = noop
    fn()
  }

  const apply = (next: T | null | undefined): void => {
    if (stopped)
      return
    if (initialized && next === currentEl)
      return

    initialized = true
    currentEl = next
    runCleanup()

    if (next != null) {
      const nextCleanup = setup(next)
      cleanup = typeof nextCleanup === 'function' ? nextCleanup : noop
    }
    else {
      options?.onNull?.()
    }
  }

  let stopWatch: () => void = noop

  if (isRef(target)) {
    stopWatch = watch(
      target,
      (val) => {
        apply(resolveElementTarget(val as ElementTarget<T>))
      },
      { immediate: true, flush: 'sync' },
    )
    // Fallback when a mocked `watch` does not execute `{ immediate: true }` synchronously
    if (!initialized)
      apply(resolveElementTarget(target))
  }
  else if (typeof target === 'function') {
    stopWatch = watch(
      target as () => T | null | undefined,
      (val) => {
        apply(resolveElementTarget(val as ElementTarget<T>))
      },
      { immediate: true, flush: 'sync' },
    )
    if (!initialized)
      apply(resolveElementTarget(target))
  }
  else {
    apply(resolveElementTarget(target))
  }

  const stop = (): void => {
    if (stopped)
      return

    stopped = true
    stopWatch()
    stopWatch = noop
    runCleanup()
  }

  try {
    onUnmounted(stop)
  }
  catch {
    // Not in a component context
  }

  return stop
}
