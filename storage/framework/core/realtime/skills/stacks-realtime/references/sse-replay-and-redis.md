# Broadcast Discovery, HTTP/SSE Hub, Durable SQL Replay, and Redis Hints

Deep reference for `stacks-realtime`. Load when using `app/Broadcasts/` discovery, authenticated HTTP/SSE broadcasting (`createBroadcastHub`/`createBroadcastResponse`/`useBroadcastStream`), durable SQL replay (`createSqlDurableReplayStore`), or experimental Redis invalidation hints (`createRedisInvalidationBus`).

## Table of Contents

- [Broadcast discovery (`app/Broadcasts/`) and legacy `Broadcast`](#broadcast-discovery-appbroadcasts-and-legacy-broadcast)
- [Authenticated HTTP/SSE broadcast transport](#authenticated-httpsse-broadcast-transport)
- [Durable SQL replay (explicit opt-in)](#durable-sql-replay-explicit-opt-in)
- [Redis invalidation hints (explicit opt-in, experimental)](#redis-invalidation-hints-explicit-opt-in-experimental)

## Broadcast discovery (`app/Broadcasts/`) and legacy `Broadcast`

`runBroadcast('OrderStatusChanged', payload)` (alias `dispatchBroadcast`) globs `app/Broadcasts/**/*.ts`, imports the matching file's default export, and runs `handle(payload)` or broadcasts via `broadcastOn`/`broadcastAs`/`broadcastWith` (or `channel`/`event`/`data`).

```typescript
// app/Broadcasts/OrderCreated.ts
export default {
  broadcastOn: () => ['orders', 'private-admin'],
  broadcastAs: () => 'order.created',
  broadcastWith: () => ({ orderId: 123, total: 9999 }),
}
```

`LegacyBroadcast` (`Broadcast`) and `storeWebSocketEvent` exist only for compatibility; use `emit()` and `createChannel()` in new code.

## Authenticated HTTP/SSE broadcast transport

- `createBroadcastHub()` starts the `ts-broadcasting` engine without opening a separate WebSocket port (`emit()`, model broadcasts, and private chat invalidations all reach it; single-process only).
- `createBroadcastResponse({ channels, authorize, signal, onEnqueue?, onClose? })` returns an SSE `Response`:
  - Select `channels` server-side; `authorize` runs before subscription, before EVERY event, and at EVERY heartbeat (must re-check live credentials/revocation on every call).
  - Pass the request's `AbortSignal`; bounds queued events and pending auth checks (64 default).
  - `onEnqueue(chunk, broadcast)` observes local enqueue synchronously (do not mutate `Uint8Array`); `onClose()` runs once on teardown.
- Browser client: STX `useBroadcastStream({ request, endpoint, onMessage, onConnected })` reconnects with backoff and sends credentials in HTTP headers (re-read durable state in `onConnected`).

## Durable SQL replay (explicit opt-in)

Read `core/realtime/docs/durable-replay.md` and `core/realtime/tests/fixtures/replay-app`.

- `createSqlDurableReplayStore({ dialect, tables, scope, transaction, ...limits })` uses app-owned, model-generated tables (no runtime DDL). Checkpoint `UPDATE` locks serialize append, retention, and replay; persisted incarnation/sequence cursors detect resets.
- `publishDurableReplay({ store, input, notify })` commits before notifying; `createDurableReplayResponse({ store, channel, after, authorize })` enforces live per-request authorization before and after storage (never trust browser-supplied private channel names or cursors as authority).
- Deterministic test fake: `createMemoryDurableReplayStore`.

## Redis invalidation hints (explicit opt-in, experimental)

Read `core/realtime/docs/redis-invalidations.md`. Qualified with Bun 1.4.4 + local Redis 8.8.0 (does NOT turn WebSockets into a cluster; wakes authorized HTTP/SSE consumers only).

- `createRedisInvalidationBus({ url, namespace, ...bounds })`: owns publisher/subscriber Bun clients (`publish`, `subscribe`, `close`, `status`). Always set an explicit app/env `namespace` (Redis DB numbers do not isolate Pub/Sub). Deterministic test fake: `createMemoryInvalidationBus`.
- Pass into `createBroadcastResponse({ invalidations, channels, authorize, signal })`: emits only `{ channel, event: 'invalidated', data: null }` (never forwards payloads/credentials), prompting an authorized state/replay fetch. Publish only after domain commit; Redis Pub/Sub is at-most-once.
