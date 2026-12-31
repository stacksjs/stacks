import type { TunnelDeployResult } from 'localtunnels/cloud'
import type {
  LocalTunnel,
  TunnelConnectInfo,
  TunnelOptions,
  TunnelReconnectInfo,
  TunnelRequestInfo,
  TunnelResponseInfo,
} from './tunnel'
import { localTunnel, resolveTunnelPort, validateTunnelOptions } from './tunnel'

export type TunnelTarget = number | TunnelOptions

export interface DeployTunnelServerConfig {
  domain: string
  region?: string
  instanceType?: string
  prefix?: string
  enableSsl?: boolean
  porkbunApiKey?: string
  porkbunSecretKey?: string
  verbose?: boolean
}

export interface DestroyTunnelServerConfig {
  domain?: string
  region?: string
  prefix?: string
  verbose?: boolean
}

const activeTunnels = new Map<string, Set<LocalTunnel>>()
const pendingTunnels = new Map<Promise<LocalTunnel>, { cancelled: boolean }>()

/**
 * Create a local tunnel and return a closeable handle so callers can cleanly
 * disconnect the underlying tunnel client when done.
 */
export async function createLocalTunnelHandle(portOrOptions: TunnelTarget): Promise<LocalTunnel> {
  const options: TunnelOptions = typeof portOrOptions === 'number'
    ? { port: portOrOptions }
    : portOrOptions
  const startup = localTunnel(options)
  const state = { cancelled: false }
  pendingTunnels.set(startup, state)

  try {
    const tunnel = await startup

    // Keep displaced clients reachable for retries if their disconnect fails.
    const group = activeTunnels.get(tunnel.url) ?? new Set<LocalTunnel>()
    const previous = [...group]
    const originalClose = tunnel.close
    const handle: LocalTunnel = {
      ...tunnel,
      close: async (): Promise<void> => {
        state.cancelled = true
        await originalClose()
        group.delete(handle)
        if (!group.size && activeTunnels.get(tunnel.url) === group)
          activeTunnels.delete(tunnel.url)
      },
    }
    handle[Symbol.asyncDispose] = handle.close
    group.add(handle)
    activeTunnels.set(tunnel.url, group)
    if (state.cancelled)
      await handle.close()
    else if (previous.length)
      await Promise.allSettled(previous.map(client => client.close()))

    if (state.cancelled)
      throw new Error('Tunnel startup cancelled by closeLocalTunnel()')

    return handle
  }
  finally {
    pendingTunnels.delete(startup)
  }
}

/**
 * Create a local tunnel and return its public URL.
 * The tunnel handle is tracked internally and can be closed via `closeLocalTunnel(url)`
 * or `closeLocalTunnel()`. Prefer `createLocalTunnelHandle()` for explicit lifecycle management.
 */
export async function createLocalTunnel(portOrOptions: TunnelTarget): Promise<string> {
  const tunnel = await createLocalTunnelHandle(portOrOptions)
  return tunnel.url
}

/**
 * Close a tracked local tunnel by URL, or close all active tunnels created via
 * `createLocalTunnel` / `createLocalTunnelHandle` when no URL is specified.
 */
export async function closeLocalTunnel(url?: string): Promise<void> {
  const tunnels = url === undefined
    ? Array.from(activeTunnels.values()).flatMap(group => [...group])
    : Array.from(activeTunnels.get(url) ?? [])
  // A cancelled start registers its handle for retries and immediately closes
  // it. Await the same disconnect before reporting shutdown as complete.
  const pending: Promise<void>[] = []

  if (url === undefined) {
    for (const [startup, state] of pendingTunnels) {
      state.cancelled = true
      pending.push(startup.then(tunnel => tunnel.close(), () => {}))
    }
  }

  const settled = await Promise.allSettled([...pending, ...tunnels.map(tunnel => tunnel.close())])
  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (rejected)
    throw rejected.reason
}

/**
 * Deploy a tunnel server to AWS EC2.
 * Only needed for custom domains — localtunnel.dev is the shared default.
 */
export async function deployTunnelServer(config: DeployTunnelServerConfig): Promise<TunnelDeployResult> {
  const { deployTunnelInfrastructure } = await import('localtunnels/cloud')
  return deployTunnelInfrastructure(config)
}

/**
 * Destroy a previously deployed tunnel server from AWS.
 */
export async function destroyTunnelServer(config: DestroyTunnelServerConfig): Promise<void> {
  const { destroyTunnelInfrastructure } = await import('localtunnels/cloud')
  return destroyTunnelInfrastructure(config)
}

export { localTunnel, resolveTunnelPort, validateTunnelOptions }
export type {
  LocalTunnel,
  TunnelConnectInfo,
  TunnelDeployResult,
  TunnelOptions,
  TunnelReconnectInfo,
  TunnelRequestInfo,
  TunnelResponseInfo,
}
