/**
 * Per-channel message replay buffer (stacksjs/stacks#1877 R-3).
 *
 * Background: ts-broadcasting delivers messages at-most-once — a client
 * that drops between two broadcasts loses everything in flight. For
 * channels where the app needs every message (chat, presence, order
 * updates), reconnect-after-network-blip becomes a silent data loss.
 *
 * Fix: opt-in per-channel ring buffer that retains the most-recent N
 * messages with monotonic sequence IDs. Every broadcast on a buffered
 * channel - whichever API sent it - is recorded through the hook
 * `setServer()` installs on the server, and reaches clients with its
 * sequence number as a top-level field: `{ event, channel, data, seq }`.
 * A client keeps the last `seq` it saw per channel; on reconnect it
 * sends that back (through a route or action of the app's), and the app
 * re-sends `replaySince(channel, seq)`. Apps install via
 * `setReplayBuffer({ channels, maxPerChannel, ttlMs })`. Buffer is
 * in-process, and so are the sequence numbers - with several instances
 * behind Redis each numbers its own copy, so route replay through a
 * shared store (Redis Streams, Postgres LISTEN/NOTIFY, etc.) there.
 *
 * A channel's numbers rise by one per message and keep rising across a
 * restart: each channel starts from the clock (milliseconds times 1000),
 * never below a number this process already issued. They used to start
 * at 1, so after a restart every new message was "older" than the seq a
 * reconnecting client held: `replaySince` skipped them, and a client
 * ignoring repeats dropped them live. When the first replayed seq is not
 * the client's seq plus one, messages were lost: evicted, expired, or
 * sent before a restart.
 *
 * Memory shape: `Map<channel, RingBuffer<BufferedMessage>>`. Bounded by
 * `maxPerChannel` (default 100) so a chatty channel can't OOM the
 * server. Entries past `ttlMs` are evicted lazily on read — apps that
 * want eager eviction can call `pruneExpired()` from their own timer.
 */

export interface ReplayBufferConfig {
  /**
   * Glob-ish channel-name patterns to buffer. `'*'` buffers every
   * channel; `'orders.*'` buffers channels matching that prefix. A
   * pattern matches the name with or without its `private-` /
   * `presence-` prefix, so `'orders.*'` covers `private-orders.1` -
   * the name `emit(..., { private: true })` and `channel().private()`
   * send on. The empty array (default) disables buffering for all
   * channels.
   */
  channels?: readonly string[]
  /**
   * Maximum messages retained per channel. Older entries are evicted
   * FIFO. Default: 100.
   */
  maxPerChannel?: number
  /**
   * Max age (milliseconds) of any buffered message. Entries older
   * than this are evicted lazily on read. Default: 5 minutes.
   */
  ttlMs?: number
  /**
   * Maximum distinct channels tracked in memory at once. When reached,
   * expired channels are pruned first and the oldest channel is evicted.
   * Default: 10000.
   */
  maxChannels?: number
}

export interface BufferedMessage<T = unknown> {
  /** Per-channel sequence id, one higher than the last, and rising across restarts. */
  seq: number
  /** Wall-clock timestamp when the message was recorded. */
  ts: number
  /** Event name from `server.broadcast(channel, event, data)`. */
  event: string
  /** Payload from the broadcast - opaque to the buffer unless narrowed by caller. */
  data: T
}

interface ChannelState {
  /** Ring buffer of recent messages (head = oldest). */
  messages: BufferedMessage[]
  /** Next sequence id to assign. */
  nextSeq: number
}

interface BufferRegistry {
  channels: string[]
  maxPerChannel: number
  ttlMs: number
  maxChannels: number
  state: Map<string, ChannelState>
}

let registry: BufferRegistry | null = null

/** The highest seq this process has issued, so a replaced buffer never reissues one. */
let lastIssued = 0

function firstSeq(): number {
  return Math.max(Date.now() * 1000, lastIssued + 1)
}

/**
 * Install (or replace) the replay-buffer config. Pass `null` to disable
 * and drop all buffered state. Safe to call multiple times.
 */
export function setReplayBuffer(cfg: ReplayBufferConfig | null): void {
  if (!cfg) {
    registry = null
    return
  }

  const maxPerChannel = typeof cfg.maxPerChannel === 'number' && Number.isFinite(cfg.maxPerChannel)
    ? Math.max(1, Math.floor(cfg.maxPerChannel))
    : 100
  const ttlMs = typeof cfg.ttlMs === 'number' && Number.isFinite(cfg.ttlMs) && cfg.ttlMs > 0
    ? cfg.ttlMs
    : 5 * 60_000
  const maxChannels = typeof cfg.maxChannels === 'number' && Number.isFinite(cfg.maxChannels)
    ? Math.max(1, Math.floor(cfg.maxChannels))
    : 10_000
  registry = {
    channels: [...(cfg.channels ?? [])],
    maxPerChannel,
    ttlMs,
    maxChannels,
    state: new Map(),
  }
}

/** Read the current config — useful for tests. */
export function getReplayBuffer(): Readonly<BufferRegistry> | null {
  return registry
}

function matches(pattern: string, channel: string): boolean {
  if (pattern === '*' || pattern === channel) return true

  return pattern.endsWith('.*') && channel.startsWith(pattern.slice(0, -1))
}

/**
 * Returns true if the configured patterns cover `channel`. Pattern
 * matching is glob-ish: `*` matches any channel; otherwise a literal
 * prefix ending in `.*` (e.g. `orders.*`) matches any channel
 * starting with that prefix. Each pattern is tried against the full
 * name and against it without a `private-` / `presence-` prefix:
 * matching only the full name, `orders.*` missed `private-orders.1`.
 */
function shouldBuffer(channel: string): boolean {
  if (!registry || registry.channels.length === 0) return false

  const bare = channel.replace(/^(?:private|presence)-/, '')
  return registry.channels.some(pattern => matches(pattern, channel) || matches(pattern, bare))
}

/**
 * Called for every outbound broadcast by the hook `setServer()`
 * installs. Records the message under its full channel name (the one
 * clients subscribe to) and assigns a monotonic seq, which the hook
 * stamps onto the outbound frame as `seq`. Returns null for a channel
 * no pattern covers.
 */
export function recordBroadcast(channel: string, event: string, data: unknown): number | null {
  if (!registry || !shouldBuffer(channel)) return null

  // Retain the JSON the client sees, including custom toJSON values.
  const encoded = JSON.stringify({ data })
  const snapshot = JSON.parse(encoded).data
  const now = Date.now()
  let state = registry.state.get(channel)

  if (!state) {
    if (registry.state.size >= registry.maxChannels) {
      pruneExpired()

      while (registry.state.size >= registry.maxChannels) {
        const oldestKey = registry.state.keys().next().value
        if (oldestKey === undefined) break

        registry.state.delete(oldestKey)
      }
    }

    state = { messages: [], nextSeq: firstSeq() }
    registry.state.set(channel, state)
  }
  else {
    // True LRU: move active channel to the back of Map iteration order so hot
    // channels are never evicted before idle ones.
    registry.state.delete(channel)
    registry.state.set(channel, state)
    // Drop expired entries in one O(n) splice instead of O(k^2) shift() loop.
    let expiredCount = 0
    while (expiredCount < state.messages.length && now - state.messages[expiredCount]!.ts > registry.ttlMs)
      expiredCount++
    if (expiredCount > 0)
      state.messages.splice(0, expiredCount)
  }

  const msg: BufferedMessage = {
    seq: state.nextSeq++,
    ts: now,
    event,
    data: snapshot,
  }
  lastIssued = Math.max(lastIssued, msg.seq)
  state.messages.push(msg)

  // FIFO eviction past the size cap. Splicing from the front is O(n)
  // but maxPerChannel is bounded (default 100) so this stays cheap.
  if (state.messages.length > registry.maxPerChannel)
    state.messages.splice(0, state.messages.length - registry.maxPerChannel)

  return msg.seq
}

/**
 * Replay every buffered message on `channel` (the full name, e.g.
 * `private-orders.1`) with `seq > sinceSeq`. Stale entries (older than
 * `ttlMs`) are evicted on the way through so callers don't see them.
 * Returns the array of messages the caller should re-send to the
 * reconnecting client.
 *
 * @example
 * ```ts
 * // The client kept `message.seq` from the last frame it received on
 * // the channel and sends it back after reconnecting, e.g. to a route:
 * const missed = replaySince('private-orders.1', lastSeenSeq)
 * return missed.map(msg => ({ event: msg.event, channel: 'private-orders.1', data: msg.data, seq: msg.seq }))
 * ```
 */
export function replaySince<T = unknown>(channel: string, sinceSeq: number): BufferedMessage<T>[] {
  if (!registry) return []

  const state = registry.state.get(channel)
  if (!state) return []

  const now = Date.now()
  const ttl = registry.ttlMs
  // Lazy TTL eviction in one O(n) splice instead of O(k^2) shift() loop.
  let expiredCount = 0
  while (expiredCount < state.messages.length && now - state.messages[expiredCount]!.ts > ttl)
    expiredCount++
  if (expiredCount > 0)
    state.messages.splice(0, expiredCount)

  // An emptied channel keeps its state: dropping it restarted the sequence at
  // the clock, so the next message on a channel that had merely gone quiet
  // jumped by thousands and every client read that as lost messages. Memory
  // stays bounded by maxChannels.
  if (state.messages.length === 0)
    return []
  // Binary-search would be marginally faster; linear is fine at
  // maxPerChannel=100 and clearer for the buffer's volume.
  return structuredClone(state.messages.filter(m => m.seq > sinceSeq)) as BufferedMessage<T>[]
}

/**
 * Drop expired entries across every tracked channel. Called by apps
 * that want eager memory reclaim — the default lazy-on-read path is
 * adequate for most workloads.
 */
export function pruneExpired(): void {
  if (!registry) return

  const now = Date.now()
  const ttl = registry.ttlMs

  for (const state of registry.state.values()) {
    let expiredCount = 0
    while (expiredCount < state.messages.length && now - state.messages[expiredCount]!.ts > ttl)
      expiredCount++
    if (expiredCount > 0)
      state.messages.splice(0, expiredCount)
    // An emptied channel keeps its sequence counter (see replaySince).
  }
}

/**
 * Snapshot the buffer state — debugging only. Don't depend on this
 * shape in production code; the internals may change.
 */
export function debugSnapshot(): Record<string, { count: number, firstSeq: number | null, lastSeq: number | null }> {
  const out: Record<string, { count: number, firstSeq: number | null, lastSeq: number | null }> = {}
  if (!registry) return out

  for (const [ch, state] of registry.state) {
    out[ch] = {
      count: state.messages.length,
      firstSeq: state.messages[0]?.seq ?? null,
      lastSeq: state.messages[state.messages.length - 1]?.seq ?? null,
    }
  }

  return out
}

