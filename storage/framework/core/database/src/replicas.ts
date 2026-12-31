/**
 * Read replica routing.
 *
 * Splitting reads onto replicas is the first real scaling step for an app
 * that has outgrown one database server, and it is the layer a sharding
 * proxy eventually sits behind. It is also the easiest thing in this file
 * to get subtly, intermittently wrong, so the safety rules are encoded
 * here rather than left to each call site.
 *
 * ## The hazard
 *
 * Replication is asynchronous. A row committed to the primary is not
 * immediately on the replica — typically milliseconds behind, occasionally
 * seconds under load. So this sequence is a bug:
 *
 *   await User.create({ email })     // primary
 *   const user = await User.where('email', email).first()   // replica: null
 *
 * The failure is load-dependent and vanishes under a debugger, which is
 * exactly the kind of bug a framework should refuse to hand its users by
 * default. Hence three rules:
 *
 *  1. **Auto-routing is opt-in** (`reads.autoRoute`, default false). An app
 *     that has not said it tolerates stale reads never gets them. `db.read`
 *     stays available for callers who want a replica explicitly.
 *
 *  2. **Never route inside a transaction.** A transaction's reads must see
 *     its own uncommitted writes, and its statements must all reach one
 *     connection. Routing a SELECT out of a transaction is never right.
 *
 *  3. **Never route after a write in the same async context.** Once a
 *     request has written, its subsequent reads go to the primary, which
 *     buys read-your-writes for the overwhelmingly common case: a request
 *     that reads back what it just wrote. This is tracked with
 *     AsyncLocalStorage so it follows the request across awaits without
 *     any caller threading a flag through.
 *
 * Rule 3 is per-async-context, not global — a write in request A must not
 * force request B onto the primary, or the first write of any busy process
 * would collapse all read traffic back onto it.
 *
 * ## What this does not do
 *
 * It does not verify replication health or measure lag. A replica that has
 * fallen far behind still receives traffic. Detecting that is the
 * provisioning layer's job (`ts-cloud` tracks `replicationLag` on the
 * replicas it manages); doing it here would mean a health probe on the
 * read path, which costs more than it saves.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import process from 'node:process'
import type { ReadPolicyConfig, ReplicaConfig } from './driver-config'

const DATABASE_ROUTING_DISPATCHER_KEY = Symbol.for('stacks.database.routingDispatcher')
let cachedCreateHash: typeof import('node:crypto').createHash | undefined

function getCreateHash(): typeof import('node:crypto').createHash {
  return cachedCreateHash ??= (process.getBuiltinModule('node:crypto') as typeof import('node:crypto')).createHash
}

/**
 * Per-async-context routing state.
 *
 * Writes are shared throughout a request, including sibling transactions.
 * Transaction membership belongs to an individual async branch instead:
 * one sibling finishing must not restore a flag another sibling still uses.
 */
interface RoutingContext {
  writes: { occurred: boolean }
  inTransaction: boolean
  forcePrimary?: boolean
}

const routingContext = new AsyncLocalStorage<RoutingContext>()
const forcedPrimaryContext = new AsyncLocalStorage<boolean>()
let databaseRoutingContextEnabled = false

/**
 * Keep the HTTP request boundary dormant when the active connection has no
 * replicas. Database configuration owns this process-wide switch because the
 * lightweight routing-context module deliberately does not load config or
 * query-builder packages itself.
 */
export function configureDatabaseRoutingContext(enabled: boolean): void {
  databaseRoutingContextEnabled = enabled
  ;(globalThis as Record<symbol, unknown>)[DATABASE_ROUTING_DISPATCHER_KEY] = enabled
    ? runInDatabaseRoutingContext
    : undefined
}

/** Establish request routing state only when a replica can consume it. */
export function withDatabaseRoutingContext<T>(fn: () => T): T {
  return databaseRoutingContextEnabled ? withRoutingContext(fn) : fn()
}

/**
 * Argument-passing request dispatcher. AsyncLocalStorage accepts callback
 * arguments directly, avoiding a closure for replica-aware applications.
 */
export function runInDatabaseRoutingContext<T, A>(fn: (arg: A) => T, arg: A): T {
  return databaseRoutingContextEnabled
    ? routingContext.run({ writes: { occurred: false }, inTransaction: false }, fn, arg)
    : fn(arg)
}

/**
 * Run `fn` in a fresh routing context.
 *
 * Called per request by the HTTP layer so read-your-writes is scoped to
 * one request. Without an enclosing context the router falls back to
 * treating every read as routable, which is the correct behavior for
 * background work that has no request boundary to speak of — such work
 * should use `db.read` explicitly if it wants a replica.
 */
export function withRoutingContext<T>(fn: () => T): T {
  return routingContext.run({ writes: { occurred: false }, inTransaction: false }, fn)
}

/** Record that the current context has written, pinning its later reads. */
export function markContextWrote(): void {
  const store = routingContext.getStore()
  if (store)
    store.writes.occurred = true
}

/**
 * Enter an independent transaction branch while retaining the request's
 * write pin. AsyncLocalStorage restores the caller without mutating a flag
 * shared by overlapping transactions or unrelated reads in the same request.
 */
export function withTransactionContext<T>(fn: () => T): T {
  const writes = routingContext.getStore()?.writes ?? { occurred: false }
  return routingContext.run({ writes, inTransaction: true }, fn)
}

/** Whether the current async context has already issued a write. */
export function contextHasWritten(): boolean {
  return routingContext.getStore()?.writes.occurred ?? false
}

/** Whether the current async context is inside a transaction. */
export function contextInTransaction(): boolean {
  return routingContext.getStore()?.inTransaction ?? false
}

/** Run `fn` pinned to the primary/write connection, bypassing read replicas. */
export function withPrimaryConnection<T>(fn: () => T): T {
  return forcedPrimaryContext.run(true, fn)
}

/** Whether the current async context is explicitly pinned to the primary connection. */
export function isPrimaryForced(): boolean {
  return forcedPrimaryContext.getStore() === true || routingContext.getStore()?.forcePrimary === true
}

/**
 * Whether a read issued right now may go to a replica.
 *
 * The single decision point for rules 1-3. Exported so the routing
 * behavior can be asserted directly in tests without standing up two
 * database servers.
 */
export function shouldRouteToReplica(options: {
  policy?: ReadPolicyConfig
  replicas?: ReplicaConfig[]
}): boolean {

  const { policy, replicas } = options

  if (!replicas?.length)
    return false
  if (!policy?.autoRoute)
    return false
  if (isPrimaryForced())
    return false
  // Rule 2: a transaction's statements belong on one connection.
  if (contextInTransaction())
    return false
  // Rule 3: read-your-writes within the context that wrote.
  if (contextHasWritten())
    return false

  return true
}

/**
 * Round-robin cursor.
 *
 * Process-wide rather than per-context: the point is to spread load across
 * replicas, and a per-request counter would start at 0 every time and send
 * every first read of every request to the same replica.
 */
let roundRobinCursor = 0

/** Reset the cursor. Test-only — keeps selection assertions deterministic. */
export function resetReplicaCursor(): void {
  roundRobinCursor = 0
}

/**
 * Pick a replica according to the configured strategy.
 *
 * Returns `undefined` for an empty list so callers fall back to the
 * primary rather than having to pre-check.
 */
export function selectReplica(
  replicas: ReplicaConfig[],
  strategy: ReadPolicyConfig['strategy'] = 'round-robin',
  // Injectable so the `random` strategy is testable without stubbing globals.
  random: () => number = Math.random,
): ReplicaConfig | undefined {
  if (!replicas.length)
    return undefined
  if (replicas.length === 1)
    return replicas[0]

  if (strategy === 'random')
    return replicas[Math.floor(random() * replicas.length)]

  if (strategy === 'weighted') {
    // A replica with no explicit weight counts as 1, so a partially
    // weighted list still behaves sensibly instead of dropping members.
    const weights = replicas.map(r => Math.max(0, r.weight ?? 1))
    const total = weights.reduce((sum, w) => sum + w, 0)
    // Every weight explicitly zero: no replica is eligible, so fall back to
    // even distribution rather than returning nothing and silently sending
    // all reads to the primary.
    if (total <= 0)
      return replicas[roundRobinCursor++ % replicas.length]

    let ticket = random() * total

    for (let i = 0; i < replicas.length; i++) {
      ticket -= weights[i] as number
      if (ticket < 0)
        return replicas[i]
    }

    return replicas[replicas.length - 1]
  }

  return replicas[roundRobinCursor++ % replicas.length]
}

/**
 * Resolve a replica's connection settings against its primary.
 *
 * A replica declares only what differs — usually just the host — so
 * everything else is inherited. Getting this wrong in the other direction
 * (requiring full credentials per replica) is how host lists drift out of
 * sync with a rotated password.
 */
export function resolveReplicaConnection(
  replica: ReplicaConfig,
  primary: { name?: string, database?: string, host?: string, port?: number, username?: string, password?: string },
): ResolvedReplicaConnection {
  return {
    database: primary.name ?? primary.database ?? '',
    host: replica.host,
    port: replica.port ?? primary.port,
    username: replica.username ?? primary.username,
    password: replica.password ?? primary.password,
  }
}

export interface ResolvedReplicaConnection {
  database: string
  host: string
  port?: number
  username?: string
  password?: string
}

/**
 * Stable cache identity for a replica pool.
 *
 * The returned key is a digest so a password can distinguish pools without
 * being retained in a Map key or accidentally exposed by diagnostics. Every
 * resolved connection attribute participates: two replicas may share a host
 * and port while using different credentials.
 */
export function replicaConnectionKey(connection: ResolvedReplicaConnection): string {
  return getCreateHash()('sha256').update(JSON.stringify([
    connection.host,
    connection.port ?? null,
    connection.database,
    connection.username ?? null,
    connection.password ?? null,
  ])).digest('hex')
}

/**
 * Runtime parameters every Postgres connection opens with. Matches what
 * bun-query-builder sends for the primary (0.6.6 and later).
 *
 * `TimeZone: 'UTC'`, because the framework writes timestamps without a zone,
 * meaning UTC, and Postgres reads one going into or compared with a
 * `timestamptz` column in the session's zone. That is the server's unless the
 * client asks, so on a server set to Asia/Manila every such value was 8 hours
 * early. Bun sends these as each pooled connection opens; a `SET` would reach
 * only the one connection it ran on.
 */
export const POSTGRES_SESSION_PARAMETERS = { TimeZone: 'UTC' } as const

/**
 * The URL a replica pool connects to: the replica's host and port, the
 * credentials it resolved to, and `?ssl=true` when its TLS rule asks for it
 * (stacksjs/stacks#3616), as bun-query-builder writes it for the primary.
 */
export function replicaConnectionUrl(scheme: 'mysql' | 'postgres', resolved: ResolvedReplicaConnection, ssl: boolean): string {
  const auth = resolved.username
    ? `${encodeURIComponent(resolved.username)}:${encodeURIComponent(resolved.password ?? '')}@`
    : ''
  const authority = resolved.host.includes(':') && !resolved.host.startsWith('[') ? `[${resolved.host}]` : resolved.host
  const portSegment = resolved.port != null && Number.isFinite(Number(resolved.port)) && Number(resolved.port) > 0
    ? `:${resolved.port}`
    : ''
  return `${scheme}://${auth}${authority}${portSegment}/${encodeURIComponent(resolved.database ?? '')}${ssl ? '?ssl=true' : ''}`
}

/** Bun `SQL` options for a replica pool: the pool settings, its database, and the Postgres session. */
export function replicaSqlOptions(scheme: 'mysql' | 'postgres', pool: Record<string, number | boolean>, database: string): Record<string, unknown> {
  return {
    ...pool,
    database,
    ...(scheme === 'postgres' ? { connection: { ...POSTGRES_SESSION_PARAMETERS } } : {}),
  }
}
