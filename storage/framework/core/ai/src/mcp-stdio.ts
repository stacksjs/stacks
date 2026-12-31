/**
 * JSON-RPC 2.0 newline-delimited `stdio` transport for MCP servers.
 *
 * Bridges stdin/stdout (or injectable streams / async iterables for unit
 * testing) onto any `MCPServerInstance` created by `createMCPServer`,
 * `createRouterMCPServer`, or `createDevMCPServer`.
 */
import type { MCPServerInstance } from './mcp-server'
import process from 'node:process'

export type MCPStdioInput =
  | AsyncIterable<string | Uint8Array>
  | ReadableStream<Uint8Array>

export interface MCPStdioWriter {
  write: (chunk: string) => unknown
}

export type MCPStdioOutput =
  | MCPStdioWriter
  | WritableStream<Uint8Array>

export interface ServeMCPStdioOptions {
  /** Input stream of newline-delimited JSON-RPC messages. Defaults to `process.stdin`. */
  input?: MCPStdioInput
  /** Output stream for newline-delimited JSON-RPC responses. Defaults to `process.stdout`. */
  output?: MCPStdioOutput
  /** Optional diagnostic error stream. Defaults to `process.stderr`. */
  error?: MCPStdioOutput
  /** Additional headers attached to synthetic HTTP requests passed to `server.handle`. */
  headers?: HeadersInit
  /** Synthetic request URL passed to `server.handle`. Defaults to `http://localhost/mcp`. */
  url?: string
  /** Optional abort signal to stop serving cleanly. */
  signal?: AbortSignal
}

export interface MCPStdioResult {
  messagesProcessed: number
  responsesSent: number
}

const encoder = new TextEncoder()

async function writeChunk(target: MCPStdioOutput, text: string): Promise<void> {
  if ('getWriter' in target && typeof target.getWriter === 'function') {
    const writer = target.getWriter()

    try {
      await writer.write(encoder.encode(text))
    }
    finally {
      writer.releaseLock()
    }

    return
  }

  await (target as MCPStdioWriter).write(text)
}

async function* iterateInput(input: MCPStdioInput, signal?: AbortSignal): AsyncGenerator<string> {
  const decoder = new TextDecoder()

  if ('getReader' in input && typeof (input as ReadableStream<Uint8Array>).getReader === 'function' && !(Symbol.asyncIterator in input)) {
    const reader = (input as ReadableStream<Uint8Array>).getReader()

    try {
      while (!signal?.aborted) {
        const { value, done } = await reader.read()
        if (done)
          break

        if (value)
          yield decoder.decode(value, { stream: true })
      }

      const tail = decoder.decode()
      if (tail)
        yield tail
    }
    finally {
      reader.releaseLock()
    }

    return
  }

  for await (const chunk of input as AsyncIterable<string | Uint8Array>) {
    if (signal?.aborted)
      break

    if (typeof chunk === 'string')
      yield chunk
    else
      yield decoder.decode(chunk, { stream: true })
  }

  const tail = decoder.decode()
  if (tail)
    yield tail
}

/**
 * Serve an `MCPServerInstance` over newline-delimited JSON-RPC 2.0 `stdio`.
 *
 * Reads one JSON-RPC message per line from `input`, dispatches it through
 * `server.handle()`, and writes single-line JSON-RPC responses to `output`.
 * Notifications (which return HTTP 202/204) produce no output per the MCP spec.
 */
export async function serveMCPStdio(
  server: MCPServerInstance,
  options: ServeMCPStdioOptions = {},
): Promise<MCPStdioResult> {
  const input: MCPStdioInput = options.input ?? (process.stdin as unknown as AsyncIterable<Uint8Array>)
  const output: MCPStdioOutput = options.output ?? process.stdout
  const errOutput: MCPStdioOutput = options.error ?? process.stderr
  const url = options.url ?? 'http://localhost/mcp'
  const signal = options.signal

  let messagesProcessed = 0
  let responsesSent = 0
  let buffer = ''

  const processLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.trim()
    if (!line)
      return

    messagesProcessed++

    // Validate JSON syntax upfront so malformed lines return standard -32700 Parse error.
    let parsed: unknown

    try {
      parsed = JSON.parse(line)
    }
    catch {
      const errorPayload = JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      await writeChunk(output, `${errorPayload}\n`)
      responsesSent++
      return
    }

    const headers = new Headers(options.headers)
    headers.set('Content-Type', 'application/json')
    headers.set('Accept', 'application/json, text/event-stream')

    const request = new Request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(parsed),
      ...(signal ? { signal } : {}),
    })

    try {
      const response = await server.handle(request)
      // Notifications return 202 Accepted (or 204 No Content) and emit no stdio reply.
      if (response.status === 202 || response.status === 204)
        return

      const text = (await response.text()).trim()
      if (!text)
        return

      // Guarantee single-line JSON-RPC output per MCP stdio framing spec.
      let serialized = text

      try {
        serialized = JSON.stringify(JSON.parse(text))
      }
      catch {
        serialized = text.replace(/[\r\n]+/g, ' ')
      }

      await writeChunk(output, `${serialized}\n`)
      responsesSent++
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      try {
        await writeChunk(errOutput, `[mcp-stdio] ${message}\n`)
      }
      catch { /* ignore stderr write failures */ }

      const id = parsed && typeof parsed === 'object' && 'id' in parsed
        ? (parsed as { id?: string | number | null }).id ?? null
        : null

      if (id !== null || (parsed && typeof parsed === 'object' && !('method' in parsed && String((parsed as { method?: unknown }).method).startsWith('notifications/')))) {
        const errorPayload = JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: 'Internal error' },
        })
        await writeChunk(output, `${errorPayload}\n`)
        responsesSent++
      }
    }
  }

  const MAX_STDIO_BUFFER_BYTES = 16 * 1024 * 1024

  for await (const text of iterateInput(input, signal)) {
    if (signal?.aborted)
      break

    buffer += text

    if (Buffer.byteLength(buffer, 'utf8') > MAX_STDIO_BUFFER_BYTES) {
      throw new Error(`MCP stdio line buffer exceeded ${MAX_STDIO_BUFFER_BYTES} bytes`)
    }

    let newlineIndex = buffer.indexOf('\n')

    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      await processLine(line)
      if (signal?.aborted)
        break

      newlineIndex = buffer.indexOf('\n')
    }
  }

  if (!signal?.aborted && buffer.trim())
    await processLine(buffer)

  return { messagesProcessed, responsesSent }
}
