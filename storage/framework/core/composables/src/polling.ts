/** A poller usable from a plain TypeScript module, a native screen or a browser. */
export interface PollerOptions {
  /** Resolve false or throw on failure. Check signal.aborted before publishing a result. */
  run: (signal: AbortSignal) => Promise<boolean | void> | boolean | void
  /** The normal interval in milliseconds. Invalid values fall back to one second. */
  intervalMs: number
  /** Retry ceiling. Defaults to eight intervals, at most five minutes. */
  maxIntervalMs?: number
  /** Poll more slowly in a hidden tab instead of waiting until it is visible. */
  hiddenIntervalMs?: number
  /** Set to false when the caller manages visibility itself. */
  visibility?: boolean
  isVisible?: () => boolean
  onVisibilityChange?: (listener: () => void) => () => void
  /** Override the default jittered exponential backoff, e.g. to use fixed intervals. */
  delayMs?: (intervalMs: number, failures: number) => number
  random?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface Poller {
  /** Schedule the next read after one interval. Safe to call while polling. */
  start: () => void
  /** Discard queued and scheduled reads. An in-flight read can still finish. */
  pause: () => void
  /** Queue one follow-up, join the current read or supersede it after a write. */
  poke: (options?: { supersede?: boolean, join?: boolean }) => Promise<void>
  /** Cancel reads and remove listeners permanently. */
  stop: () => void
  readonly failures: number
}

function documentVisibilityChanges(listener: () => void): () => void {
  const doc = globalThis.document
  doc?.addEventListener?.('visibilitychange', listener)
  return () => doc?.removeEventListener?.('visibilitychange', listener)
}

/** Bound delays to the signed 32-bit timer range to avoid an overflow becoming a 1 ms retry. */
function duration(ms: number | undefined, fallback: number): number {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.min(ms, 2_147_483_647) : fallback
}

/** Double the interval per failure with 25% jitter, keeping the final delay under the ceiling. */
export function pollDelay(intervalMs: number, failures: number, maxIntervalMs: number, random: () => number = Math.random): number {
  const base = Math.min(maxIntervalMs, intervalMs * 2 ** Math.max(0, failures))
  return Math.min(maxIntervalMs, Math.round(base * (0.75 + random() * 0.5)))
}

export function createPoller(options: PollerOptions): Poller {
  const intervalMs = duration(options.intervalMs, 1000)
  const maxIntervalMs = Math.max(intervalMs, duration(options.maxIntervalMs, Math.min(intervalMs * 8, 300_000)))
  const hiddenMs = options.hiddenIntervalMs ? Math.max(intervalMs, duration(options.hiddenIntervalMs, intervalMs)) : 0
  const visible = options.isVisible ?? (() => globalThis.document?.visibilityState !== 'hidden')
  const hidden = () => options.visibility !== false && !visible()
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let timer: unknown = null
  let active: { controller: AbortController, done: Promise<void> } | undefined
  let pending = false
  let started = false
  let stopped = false
  let failures = 0
  let missed = false

  function clear(): void {
    if (timer !== null)
      clearTimer(timer)
    timer = null
  }

  function schedule(): void {
    clear()
    if (stopped || !started || active)
      return

    const interval = hiddenMs && hidden() ? hiddenMs : intervalMs
    const delay = options.delayMs?.(interval, failures) ?? pollDelay(interval, failures, Math.max(interval, maxIntervalMs), options.random)
    timer = setTimer(() => {
      timer = null
      if (!started || stopped)
        return

      if (hidden() && !hiddenMs) {
        missed = true
        return
      }

      void read()
    }, duration(delay, interval))
  }

  async function run(signal: AbortSignal): Promise<void> {
    let ok: boolean | void

    try {
      ok = await options.run(signal)
    }
    catch {
      ok = false
    }

    // Only the latest read owns the failure count and the next timer.
    if (signal.aborted)
      return

    active = undefined
    failures = ok === false ? failures + 1 : 0

    if (pending) {
      pending = false
      return read()
    }

    schedule()
  }

  function read({ supersede = false, join = false } = {}): Promise<void> {
    if (stopped)
      return Promise.resolve()

    if (active && !supersede) {
      if (!join)
        pending = true
      return active.done
    }

    clear()
    missed = false
    pending = false
    // Install ownership before calling either abort listeners or the callback.
    const previous = active
    const controller = new AbortController()
    let finish!: (value: Promise<void>) => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    active = { controller, done }
    previous?.controller.abort()
    finish(controller.signal.aborted ? Promise.resolve() : run(controller.signal))
    return done
  }

  const unsubscribe = options.visibility === false ? undefined : (options.onVisibilityChange ?? documentVisibilityChanges)(() => {
    if (stopped || !started)
      return

    if (hidden()) {
      if (hiddenMs)
        schedule()
    }
    else if (missed || hiddenMs)
      void read()
  })

  return {
    start() {
      if (stopped)
        return

      started = true
      if (!active && timer === null)
        schedule()
    },
    pause() {
      started = false
      missed = false
      pending = false
      clear()
    },
    poke: read,
    stop() {
      if (stopped)
        return

      stopped = true
      active?.controller.abort()
      active = undefined
      clear()
      unsubscribe?.()
    },
    get failures() {
      return failures
    },
  }
}
