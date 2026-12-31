import type { AIResult, AIStreamEvent } from '../types'

/**
 * Plumbing shared by the drivers' streamed chat completions.
 *
 * Each driver parses its provider's wire format into {@link AIStreamEvent}s
 * once, in `streamChatEvents()`. `streamChat()` is the text-only view of that
 * same stream, so a caller that only wants the words keeps writing
 * `for await (const text of streamChat(...))` and nothing about it changed -
 * while a tool call the model makes mid-stream, which used to vanish, is in
 * the result the generator returns.
 */

/**
 * The text of an event stream, returning the stream's final result.
 *
 * `for await` reads the text and ignores the return value, which is what
 * keeps every existing caller working. A caller that wants the tool calls
 * too can take the return value, or iterate `streamChatEvents()` instead.
 */
export async function* streamText(events: AsyncIterable<AIStreamEvent>): AsyncGenerator<string, AIResult, undefined> {
  let result: AIResult | undefined

  for await (const event of events) {
    if (event.type === 'text')
      yield event.text
    else if (event.type === 'done')
      result = event.result
  }

  if (!result)
    throw new Error('The stream ended without a result')

  return result
}

const MAX_SSE_LINE_CHARS = 16 * 1024 * 1024

/** The lines of a response body, decoded as UTF-8 across chunk boundaries. */
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value: chunk } = await reader.read()
      if (done)
        break

      buffer += decoder.decode(chunk, { stream: true })
      if (buffer.length > MAX_SSE_LINE_CHARS)
        throw new Error('SSE stream line exceeded maximum buffer size')

      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''
      for (const line of parts)
        yield line.endsWith('\r') ? line.slice(0, -1) : line
    }

    buffer += decoder.decode()
    if (buffer)
      yield buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer
  }
  finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/**
 * The JSON objects of a server-sent event stream: each `data:` payload,
 * parsed. OpenAI's `[DONE]` sentinel ends nothing on its own and is skipped.
 *
 * A payload that is not JSON throws. Skipping it, as the drivers used to,
 * silently drops whatever text or tool-call fragment it carried.
 */
export async function* sseJson<T = Record<string, unknown>>(body: ReadableStream<Uint8Array>, provider: string): AsyncGenerator<T> {
  let eventLines: string[] = []
  const flush = (): string | null => {
    if (eventLines.length === 0)
      return null

    const payload = eventLines.join('\n').trim()
    eventLines = []
    if (!payload || payload === '[DONE]')
      return null

    return payload
  }

  for await (const line of lines(body)) {
    if (line === '') {
      const payload = flush()
      if (payload !== null)
        yield parseEvent(payload, provider) as T
      continue
    }

    if (!line.startsWith('data:'))
      continue

    const value = line.slice(5)
    const normalized = value.startsWith(' ') ? value.slice(1) : value
    // If a provider sends single-line JSON events without blank-line separators,
    // check if accumulated buffer is already complete single-line JSON when starting fresh.
    if (eventLines.length === 0) {
      const trimmed = normalized.trim()
      if (!trimmed || trimmed === '[DONE]')
        continue

      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          yield JSON.parse(trimmed) as T
          continue
        }
        catch {
          // Multi-line JSON fragment — buffer until blank line / EOF
        }
      }
    }

    eventLines.push(normalized)
  }

  const trailing = flush()
  if (trailing !== null)
    yield parseEvent(trailing, provider) as T
}

/** The JSON objects of a newline-delimited JSON stream, as Ollama sends. */
export async function* ndjson<T = Record<string, unknown>>(body: ReadableStream<Uint8Array>, provider: string): AsyncGenerator<T> {
  for await (const line of lines(body)) {
    if (line.trim())
      yield parseEvent(line, provider) as T
  }
}

function parseEvent(data: string, provider: string): unknown {
  try {
    return JSON.parse(data)
  }
  catch {
    throw new Error(`${provider} sent a stream event that is not JSON: ${data.slice(0, 200)}`)
  }
}
