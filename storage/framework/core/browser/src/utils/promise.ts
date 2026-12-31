export interface SingletonPromiseReturn<T> {
  (): Promise<T>
  /**
   * Reset current staled promise.
   * Await it to have proper shutdown.
   */
  reset: () => Promise<void>
}

// export { peek } from 'bun'

/**
 * Promise with `resolve` and `reject` methods of itself
 */
export interface ControlledPromise<T = void> extends Promise<T> {
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

/**
 * Create singleton promise function.
 *
 * @category Promise
 */
export function createSingletonPromise<T>(fn: () => Promise<T>): SingletonPromiseReturn<T> {
  let cachedPromise: Promise<T> | undefined

  function wrapper() {
    if (!cachedPromise) {
      let current: Promise<T>

      try {
        current = fn()
      }
      catch (error) {
        return Promise.reject(error)
      }

      cachedPromise = current
      current.catch(() => {
        if (cachedPromise === current)
          cachedPromise = undefined
      })
    }

    return cachedPromise
  }

  wrapper.reset = async () => {
    const prev = cachedPromise
    cachedPromise = undefined

    if (prev) {
      try {
        await prev
      }
      catch {
        // Ignore rejection when resetting a failed promise
      }
    }
  }

  return wrapper
}

/**
 * Create a promise lock.
 *
 * @category Promise
 * @example
 * ```
 * const lock = createPromiseLock()
 *
 * lock.run(async () => {
 *   await doSomething()
 * })
 *
 * // in anther context:
 * await lock.wait() // it will wait all tasking finished
 * ```
 */
export function createPromiseLock() {
  let currentPromise = Promise.resolve()
  const queue: Promise<void>[] = []

  return {
    async run<T = void>(fn: () => Promise<T>): Promise<T> {
      const prev = currentPromise
      const runTask = async (): Promise<T> => {
        await prev
        return fn()
      }

      const taskPromise = runTask()
      const tracked: Promise<void> = taskPromise
        .catch(() => {})
        .finally(() => {
          const index = queue.indexOf(tracked)
          if (index > -1)
            queue.splice(index, 1)
        }) as Promise<void>

      queue.push(tracked)
      currentPromise = tracked

      return taskPromise
    },

    async wait(): Promise<void> {
      while (queue.length > 0) {
        await Promise.all(queue.slice())
      }
    },

    isWaiting(): boolean {
      return queue.length > 0
    },

    clear(): void {
      queue.length = 0
      currentPromise = Promise.resolve()
    },
  }
}

/**
 * Return a Promise with `resolve` and `reject` methods
 *
 * @category Promise
 * @example
 * ```
 * const promise = createControlledPromise()
 *
 * await promise
 *
 * // in anther context:
 * promise.resolve(data)
 * ```
 */
export function createControlledPromise<T>(): ControlledPromise<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void

  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  }) as ControlledPromise<T>

  promise.resolve = resolve

  promise.reject = reject
  return promise
}

/**
 * Create a promise that will be resolved after `ms` milliseconds.
 */
// export { sleep, sleepSync } from 'bun'
