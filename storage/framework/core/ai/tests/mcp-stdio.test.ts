import { describe, expect, it } from 'bun:test'
import { createMCPServer, mcpTextResult } from '../src/mcp-server'
import { serveMCPStdio } from '../src/mcp-stdio'

function createSampleServer() {
  return createMCPServer({
    name: 'stdio-test-server',
    version: '1.2.3',
    authenticate: () => ({ role: 'dev' }),
    tools: [
      {
        name: 'echo',
        description: 'Echoes text back',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
        execute: args => mcpTextResult({ echoed: args.text }),
      },
    ],
  })
}

describe('serveMCPStdio', () => {
  it('handles full MCP lifecycle over newline-delimited stdio and emits no output for notifications', async () => {
    const server = createSampleServer()
    const messages = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agent', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hello stdio' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    ]

    async function* input() {
      for (const msg of messages)
        yield `${msg}\n`
    }

    const written: string[] = []
    const result = await serveMCPStdio(server, {
      input: input(),
      output: { write: chunk => written.push(chunk) },
      error: { write: () => {} },
    })

    expect(result.messagesProcessed).toBe(5)
    expect(result.responsesSent).toBe(4)
    expect(written).toHaveLength(4)

    const parsed = written.map(line => JSON.parse(line))
    expect(parsed[0].id).toBe(1)
    expect(parsed[0].result.serverInfo).toEqual({ name: 'stdio-test-server', version: '1.2.3' })
    expect(parsed[1].id).toBe(2)
    expect(parsed[1].result.tools.map((t: any) => t.name)).toEqual(['echo'])
    expect(parsed[2].id).toBe(3)
    expect(parsed[2].result.structuredContent).toEqual({ echoed: 'hello stdio' })
    expect(parsed[3].id).toBe(4)
    expect(parsed[3].result).toEqual({})
  })

  it('handles arbitrary Uint8Array chunk splits, CRLF line endings, and trailing EOF message', async () => {
    const server = createSampleServer()
    const payload = [
      JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'echo', arguments: { text: 'split' } } }),
    ].join('\r\n') // Notice: no trailing newline at EOF!

    const bytes = new TextEncoder().encode(payload)
    // Slice into tiny 7-byte chunks to stress line reassembly across boundaries
    async function* chunkedInput() {
      for (let i = 0; i < bytes.length; i += 7)
        yield bytes.slice(i, i + 7)
    }

    const written: string[] = []
    const result = await serveMCPStdio(server, {
      input: chunkedInput(),
      output: { write: chunk => written.push(chunk) },
    })

    expect(result.messagesProcessed).toBe(2)
    expect(result.responsesSent).toBe(2)
    expect(JSON.parse(written[0]!).id).toBe('a')
    expect(JSON.parse(written[1]!).result.structuredContent).toEqual({ echoed: 'split' })
  })

  it('works with Web ReadableStream and WritableStream', async () => {
    const server = createSampleServer()
    const enc = new TextEncoder()
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })}\n`))
        controller.close()
      },
    })

    const chunks: string[] = []
    const dec = new TextDecoder()
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(dec.decode(chunk))
      },
    })

    const result = await serveMCPStdio(server, { input: readable, output: writable })
    expect(result).toEqual({ messagesProcessed: 1, responsesSent: 1 })
    expect(JSON.parse(chunks.join('')).id).toBe(10)
  })

  it('returns JSON-RPC -32700 Parse error on invalid JSON and keeps processing subsequent messages', async () => {
    const server = createSampleServer()
    async function* input() {
      yield '{broken json\n'
      yield '\n   \n'
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })}\n`
    }

    const written: string[] = []
    const result = await serveMCPStdio(server, {
      input: input(),
      output: { write: chunk => written.push(chunk) },
    })

    expect(result.messagesProcessed).toBe(2)
    expect(result.responsesSent).toBe(2)
    const first = JSON.parse(written[0]!)
    expect(first.id).toBeNull()
    expect(first.error.code).toBe(-32700)
    expect(JSON.parse(written[1]!).id).toBe(99)
  })

  it('forwards custom headers and respects AbortSignal', async () => {
    const server = createMCPServer({
      name: 'auth-stdio',
      version: '1.0.0',
      authenticate: req => req.headers.get('authorization') === 'Bearer local-token'
        ? { ok: true }
        : new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }), { status: 401 }),
      tools: [],
    })

    const controller = new AbortController()
    async function* input() {
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`
      controller.abort()
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`
    }

    const written: string[] = []
    const result = await serveMCPStdio(server, {
      input: input(),
      output: { write: chunk => written.push(chunk) },
      headers: { Authorization: 'Bearer local-token' },
      signal: controller.signal,
    })

    expect(result.messagesProcessed).toBe(1)
    expect(result.responsesSent).toBe(1)
    expect(JSON.parse(written[0]!).result).toEqual({})
  })
})
