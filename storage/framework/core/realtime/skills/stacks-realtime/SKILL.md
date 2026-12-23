---
name: stacks-realtime
description: Use for WebSockets, public/private/presence channels, SQL replay, Redis hints, broadcasting. Covers @stacksjs/realtime.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Realtime

WebSocket and SSE broadcasting via `ts-broadcasting` and `@stacksjs/realtime`.

## Disclosed References

Load only when your task touches that area:

- [Broadcast Discovery, HTTP/SSE Hub, Durable SQL Replay, and Redis Hints](references/sse-replay-and-redis.md) - `app/Broadcasts/` (`runBroadcast`), `createBroadcastHub()` + `createBroadcastResponse()` SSE streams, `useBroadcastStream`, `createSqlDurableReplayStore`, and `createRedisInvalidationBus`.

## Key Paths and Renamed Exports

- Core source: `storage/framework/core/realtime/src/` (`emit.ts`, `channel.ts`, `broadcast.ts`, `ws.ts`, `replay-buffer.ts`, `server-instance.ts`)
- Config & broadcasts: `config/realtime.ts` (off unless `enabled: true`), `app/Broadcasts/`
- Renamed re-exports (alongside `export * from 'ts-broadcasting'`): `createChannel` (`channel`), `StacksChannel` (`Channel`), `dispatchBroadcast` (`broadcast`), `LegacyBroadcast` (`Broadcast`).

## Broadcasting (`emit`, `emitToUser`, `createChannel`)

```typescript
import { createChannel, emit, emitToUser, emitToUsers } from '@stacksjs/realtime'

emit('chat-room', 'new-message', { text: 'Hello' })
emit('orders', 'updated', { status: 'shipped' }, { private: true })     // auto-prefixes 'private-'
emit('room-1', 'user-joined', { userId: 42 }, { presence: true })       // auto-prefixes 'presence-'
emit('chat', 'typing', data, { exclude: ['socket-id-1'] })              // socket IDs, NOT user IDs
emitToUser(42, 'notification', { message: 'Order ready' })              // -> 'private-user.42'
emitToUsers([42, 43], 'announcement', { text: 'Maintenance' })

const ch = createChannel('orders')
await ch.private('status-update', { status: 'shipped' })
```

## Server Lifecycle, Auth, Backpressure, and Replay Buffer

```typescript
import { createServer, getServer, replaySince, setReplayBuffer, setWsAuthenticator, stopServer } from '@stacksjs/realtime'

setWsAuthenticator(async (req) => {
  const token = new URL(req.url).searchParams.get('token')
  const user = token ? await verify(token) : null
  if (!user) return { ok: false, status: 401, message: 'Unauthorized' }
  return { ok: true, user: { id: user.id }, data: { team: user.team } }
})

await createServer({
  host: '0.0.0.0',
  port: 6001,
  websocket: { idleTimeout: 60, sendPings: true, backpressureLimit: 1024 * 1024, closeOnBackpressureLimit: true },
})

setReplayBuffer({ channels: ['orders.*'], maxPerChannel: 100, ttlMs: 5 * 60_000 })
// Reconnect endpoint calls replaySince('private-orders.1', lastSeq)
```

- `/stats` and `/metrics` are off unless `endpoints: { stats: true, metrics: true, token }` is configured.
- `setWsAuthenticator` runs first; an `authorizeConnection(req, user)` in the `createServer()` config runs after it.
- Use `resolveTrustedClientIp(req, socketIp, trustedProxies?)` for a socket's address: it honors `X-Forwarded-For` only from a proxy in `config.security.trustedProxies`.
- Per-channel authorization uses `Broadcast.channel('private-orders.{id}', (socket, params) => ...)`.

## Gotchas

- **Separate WebSocket server (no HTTP upgrade handler on the API server):** there is no `handleWebSocketRequest()`; clients connect to the broadcast server's `/ws` or `/app` endpoint (or use `createBroadcastHub()` + SSE).
- **`createServer()` must run first:** `emit()` silently warns and no-ops without an active server; `createChannel()` and `runBroadcast()` throw.
- **Single-process WebSocket topology:** `core/config/src/capabilities.ts` retains a single-process WebSocket contract; `config/realtime.ts` cloud/redis/autoScaling fields do not cluster WebSockets automatically.
- **Do not double-prefix `private-` or `presence-`:** `{ private: true }` / `.private()` adds the prefix automatically.
- **`exclude` takes `socket_id` strings** (from `connection_established`), not user IDs.
- **In-memory replay `seq` does not start at 1** and is per-process: clock-seeded across restarts so reconnecting clients detect gaps when first replayed `seq !== lastSeq + 1`.
- **Never pass the whole `config/realtime.ts` object directly to `createServer()`** (it expects `ts-broadcasting`'s `ServerConfig`), and never send secrets to browser clients.
