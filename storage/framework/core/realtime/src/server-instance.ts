import type { BroadcastServer, ConnectionAuthorizationResult, RateLimitConfig, ServerConfig, User } from 'ts-broadcasting'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { Broadcast, BroadcastServer as Server } from 'ts-broadcasting'
import type { ClusterEnvelope, RedisClusterFanout } from './redis-cluster'
import { recordBroadcast } from './replay-buffer'
import { getWsAuthenticator } from './ws'

/** Hardened production-safe WebSocket defaults applied by `createServer()`. */
export const DEFAULT_WS_MAX_PAYLOAD_LENGTH: number = 1024 * 1024 // 1 MiB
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
  /** Trusted reverse proxies allowed to supply X-Forwarded-For / X-Real-IP. Defaults to loopback & private networks. */
  trustedProxies?: readonly string[]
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
  bindSocket: (socketId: string, token: string | undefined, fallbackIp: string | undefined) => boolean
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
    bindSocket(socketId: string, token: string | undefined, fallbackIp: string | undefined): boolean {
      if (token) {
        const entry = pendingByToken.get(token)

        if (entry) {
          clearTimeout(entry.timer)
          pendingByToken.delete(token)
          ipBySocketId.set(socketId, entry.ip)
          return true
        }
      }

      if (fallbackIp) {
        const current = countsByIp.get(fallbackIp) ?? 0
        if (maxPerIp > 0 && current >= maxPerIp)
          return false

        countsByIp.set(fallbackIp, current + 1)
        ipBySocketId.set(socketId, fallbackIp)
        return true
      }

      return true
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
  delete (rest as { trustedProxies?: unknown }).trustedProxies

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

const DEFAULT_TRUSTED_PROXIES: readonly string[] = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
]

function normalizeIp(raw: string): string {
  let ip = raw.trim().toLowerCase()
  if (ip.startsWith('[') && ip.endsWith(']'))
    ip = ip.slice(1, -1)
  const zoneIdx = ip.indexOf('%')
  if (zoneIdx !== -1)
    ip = ip.slice(0, zoneIdx)

  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice(7)
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(mapped))
      return mapped
  }

  return ip
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null

  let out = 0

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null

    const n = Number(part)
    if (n < 0 || n > 255) return null

    out = (out << 8) | n
  }

  return out >>> 0
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!ip.includes(':')) return null

  const halves = ip.split('::')
  if (halves.length > 2) return null

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (halves.length === 2 && missing < 0) return null

  const groups = halves.length === 2
    ? [...left, ...Array.from<string>({ length: missing }).fill('0'), ...right]
    : left
  if (groups.length !== 8) return null

  let out = 0n

  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null

    out = (out << 16n) | BigInt(Number.parseInt(g, 16))
  }

  return out
}

type CompiledRealtimeProxy =
  | { kind: 'wildcard' }
  | { kind: 'exact', value: string }
  | { kind: 'cidr4', net: number, mask: number }
  | { kind: 'cidr6', net: bigint, shift: bigint }

const compiledProxyCache = new Map<string, CompiledRealtimeProxy[]>()

function isValidIp(rawIp: string): boolean {
  const norm = normalizeIp(rawIp)
  if (!norm) return false

  return ipv4ToInt(norm) !== null || ipv6ToBigInt(norm) !== null
}

function canonicalizeIp(rawIp: string): string {
  const norm = normalizeIp(rawIp)
  const v4 = ipv4ToInt(norm)
  if (v4 !== null) {
    return `${(v4 >>> 24) & 255}.${(v4 >>> 16) & 255}.${(v4 >>> 8) & 255}.${v4 & 255}`
  }

  const v6 = ipv6ToBigInt(norm)

  if (v6 !== null) {
    // Handle IPv4-mapped IPv6 written in hex (e.g. ::ffff:c000:0201 -> 192.0.2.1)
    if ((v6 >> 32n) === 0xFFFFn) {
      const lo = Number(v6 & 0xFFFFFFFFn)
      return `${(lo >>> 24) & 255}.${(lo >>> 16) & 255}.${(lo >>> 8) & 255}.${lo & 255}`
    }

    const groups: string[] = []

    for (let shift = 112n; shift >= 0n; shift -= 16n) {
      groups.push(((v6 >> shift) & 0xFFFFn).toString(16))
    }

    return groups.join(':')
  }

  return norm
}

function compileTrustedProxies(proxies: readonly string[]): CompiledRealtimeProxy[] {
  const cacheKey = proxies.join('\0')
  const cached = compiledProxyCache.get(cacheKey)
  if (cached)
    return cached

  const compiled: CompiledRealtimeProxy[] = []

  for (const rawPattern of proxies) {
    const pattern = rawPattern.trim().toLowerCase()
    if (!pattern) continue

    if (pattern === '*') {
      compiled.push({ kind: 'wildcard' })
      continue
    }

    const slash = pattern.indexOf('/')

    if (slash === -1) {
      compiled.push({ kind: 'exact', value: canonicalizeIp(pattern) })
      continue
    }

    const netStr = normalizeIp(pattern.slice(0, slash))
    const prefix = Number(pattern.slice(slash + 1))
    if (!Number.isInteger(prefix) || prefix < 0) continue

    const net4 = ipv4ToInt(netStr)

    if (net4 !== null && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0
      compiled.push({ kind: 'cidr4', net: (net4 & mask) >>> 0, mask })
      continue
    }

    const net6 = ipv6ToBigInt(netStr)

    if (net6 !== null && prefix <= 128) {
      const shift = BigInt(128 - prefix)
      compiled.push({ kind: 'cidr6', net: prefix === 0 ? 0n : (net6 >> shift), shift })
    }
  }

  if (compiledProxyCache.size >= 256)
    compiledProxyCache.clear()
  compiledProxyCache.set(cacheKey, compiled)
  return compiled
}

function isTrustedProxyIp(rawIp: string, proxies: readonly string[]): boolean {
  const compiled = compileTrustedProxies(proxies)
  if (compiled.length === 0) return false

  const norm = normalizeIp(rawIp)
  const canon = canonicalizeIp(norm)
  const ip4 = ipv4ToInt(canon)
  const ip6 = ip4 === null ? ipv6ToBigInt(norm) : null

  for (let i = 0; i < compiled.length; i++) {
    const rule = compiled[i]!

    switch (rule.kind) {
      case 'wildcard':
        return true
      case 'exact':
        if (canon === rule.value) return true
        break
      case 'cidr4':
        if (ip4 !== null && (((ip4 & rule.mask) >>> 0) === rule.net)) return true
        break
      case 'cidr6':
        if (ip6 !== null && (rule.shift === 128n || (ip6 >> rule.shift) === rule.net)) return true
        break
    }
  }

  return false
}

let cachedConfigTrustedProxies: readonly string[] | null | undefined

function readConfiguredTrustedProxies(): readonly string[] {
  if (cachedConfigTrustedProxies !== undefined)
    return cachedConfigTrustedProxies ?? DEFAULT_TRUSTED_PROXIES

  try {
    // eslint-disable-next-line ts/no-require-imports
    const mod = require('@stacksjs/config/runtime') as { config?: { security?: { trustedProxies?: unknown } } }
    const configured = mod?.config?.security?.trustedProxies

    if (Array.isArray(configured)) {
      cachedConfigTrustedProxies = configured.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      return cachedConfigTrustedProxies
    }
  }
  catch {
    // Config unavailable in isolated tests — use default loopback/private proxies.
  }

  cachedConfigTrustedProxies = null
  return DEFAULT_TRUSTED_PROXIES
}

/**
 * Resolve the client IP address for a WebSocket upgrade request, honoring
 * forwarding headers only when the direct socket peer is a trusted proxy
 * (walking `X-Forwarded-For` right-to-left to prevent spoofing).
 */
export function resolveTrustedClientIp(
  req: Request,
  socketIp: string | null | undefined,
  trustedProxies?: readonly string[],
): string {
  const proxies = trustedProxies ?? readConfiguredTrustedProxies()
  const directPeer = socketIp?.trim() || ''

  if (!directPeer) {
    // Without a verified socket peer, only honor forwarding headers if explicitly configured with '*'.
    if (proxies.includes('*')) {
      const forwarded = req.headers.get('x-forwarded-for')

      if (forwarded) {
        const hops = forwarded.split(',').map(s => s.trim()).filter(isValidIp)
        if (hops.length > 0) return canonicalizeIp(hops[hops.length - 1]!)
      }

      const realIp = req.headers.get('x-real-ip')?.trim()
      if (realIp && isValidIp(realIp)) return canonicalizeIp(realIp)
    }

    return 'unknown'
  }

  if (!isTrustedProxyIp(directPeer, proxies))
    return isValidIp(directPeer) ? canonicalizeIp(directPeer) : 'unknown'

  const forwarded = req.headers.get('x-forwarded-for')

  if (forwarded) {
    const hops = forwarded.split(',').map(s => s.trim()).filter(isValidIp)

    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i]!
      if (!isTrustedProxyIp(hop, proxies))
        return canonicalizeIp(hop)
    }

    if (hops.length > 0)
      return canonicalizeIp(hops[0]!)
  }

  const realIp = req.headers.get('x-real-ip')?.trim()
  if (realIp && isValidIp(realIp))
    return canonicalizeIp(realIp)

  return isValidIp(directPeer) ? canonicalizeIp(directPeer) : 'unknown'
}

function defaultResolveClientIp(
  req: Request,
  serverRef: { current: BroadcastServer | null },
  trustedProxies?: readonly string[],
): string {
  const bunServer = (serverRef.current as unknown as {
    server?: { requestIP?: (request: Request) => { address?: string } | null }
  } | null)?.server
  const socketIp = bunServer?.requestIP?.(req)?.address
  return resolveTrustedClientIp(req, socketIp, trustedProxies)
}

let activeIpTrackerCleanup: (() => void) | null = null

let serverInstance: BroadcastServer | null = null
let serverLifetime = new AbortController()

/** @internal Streams must reconnect when the engine they subscribed to goes away. */
export function serverLifetimeSignal(): AbortSignal {
  return serverLifetime.signal
}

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

  const previousLifetime = server !== serverInstance ? serverLifetime : undefined
  if (previousLifetime) serverLifetime = new AbortController()
  serverInstance = server
  // The facade takes no null in its types; clearing it is what a stopped
  // server needs, so a later broadcast fails as "not initialized" rather than
  // writing to a closed one.
  Broadcast.setServer(server as BroadcastServer)

  if (server) {
    let skipFanout = false
    let activeExclude: string | string[] | undefined
    const origBroadcast = typeof server.broadcast === 'function' ? server.broadcast.bind(server) : null

    if (origBroadcast) {
      server.broadcast = ((channel: string, event: string, data?: unknown, exclude?: string | string[]) => {
        // Suppress only this forwarded call. Nested broadcasts from other
        // hooks are independent local events and must reach peer nodes.
        const previousSkip = skipFanout
        skipFanout = forwardingFromCluster
        forwardingFromCluster = false
        const prevExclude = activeExclude
        activeExclude = exclude

        try {
          return origBroadcast(channel, event, data, exclude)
        }
        finally {
          skipFanout = previousSkip
          activeExclude = prevExclude
        }
      }) as typeof server.broadcast
    }

    const detachHook = server.addBroadcastHook((payload) => {
      const { channel, event, data } = payload
      const hookExclude = (payload as { exclude?: string | string[] }).exclude ?? activeExclude
      const seq = recordBroadcast(channel, event, data)

      if (clusterFanout && !skipFanout) {
        void clusterFanout.emit(channel, event, data, hookExclude).catch((err) => {
          log.error(`[realtime] Redis cluster fan-out failed for channel '${channel}' event '${event}':`, err)
        })
      }

      return seq === null ? undefined : { seq }
    })

    removeReplayHook = () => {
      detachHook()
      if (origBroadcast)
        server.broadcast = origBroadcast
    }
  }

  previousLifetime?.abort()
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

function isProductionRealtimeEnv(): boolean {
  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  return env === 'production' || env === 'prod' || env === 'live'
}

export function isAllowedWsOrigin(req: Request, config: ServerConfig): boolean {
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
    // Allow loopback-to-loopback ONLY outside production (e.g. local dev dashboard on :3000 -> ws on :6001).
    // In production behind a reverse proxy terminating at 127.0.0.1, allowing cross-port loopback origins
    // would open CSWSH from arbitrary local origins.
    if (!isProductionRealtimeEnv() && isLoopbackHostname(reqUrl.hostname) && isLoopbackHostname(parsedOrigin.hostname))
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

    return defaultResolveClientIp(req, serverRef, config.trustedProxies)
  }

  const server = new Server({
    ...serverConfig,
    authorizeConnection: stacksConnectionAuthorizer(serverConfig, { ipTracker, resolveIp }),
  })
  serverRef.current = server

  let cleanupTracker: (() => void) | null = null

  if (ipTracker) {
    if (server.monitoring) {
      const onConnection = (evt: { socketId: string }) => {
        if (evt.socketId === 'server') return

        const connections = (server as unknown as {
          connections?: Map<string, { data?: { data?: Record<string, unknown> }, close?: (code?: number, reason?: string) => void }>
        }).connections
        const ws = connections?.get(evt.socketId)
        const wsData = ws?.data?.data
        const token = typeof wsData?.[IP_TOKEN_KEY] === 'string' ? wsData[IP_TOKEN_KEY] as string : undefined
        const ip = typeof wsData?.[IP_ADDR_KEY] === 'string' ? wsData[IP_ADDR_KEY] as string : undefined

        if (wsData) {
          delete wsData[IP_TOKEN_KEY]
          delete wsData[IP_ADDR_KEY]
        }

        const bound = ipTracker.bindSocket(evt.socketId, token, ip)

        if (!bound) {
          ws?.close?.(1008, 'Too many concurrent WebSocket connections')
        }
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
    else {
      // Fallback when server.monitoring is unavailable: track live connections map periodically
      // and wrap stop() so pending reservations & sockets are still cleaned up and enforced.
      log.warn('[realtime] server.monitoring is unavailable; using connection-map fallback for maxConnectionsPerIp enforcement')
      const pollTimer = setInterval(() => {
        const connections = (server as unknown as {
          connections?: Map<string, { data?: { data?: Record<string, unknown> }, close?: (code?: number, reason?: string) => void }>
        }).connections
        if (!connections) return
        // Bind any newly opened sockets
        for (const [socketId, ws] of connections.entries()) {
          if (ipTracker.ipBySocketId.has(socketId)) continue

          const wsData = ws?.data?.data
          const token = typeof wsData?.[IP_TOKEN_KEY] === 'string' ? wsData[IP_TOKEN_KEY] as string : undefined
          const ip = typeof wsData?.[IP_ADDR_KEY] === 'string' ? wsData[IP_ADDR_KEY] as string : undefined

          if (wsData) {
            delete wsData[IP_TOKEN_KEY]
            delete wsData[IP_ADDR_KEY]
          }

          if (!ipTracker.bindSocket(socketId, token, ip)) {
            ws?.close?.(1008, 'Too many concurrent WebSocket connections')
          }
        }
        // Release any closed sockets
        for (const socketId of [...ipTracker.ipBySocketId.keys()]) {
          if (!connections.has(socketId))
            ipTracker.releaseSocket(socketId)
        }
      }, 250)
      ;(pollTimer as { unref?: () => void }).unref?.()

      const originalStop = server.stop.bind(server)
      server.stop = async () => {
        try {
          await originalStop()
        }
        finally {
          clearInterval(pollTimer)
          ipTracker.clear()
        }
      }

      cleanupTracker = () => {
        clearInterval(pollTimer)
        ipTracker.clear()
      }
    }
  }

  try {
    await server.start()
  }
  catch (err) {
    cleanupTracker?.()
    throw err
  }

  activeIpTrackerCleanup?.()
  activeIpTrackerCleanup = cleanupTracker
  setServer(server)
  return server
}

/**
 * Stop the current broadcast server
 */
export async function stopServer(): Promise<void> {
  const server = serverInstance
  if (!server) return
  // Detach synchronously so a replacement installed during stop survives.
  activeIpTrackerCleanup?.()
  activeIpTrackerCleanup = null
  setServer(null)
  await server.stop()
}
