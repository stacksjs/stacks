import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'
import { createPoller } from './polling'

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

  let stopped = false
  let userPaused = !immediate

  // Keep the original reactive API's timing and single-flight semantics. The
  // scheduler runs independently of STX and can also serve native screens.
  const scheduler = createPoller({
    intervalMs,
    visibility: false,
    async run(signal) {
      try {
        await callback()
        if (!signal.aborted)
          errorCount.value = 0
      }
      catch (err) {
        if (signal.aborted)
          return

        errorCount.value += 1
        onError?.(err, errorCount.value)
        return false
      }
    },
    delayMs(interval, failures) {
      if (!backoff || failures <= 0)
        return interval

      return Math.min(Math.max(interval, maxIntervalMs), interval * backoffFactor ** failures)
    },
  })

  function trigger(): Promise<void> {
    return scheduler.poke({ join: true })
  }

  function syncVisibility(): void {
    if (stopped)
      return

    isPolling.value = !userPaused && (!pauseOnHidden || doc?.visibilityState !== 'hidden')

    if (isPolling.value) {
      scheduler.start()
      void trigger()
    }
    else {
      scheduler.pause()
    }
  }

  function resume(): void {
    userPaused = false
    syncVisibility()
  }

  function pause(): void {
    userPaused = true
    syncVisibility()
  }

  function stop(): void {
    if (stopped)
      return

    stopped = true
    isPolling.value = false
    scheduler.stop()
    if (pauseOnHidden)
      doc?.removeEventListener('visibilitychange', syncVisibility)
  }

  if (pauseOnHidden)
    doc?.addEventListener('visibilitychange', syncVisibility)
  if (immediate)
    syncVisibility()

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
