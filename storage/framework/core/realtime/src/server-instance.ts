import type { BroadcastServer, ConnectionAuthorizationResult, RateLimitConfig, ServerConfig, User } from 'ts-broadcasting'
import { Broadcast, BroadcastServer as Server } from 'ts-broadcasting'
import type { ClusterEnvelope, RedisClusterFanout } from './redis-cluster'
import { recordBroadcast } from './replay-buffer'
import { getWsAuthenticator } from './ws'

/** Hardened production-safe WebSocket defaults applied by `createServer()`. */
export const DEFAULT_WS_MAX_PAYLOAD_LENGTH = 1024 * 1024 // 1 MiB
export const DEFAULT_WS_IDLE_TIMEOUT = 120 // seconds
export const DEFAULT_WS_SEND_PINGS = true
export const DEFAULT_WS_RATE_LIMIT: Readonly<RateLimitConfig> = Object.freeze({ max: 60, window: 10_000 })
export const DEFAULT_WS_MAX_CONNECTIONS_PER_IP = 100

export interface StacksServerConfig extends Omit<ServerConfig, 'rateLimit'> {
  /** Per-connection message rate limit. Defaults to 60 messages / 10s; pass `false` to disable. */
  rateLimit?: RateLimitConfig | false
  /** Maximum concurrent WebSocket connections per client IP. Defaults to 100; pass `0` or `false` to disable. */
  maxConnectionsPerIp?: number | false
  /** Optional custom client IP resolver for per-IP connection limiting. */
  resolveClientIp?: (req: Request) => string | null | undefined
}

const IP_TOKEN_KEY = '__stacksClientIpToken'
const IP_ADDR_KEY = '__stacksClientIp'
const PENDING_UPGRADE_TTL_MS = 5_000

interface PerIpTracker {
  maxPerIp: number
  countsByIp: Map<string, number>
  ipBySocketId: Map<string, string>
  pendingByToken: Map<string, { ip: string, timer: ReturnType<typeof setTimeout> }>
  checkLimit: (ip: string) => boolean
  reserve: (ip: string) => string | null
  releasePending: (token: string) => void
  bindSocket: (socketId: string, token: string | undefined, fallbackIp: string | undefined) => void
  releaseSocket: (socketId: string) => void
  clear: () => void
}

function createPerIpTracker(maxPerIp: number): PerIpTracker {
  const countsByIp = new Map<string, number>()
  const ipBySocketId = new Map<string, string>()
  const pendingByToken = new Map<string, { ip: string, timer: ReturnType<typeof setTimeout> }>()

  const decrementIp = (ip: string): void => {
    const next = (countsByIp.get(ip) ?? 0) - 1
    if (next <= 0)
      countsByIp.delete(ip)
    else
      countsByIp.set(ip, next)
  }

  const releasePending = (token: string): void => {
    const entry = pendingByToken.get(token)
    if (!entry) return
    clearTimeout(entry.timer)
    pendingByToken.delete(token)
    decrementIp(entry.ip)
  }

  return {
    maxPerIp,
    countsByIp,
    ipBySocketId,
    pendingByToken,
    checkLimit(ip: string): boolean {
      if (maxPerIp <= 0) return true
      return (countsByIp.get(ip) ?? 0) < maxPerIp
    },
    reserve(ip: string): string | null {
      if (maxPerIp <= 0) return null
      const current = countsByIp.get(ip) ?? 0
      if (current >= maxPerIp) return null
      countsByIp.set(ip, current + 1)
      const token = crypto.randomUUID()
      const timer = setTimeout(() => {
        releasePending(token)
      }, PENDING_UPGRADE_TTL_MS)
      ;(timer as { unref?: () => void }).unref?.()
      pendingByToken.set(token, { ip, timer })
      return token
    },
    releasePending,
    bindSocket(socketId: string, token: string | undefined, fallbackIp: string | undefined): void {
      if (token) {
        const entry = pendingByToken.get(token)
        if (entry) {
          clearTimeout(entry.timer)
          pendingByToken.delete(token)
          ipBySocketId.set(socketId, entry.ip)
          return
        }
      }
      if (fallbackIp) {
        countsByIp.set(fallbackIp, (countsByIp.get(fallbackIp) ?? 0) + 1)
        ipBySocketId.set(socketId, fallbackIp)
      }
    },
    releaseSocket(socketId: string): void {
      const ip = ipBySocketId.get(socketId)
      if (!ip) return
      ipBySocketId.delete(socketId)
      decrementIp(ip)
    },
    clear(): void {
      for (const entry of pendingByToken.values())
        clearTimeout(entry.timer)
      pendingByToken.clear()
      ipBySocketId.clear()
      countsByIp.clear()
    },
  }
}

export function resolveHardenedServerConfig(config: StacksServerConfig = {}): {
  serverConfig: ServerConfig
  maxConnectionsPerIp: number
} {
  const {
    rateLimit,
    maxConnectionsPerIp,
    ...rawRest
  } = config
  const rest: ServerConfig = { ...rawRest }
  delete (rest as { resolveClientIp?: unknown }).resolveClientIp

  const resolvedMaxPerIp = maxConnectionsPerIp === false || maxConnectionsPerIp === 0
    ? 0
    : (typeof maxConnectionsPerIp === 'number' && Number.isFinite(maxConnectionsPerIp) && maxConnectionsPerIp > 0
        ? Math.floor(maxConnectionsPerIp)
        : DEFAULT_WS_MAX_CONNECTIONS_PER_IP)

  const defaultConnOpts = rest.connections?.[rest.default || 'bun']?.options
  const resolvedWebsocket = {
    maxPayloadLength: defaultConnOpts?.maxPayloadLength ?? DEFAULT_WS_MAX_PAYLOAD_LENGTH,
    idleTimeout: defaultConnOpts?.idleTimeout ?? DEFAULT_WS_IDLE_TIMEOUT,
    sendPings: defaultConnOpts?.sendPings ?? DEFAULT_WS_SEND_PINGS,
    ...(rest.websocket ?? {}),
  }

  const serverConfig: ServerConfig = {
    ...rest,
    websocket: resolvedWebsocket,
  }

  if (rateLimit === false) {
    delete serverConfig.rateLimit
  }
  else if (rateLimit !== undefined) {
    serverConfig.rateLimit = rateLimit
  }
  else {
    serverConfig.rateLimit = { ...DEFAULT_WS_RATE_LIMIT }
  }

  return { serverConfig, maxConnectionsPerIp: resolvedMaxPerIp }
}

function defaultResolveClientIp(req: Request, serverRef: { current: BroadcastServer | null }): string {
  const bunServer = (serverRef.current as unknown as {
    server?: { requestIP?: (request: Request) => { address?: string } | null }
  } | null)?.server
  const socketIp = bunServer?.requestIP?.(req)?.address
  if (socketIp) return socketIp

  const realIp = req.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp

  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  if (forwarded) return forwarded

  return 'unknown'
}

let activeIpTrackerCleanup: (() => void) | null = null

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
function stacksConnectionAuthorizer(
  config: ServerConfig,
  options?: {
    ipTracker?: PerIpTracker
    resolveIp?: (req: Request) => string
  },
): NonNullable<ServerConfig['authorizeConnection']> {
  return async (req, user) => {
    if (!isAllowedWsOrigin(req, config))
      return { ok: false, status: 403, message: 'Forbidden origin' }

    const tracker = options?.ipTracker
    const clientIp = tracker && tracker.maxPerIp > 0
      ? (options?.resolveIp?.(req) || 'unknown')
      : undefined

    if (tracker && clientIp && !tracker.checkLimit(clientIp))
      return { ok: false, status: 429, message: 'Too many concurrent WebSocket connections' }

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
    let finalUser = resolvedUser
    let finalData = accepted.data

    if (config.authorizeConnection) {
      const result = await config.authorizeConnection(req, resolvedUser)
      if (result === true) {
        finalUser = resolvedUser
        finalData = accepted.data
      }
      else if (result && typeof result === 'object' && result.ok) {
        finalUser = result.user !== undefined ? result.user : resolvedUser
        finalData = result.data !== undefined ? result.data : accepted.data
      }
      else {
        return result
      }
    }

    if (tracker && clientIp) {
      const token = tracker.reserve(clientIp)
      if (!token)
        return { ok: false, status: 429, message: 'Too many concurrent WebSocket connections' }
      return {
        ok: true,
        user: finalUser,
        data: {
          ...(finalData ?? {}),
          [IP_TOKEN_KEY]: token,
          [IP_ADDR_KEY]: clientIp,
        },
      } satisfies ConnectionAuthorizationResult
    }

    return { ok: true, user: finalUser, data: finalData } satisfies ConnectionAuthorizationResult
  }
}

/**
 * Create and start a new broadcast server with hardened production-safe defaults:
 * - `websocket.maxPayloadLength`: 1 MiB (overridable)
 * - `websocket.idleTimeout`: 120s & `websocket.sendPings`: true (overridable)
 * - `rateLimit`: 60 messages / 10s per connection (overridable, disable via `rateLimit: false`)
 * - `maxConnectionsPerIp`: 100 concurrent connections per IP (overridable, disable via `0` or `false`)
 *
 * This is the WebSocket endpoint Stacks apps serve (`/app` and `/ws` on the
 * configured host/port), and the authenticator installed with
 * `setWsAuthenticator()` gates every upgrade.
 */
export async function createServer(config: StacksServerConfig = {}): Promise<BroadcastServer> {
  const broadcasting = await import('ts-broadcasting')
  const Server = (broadcasting).BroadcastServer
  const { serverConfig, maxConnectionsPerIp } = resolveHardenedServerConfig(config)
  const ipTracker = maxConnectionsPerIp > 0 ? createPerIpTracker(maxConnectionsPerIp) : undefined
  const serverRef: { current: BroadcastServer | null } = { current: null }

  const resolveIp = (req: Request): string => {
    const custom = config.resolveClientIp?.(req)
    if (custom && custom.trim()) return custom.trim()
    return defaultResolveClientIp(req, serverRef)
  }

  const server = new Server({
    ...serverConfig,
    authorizeConnection: stacksConnectionAuthorizer(serverConfig, { ipTracker, resolveIp }),
  })
  serverRef.current = server

  let cleanupTracker: (() => void) | null = null
  if (ipTracker && server.monitoring) {
    const onConnection = (evt: { socketId: string }) => {
      if (evt.socketId === 'server') return
      const connections = (server as unknown as {
        connections?: Map<string, { data?: { data?: Record<string, unknown> } }>
      }).connections
      const ws = connections?.get(evt.socketId)
      const wsData = ws?.data?.data
      const token = typeof wsData?.[IP_TOKEN_KEY] === 'string' ? wsData[IP_TOKEN_KEY] as string : undefined
      const ip = typeof wsData?.[IP_ADDR_KEY] === 'string' ? wsData[IP_ADDR_KEY] as string : undefined
      if (wsData) {
        delete wsData[IP_TOKEN_KEY]
        delete wsData[IP_ADDR_KEY]
      }
      ipTracker.bindSocket(evt.socketId, token, ip)
    }

    const onDisconnection = (evt: { socketId: string }) => {
      ipTracker.releaseSocket(evt.socketId)
    }

    server.monitoring.on('connection', onConnection)
    server.monitoring.on('disconnection', onDisconnection)

    const originalStop = server.stop.bind(server)
    server.stop = async () => {
      try {
        await originalStop()
      }
      finally {
        server.monitoring?.off('connection', onConnection)
        server.monitoring?.off('disconnection', onDisconnection)
        ipTracker.clear()
      }
    }

    cleanupTracker = () => {
      server.monitoring?.off('connection', onConnection)
      server.monitoring?.off('disconnection', onDisconnection)
      ipTracker.clear()
    }
  }

  await server.start()
  activeIpTrackerCleanup?.()
  activeIpTrackerCleanup = cleanupTracker
  setServer(server)
  return server
}

/**
 * Stop the current broadcast server
 */
export async function stopServer(): Promise<void> {
  if (serverInstance) {
    await serverInstance.stop()
    activeIpTrackerCleanup?.()
    activeIpTrackerCleanup = null
    setServer(null)
  }
}
