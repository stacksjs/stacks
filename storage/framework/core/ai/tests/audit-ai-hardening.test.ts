import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRepository } from '../src/buddy'
import { createDevMCPServer } from '../src/dev-mcp'
import { assertSafeMcpUrl, MCPClient } from '../src/mcp'
import { buildMessageWithImages, normalizeMessagesForProvider, validateImageUrl } from '../src/utils/vision'

describe('AI hardening: buddy openRepository, dev-mcp, MCPClient, and vision', () => {
  it('blocks non-allowlisted SSH git hosts and out-of-workspace local repositories', async () => {
    await expect(openRepository('git@evil.example.com:attacker/repo.git')).rejects.toThrow(/not in the allowed git hosts/)

    const outsideDir = mkdtempSync(join(tmpdir(), 'buddy-outside-'))
    mkdirSync(join(outsideDir, '.git'))
    try {
      await expect(openRepository(outsideDir)).rejects.toThrow(/outside the allowed workspace roots/)
    }
    finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('delegates dev-mcp database_query to isolated queryReadOnly when provided', async () => {
    let queryReadOnlyCalled = 0
    let genericQueryCalled = 0
    const server = createDevMCPServer({
      queryRunner: {
        driver: 'postgres',
        async query() {
          genericQueryCalled++
          return []
        },
        async queryReadOnly(sql: string) {
          queryReadOnlyCalled++
          expect(sql).toBe('SELECT 1 AS ok')
          return [{ ok: 1 }]
        },
      },
    })

    const res = await server.handle(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'database_query', arguments: { sql: 'SELECT 1 AS ok' } },
      }),
    }))
    const payload = await res.json() as any
    expect(payload.result.isError).not.toBe(true)
    expect(queryReadOnlyCalled).toBe(1)
    expect(genericQueryCalled).toBe(0)
  })

  it('blocks SSRF / metadata / non-HTTP URLs in MCPClient and cleans up stdio child on init failure', async () => {
    expect(() => assertSafeMcpUrl('http://169.254.169.254/latest/meta-data')).toThrow(/Blocked MCP server URL/)
    expect(() => assertSafeMcpUrl('http://10.0.0.1:8080/mcp')).toThrow(/Blocked MCP server URL/)
    expect(() => assertSafeMcpUrl('http://metadata.google.internal/computeMetadata/v1/')).toThrow(/Blocked MCP server URL/)
    expect(() => assertSafeMcpUrl('file:///etc/passwd')).toThrow(/Unsupported MCP URL protocol/)
    expect(() => assertSafeMcpUrl('http://localhost:3000/mcp')).toThrow(/Blocked MCP server URL/)
    expect(assertSafeMcpUrl('http://localhost:3000/mcp', { allowLocalhost: true })).toBe('http://localhost:3000/mcp')
    expect(() => assertSafeMcpUrl('http://localhost:3000/mcp', { allowLocalhost: false })).toThrow(/Blocked MCP server URL/)

    // Stdio client whose child immediately prints invalid JSON-RPC and exits must disconnect cleanly
    const client = new MCPClient({
      name: 'bad-stdio',
      transport: {
        type: 'stdio',
        command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })); setTimeout(() => {}, 5000)'],
      },
    })
    await expect(client.connect()).rejects.toThrow(/Invalid MCP initialization response/)
    // Process handle should have been terminated & cleared by disconnect()
    expect((client as any).process).toBeNull()
  })

  it('translates Anthropic URL-source images to OpenAI image_url and rejects unsafe image URL schemes', () => {
    const out = normalizeMessagesForProvider([{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'url', url: 'https://example.com/chart.png' } as any },
      ],
    }], 'openai')

    expect(out[0]!.content).toEqual([
      { type: 'image_url', image_url: { url: 'https://example.com/chart.png' } },
    ] as any)

    expect(() => validateImageUrl('file:///etc/passwd')).toThrow(/Unsupported image URL protocol/)
    expect(() => validateImageUrl('javascript:alert(1)')).toThrow(/Unsupported image URL protocol/)
    expect(() => validateImageUrl('data:text/html;base64,PHNjcmlwdD4=')).toThrow(/Invalid image data URI/)
    expect(() => buildMessageWithImages('inspect', [{ url: 'file:///secret.png' }])).toThrow(/Unsupported image URL protocol/)
  })
})
