/**
 * How long a call to a model may take.
 *
 * One limit does not fit both kinds of call. A long answer that arrives whole
 * can take minutes, and a streamed one can take as long as it likes provided
 * it keeps arriving: ending it by the clock cuts off a healthy answer halfway.
 */

/** A whole answer, and the wait for a streamed one to begin. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 600_000
/** Silence in the middle of a stream. */
export const DEFAULT_STREAM_IDLE_MS = 120_000

export interface DeadlineOptions {
  /**
   * Milliseconds the call may take. For a streamed answer it is the wait for
   * the answer to begin, and then for each next part. `0` waits forever.
   */
  timeoutMs?: number
  /** The answer is read as it arrives. */
  stream?: boolean
}

function makeTimeoutError(message: string): Error {
  if (typeof DOMException === 'function')
    return new DOMException(message, 'TimeoutError')

  const err = new Error(message)
  err.name = 'TimeoutError'
  return err
}

function combineSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal, cleanup: () => void } {
  if (typeof AbortSignal !== 'undefined' && typeof (AbortSignal as { any?: unknown }).any === 'function')
    return { signal: AbortSignal.any([a, b]), cleanup: () => {} }

  const merged = new AbortController()
  const onAbort = (src: AbortSignal): void => {
    if (!merged.signal.aborted)
      merged.abort(src.reason)
  }

  if (a.aborted) {
    onAbort(a)
    return { signal: merged.signal, cleanup: () => {} }
  }

  if (b.aborted) {
    onAbort(b)
    return { signal: merged.signal, cleanup: () => {} }
  }

  const onA = () => onAbort(a)
  const onB = () => onAbort(b)
  a.addEventListener('abort', onA, { once: true })
  b.addEventListener('abort', onB, { once: true })
  return {
    signal: merged.signal,
    cleanup: () => {
      a.removeEventListener('abort', onA)
      b.removeEventListener('abort', onB)
    },
  }
}

/** `fetch` that gives up on a provider that has stopped answering, with a `TimeoutError`. */
export async function fetchWithDeadline(input: RequestInfo | URL, init: RequestInit = {}, options: DeadlineOptions = {}): Promise<Response> {
  const limit = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const caller = init.signal ?? (input instanceof Request ? input.signal : undefined)
  if (!(limit > 0))
    return fetch(input, init)

  if (!options.stream) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(makeTimeoutError(`The model did not respond within ${limit} ms.`)), limit)
    timer.unref?.()
    const combined = caller ? combineSignals(caller, controller.signal) : { signal: controller.signal, cleanup: () => {} }

    try {
      return await fetch(input, { ...init, signal: combined.signal })
    }
    finally {
      clearTimeout(timer)
      combined.cleanup()
    }
  }

  const idle = options.timeoutMs ?? DEFAULT_STREAM_IDLE_MS
  const controller = new AbortController()
  /** Abort unless `work` settles in time. Only waiting on the provider counts. */
  const within = async <T>(ms: number, work: () => Promise<T>): Promise<T> => {
    const timer = setTimeout(() => controller.abort(makeTimeoutError(`The model sent nothing for ${ms} ms.`)), ms)
    timer.unref?.()

    try {
      return await work()
    }
    finally {
      clearTimeout(timer)
    }
  }

  const combined = caller ? combineSignals(caller, controller.signal) : { signal: controller.signal, cleanup: () => {} }
  const response = await within(limit, () => fetch(input, {
    ...init,
    signal: combined.signal,
  }))

  if (!response.ok || !response.body) {
    combined.cleanup()
    return response
  }

  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(stream) {
      try {
        const { done, value } = await within(idle, () => reader.read())

        if (done) {
          combined.cleanup()
          stream.close()
        }
        else {
          stream.enqueue(value)
        }
      }
      catch (err) {
        combined.cleanup()
        throw err
      }
    },
    cancel(reason) {
      combined.cleanup()
      return reader.cancel(reason)
    },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}
