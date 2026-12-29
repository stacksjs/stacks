/**
 * Stacks Realtime Module
 *
 * This module provides real-time broadcasting capabilities for Stacks applications.
 * It's built on top of ts-broadcasting and provides a familiar Laravel-like API.
 */

// Re-export everything from ts-broadcasting
export * from 'ts-broadcasting'

// Note: all exports are already provided by `export * from 'ts-broadcasting'` above.
// Aliases are provided below for convenience.

// Server instance management
export {
  broadcastToCluster,
  createBroadcastHub,
  createServer,
  DEFAULT_WS_IDLE_TIMEOUT,
  DEFAULT_WS_MAX_CONNECTIONS_PER_IP,
  DEFAULT_WS_MAX_PAYLOAD_LENGTH,
  DEFAULT_WS_RATE_LIMIT,
  DEFAULT_WS_SEND_PINGS,
  getClusterFanout,
  getServer,
  resolveHardenedServerConfig,
  setClusterFanout,
  setServer,
  stopServer,
} from './server-instance'
export type { StacksServerConfig } from './server-instance'
export { createBroadcastResponse } from './stream'
export type { BroadcastStreamMetadata, BroadcastStreamOptions } from './stream'

// Multi-node Redis Pub/Sub WebSocket cluster fan-out
export { createBunRedisClusterTransport, createMemoryClusterBroker, createRedisClusterFanout } from './redis-cluster'
export type { ClusterEnvelope, ClusterPubSubTransport, MemoryClusterBroker, RedisClusterFanout, RedisClusterFanoutOptions } from './redis-cluster'

// Stacks-specific exports
export { emit, emitToUser, emitToUsers } from './emit'
export type { EmitOptions, RealtimeDriverName } from './emit'
export { channel, channel as createChannel, Channel as StacksChannel, stripPrefix } from './channel'
export type { StripChannelPrefix } from './channel'
/**
 * Augmentation target mapping named application broadcasts to their payload
 * types (zero codegen). Augment via `declare module '@stacksjs/realtime'` so
 * `runBroadcast()` and `dispatchBroadcast()` type-check names and payloads.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface BroadcastRegistry {}

export { broadcast as dispatchBroadcast, runBroadcast, Broadcast as LegacyBroadcast } from './broadcast'
export type { BroadcastInstance, BroadcastName, BroadcastPayload } from './broadcast'
// Dead-socket detection and slow-consumer handling are the broadcast
// server's own: pass `websocket: { idleTimeout, sendPings,
// backpressureLimit, closeOnBackpressureLimit }` to `createServer()`.

// At-least-once replay buffer for reconnect (stacksjs/stacks#1877 R-3).
// Opt-in via setReplayBuffer. Every broadcast on a buffered channel is
// recorded and carries a top-level `seq`; apps wire `replaySince(channel,
// seq)` into their reconnect handling to re-send missed messages.
export { debugSnapshot, getReplayBuffer, pruneExpired, recordBroadcast, replaySince, setReplayBuffer } from './replay-buffer'
export type { BufferedMessage, ReplayBufferConfig } from './replay-buffer'
export { storeWebSocketEvent } from './ws'
// WebSocket authenticator (stacksjs/stacks#1877 R-1). Gates every upgrade
// on the server `createServer()` starts; without one, upgrades proceed
// unauthed.
export { setWsAuthenticator, getWsAuthenticator } from './ws'
export type { WsAuthenticator, WsAuthResult } from './ws'

// Den persistent PTY + libghostty-vt daemon bridge & multi-host pool
export {
  createDenHostPool,
  createDenTerminalBridge,
  createTerminalWebSocketServer,
  decodeBase64Utf8,
  DenHostPool,
  DenTerminalBridge,
  encodeBase64,
  resolveDefaultDenSocketPath,
} from './terminal-bridge'
export type {
  AttachOptions,
  CreateSessionOptions,
  DenBridgeOptions,
  DenHostConfig,
  DenHostStatus,
  TerminalAttachment,
  TerminalCursor,
  TerminalDaemonHealth,
  TerminalEvent,
  TerminalKeyMods,
  TerminalMouseAction,
  TerminalMouseEvent,
  TerminalRun,
  TerminalRunsRow,
  TerminalSearchMatch,
  TerminalSessionMeta,
  TerminalSnapshotFormat,
  TerminalUiPromptEvent,
  TerminalUiPromptItem,
  TerminalWsServerOptions,
} from './terminal-bridge'

// Explicit awaited durable replay over application-owned, model-generated SQL.
// Existing synchronous broadcast/replay APIs remain in-memory and unchanged.
export { createMemoryDurableReplayStore, DEFAULT_MAX_DURABLE_REPLAY_CHANNELS, DurableReplayError } from './durable-replay'
export type { DurableReplayAppend, DurableReplayCursor, DurableReplayErrorCode, DurableReplayGap, DurableReplayMessage, DurableReplayOptions, DurableReplayPage, DurableReplayRead, DurableReplayStore, MemoryDurableReplayOptions } from './durable-replay'
export { createSqlDurableReplayStore } from './durable-replay-sql'
export type { ReplaySqlQuery, SqlDurableReplayOptions } from './durable-replay-sql'
export { createDurableReplayResponse, publishDurableReplay } from './durable-replay-http'

// Opt-in metadata-only hints. SQL replay/domain state remain authoritative.
export { createMemoryInvalidationBus, InvalidationError } from './invalidation-bus'
export type { InvalidationBounds, InvalidationBus, InvalidationErrorCode, InvalidationNotice, InvalidationStatus, InvalidationSubscription, MemoryInvalidationBus } from './invalidation-bus'
export { createRedisInvalidationBus } from './redis-invalidations'
export type { RedisInvalidationOptions } from './redis-invalidations'
