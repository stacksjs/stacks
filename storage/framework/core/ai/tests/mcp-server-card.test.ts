import { describe, expect, it } from 'bun:test'
import { buildMcpServerCard, createMCPServer, mcpTextResult, redactMcpSecrets } from '../src'

describe('@stacksjs/ai MCP server card & secret redaction', () => {
  it('builds a valid MCP server card and recursively redacts secrets', () => {
    const card = buildMcpServerCard({
      name: 'org.commshq/commshq',
      version: '1.0.0',
      title: 'CommsHQ',
      description: 'Send email and manage domains, clusters, inboxes, and delivery.',
      websiteUrl: 'https://commshq.org/docs/mcp',
      endpointUrl: 'https://commshq.org/mcp',
    })
    expect(card.$schema).toContain('server-card.schema.json')
    expect(Array.isArray(card.remotes)).toBe(true)

    const cleaned = redactMcpSecrets({
      id: 'box_1',
      webhook_secret: 'whsec_hidden',
      nested: { dkim_private_key: '-----BEGIN PRIVATE KEY-----', ok: true },
    })
    expect((cleaned as Record<string, unknown>).webhook_secret).toBeUndefined()
    expect((cleaned.nested as Record<string, unknown>).dkim_private_key).toBeUndefined()
    expect(cleaned.nested.ok).toBe(true)
  })

  it('applies redactSecrets and rateLimit hooks on MCPServer', async () => {
    let calls = 0
    const server = createMCPServer({
      name: 'commshq',
      version: '1.0.0',
      authenticate: () => ({ teamId: 1 }),
      rateLimit: () => ({ ok: ++calls <= 2, retryAfter: 60 }),
      redactSecrets: (toolName, res) => {
        if (!res.structuredContent || toolName === 'create_smtp_credential') return res
        const safe = redactMcpSecrets(res.structuredContent)
        return mcpTextResult(safe, res.isError)
      },
      tools: [{
        name: 'get_inbox',
        description: 'Get inbox',
        inputSchema: { type: 'object', properties: {} },
        execute: () => mcpTextResult({ id: 'inb_1', webhook_secret: 'secret_val' }),
      }],
    })

    const req = () => new Request('https://commshq.org/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept': 'application/json', 'mcp-protocol-version': '2026-07-28' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_inbox', arguments: {} } }),
    })

    const r1 = await server.handle(req())
    expect(r1.status).toBe(200)
    const body1 = await r1.json() as { result: { structuredContent: Record<string, unknown> } }
    expect(body1.result.structuredContent.id).toBe('inb_1')
    expect(body1.result.structuredContent.webhook_secret).toBeUndefined()

    await server.handle(req())
    const r3 = await server.handle(req())
    expect(r3.status).toBe(429)
  })
})
