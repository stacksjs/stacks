import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  channel,
  createMemoryInvalidationBus,
  createSqlDurableReplayStore,
  dispatchBroadcast,
  DurableReplayError,
  emit,
  emitToUsers,
  getReplayBuffer,
  InvalidationError,
  recordBroadcast,
  replaySince,
  setReplayBuffer,
  setServer,
} from '../src'
import type { InvalidationNotice } from '../src'

describe('@stacksjs/realtime hardening edge cases', () => {
  afterEach(() => {
    setReplayBuffer(null)
    setServer(null as never)
  })

  test('replay buffer clamps invalid/NaN/non-positive bounds and matches private-/presence- prefixed channels strictly', () => {
    setReplayBuffer({
      channels: ['orders.*'],
      maxPerChannel: 0,
      maxChannels: Number.NaN,
      ttlMs: -50,
    })
    const cfg = getReplayBuffer()!
    expect(cfg.maxPerChannel).toBe(1)
    expect(cfg.maxChannels).toBe(10_000)
    expect(cfg.ttlMs).toBe(5 * 60_000)

    // Matches bare, private-, and presence- forms; does NOT match orders2.1 or myorders.1
    expect(recordBroadcast('orders.1', 'created', { a: 1 })).not.toBeNull()
    expect(recordBroadcast('private-orders.2', 'created', { a: 2 })).not.toBeNull()
    expect(recordBroadcast('presence-orders.3', 'created', { a: 3 })).not.toBeNull()
    expect(recordBroadcast('orders2.1', 'created', { a: 4 })).toBeNull()
    expect(recordBroadcast('myorders.1', 'created', { a: 5 })).toBeNull()

    // With maxPerChannel clamped to 1, latest message is retained (not silently spliced to 0!)
    const replayed = replaySince('orders.1', 0)
    expect(replayed).toHaveLength(1)
    expect(replayed[0]!.data).toEqual({ a: 1 })
  })

  test('InvalidationBus enforces bounds, collapses overflow into resync, isolates slow/throwing callbacks, and honors AbortSignal/close', async () => {
    expect(() => createMemoryInvalidationBus({ maxChannels: 0 })).toThrow(TypeError)
    expect(() => createMemoryInvalidationBus({ maxPending: 9999 })).toThrow(TypeError)
    expect(() => createMemoryInvalidationBus({ callbackTimeoutMs: 0 })).toThrow(TypeError)

    const bus = createMemoryInvalidationBus({ maxPending: 2, maxSubscriptions: 5, callbackTimeoutMs: 50 })

    // Pre-aborted signal rejects immediately
    const aborted = new AbortController()
    aborted.abort()
    await expect(bus.subscribe({
      channels: ['ch.1'],
      signal: aborted.signal,
      onInvalidate: () => {},
    })).rejects.toThrow(InvalidationError)

    // Sparse channels array rejected
    // eslint-disable-next-line no-sparse-arrays
    await expect(bus.subscribe({ channels: ['ch.1', , 'ch.2'] as unknown as string[], onInvalidate: () => {} })).rejects.toThrow(TypeError)

    // Overflow past maxPending=2 while callback is blocked collapses pending into a single 'resync'
    let releaseFirst!: () => void
    const gate = new Promise<void>(r => { releaseFirst = r })
    const notices: InvalidationNotice[] = []
    let firstBlocked = true

    const unsub = await bus.subscribe({
      channels: ['a', 'b', 'c', 'd', 'a'], // duplicates deduped
      onInvalidate: async (notice) => {
        notices.push(notice)
        if (firstBlocked) {
          firstBlocked = false
          await gate
        }
      },
    })

    await bus.publish('a')
    await Bun.sleep(5)
    // While 'a' is in flight, push 3 distinct channels > maxPending(2) -> collapses to resync
    await bus.publish('b')
    await bus.publish('c')
    await bus.publish('d')
    releaseFirst()
    await Bun.sleep(15)

    expect(notices[0]?.reason).toBe('hint')
    expect(notices[1]?.reason).toBe('resync')
    expect(notices[1]?.channels).toEqual(['a', 'b', 'c', 'd'])
    unsub()
    unsub() // idempotent

    // Throwing callback terminates subscription and calls onClose once
    let closeCount = 0
    await bus.subscribe({
      channels: ['boom'],
      onInvalidate: () => { throw new Error('handler-fail') },
      onClose: () => { closeCount++ },
    })
    await bus.publish('boom')
    await Bun.sleep(10)
    expect(closeCount).toBe(1)

    // Close bus notifies remaining subscribers and rejects further operations
    let closedByBus = 0
    await bus.subscribe({
      channels: ['alive'],
      onInvalidate: () => {},
      onClose: () => { closedByBus++ },
    })
    await bus.close()
    await bus.close() // idempotent
    expect(bus.status).toBe('closed')
    expect(closedByBus).toBe(1)
    await expect(bus.publish('alive')).rejects.toThrow(InvalidationError)
  })

  test('SQL durable replay store enforces idempotency conflicts, policy mismatch, SQL identifier guards, and sequence gap detection', async () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE replay_channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        incarnation TEXT NOT NULL,
        high_water_mark INTEGER NOT NULL,
        pruned_through INTEGER NOT NULL,
        last_recorded_at INTEGER NOT NULL,
        policy TEXT NOT NULL,
        UNIQUE (tenant_id, name)
      );
      CREATE TABLE replay_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        channel_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        operation_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        event TEXT NOT NULL,
        payload TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        UNIQUE (channel_id, seq),
        UNIQUE (channel_id, operation_key)
      );
    `)

    const transaction = async <T>(cb: (query: (sql: string, values: unknown[]) => Record<string, unknown>[]) => Promise<T>): Promise<T> => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const res = await cb((sql, values) => db.query(sql).all(...(values as [])) as Record<string, unknown>[])
        db.exec('COMMIT')
        return res
      }
      catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }

    // Rejects invalid SQL table/scope identifiers and reserved scope columns
    expect(() => createSqlDurableReplayStore({
      dialect: 'sqlite',
      tables: { channels: 'bad; DROP TABLE x', events: 'replay_events' },
      transaction,
    })).toThrow(TypeError)
    expect(() => createSqlDurableReplayStore({
      dialect: 'sqlite',
      tables: { channels: 'replay_channels', events: 'replay_events' },
      transaction,
      scope: { name: 'reserved' },
    })).toThrow(TypeError)

    const store = createSqlDurableReplayStore({
      dialect: 'sqlite',
      tables: { channels: 'replay_channels', events: 'replay_events' },
      transaction,
      scope: { tenant_id: 'acme' },
      maxEvents: 10,
      ttlMs: 60_000,
    })

    // Append + idempotent duplicate replay
    const a1 = await store.append({ channel: 'orders.1', event: 'paid', data: { amount: 50 }, idempotencyKey: 'op-1' })
    const a1Dup = await store.append({ channel: 'orders.1', event: 'paid', data: { amount: 50 }, idempotencyKey: 'op-1' })
    expect(a1.duplicate).toBe(false)
    expect(a1Dup.duplicate).toBe(true)
    expect(a1Dup.message.seq).toBe(a1.message.seq)

    // Same idempotencyKey with different payload -> replay_idempotency_conflict
    await expect(store.append({
      channel: 'orders.1',
      event: 'paid',
      data: { amount: 999 },
      idempotencyKey: 'op-1',
    })).rejects.toThrow(DurableReplayError)

    // Different policy config against same channel row -> replay_policy_mismatch
    const mismatchStore = createSqlDurableReplayStore({
      dialect: 'sqlite',
      tables: { channels: 'replay_channels', events: 'replay_events' },
      transaction,
      scope: { tenant_id: 'acme' },
      maxEvents: 99,
      ttlMs: 60_000,
    })
    await expect(mismatchStore.replay({ channel: 'orders.1', after: null })).rejects.toThrow(/policy/)

    // Corrupting storage by deleting middle event triggers replay_storage_gap
    await store.append({ channel: 'orders.1', event: 'packed', data: { step: 2 }, idempotencyKey: 'op-2' })
    await store.append({ channel: 'orders.1', event: 'shipped', data: { step: 3 }, idempotencyKey: 'op-3' })
    db.query('DELETE FROM replay_events WHERE seq = 2').run()
    await expect(store.replay({ channel: 'orders.1', after: null })).rejects.toThrow(/sequence gap/)

    db.close()
  })

  test('Channel, emit, emitToUsers, and broadcast normalize prefixes, pass exclusion arrays, and reject blank names', async () => {
    const calls: Array<{ channel: string, event: string, data: unknown, exclude?: unknown }> = []
    const fakeServer = {
      broadcast: async (ch: string, ev: string, data?: unknown, exclude?: unknown) => {
        calls.push({ channel: ch, event: ev, data, exclude })
      },
      addBroadcastHook: () => () => {},
    }
    setServer(fakeServer as never)

    await channel('presence-room.1').private('msg', { a: 1 })
    await channel('private-room.1').public('msg', { a: 2 })
    await channel('private-room.1').presence('join', { a: 3 })
    emit('presence-room.2', 'ping', { ok: true }, { private: true, exclude: ['sock-1', 'sock-2'] })
    emitToUsers([10, 20], 'notice', { hi: true })

    expect(calls).toEqual([
      { channel: 'private-room.1', event: 'msg', data: { a: 1 }, exclude: undefined },
      { channel: 'room.1', event: 'msg', data: { a: 2 }, exclude: undefined },
      { channel: 'presence-room.1', event: 'join', data: { a: 3 }, exclude: undefined },
      { channel: 'private-room.2', event: 'ping', data: { ok: true }, exclude: ['sock-1', 'sock-2'] },
      { channel: 'private-user.10', event: 'notice', data: { hi: true }, exclude: undefined },
      { channel: 'private-user.20', event: 'notice', data: { hi: true }, exclude: undefined },
    ])

    await expect(dispatchBroadcast('')).rejects.toThrow(/non-empty/)
    await expect(dispatchBroadcast('   ')).rejects.toThrow(/non-empty/)
  })
})
