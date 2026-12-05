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
}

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
  } = options

  const encoder = new TextEncoder()
  let iterator: AsyncIterator<string | AIStreamEvent> | undefined
  let closed = false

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

      const onAbort = (): void => {
        closeIterator()
        safeClose()
      }

      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        iterator = stream[Symbol.asyncIterator]()
        while (!closed && !signal?.aborted) {
          const step = await iterator.next()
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
          const message = error instanceof Error ? error.message : String(error)
          safeEnqueue(`data: ${JSON.stringify({ type: 'error', message })}\n\n`)
        }
      }
      finally {
        signal?.removeEventListener('abort', onAbort)
        safeClose()
      }
    },
    cancel() {
      closed = true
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
