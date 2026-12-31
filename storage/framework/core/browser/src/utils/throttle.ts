export interface ThrottledFunction<T extends (...args: never[]) => unknown> {
  (this: unknown, ...args: Parameters<T>): void
  cancel: () => void
}

/**
 * Throttle a function.
 *
 * Executes immediately on the leading edge, invokes at most once per `wait`
 * window with a trailing call if invoked during the cooldown, resets properly
 * once the cooldown expires, and exposes `.cancel()` to clear pending timers.
 *
 * @param {Function} fn - The function to throttle.
 * @param {number} [wait] - The time to wait between function calls.
 * @returns {ThrottledFunction} - A new function that throttles the calls to the original function.
 *
 * @example
 * ```ts
 * // logs window dimensions at most every 250ms
 * window.addEventListener(
 *   "resize",
 *   throttle(function (evt) {
 *     console.log(window.innerWidth)
 *     console.log(window.innerHeight)
 *   }, 250)
 * )
 * ```
 */
export function throttle<T extends (...args: never[]) => unknown>(fn: T, wait = 300): ThrottledFunction<T> {
  let inThrottle = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingArgs: Parameters<T> | undefined
  let pendingThis: unknown

  const onCooldownEnd = () => {
    if (pendingArgs !== undefined) {
      const argsToRun = pendingArgs
      const thisToRun = pendingThis
      pendingArgs = undefined
      pendingThis = undefined
      fn.apply(thisToRun, argsToRun)
      timer = setTimeout(onCooldownEnd, wait)
    }
    else {
      inThrottle = false
      timer = undefined
    }
  }

  const throttled = function (this: unknown, ...args: Parameters<T>): void {
    if (!inThrottle) {
      fn.apply(this, args)
      inThrottle = true
      timer = setTimeout(onCooldownEnd, wait)
    }
    else {
      pendingArgs = args
      pendingThis = this
    }
  } as ThrottledFunction<T>

  throttled.cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }

    inThrottle = false
    pendingArgs = undefined
    pendingThis = undefined
  }

  return throttled
}
