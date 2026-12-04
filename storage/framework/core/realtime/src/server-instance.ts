import type { BroadcastServer, ConnectionAuthorizationResult, ServerConfig, User } from 'ts-broadcasting'
import { Broadcast, BroadcastServer as Server } from 'ts-broadcasting'
import type { ClusterEnvelope, RedisClusterFanout } from './redis-cluster'
import { recordBroadcast } from './replay-buffer'
import { getWsAuthenticator } from './ws'

let serverInstance: BroadcastServer | null = null
let removeReplayHook: (() => void) | null = null
let clusterFanout: RedisClusterFanout | null = null
let removeClusterListener: (() => void) | null = null
let forwardingFromCluster = false

/**
 * Attach (or detach with `null`) a Redis Pub/Sub cluster fan-out coordinator
 * to this server node.
 *
 * Outgoing local broadcasts are automatically published to remote nodes, and
 * incoming remote envelopes are forwarded to local WebSocket subscribers
 * without re-publishing back to the cluster.
 */
export function setClusterFanout(fanout: RedisClusterFanout | null): void {
  removeClusterListener?.()
  removeClusterListener = null
  clusterFanout = fanout

  if (fanout) {
    removeClusterListener = fanout.onRemoteMessage((envelope) => {
      if (!serverInstance) return
      forwardingFromCluster = true
      try {
        serverInstance.broadcast(envelope.channel, envelope.event, envelope.data, envelope.exclude)
      }
      finally {
        forwardingFromCluster = false
      }
    })
  }
}

/**
 * Return the currently attached cluster fan-out coordinator, if any.
 */
export function getClusterFanout(): RedisClusterFanout | null {
  return clusterFanout
}

/**
 * Broadcast an event locally (if a server is active) AND publish it across the
 * configured cluster fan-out coordinator so remote nodes deliver it to their
 * subscribers.
 */
export async function broadcastToCluster(
  channel: string,
  event: string,
  data?: unknown,
  exclude?: string | string[],
): Promise<ClusterEnvelope | null> {
  if (serverInstance) {
    // Emit locally with forwarding guard so the broadcast hook does not double-publish
    forwardingFromCluster = true
    try {
      serverInstance.broadcast(channel, event, data, exclude)
    }
    finally {
      forwardingFromCluster = false
    }
  }

  if (!clusterFanout) return null
  return clusterFanout.emit(channel, event, data, exclude)
}

/**
 * Set the global broadcast server instance.
 *
 * ts-broadcasting's own facade is pointed at it too. `@stacksjs/realtime`
 * re-exports ts-broadcasting, so `broadcast()`, `broadcastToUser()` and
 * `Broadcast.send()` from this package are ts-broadcasting's, and they read
 * the server from `Broadcast.setServer()`, which nothing called. Every one of
 * them threw "Broadcast server not initialized" against a running server -
 * including the ORM, which broadcasts model events through `broadcast()` and
 * logs that error, so no model event ever reached a socket.
 *
 * The replay buffer is installed on the server as a broadcast hook, so
 * every broadcast - `emit()`, `channel()`, `runBroadcast()`, the facade, the
 * legacy `Broadcast` class - is recorded and carries its sequence number to
 * clients as a top-level `seq` field. Recording used to happen only in the
 * legacy class, and the number never left the server.
 */
export function setServer(server: BroadcastServer | null): void {
  removeReplayHook?.()
  removeReplayHook = null

  serverInstance = server
  // The facade takes no null in its types; clearing it is what a stopped
  // server needs, so a later broadcast fails as "not initialized" rather than
  // writing to a closed one.
  Broadcast.setServer(server as BroadcastServer)

  if (server) {
    removeReplayHook = server.addBroadcastHook(({ channel, event, data }) => {
      const seq = recordBroadcast(channel, event, data)
      if (clusterFanout && !forwardingFromCluster) {
        void clusterFanout.emit(channel, event, data).catch(() => {})
      }
      return seq === null ? undefined : { seq }
    })
  }
}

/**
 * Get the global broadcast server instance
 */
export function getServer(): BroadcastServer | null {
  return serverInstance
}

/** Initialize the native broadcast engine for HTTP stream consumers, without binding a socket port. */
export function createBroadcastHub(config: ServerConfig = {}): BroadcastServer {
  if (serverInstance) return serverInstance
  const server = new Server(config)
  setServer(server)
  return server
}

function isLoopbackHostname(host: string): boolean {
  const normalized = host.toLowerCase()
  return normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '[::1]'
}

function isAllowedWsOrigin(req: Request, config: ServerConfig): boolean {
  const originHeader = req.headers.get('origin')
  if (!originHeader)
    return true

  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(originHeader)
  }
  catch {
    return false
  }

  const origin = parsedOrigin.origin

  // Same-origin upgrades are always allowed.
  try {
    const reqUrl = new URL(req.url)
    if (reqUrl.origin === origin)
      return true
    // Allow loopback-to-loopback during local development (e.g. dashboard on :3000 -> ws on :6001).
    if (isLoopbackHostname(reqUrl.hostname) && isLoopbackHostname(parsedOrigin.hostname))
      return true
  }
  catch { /* ignore invalid req.url */ }

  const configuredCors = (config as { cors?: { origin?: string | string[] | boolean }, allowedOrigins?: string[] })
  const explicitOrigins = configuredCors.allowedOrigins
  if (Array.isArray(explicitOrigins)) {
    if (explicitOrigins.includes('*') || explicitOrigins.includes(origin))
      return true
  }

  const corsOrigin = configuredCors.cors?.origin
  if (corsOrigin === true || corsOrigin === '*')
    return true
  if (typeof corsOrigin === 'string' && corsOrigin === origin)
    return true
  if (Array.isArray(corsOrigin) && (corsOrigin.includes('*') || corsOrigin.includes(origin)))
    return true

  const appUrl = process.env.APP_URL?.trim()
  if (appUrl) {
    try {
      const appOrigin = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(appUrl) ? appUrl : `https://${appUrl}`).origin
      if (appOrigin === origin)
        return true
    }
    catch { /* ignore malformed APP_URL */ }
  }

  return false
}

/**
 * The connection authorizer Stacks gives the broadcast server: validates
 * browser `Origin` headers against cross-site WebSocket hijacking (CSWSH),
 * runs the authenticator installed with `setWsAuthenticator()` (read on every
 * upgrade, so one installed after the server started still applies), then
 * runs any `authorizeConnection` the app passed in its own config.
 */
function stacksConnectionAuthorizer(config: ServerConfig): NonNullable<ServerConfig['authorizeConnection']> {
  return async (req, user) => {
    if (!isAllowedWsOrigin(req, config))
      return { ok: false, status: 403, message: 'Forbidden origin' }

    let accepted: { user?: User | null, data?: Record<string, unknown> } = {}

    const authenticate = getWsAuthenticator()
    if (authenticate) {
      // A throw propagates to ts-broadcasting, which refuses the upgrade
      // with a 500 and logs the error without sending it to the client.
      const result = await authenticate(req)
      if (!result.ok)
        return { ok: false, status: result.status, message: result.message }
      accepted = { user: result.user, data: result.data }
    }

    const resolvedUser = accepted.user !== undefined ? accepted.user : user
    if (config.authorizeConnection) {
      const result = await config.authorizeConnection(req, resolvedUser)
      if (result === true)
        return { ok: true, user: resolvedUser, data: accepted.data } satisfies ConnectionAuthorizationResult
      if (result && typeof result === 'object' && result.ok) {
        return {
          ...result,
          user: result.user !== undefined ? result.user : resolvedUser,
          data: result.data !== undefined ? result.data : accepted.data,
        } satisfies ConnectionAuthorizationResult
      }
      return result
    }

    return { ok: true, user: resolvedUser, data: accepted.data } satisfies ConnectionAuthorizationResult
  }
}

/**
 * Create and start a new broadcast server.
 *
 * This is the WebSocket endpoint Stacks apps serve (`/app` and `/ws` on the
 * configured host/port), and the authenticator installed with
 * `setWsAuthenticator()` now gates it: it used to be consulted only by
 * `handleWebSocketRequest()`, which nothing called, while this server
 * upgraded every request it got.
 */
export async function createServer(config: ServerConfig): Promise<BroadcastServer> {
  const broadcasting = await import('ts-broadcasting')
  const Server = (broadcasting).BroadcastServer
  const server = new Server({ ...config, authorizeConnection: stacksConnectionAuthorizer(config) })
  await server.start()
  setServer(server)
  return server
}

/**
 * Stop the current broadcast server
 */
export async function stopServer(): Promise<void> {
  if (serverInstance) {
    await serverInstance.stop()
    setServer(null)
  }
}
