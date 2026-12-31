import type { TunnelClient } from 'localtunnels'

export interface TunnelConnectInfo {
  url: string
  subdomain: string
}

export interface TunnelRequestInfo {
  method: string
  url: string
}

export interface TunnelResponseInfo {
  status: number
  size: number
  duration?: number
}

export interface TunnelReconnectInfo {
  attempt: number
  delay: number
}

export interface TunnelOptions {
  /** Local port to expose through the tunnel */
  port: number
  /** Tunnel server URL (default: api.localtunnel.dev) */
  server?: string
  /** Explicitly allow connecting to a loopback tunnel server (for local tests/dev). */
  allowLoopbackServer?: boolean
  /** Request a specific subdomain */
  subdomain?: string
  /** Enable verbose logging */
  verbose?: boolean
  /** Connection timeout in milliseconds */
  timeout?: number
  /** Maximum reconnection attempts */
  maxReconnectAttempts?: number
  /** Called when tunnel connects */
  onConnect?: (info: TunnelConnectInfo) => void
  /** Called on each proxied request */
  onRequest?: (req: TunnelRequestInfo) => void
  /** Called on each proxied response */
  onResponse?: (res: TunnelResponseInfo) => void
  /** Called on error */
  onError?: (error: Error) => void
  /** Called when reconnecting */
  onReconnecting?: (info: TunnelReconnectInfo) => void
}

export interface LocalTunnel {
  url: string
  subdomain: string
  client: TunnelClient
  close: () => Promise<void>
  [Symbol.asyncDispose]?: () => Promise<void>
}

export function resolveTunnelPort(options?: Pick<TunnelOptions, 'port'>): number {
  const port = options?.port ?? 3000
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new RangeError(`Invalid tunnel port: ${String(port)}. Expected an integer between 1 and 65535.`)

  return port
}

function validateTunnelServer(rawServer: string, allowLoopback = false): void {
  const trimmed = rawServer.trim()
  if (!trimmed || /[\x00-\x1F\x7F\s]/.test(trimmed))
    throw new RangeError(`Invalid tunnel server: ${JSON.stringify(rawServer)}.`)

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  let parsed: URL

  try {
    parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`)
  }
  catch {
    throw new RangeError(`Invalid tunnel server URL: ${JSON.stringify(rawServer)}.`)
  }

  if (!['https:', 'http:', 'wss:', 'ws:'].includes(parsed.protocol))
    throw new RangeError(`Unsupported tunnel server protocol: ${parsed.protocol}`)
  if (parsed.username !== '' || parsed.password !== '')
    throw new RangeError('Tunnel server URL must not contain embedded credentials.')
  if (!hasScheme && (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== ''))
    throw new RangeError(`Invalid tunnel server host: ${JSON.stringify(rawServer)}.`)

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const isMetadataOrWildcard = !host
    || host === '0.0.0.0'
    || host === '::'
    || host.startsWith('169.254.')
    || host === 'metadata.google.internal'
    || host === 'fd00:ec2::254'
  const isLoopback = host === 'localhost'
    || host.endsWith('.localhost')
    || host === '::1'
    || host.startsWith('127.')

  if (isMetadataOrWildcard || (!allowLoopback && isLoopback)) {
    throw new RangeError(`Refusing unsafe loopback or metadata tunnel server host: ${JSON.stringify(host)}.`)
  }
}

export function validateTunnelOptions(opts: TunnelOptions): void {
  resolveTunnelPort(opts)
  if (opts.server !== undefined)
    validateTunnelServer(opts.server, opts.allowLoopbackServer === true)
  if (opts.timeout !== undefined && (typeof opts.timeout !== 'number' || !Number.isFinite(opts.timeout) || opts.timeout <= 0))
    throw new RangeError(`Invalid tunnel timeout: ${String(opts.timeout)}. Expected a positive number.`)
  if (opts.maxReconnectAttempts !== undefined && (typeof opts.maxReconnectAttempts !== 'number' || !Number.isInteger(opts.maxReconnectAttempts) || opts.maxReconnectAttempts < 0))
    throw new RangeError(`Invalid maxReconnectAttempts: ${String(opts.maxReconnectAttempts)}. Expected a non-negative integer.`)
  if (opts.subdomain !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(opts.subdomain))
    throw new RangeError(`Invalid tunnel subdomain: ${JSON.stringify(opts.subdomain)}.`)
}

export async function localTunnel(options?: TunnelOptions | { port: number }): Promise<LocalTunnel> {
  const { startLocalTunnel } = await import('localtunnels')
  const opts: TunnelOptions = options ?? { port: 3000 }
  validateTunnelOptions(opts)
  const port = resolveTunnelPort(opts)

  const tunnelOpts: Parameters<typeof startLocalTunnel>[0] = {
    port,
    ...(opts.server ? { server: opts.server } : {}),
    ...(opts.subdomain ? { subdomain: opts.subdomain } : {}),
    ...(opts.verbose !== undefined ? { verbose: opts.verbose } : {}),
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    ...(opts.maxReconnectAttempts !== undefined ? { maxReconnectAttempts: opts.maxReconnectAttempts } : {}),
    ...(opts.onConnect ? { onConnect: opts.onConnect } : {}),
    ...(opts.onRequest ? { onRequest: opts.onRequest } : {}),
    ...(opts.onResponse ? { onResponse: opts.onResponse } : {}),
    ...(opts.onError ? { onError: opts.onError } : {}),
    ...(opts.onReconnecting ? { onReconnecting: opts.onReconnecting } : {}),
  }

  const client = await startLocalTunnel(tunnelOpts)

  let closed = false
  let closing: Promise<void> | null = null
  const close = async (): Promise<void> => {
    if (closed)
      return
    if (closing)
      return closing
    // Publish the promise before disconnect can synchronously fire callbacks.
    closing = Promise.resolve().then(async () => {
      await client.disconnect()
      closed = true
    }).finally(() => {
      closing = null
    })
    return closing
  }

  try {
    return {
      url: client.getTunnelUrl(),
      subdomain: client.getSubdomain(),
      client,
      close,
      [Symbol.asyncDispose]: close,
    }
  }
  catch (error) {
    await close().catch(() => {})
    throw error
  }
}
