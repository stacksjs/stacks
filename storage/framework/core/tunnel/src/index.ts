import type { LocalTunnel, TunnelOptions } from './tunnel'
import { localTunnel, resolveTunnelPort, validateTunnelOptions } from './tunnel'

const activeTunnels = new Map<string, LocalTunnel>()

/**
 * Create a local tunnel and return a closeable handle so callers can cleanly
 * disconnect the underlying tunnel client when done.
 */
export async function createLocalTunnelHandle(portOrOptions: number | TunnelOptions): Promise<LocalTunnel> {
  const options: TunnelOptions = typeof portOrOptions === 'number'
    ? { port: portOrOptions }
    : portOrOptions
  const tunnel = await localTunnel(options)

  const originalClose = tunnel.close
  const handle: LocalTunnel = {
    ...tunnel,
    close: async (): Promise<void> => {
      if (activeTunnels.get(tunnel.url) === handle)
        activeTunnels.delete(tunnel.url)
      await originalClose()
    },
  }
  handle[Symbol.asyncDispose] = handle.close
  const previous = activeTunnels.get(tunnel.url)
  activeTunnels.set(tunnel.url, handle)
  if (previous && previous !== handle) {
    await previous.close().catch(() => {})
  }
  return handle
}

/**
 * Create a local tunnel and return its public URL.
 * The tunnel handle is tracked internally and can be closed via `closeLocalTunnel(url)`
 * or `closeLocalTunnel()`. Prefer `createLocalTunnelHandle()` for explicit lifecycle management.
 */
export async function createLocalTunnel(portOrOptions: number | TunnelOptions): Promise<string> {
  const tunnel = await createLocalTunnelHandle(portOrOptions)
  return tunnel.url
}

/**
 * Close a tracked local tunnel by URL, or close all active tunnels created via
 * `createLocalTunnel` / `createLocalTunnelHandle` when no URL is specified.
 */
export async function closeLocalTunnel(url?: string): Promise<void> {
  if (url !== undefined) {
    const tunnel = activeTunnels.get(url)
    if (tunnel) {
      activeTunnels.delete(url)
      await tunnel.close()
    }
    return
  }

  const tunnels = Array.from(activeTunnels.values())
  activeTunnels.clear()
  const settled = await Promise.allSettled(tunnels.map(tunnel => tunnel.close()))
  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (rejected)
    throw rejected.reason
}

/**
 * Deploy a tunnel server to AWS EC2.
 * Only needed for custom domains — localtunnel.dev is the shared default.
 */
export async function deployTunnelServer(config: {
  domain: string
  region?: string
  instanceType?: string
  prefix?: string
  enableSsl?: boolean
  porkbunApiKey?: string
  porkbunSecretKey?: string
  verbose?: boolean
}): Promise<unknown> {
  const { deployTunnelInfrastructure } = await import('localtunnels/cloud')
  return deployTunnelInfrastructure(config)
}

/**
 * Destroy a previously deployed tunnel server from AWS.
 */
export async function destroyTunnelServer(config: {
  domain?: string
  region?: string
  prefix?: string
  verbose?: boolean
}): Promise<unknown> {
  const { destroyTunnelInfrastructure } = await import('localtunnels/cloud')
  return destroyTunnelInfrastructure(config)
}

export { localTunnel, resolveTunnelPort, validateTunnelOptions }
export type { LocalTunnel, TunnelOptions }
