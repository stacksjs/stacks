/**
 * Convert any AI text or typed event stream into a Web Standard SSE `Response`.
 */
import type { AIStreamEvent } from './types'

export interface AISseResponseOptions {
  /** HTTP status code. Default: 200. */
  status?: number
  /** Extra HTTP headers merged onto the SSE response. */
  headers?: HeadersInit
  /** Optional abort signal that terminates streaming cleanly. */
  signal?: AbortSignal
  /** Emit `data: [DONE]\n\n` at the end of a completed stream. Default: true. */
  includeDone?: boolean
  /** Optional callback invoked when the underlying stream throws an error. */
  onError?: (error: unknown) => void
  /**
   * Expose raw `error.message` in SSE error frames.
   * Defaults to `false` so internal error details are not leaked to clients.
   */
  exposeErrorDetails?: boolean
  /** Optional custom formatter for SSE error frame messages. */
  formatError?: (error: unknown) => string
}

const DEFAULT_SSE_ERROR_MESSAGE = 'Stream error'

/**
 * Convert an async iterable of text deltas or {@link AIStreamEvent} objects into
 * a Web Standard `Response` with `Content-Type: text/event-stream`, proper
 * `data: {...}\n\n` framing, `[DONE]` terminator, and abort handling.
 */
export function toAISseResponse(
  stream: AsyncIterable<string | AIStreamEvent>,
  options: AISseResponseOptions = {},
): Response {
  const {
    status = 200,
    headers: extraHeaders,
    signal,
    includeDone = true,
    onError,
    exposeErrorDetails = false,
    formatError,
  } = options

  const encoder = new TextEncoder()
  let iterator: AsyncIterator<string | AIStreamEvent> | undefined
  let closed = false
  let abortHandler: (() => void) | undefined
  let resolveAbort: (() => void) | undefined
  const abortSentinel = Symbol('abort')

  const cleanupAbortListener = (): void => {
    if (abortHandler) {
      signal?.removeEventListener('abort', abortHandler)
      abortHandler = undefined
    }
  }

  const closeIterator = (): void => {
    if (iterator && typeof iterator.return === 'function') {
      try {
        const res = iterator.return()
        if (res && typeof (res as Promise<unknown>).catch === 'function')
          (res as Promise<unknown>).catch(() => {})
      }
      catch {
        // Ignore teardown error on cancel.
      }
    }
  }

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (chunk: string): void => {
        if (closed) return

        try {
          controller.enqueue(encoder.encode(chunk))
        }
        catch {
          closed = true
        }
      }

      const safeClose = (): void => {
        if (closed) return

        closed = true

        try {
          controller.close()
        }
        catch {
          // Stream may already be closed or cancelled.
        }
      }

      const abortPromise = new Promise<typeof abortSentinel>((resolve) => {
        resolveAbort = () => resolve(abortSentinel)
      })

      const onAbort = (): void => {
        resolveAbort?.()
        closeIterator()
        safeClose()
      }

      if (signal?.aborted) {
        onAbort()
        return
      }

      if (signal) {
        abortHandler = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }

      try {
        iterator = stream[Symbol.asyncIterator]()

        while (!closed && !signal?.aborted) {
          const nextPromise = iterator.next()
          const step = signal
            ? await Promise.race([nextPromise, abortPromise])
            : await nextPromise

          if (step === abortSentinel) {
            // Suppress unhandled rejection if the abandoned next() rejects later
            nextPromise.catch(() => {})
            break
          }

          if (closed || signal?.aborted || step.done)
            break

          const value = step.value
          const payload = typeof value === 'string'
            ? { type: 'text', text: value }
            : value
          safeEnqueue(`data: ${JSON.stringify(payload)}\n\n`)
        }

        if (!closed && !signal?.aborted && includeDone)
          safeEnqueue('data: [DONE]\n\n')
      }
      catch (error) {
        if (!closed && !signal?.aborted) {
          onError?.(error)
          const message = formatError
            ? formatError(error)
            : exposeErrorDetails
              ? (error instanceof Error ? error.message : String(error))
              : DEFAULT_SSE_ERROR_MESSAGE
          safeEnqueue(`data: ${JSON.stringify({ type: 'error', message })}\n\n`)
        }
      }
      finally {
        cleanupAbortListener()
        safeClose()
      }
    },
    cancel() {
      closed = true
      cleanupAbortListener()
      resolveAbort?.()
      closeIterator()
    },
  })

  const headers = new Headers(extraHeaders)
  if (!headers.has('Content-Type'))
    headers.set('Content-Type', 'text/event-stream; charset=utf-8')
  if (!headers.has('Cache-Control'))
    headers.set('Cache-Control', 'no-cache, no-transform')
  if (!headers.has('Connection'))
    headers.set('Connection', 'keep-alive')

  return new Response(body, { status, headers })
}
