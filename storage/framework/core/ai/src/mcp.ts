/**
 * MCP (Model Context Protocol) Module
 *
 * Implements an MCP client for connecting to MCP servers, discovering tools,
 * and invoking them through AI providers. This enables AI models to interact
 * with external services via a standardized protocol.
 *
 * @see https://modelcontextprotocol.io
 */

// ============================================================================
// Types
// ============================================================================

export interface MCPServerConfig {
  name: string
  transport: MCPTransport
  capabilities?: MCPCapabilities
}

export type MCPTransport =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'sse'; url: string; headers?: Record<string, string>; allowPrivateNetwork?: boolean; allowLocalhost?: boolean }
  | { type: 'streamable-http'; url: string; headers?: Record<string, string>; allowPrivateNetwork?: boolean; allowLocalhost?: boolean }

function isBlockedPrivateOrMetadataHost(hostname: string, allowLocalhost: boolean): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host) return true
  if (host === 'metadata.google.internal' || host === 'metadata' || host.endsWith('.internal'))
    return true

  const isLoopback = host === 'localhost'
    || host === '::1'
    || host === '0:0:0:0:0:0:0:1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  if (isLoopback)
    return !allowLocalhost

  // IPv4 private, link-local (AWS/GCP metadata 169.254.169.254), unspecified, CGNAT
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)

  if (ipv4Match) {
    const a = Number(ipv4Match[1])
    const b = Number(ipv4Match[2])
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true

    return false
  }

  // IPv6 unspecified / link-local / unique-local / NAT64 / 6to4 / Teredo / IPv4-mapped (hex or dotted)
  if (host.includes(':')) {
    if (host === '::' || host === '0:0:0:0:0:0:0:0') return true
    if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) return true
    if (host.startsWith('fc') || host.startsWith('fd')) return true
    // NAT64 (64:ff9b::/96), 6to4 (2002::/16), Teredo (2001:0::/32) can encapsulate private IPv4
    if (host.startsWith('64:ff9b:') || host.startsWith('2002:') || host.startsWith('2001:0:') || host.startsWith('2001:0000:'))
      return true

    if (host.startsWith('::ffff:')) {
      const mapped = host.slice(7)
      // Hex IPv4-mapped form e.g. ::ffff:a9fe:a9fe or ::ffff:7f00:1
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped)

      if (hexPair) {
        const hi = Number.parseInt(hexPair[1]!, 16)
        const lo = Number.parseInt(hexPair[2]!, 16)
        const dotted = `${(hi >> 8) & 0xFF}.${hi & 0xFF}.${(lo >> 8) & 0xFF}.${lo & 0xFF}`
        return isBlockedPrivateOrMetadataHost(dotted, allowLocalhost)
      }

      return isBlockedPrivateOrMetadataHost(mapped, allowLocalhost)
    }
    // Deprecated IPv4-compatible IPv6 (::169.254.169.254)
    if (host.startsWith('::') && host.slice(2).includes('.')) {
      return isBlockedPrivateOrMetadataHost(host.slice(2), allowLocalhost)
    }
  }

  return false
}

export function assertSafeMcpUrl(
  rawUrl: string,
  options?: { allowPrivateNetwork?: boolean, allowLocalhost?: boolean },
): string {
  let parsed: URL

  try {
    parsed = new URL(rawUrl)
  }
  catch {
    throw new Error(`Invalid MCP server URL: ${rawUrl}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported MCP URL protocol "${parsed.protocol}": only http: and https: are allowed`)
  }

  if (!options?.allowPrivateNetwork) {
    const allowLocalhost = options?.allowLocalhost === true
    if (isBlockedPrivateOrMetadataHost(parsed.hostname, allowLocalhost)) {
      throw new Error(`Blocked MCP server URL targeting private or metadata address: ${parsed.hostname}`)
    }
  }

  return parsed.toString()
}

export interface MCPCapabilities {
  tools?: boolean
  resources?: boolean
  prompts?: boolean
}

export interface MCPTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean, destructiveHint?: boolean, idempotentHint?: boolean, openWorldHint?: boolean }
}

export interface MCPResource {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export interface MCPPrompt {
  name: string
  description?: string
  arguments?: Array<{
    name: string
    description?: string
    required?: boolean
  }>
}

export interface MCPToolCallResult {
  structuredContent?: Record<string, unknown>
  content: Array<{
    type: 'text' | 'image' | 'resource'
    text?: string
    data?: string
    mimeType?: string
  }>
  isError?: boolean
}

export interface MCPResourceContent {
  uri: string
  mimeType?: string
  text?: string
  blob?: string
}

// ============================================================================
// MCP Client
// ============================================================================

/**
 * MCP Client for connecting to Model Context Protocol servers.
 *
 * Supports stdio and SSE/streamable-http transports.
 * Provides tool discovery, invocation, resource reading, and prompt listing.
 */
export class MCPClient {
  private config: MCPServerConfig
  private process: ReturnType<typeof import('bun').spawn> | null = null
  private requestId = 0
  private pendingRequests = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private tools: MCPTool[] = []
  private resources: MCPResource[] = []
  private prompts: MCPPrompt[] = []
  private initialized = false
  private buffer = ''
  private protocolVersion = '2025-11-25'
  private sessionId: string | null = null
  private serverCapabilities: Record<string, unknown> | null = null

  constructor(config: MCPServerConfig) {
    this.config = config
  }

  /**
   * Connect to the MCP server and initialize the session.
   */
  async connect(): Promise<void> {
    if (this.config.transport.type === 'stdio') {
      await this.connectStdio()
    }
    else if (this.config.transport.type === 'sse' || this.config.transport.type === 'streamable-http') {
      await this.connectHTTP()
    }
    else {
      throw new Error(`Unsupported transport type: ${(this.config.transport as { type?: string }).type}`)
    }

    this.initialized = true
  }

  private async connectStdio(): Promise<void> {
    if (this.process) {
      await this.disconnect().catch(() => {})
    }

    const transport = this.config.transport as { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
    const { spawn } = await import('bun')

    const minimalEnv: Record<string, string> = {}

    for (const key of ['PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'LC_ALL']) {
      const value = process.env[key]
      if (value !== undefined)
        minimalEnv[key] = value
    }

    this.process = spawn([transport.command, ...(transport.args || [])], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      detached: process.platform !== 'win32',
      env: { ...minimalEnv, ...transport.env },
    })

    // Start reading stdout for responses
    this.readStdout()

    try {
      // Send initialize request
      const initialized = await this.sendRequest<{
        capabilities?: Record<string, unknown>
        protocolVersion?: string
      }>('initialize', {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: { name: 'stacks-ai', version: '1.0.0' },
      })

      this.serverCapabilities = initialized?.capabilities ?? {}
      if (typeof initialized?.protocolVersion !== 'string') throw new Error('Invalid MCP initialization response')

      this.protocolVersion = initialized.protocolVersion

      // Send initialized notification
      await this.sendNotification('notifications/initialized', {})

      // Discover capabilities
      await this.discoverCapabilities()
    }
    catch (error) {
      await this.disconnect().catch(() => {})
      throw error
    }
  }

  private async parseHttpRpcResponse<T = unknown>(response: Response): Promise<{ result?: T, error?: { message?: string } }> {
    const MAX_SSE_BYTES = 16 * 1024 * 1024 // 16 MiB cap
    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    if (contentType.includes('text/event-stream')) {
      const contentLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(contentLength) && contentLength > MAX_SSE_BYTES)
        throw new Error(`MCP SSE response exceeds maximum size of ${MAX_SSE_BYTES} bytes`)

      let text: string
      const reader = response.body?.getReader()

      if (reader) {
        const chunks: Uint8Array[] = []
        let total = 0

        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue

            total += value.byteLength

            if (total > MAX_SSE_BYTES) {
              await reader.cancel().catch(() => {})
              throw new Error(`MCP SSE response exceeds maximum size of ${MAX_SSE_BYTES} bytes`)
            }

            chunks.push(value)
          }
        }
        finally {
          reader.releaseLock()
        }

        const merged = new Uint8Array(total)
        let offset = 0

        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }

        text = new TextDecoder().decode(merged)
      }
      else {
        text = await response.text()
        if (Buffer.byteLength(text, 'utf8') > MAX_SSE_BYTES)
          throw new Error(`MCP SSE response exceeds maximum size of ${MAX_SSE_BYTES} bytes`)
      }

      // Group consecutive `data:` lines into SSE event blocks (delimited by blank lines)
      // so multi-line JSON-RPC SSE payloads parse properly.
      const events: string[] = []
      let currentData: string[] = []

      for (const line of text.split(/\r?\n/)) {
        if (line === '') {
          if (currentData.length > 0) {
            events.push(currentData.join('\n'))
            currentData = []
          }
          continue
        }

        if (line.startsWith('data:')) {
          const val = line.slice(5)
          currentData.push(val.startsWith(' ') ? val.slice(1) : val)
        }
      }

      if (currentData.length > 0)
        events.push(currentData.join('\n'))

      for (let i = events.length - 1; i >= 0; i--) {
        const candidate = events[i]!.trim()
        if (!candidate) continue

        try {
          const parsed = JSON.parse(candidate)
          if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed))
            return parsed
        }
        catch {
          // keep looking for the JSON-RPC envelope
        }
      }

      throw new Error('MCP SSE response contained no valid JSON-RPC message')
    }
    return response.json()
  }

  private async connectHTTP(): Promise<void> {
    const transport = this.config.transport as {
      type: 'sse' | 'streamable-http'
      url: string
      headers?: Record<string, string>
      allowPrivateNetwork?: boolean
      allowLocalhost?: boolean
    }
    const safeUrl = assertSafeMcpUrl(transport.url, {
      allowPrivateNetwork: transport.allowPrivateNetwork,
      allowLocalhost: transport.allowLocalhost,
    })

    // Send initialize via HTTP
    const response = await fetch(safeUrl, {
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
      method: 'POST',
      headers: {
        ...transport.headers,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.nextId(),
        method: 'initialize',
        params: {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: { name: 'stacks-ai', version: '1.0.0' },
        },
      }),
    })

    if (!response.ok) {
      const error = await response.text()
      throw new Error(`MCP HTTP connection error: ${error}`)
    }

    const initialized = await this.parseHttpRpcResponse<{
      capabilities?: Record<string, unknown>
      protocolVersion?: string
    }>(response)

    if (initialized.error || typeof initialized.result?.protocolVersion !== 'string')
      throw new Error(initialized.error?.message || 'Invalid MCP initialization response')

    this.serverCapabilities = initialized.result.capabilities ?? {}
    this.protocolVersion = initialized.result.protocolVersion
    this.sessionId = response.headers.get('mcp-session-id')
    await this.sendNotification('notifications/initialized')
    await this.discoverCapabilities()
  }

  private async writeStdio(message: string): Promise<void> {
    const stdin = this.process?.stdin as
      | { write?: (data: Uint8Array | string) => number | Promise<number>, flush?: () => number | Promise<number>, getWriter?: () => WritableStreamDefaultWriter<Uint8Array> }
      | undefined
    if (!stdin)
      return

    const bytes = new TextEncoder().encode(message)

    if (typeof stdin.write === 'function') {
      await stdin.write(bytes)
      if (typeof stdin.flush === 'function')
        await stdin.flush()
    }
    else if (typeof stdin.getWriter === 'function') {
      const writer = stdin.getWriter()

      try {
        await writer.write(bytes)
      }
      finally {
        writer.releaseLock()
      }
    }
  }

  private async readStdout(): Promise<void> {
    if (!this.process) return

    // Bun types a subprocess stream as `number | ReadableStream` (a raw fd, or a
    // piped stream). This process is spawned with pipes, so it is the stream.
    const reader = (this.process.stdout as ReadableStream<Uint8Array> | undefined)?.getReader()
    if (!reader) return

    const decoder = new TextDecoder()
    const MAX_BUFFER_CHARS = 16 * 1024 * 1024

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        this.buffer += decoder.decode(value, { stream: true })

        if (this.buffer.length > MAX_BUFFER_CHARS) {
          this.buffer = ''
          throw new Error('MCP stdio message exceeded 16 MiB buffer limit')
        }

        this.processBuffer()
      }
    }
    catch {
      // Process exited or stream overflowed
    }
    finally {
      const disconnectError = new Error('MCP stdio transport closed before response arrived')

      for (const [id, pending] of this.pendingRequests) {
        this.pendingRequests.delete(id)
        pending.reject(disconnectError)
      }
    }
  }

  private processBuffer(): void {
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() || ''

    for (const line of lines) {
      if (!line.trim()) continue

      try {
        const message = JSON.parse(line)

        if (message.id !== undefined && this.pendingRequests.has(message.id)) {
          const pending = this.pendingRequests.get(message.id)!
          this.pendingRequests.delete(message.id)

          if (message.error) {
            pending.reject(new Error(message.error.message || 'MCP error'))
          }
          else {
            pending.resolve(message.result)
          }
        }
      }
      catch {
        // Skip invalid JSON
      }
    }
  }

  private nextId(): number {
    return ++this.requestId
  }

  private async sendRequest<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId()

    const message = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    }) + '\n'

    if (this.config.transport.type === 'stdio' && this.process) {
      const promise = new Promise<T>((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.pendingRequests.delete(id)
          reject(new Error(`MCP request timeout: ${method}`))
        }, 30000)

        this.pendingRequests.set(id, {
          resolve: (value: unknown) => {
            clearTimeout(timeout)
            resolve(value as T)
          },
          reject: (error: Error) => {
            clearTimeout(timeout)
            reject(error)
          },
        })
      })
      try {
        await this.writeStdio(message)
      }
      catch (error) {
        const pending = this.pendingRequests.get(id)
        this.pendingRequests.delete(id)
        pending?.reject(error instanceof Error ? error : new Error(String(error)))
      }

      return promise
    }

    if (this.config.transport.type === 'sse' || this.config.transport.type === 'streamable-http') {
      const transport = this.config.transport as {
        url: string
        headers?: Record<string, string>
        allowPrivateNetwork?: boolean
        allowLocalhost?: boolean
      }
      const safeUrl = assertSafeMcpUrl(transport.url, {
        allowPrivateNetwork: transport.allowPrivateNetwork,
        allowLocalhost: transport.allowLocalhost,
      })

      const response = await fetch(safeUrl, {
        signal: AbortSignal.timeout(30000),
        redirect: 'error',
        method: 'POST',
        headers: {
          ...transport.headers,
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'MCP-Protocol-Version': this.protocolVersion,
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
        body: message,
      })

      if (!response.ok) {
        const error = await response.text()
        throw new Error(`MCP request error: ${error}`)
      }

      const result = await this.parseHttpRpcResponse(response)
      if (result.error) {
        throw new Error(result.error.message || 'MCP error')
      }

      return result.result as T
    }

    throw new Error('No transport available')
  }

  private async sendNotification(method: string, params: Record<string, unknown> = {}): Promise<void> {
    const message = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params,
    }) + '\n'

    if (this.config.transport.type === 'stdio' && this.process) {
      await this.writeStdio(message)
    }
    else if (this.config.transport.type === 'sse' || this.config.transport.type === 'streamable-http') {
      const transport = this.config.transport
      const safeUrl = assertSafeMcpUrl(transport.url, {
        allowPrivateNetwork: transport.allowPrivateNetwork,
        allowLocalhost: transport.allowLocalhost,
      })
      const response = await fetch(safeUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: {
          ...transport.headers,
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'MCP-Protocol-Version': this.protocolVersion,
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
        body: message,
      })
      if (!response.ok) throw new Error(`MCP notification failed: ${response.status}`)

      await response.body?.cancel()
    }
  }

  private async discoverCapabilities(): Promise<void> {
    const capabilities = this.config.capabilities || { tools: true, resources: true, prompts: true }
    const collect = async <TItem>(method: string, key: string): Promise<TItem[]> => {
      const items: TItem[] = []
      const seen = new Set<string>()
      let cursor: string | undefined

      do {
        const result = await this.sendRequest<Record<string, unknown>>(method, cursor ? { cursor } : {})
        const batch = result?.[key]
        if (!Array.isArray(batch)) throw new Error(`Invalid MCP ${key} response`)

        items.push(...(batch as TItem[]))
        cursor = result.nextCursor as string | undefined

        if (cursor !== undefined) {
          if (typeof cursor !== 'string' || seen.has(cursor) || seen.size >= 1000)
            throw new Error('Invalid or repeated MCP discovery cursor')

          seen.add(cursor)
        }
      } while (cursor !== undefined)
      return items
    }
    if (capabilities.tools !== false && (!this.serverCapabilities || this.serverCapabilities.tools)) this.tools = await collect<MCPTool>('tools/list', 'tools')
    if (capabilities.resources !== false && (!this.serverCapabilities || this.serverCapabilities.resources)) this.resources = await collect<MCPResource>('resources/list', 'resources')
    if (capabilities.prompts !== false && (!this.serverCapabilities || this.serverCapabilities.prompts)) this.prompts = await collect<MCPPrompt>('prompts/list', 'prompts')
  }

  // ========================================================================
  // Public API
  // ========================================================================

  /**
   * List available tools from the MCP server.
   */
  listTools(): MCPTool[] {
    return this.tools
  }

  /**
   * List available resources from the MCP server.
   */
  listResources(): MCPResource[] {
    return this.resources
  }

  /**
   * List available prompts from the MCP server.
   */
  listPrompts(): MCPPrompt[] {
    return this.prompts
  }

  /**
   * Call a tool on the MCP server.
   */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<MCPToolCallResult> {
    if (!this.initialized) {
      throw new Error('MCP client not connected. Call connect() first.')
    }

    const result = await this.sendRequest('tools/call', { name, arguments: args })
    return result as MCPToolCallResult
  }

  /**
   * Read a resource from the MCP server.
   */
  async readResource(uri: string): Promise<MCPResourceContent> {
    if (!this.initialized) {
      throw new Error('MCP client not connected. Call connect() first.')
    }

    const result = await this.sendRequest<{ contents?: Array<Partial<MCPResourceContent>> }>('resources/read', { uri })
    const contents = result?.contents?.[0]
    return {
      uri: contents?.uri || uri,
      mimeType: contents?.mimeType,
      text: contents?.text,
      blob: contents?.blob,
    }
  }

  /**
   * Get a prompt from the MCP server with arguments filled in.
   */
  async getPrompt(name: string, args: Record<string, string> = {}): Promise<{
    description?: string
    messages: Array<{ role: string; content: { type: string; text: string } }>
  }> {
    if (!this.initialized) {
      throw new Error('MCP client not connected. Call connect() first.')
    }

    return this.sendRequest<{
      description?: string
      messages: Array<{ role: string; content: { type: string; text: string } }>
    }>('prompts/get', { name, arguments: args })
  }

  /**
   * Convert MCP tools to the format expected by AI providers (e.g., Anthropic tool_use).
   */
  toAnthropicTools(): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
    return this.tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }))
  }

  /**
   * Convert MCP tools to OpenAI function calling format.
   */
  toOpenAITools(): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
    return this.tools.map(tool => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }))
  }

  /**
   * Disconnect from the MCP server.
   *
   * Reject every still-pending request before clearing them — otherwise
   * callers that `await client.callTool(...)` past a disconnect hang
   * forever waiting for a response that will never arrive (the timeout
   * inside sendRequest would have fired, but only if disconnect was
   * called less than 30s into a request).
   */
  async disconnect(): Promise<void> {
    if (this.process) {
      const proc = this.process
      this.process = null
      const pid = (proc as { pid?: number }).pid

      try {
        if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
          try { process.kill(-pid, 'SIGTERM') } catch {}
          try { process.kill(-pid, 'SIGKILL') } catch {}
        }

        proc.kill('SIGKILL')
      }
      catch {}
    }

    for (const pending of this.pendingRequests.values()) {
      try { pending.reject(new Error('MCP client disconnected')) } catch { /* ignore */ }
    }

    this.pendingRequests.clear()

    this.initialized = false
    this.tools = []
    this.resources = []
    this.prompts = []
  }

  /**
   * Check if the client is connected.
   */
  get isConnected(): boolean {
    return this.initialized
  }

  /**
   * Get the server name.
   */
  get serverName(): string {
    return this.config.name
  }
}

// ============================================================================
// MCP Manager (Multi-Server)
// ============================================================================

/**
 * Manages connections to multiple MCP servers.
 */
export class MCPManager {
  private clients = new Map<string, MCPClient>()

  /**
   * Add and connect to an MCP server.
   */
  async addServer(config: MCPServerConfig): Promise<MCPClient> {
    if (this.clients.has(config.name)) {
      throw new Error(`MCP server already registered: ${config.name}`)
    }

    const client = new MCPClient(config)
    await client.connect()
    this.clients.set(config.name, client)
    return client
  }

  /**
   * Remove and disconnect from an MCP server.
   */
  async removeServer(name: string): Promise<void> {
    const client = this.clients.get(name)

    if (client) {
      await client.disconnect()
      this.clients.delete(name)
    }
  }

  /**
   * Get a connected MCP client by server name.
   */
  getServer(name: string): MCPClient | undefined {
    return this.clients.get(name)
  }

  /**
   * List all connected server names.
   */
  listServers(): string[] {
    return Array.from(this.clients.keys())
  }

  /**
   * Get all tools from all connected servers.
   * Tool names are prefixed with the server name to avoid conflicts.
   */
  getAllTools(): Array<MCPTool & { serverName: string }> {
    const allTools: Array<MCPTool & { serverName: string }> = []

    for (const [name, client] of this.clients) {
      for (const tool of client.listTools()) {
        allTools.push({ ...tool, serverName: name })
      }
    }

    return allTools
  }

  /**
   * Call a tool, routing to the correct server.
   * Tool name format: "serverName/toolName" or just "toolName" if unique.
   */
  async callTool(toolPath: string, args: Record<string, unknown> = {}): Promise<MCPToolCallResult> {
    const separator = toolPath.includes('/') ? '/' : toolPath.includes('__') ? '__' : null

    if (separator) {
      const idx = toolPath.indexOf(separator)
      const serverName = toolPath.slice(0, idx)
      const toolName = toolPath.slice(idx + separator.length)
      if (!serverName || !toolName)
        throw new Error(`Invalid MCP tool path: ${toolPath}`)

      const client = this.clients.get(serverName)
      if (client)
        return client.callTool(toolName, args)
      if (separator === '/')
        throw new Error(`MCP server not found: ${serverName}`)
    }

    // Search all servers for the tool
    for (const [, client] of this.clients) {
      const tools = client.listTools()
      if (tools.some(t => t.name === toolPath)) {
        return client.callTool(toolPath, args)
      }
    }

    throw new Error(`MCP tool not found: ${toolPath}`)
  }

  /**
   * Convert all tools to Anthropic format with server-prefixed names.
   */
  toAnthropicTools(): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
    const tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }> = []

    for (const [serverName, client] of this.clients) {
      for (const tool of client.listTools()) {
        tools.push({
          name: `${serverName}__${tool.name}`,
          description: `[${serverName}] ${tool.description}`,
          input_schema: tool.inputSchema,
        })
      }
    }

    return tools
  }

  /**
   * Convert all tools to OpenAI format with server-prefixed names.
   */
  toOpenAITools(): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
    const tools: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> = []

    for (const [serverName, client] of this.clients) {
      for (const tool of client.listTools()) {
        tools.push({
          type: 'function',
          function: {
            name: `${serverName}__${tool.name}`,
            description: `[${serverName}] ${tool.description}`,
            parameters: tool.inputSchema,
          },
        })
      }
    }

    return tools
  }

  /**
   * Disconnect from all servers.
   */
  async disconnectAll(): Promise<void> {
    const disconnects = Array.from(this.clients.values()).map(c => c.disconnect())
    await Promise.all(disconnects)
    this.clients.clear()
  }
}

// ============================================================================
// Convenience Functions
// ============================================================================

/**
 * Create and connect to an MCP server using stdio transport.
 */
export async function connectStdio(
  name: string,
  command: string,
  args?: string[],
  env?: Record<string, string>,
): Promise<MCPClient> {
  const client = new MCPClient({
    name,
    transport: { type: 'stdio', command, args, env },
  })
  await client.connect()
  return client
}

/**
 * Create and connect to an MCP server using HTTP transport.
 */
export async function connectHTTP(
  name: string,
  url: string,
  headers?: Record<string, string>,
): Promise<MCPClient> {
  const client = new MCPClient({
    name,
    transport: { type: 'streamable-http', url, headers },
  })
  await client.connect()
  return client
}

// ============================================================================
// Exports
// ============================================================================

export interface AIMcpFacade {
  MCPClient: typeof MCPClient
  MCPManager: typeof MCPManager
  connectStdio: typeof connectStdio
  connectHTTP: typeof connectHTTP
}

export const mcp: AIMcpFacade = {
  MCPClient,
  MCPManager,
  connectStdio,
  connectHTTP,
}
