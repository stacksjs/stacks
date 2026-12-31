import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { bold, cyan, dim, formatTable, log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export interface ListedMCPTool {
  name: string
  title?: string
  description?: string
  annotations?: Record<string, unknown>
}

interface MCPHandleable {
  handle: (request: Request) => Promise<Response>
}

/**
 * Query a running/in-memory MCP server for all registered tools via JSON-RPC
 * `tools/list`, handling pagination if the server returns `nextCursor`.
 */
export async function listDevMCPTools(server: MCPHandleable): Promise<ListedMCPTool[]> {
  const tools: ListedMCPTool[] = []
  let cursor: string | undefined
  let id = 1

  while (true) {
    const request = new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: id++,
        method: 'tools/list',
        params: cursor ? { cursor } : {},
      }),
    })

    const response = await server.handle(request)
    if (!response.ok)
      throw new Error(`MCP tools/list failed with HTTP ${response.status}`)

    const payload = await response.json() as {
      result?: { tools?: ListedMCPTool[], nextCursor?: string }
      error?: { message?: string }
    }

    if (payload.error)
      throw new Error(payload.error.message || 'MCP tools/list returned an error')

    if (Array.isArray(payload.result?.tools))
      tools.push(...payload.result.tools)

    if (!payload.result?.nextCursor)
      break

    cursor = payload.result.nextCursor
  }

  return tools
}

export function mcp(buddy: CLI): void {
  buddy
    .command('mcp', 'Start the local Stacks development MCP server over stdio')
    .option('--list-tools', 'Print all registered introspection tools and exit', { default: false })
    .option('--json', 'Output tool listing as JSON (with --list-tools)', { default: false })
    .example('buddy mcp')
    .example('buddy mcp --list-tools')
    .example('buddy mcp --list-tools --json')
    .action(async (options: { listTools?: boolean, json?: boolean }) => {
      try {
        const { createDevMCPServer, serveMCPStdio } = await import('@stacksjs/ai')
        const server = createDevMCPServer({ projectRoot: process.cwd() })

        if (options.listTools) {
          const tools = await listDevMCPTools(server)

          if (options.json) {
            process.stdout.write(`${JSON.stringify(tools, null, 2)}\n`)
          }
          else {
            const rows = tools.map(tool => [
              cyan(tool.name),
              tool.title ?? '-',
              tool.description ?? '',
            ])
            const border = process.stdout.isTTY ? 'unicode' : 'compact'
            process.stdout.write(`${bold('Stacks Dev MCP Tools')} ${dim(`(${tools.length} registered)`)}\n\n`)
            process.stdout.write(`${formatTable(['Tool', 'Title', 'Description'], rows, { border })}\n`)
          }

          process.exit(ExitCode.Success)
        }

        // MCP stdio transport owns stdout exclusively for JSON-RPC 2.0 framing;
        // operational diagnostics must only go to stderr.
        process.stderr.write('[buddy mcp] Stacks Dev MCP server listening on stdio...\n')
        await serveMCPStdio(server)
        process.exit(ExitCode.Success)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`[buddy mcp] ${message}\n`)
        await log.error('MCP server failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })
}
