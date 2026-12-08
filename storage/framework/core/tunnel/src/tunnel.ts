import type { TunnelClient } from 'localtunnels'

export interface TunnelOptions {
  /** Local port to expose through the tunnel */
  port: number
  /** Tunnel server URL (default: api.localtunnel.dev) */
  server?: string
  /** Request a specific subdomain */
  subdomain?: string
  /** Enable verbose logging */
  verbose?: boolean
  /** Connection timeout in milliseconds */
  timeout?: number
  /** Maximum reconnection attempts */
  maxReconnectAttempts?: number
  /** Called when tunnel connects */
  onConnect?: (info: { url: string, subdomain: string }) => void
  /** Called on each proxied request */
  onRequest?: (req: { method: string, url: string }) => void
  /** Called on each proxied response */
  onResponse?: (res: { status: number, size: number, duration?: number }) => void
  /** Called on error */
  onError?: (error: Error) => void
  /** Called when reconnecting */
  onReconnecting?: (info: { attempt: number, delay: number }) => void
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

export function validateTunnelOptions(opts: TunnelOptions): void {
  resolveTunnelPort(opts)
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
    closing = (async () => {
      await client.disconnect()
      closed = true
    })().finally(() => {
      closing = null
    })
    return closing
  }

  return {
    url: client.getTunnelUrl(),
    subdomain: client.getSubdomain(),
    client,
    close,
    [Symbol.asyncDispose]: close,
  }
}
