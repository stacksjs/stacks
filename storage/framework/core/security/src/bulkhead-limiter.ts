export interface BulkheadOptions {
  maxConcurrent: number
  maxQueue?: number
  queueTimeoutMs?: number
}

export interface BulkheadStats {
  active: number
  queued: number
  completedTotal: number
  rejectedTotal: number
  maxConcurrent: number
  maxQueue: number
}

export class BulkheadRejectedError extends Error {
  readonly status = 503
  readonly retryAfterSeconds = 2

  constructor(message: string) {
    super(message)
    this.name = 'BulkheadRejectedError'
  }
}

export interface BulkheadLimiter {
  run: <T>(task: () => Promise<T>) => Promise<T>
  stats: () => BulkheadStats
}

/**
 * Adaptive concurrency bulkhead that caps in-flight upstream work and sheds
 * excess load with HTTP 503 semantics before worker memory is exhausted.
 */
export function createBulkheadLimiter(options: BulkheadOptions): BulkheadLimiter {
  const maxConcurrent = Math.max(1, options.maxConcurrent)
  const maxQueue = Math.max(0, options.maxQueue ?? 0)
  const queueTimeoutMs = Math.max(10, options.queueTimeoutMs ?? 5000)

  let active = 0
  let completedTotal = 0
  let rejectedTotal = 0
  const waitQueue: Array<{ resolve: () => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }> = []

  function release(): void {
    active = Math.max(0, active - 1)
    const next = waitQueue.shift()

    if (next) {
      clearTimeout(next.timer)
      active += 1
      next.resolve()
    }
  }

  async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active < maxConcurrent) {
      active += 1
    }
    else if (waitQueue.length < maxQueue) {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = waitQueue.indexOf(entry)
            if (idx >= 0) waitQueue.splice(idx, 1)
            rejectedTotal += 1
            reject(new BulkheadRejectedError('Bulkhead queue wait timeout exceeded.'))
          }, queueTimeoutMs),
        }
        waitQueue.push(entry)
      })
    }
    else {
      rejectedTotal += 1
      throw new BulkheadRejectedError('Bulkhead concurrency and queue capacity exhausted.')
    }

    try {
      const result = await task()
      completedTotal += 1
      return result
    }
    finally {
      release()
    }
  }

  function stats(): BulkheadStats {
    return {
      active,
      queued: waitQueue.length,
      completedTotal,
      rejectedTotal,
      maxConcurrent,
      maxQueue,
    }
  }

  return { run, stats }
}
