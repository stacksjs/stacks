import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

export interface PollDocumentLike {
  readonly visibilityState: DocumentVisibilityState
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
}

export interface UsePollOptions {
  /** Start polling immediately on creation. Defaults to `true`. */
  immediate?: boolean
  /**
   * Automatically pause polling when `document.visibilityState === 'hidden'`
   * and resume/trigger when the tab becomes `'visible'` again. Defaults to `true`.
   */
  pauseOnHidden?: boolean
  /**
   * Enable exponential backoff on consecutive callback errors. Defaults to `false`.
   */
  backoff?: boolean
  /**
   * Multiplier applied per consecutive error when `backoff` is enabled. Defaults to `2`.
   */
  backoffFactor?: number
  /**
   * Maximum delay (ms) between retries when `backoff` is enabled.
   * Defaults to `Math.max(intervalMs * 32, 60_000)`.
   */
  maxIntervalMs?: number
  /** Optional error hook called whenever `callback` throws/rejects. */
  onError?: (error: unknown, errorCount: number) => void
  /** Injectable document target (for SSR/tests). Defaults to global `document`. */
  document?: PollDocumentLike
}

export interface UsePollReturn {
  /** Whether the poller is actively running (false when paused, stopped, or hidden). */
  isPolling: Ref<boolean>
  /** Number of consecutive errors since the last successful poll. */
  errorCount: Ref<number>
  /** Pause polling until `resume()` is called. */
  pause: () => void
  /** Resume polling (or start if `immediate: false`). */
  resume: () => void
  /** Run the poll callback immediately and reset the next scheduled interval. */
  trigger: () => Promise<void>
  /** Permanently stop polling and detach all listeners. */
  stop: () => void
}

/**
 * Visibility-aware polling composable with optional exponential error backoff.
 *
 * Waits for each `callback()` execution to settle before scheduling the next
 * tick, so slow network calls never overlap.
 */
export function usePoll(
  callback: () => Promise<void> | void,
  intervalMs: number,
  options: UsePollOptions = {},
): UsePollReturn {
  const {
    immediate = true,
    pauseOnHidden = true,
    backoff = false,
    backoffFactor = 2,
    maxIntervalMs = Math.max(intervalMs * 32, 60_000),
    onError,
  } = options

  const doc: PollDocumentLike | undefined = options.document
    ?? (typeof document !== 'undefined' ? document : undefined)

  const isPolling = ref<boolean>(false) as Ref<boolean>
  const errorCount = ref<number>(0) as Ref<number>

  let timer: ReturnType<typeof setTimeout> | null = null
  let generation = 0
  let stopped = false
  let userPaused = !immediate
  let pausedByVisibility = false

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function nextDelay(): number {
    if (!backoff || errorCount.value <= 0)
      return intervalMs
    const computed = intervalMs * (backoffFactor ** errorCount.value)
    return Math.min(Math.max(intervalMs, maxIntervalMs), computed)
  }

  let active: Promise<void> | null = null

  async function runCallback(): Promise<void> {
    try {
      await callback()
      if (!stopped) errorCount.value = 0
    }
    catch (err) {
      if (stopped) return
      errorCount.value += 1
      onError?.(err, errorCount.value)
    }
  }

  function runOnce(): Promise<void> {
    active ??= runCallback().finally(() => { active = null })
    return active
  }

  async function executeAndSchedule(gen: number): Promise<void> {
    if (stopped || userPaused || pausedByVisibility || gen !== generation)
      return

    await runOnce()

    if (stopped || userPaused || pausedByVisibility || gen !== generation)
      return

    clearTimer()
    const delay = nextDelay()
    timer = setTimeout(() => {
      void executeAndSchedule(gen)
    }, delay)
  }

  function startLoop(): void {
    if (stopped || userPaused)
      return

    if (pauseOnHidden && doc && doc.visibilityState === 'hidden') {
      pausedByVisibility = true
      isPolling.value = false
      clearTimer()
      return
    }

    pausedByVisibility = false
    isPolling.value = true
    clearTimer()
    const gen = ++generation
    void executeAndSchedule(gen)
  }

  function pause(): void {
    userPaused = true
    pausedByVisibility = false
    generation += 1
    isPolling.value = false
    clearTimer()
  }

  function resume(): void {
    if (stopped)
      return
    userPaused = false
    startLoop()
  }

  async function trigger(): Promise<void> {
    if (stopped)
      return

    const shouldReschedule = isPolling.value && !userPaused && !pausedByVisibility
    clearTimer()
    const gen = ++generation

    await runOnce()

    if (shouldReschedule && !stopped && !userPaused && !pausedByVisibility && gen === generation) {
      const delay = nextDelay()
      timer = setTimeout(() => {
        void executeAndSchedule(gen)
      }, delay)
    }
  }

  const onVisibilityChange = (): void => {
    if (stopped || !pauseOnHidden || !doc)
      return

    if (doc.visibilityState === 'hidden') {
      if (isPolling.value || (!userPaused && !pausedByVisibility)) {
        pausedByVisibility = true
        generation += 1
        isPolling.value = false
        clearTimer()
      }
    }
    else if (doc.visibilityState === 'visible') {
      if (pausedByVisibility && !userPaused) {
        pausedByVisibility = false
        startLoop()
      }
    }
  }

  if (pauseOnHidden && doc)
    doc.addEventListener('visibilitychange', onVisibilityChange)

  function stop(): void {
    if (stopped)
      return
    stopped = true
    userPaused = true
    pausedByVisibility = false
    generation += 1
    isPolling.value = false
    clearTimer()
    if (pauseOnHidden && doc)
      doc.removeEventListener('visibilitychange', onVisibilityChange)
  }

  if (immediate)
    startLoop()

  try {
    onUnmounted(() => stop())
  }
  catch {
    // Not in a component context
  }

  return {
    isPolling,
    errorCount,
    pause,
    resume,
    trigger,
    stop,
  }
}
