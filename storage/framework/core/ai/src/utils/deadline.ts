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

/** `fetch` that gives up on a provider that has stopped answering, with a `TimeoutError`. */
export async function fetchWithDeadline(input: RequestInfo | URL, init: RequestInit = {}, options: DeadlineOptions = {}): Promise<Response> {
  const limit = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const caller = init.signal ?? (input instanceof Request ? input.signal : undefined)
  if (!(limit > 0))
    return fetch(input, init)

  if (!options.stream) {
    const timer = AbortSignal.timeout(limit)
    return fetch(input, { ...init, signal: caller ? AbortSignal.any([caller, timer]) : timer })
  }

  const idle = options.timeoutMs ?? DEFAULT_STREAM_IDLE_MS
  const controller = new AbortController()
  /** Abort unless `work` settles in time. Only waiting on the provider counts. */
  const within = async <T>(ms: number, work: () => Promise<T>): Promise<T> => {
    const timer = setTimeout(() => controller.abort(new DOMException(`The model sent nothing for ${ms} ms.`, 'TimeoutError')), ms)
    try {
      return await work()
    }
    finally {
      clearTimeout(timer)
    }
  }

  const response = await within(limit, () => fetch(input, {
    ...init,
    signal: caller ? AbortSignal.any([caller, controller.signal]) : controller.signal,
  }))
  if (!response.ok || !response.body)
    return response

  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(stream) {
      const { done, value } = await within(idle, () => reader.read())
      if (done)
        stream.close()
      else
        stream.enqueue(value)
    },
    cancel: reason => reader.cancel(reason),
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}
