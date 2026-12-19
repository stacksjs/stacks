import type { CounterStore, SqlClient } from '../src/meter'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { createCounter, createMemoryCounterStore, detectSqlDialect, droppedMeter, ensureUsageCountersTable, periodOf, sqlCounterStore, usageCountersMigrationSql } from '../src/meter'

function sqlite(): SqlClient & { db: Database } {
  const db = new Database(':memory:')
  return {
    db,
    unsafe: async (sql, params = []) => {
      const statement = db.query(sql)
      return /^\s*(?:SELECT|INSERT[\s\S]*RETURNING)/i.test(sql) ? statement.all(...params as never[]) : (statement.run(...params as never[]), [])
    },
  }
}

const at = (iso: string) => () => new Date(iso)

describe('counter', () => {
  test('record buffers without touching the store; flush folds it in', async () => {
    const store = createMemoryCounterStore()
    const counter = createCounter({ store, flushMs: 0 })
    counter.record(7, 'errors')
    counter.record(7, 'errors', 4)
    counter.record('acct_9', 'errors')
    expect(store.totals()).toEqual([])
    expect(counter.usageOf(7, 'errors')).toBe(5)

    await counter.flush()
    expect(store.totals().map(row => [row.owner, row.meter, row.delta]).sort()).toEqual([['7', 'errors', 5], ['acct_9', 'errors', 1]])
    expect(counter.usageOf(7, 'errors')).toBe(5)
  })

  test('nothing recorded reads as unknown, not zero, and an ownerless event is not metered', async () => {
    const store = createMemoryCounterStore()
    const counter = createCounter({ store, flushMs: 0 })
    expect(counter.usageOf(1, 'errors')).toBeNull()
    counter.record(null, 'errors')
    counter.record(undefined, 'errors')
    counter.record(Number.NaN, 'errors')
    counter.record(1, 'errors', 0)
    await counter.flush()
    expect(store.totals()).toEqual([])
  })

  test('two instances converge on one total instead of overwriting each other', async () => {
    const store = createMemoryCounterStore()
    const a = createCounter({ store, flushMs: 0 })
    const b = createCounter({ store, flushMs: 0 })
    for (let i = 0; i < 30; i++) a.record(1, 'errors')
    for (let i = 0; i < 12; i++) b.record(1, 'errors')
    await Promise.all([a.flush(), b.flush()])
    expect(await a.read(1, 'errors')).toBe(42)

    // Each instance learns the shared total from its own next flush.
    b.record(1, 'errors')
    await b.flush()
    expect(b.usageOf(1, 'errors')).toBe(43)
  })

  test('events arriving during a flush are neither lost nor double counted', async () => {
    const inner = createMemoryCounterStore()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const store: CounterStore = { read: inner.read, add: async delta => (await gate, inner.add(delta)) }
    const counter = createCounter({ store, flushMs: 0 })
    counter.record(1, 'errors', 3)
    const flushing = counter.flush()
    counter.record(1, 'errors', 2)
    // Mid-flush, the view still includes what is on its way to the store.
    expect(counter.usageOf(1, 'errors')).toBe(5)
    release()
    await flushing
    expect(counter.usageOf(1, 'errors')).toBe(5)
    await counter.flush()
    expect(await inner.read({ owner: '1', meter: 'errors', period: periodOf() })).toBe(5)
  })

  test('a failed flush drops that window and reports it, without growing the buffer', async () => {
    const errors: unknown[] = []
    const store: CounterStore = { read: async () => 0, add: async () => { throw new Error('db down') } }
    const counter = createCounter({ store, flushMs: 0, onError: error => errors.push(error) })
    counter.record(1, 'errors', 9)
    await counter.flush()
    expect(errors).toHaveLength(1)
    expect(counter.usageOf(1, 'errors')).toBeNull()
  })

  test('maxFlushRetries re-queues failed deltas up to the retry cap and flushes when the store recovers', async () => {
    let calls = 0
    const inner = createMemoryCounterStore()
    const store: CounterStore = {
      read: key => inner.read(key),
      add: async (key, by) => {
        calls++
        if (calls <= 2)
          throw new Error('transient lock timeout')
        return inner.add(key, by)
      },
    }
    const errors: unknown[] = []
    const counter = createCounter({ store, flushMs: 0, maxFlushRetries: 3, onError: error => errors.push(error) })
    counter.record(1, 'requests', 7)
    await counter.flush()
    expect(errors).toHaveLength(1)
    expect(counter.usageOf(1, 'requests')).toBe(7)
    await counter.flush()
    expect(errors).toHaveLength(2)
    expect(counter.usageOf(1, 'requests')).toBe(7)
    await counter.flush()
    expect(await inner.read({ owner: '1', meter: 'requests', period: periodOf() })).toBe(7)
  })

  test('a new month starts a new row and forgets the old total', async () => {
    const store = createMemoryCounterStore()
    let now = '2026-01-31T23:59:59.000Z'
    const counter = createCounter({ store, flushMs: 0, now: () => new Date(now) })
    counter.record(1, 'errors', 400)
    await counter.flush()
    now = '2026-02-01T00:00:01.000Z'
    expect(counter.usageOf(1, 'errors')).toBeNull()
    counter.record(1, 'errors')
    await counter.flush()
    expect(counter.usageOf(1, 'errors')).toBe(1)
    expect(await counter.read(1, 'errors', '2026-01')).toBe(400)
  })

  test('the timer flushes on its own and stop() ends it', async () => {
    const store = createMemoryCounterStore()
    const counter = createCounter({ store, flushMs: 5, flushOnExit: false })
    counter.record(1, 'errors')
    await Bun.sleep(40)
    expect(store.totals()).toHaveLength(1)
    counter.stop()
    counter.record(1, 'errors')
    await Bun.sleep(30)
    expect(await store.read({ owner: '1', meter: 'errors', period: periodOf() })).toBe(1)
  })
})

describe('counter.admit', () => {
  test('takes everything to 120%, then one in ten, and answers without awaiting', async () => {
    const store = createMemoryCounterStore()
    const counter = createCounter({ store, flushMs: 0, now: at('2026-03-10T00:00:00.000Z') })
    const states: Record<string, number> = {}
    let kept = 0
    for (let i = 1; i <= 800; i++) {
      const admission = counter.admit(1, 'errors', 500)
      states[admission.state] = (states[admission.state] ?? 0) + 1
      if (admission.accept)
        kept++
    }
    // 600 in full, then 200 more seen of which every tenth is kept.
    expect(kept).toBe(620)
    expect(states).toEqual({ ok: 399, warn: 100, over: 101, sampled: 200 })
    expect(counter.usageOf(1, 'errors')).toBe(620)
    expect(counter.usageOf(1, droppedMeter('errors'))).toBe(180)

    await counter.flush()
    expect(await counter.read(1, 'errors')).toBe(620)
    expect(await counter.read(1, 'errors.dropped')).toBe(180)
  })

  test('reports the count stored, not the count received', () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0 })
    for (let i = 0; i < 12; i++) counter.admit(1, 'errors', 10)
    const dropped = counter.admit(1, 'errors', 10)
    expect(dropped).toMatchObject({ accept: false, state: 'sampled', used: 12, limit: 10, meter: 'errors' })
  })

  test('after a restart the durable total is learned behind the first event', async () => {
    const store = createMemoryCounterStore()
    await store.add({ owner: '1', meter: 'errors', period: periodOf(), delta: 600 })
    const counter = createCounter({ store, flushMs: 0 })
    // Decided from zero: nothing is known yet and the request must not wait.
    expect(counter.admit(1, 'errors', 500)).toMatchObject({ accept: true, state: 'ok' })
    await counter.prime(1, 'errors')
    expect(counter.admit(1, 'errors', 500).state).toBe('sampled')
  })

  test('an unlimited meter and an ownerless event are always accepted', () => {
    const counter = createCounter({ store: createMemoryCounterStore(), flushMs: 0 })
    expect(counter.admit(1, 'errors', null)).toMatchObject({ accept: true, state: 'ok', limit: null })
    expect(counter.admit(null, 'errors', 0)).toMatchObject({ accept: true })
    expect(counter.usageOf(1, 'errors')).toBe(1)
  })
})

describe('usage_counters schema and SQL store', () => {
  test('ships a schema per dialect keyed by owner, meter and period', () => {
    for (const dialect of ['sqlite', 'mysql', 'postgres'] as const) {
      const [sql] = usageCountersMigrationSql({ dialect })
      expect(sql).toContain('CREATE TABLE IF NOT EXISTS usage_counters')
      expect(sql).toContain('PRIMARY KEY (owner, meter, period)')
    }
    expect(() => usageCountersMigrationSql({ table: 'x; DROP TABLE users' })).toThrow('Invalid table name')
  })

  test('the upsert adds on the database side and answers the new total', async () => {
    const client = sqlite()
    await ensureUsageCountersTable(client)
    await ensureUsageCountersTable(client)
    const store = sqlCounterStore(client)
    const key = { owner: '42', meter: 'errors', period: '2026-03' }
    expect(await store.read(key)).toBe(0)
    expect(await store.add({ ...key, delta: 5 })).toBe(5)
    expect(await store.add({ ...key, delta: 7 })).toBe(12)
    expect(await store.add({ ...key, period: '2026-04', delta: 1 })).toBe(1)
    expect(await store.read(key)).toBe(12)
    expect(client.db.query('SELECT COUNT(*) AS n FROM usage_counters').get()).toEqual({ n: 2 })
  })

  test('a counter over the SQL store persists across instances', async () => {
    const client = sqlite()
    await ensureUsageCountersTable(client)
    const first = createCounter({ store: sqlCounterStore(client), flushMs: 0 })
    first.record(1, 'log_lines', 250)
    await first.flush()
    const second = createCounter({ store: sqlCounterStore(client), flushMs: 0 })
    second.record(1, 'log_lines', 50)
    await second.flush()
    expect(second.usageOf(1, 'log_lines')).toBe(300)
  })

  test('writes the placeholders each dialect expects', async () => {
    const seen: string[] = []
    const client: SqlClient = { unsafe: async (sql) => { seen.push(sql); return [{ used: 1 }] } }
    await sqlCounterStore(client, { dialect: 'postgres' }).add({ owner: '1', meter: 'm', period: '2026-01', delta: 1 })
    await sqlCounterStore(client, { dialect: 'mysql' }).add({ owner: '1', meter: 'm', period: '2026-01', delta: 1 })
    expect(seen[0]).toContain('VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP) ON CONFLICT (owner, meter, period) DO UPDATE SET used = usage_counters.used + EXCLUDED.used')
    expect(seen[1]).toContain('ON DUPLICATE KEY UPDATE used = used + VALUES(used)')
    expect(seen[2]).toContain('SELECT used FROM usage_counters WHERE owner = ? AND meter = ? AND period = ?')
  })

  test('with dialect auto, asks the database once which dialect it speaks using authoritative probes', async () => {
    // A real SQLite database answers the probe as SQLite.
    const client = sqlite()
    expect(await detectSqlDialect(client)).toBe('sqlite')
    await ensureUsageCountersTable(client, { dialect: 'auto' })
    const store = sqlCounterStore(client, { dialect: 'auto' })
    expect(await store.add({ owner: '1', meter: 'm', period: '2026-01', delta: 3 })).toBe(3)

    // Explicit driver metadata is honored without probing.
    const metaClient: SqlClient & { dialect: string } = {
      dialect: 'mysql2',
      unsafe: async () => { throw new Error('should not probe when metadata is present') },
    }
    expect(await detectSqlDialect(metaClient)).toBe('mysql')

    // Clients answering as PostgreSQL, MySQL (including case-sensitive collation with bare version), and MariaDB.
    const cases: Array<{ name: string, spoken: 'postgres' | 'mysql', handle: (sql: string) => Record<string, unknown>[] }> = [
      {
        name: 'postgres',
        spoken: 'postgres',
        handle: sql => sql.includes('version()') ? [{ version: 'PostgreSQL 16.4 on x86_64-pc-linux-gnu' }] : [{ used: 1 }],
      },
      {
        name: 'mysql-case-sensitive-bare-version',
        spoken: 'mysql',
        handle: (sql) => {
          if (sql.includes('@@version_comment'))
            return [{ comment: 'MySQL Community Server - GPL' }]
          if (sql.includes('version()'))
            return [{ version: '8.0.36' }]
          return [{ used: 1 }]
        },
      },
      {
        name: 'mariadb',
        spoken: 'mysql',
        handle: sql => sql.includes('version()') ? [{ version: '11.4.2-MariaDB' }] : [{ used: 1 }],
      },
    ]

    for (const { spoken, handle } of cases) {
      const seen: string[] = []
      const fake: SqlClient = { unsafe: async (sql) => { seen.push(sql); return handle(sql) } }
      expect(await detectSqlDialect(fake)).toBe(spoken)
      // Must never rely on collation-dependent ('a' = 'A') probe.
      expect(seen.some(sql => sql.includes('\'a\' = \'A\''))).toBe(false)
      seen.length = 0
      const auto = sqlCounterStore(fake, { dialect: 'auto' })
      await auto.add({ owner: '1', meter: 'm', period: '2026-01', delta: 1 })
      await auto.read({ owner: '1', meter: 'm', period: '2026-01' })
      expect(seen.filter(sql => sql.includes('version()'))).toHaveLength(1)
      expect(seen.some(sql => sql.includes(spoken === 'postgres' ? 'ON CONFLICT' : 'ON DUPLICATE KEY'))).toBe(true)
    }
  })

  test('with dialect auto, a failed probe is asked again rather than remembered', async () => {
    let up = false
    const flaky: SqlClient = {
      unsafe: async (sql) => {
        if (!up)
          throw new Error('connection refused')
        if (sql.includes('sqlite_version()'))
          return [{ version: '3.47.2' }]
        if (sql.includes('version()') || sql.includes('@@version') || sql.includes('current_setting'))
          throw new Error('no such function')
        return [{ used: 2 }]
      },
    }
    const store = sqlCounterStore(flaky, { dialect: 'auto' })
    await expect(store.add({ owner: '1', meter: 'm', period: '2026-01', delta: 2 })).rejects.toThrow('connection refused')
    up = true
    expect(await store.add({ owner: '1', meter: 'm', period: '2026-01', delta: 2 })).toBe(2)
  })
})

describe('exit hooks', () => {
  async function run(env: Record<string, string> = {}): Promise<{ code: number | null, signal: string | null, output: string }> {
    const child = Bun.spawn(['bun', new URL('./fixtures/counter-signal.ts', import.meta.url).pathname], { stdout: 'pipe', env: { ...process.env, ...env } })
    const reader = child.stdout.getReader()
    let output = ''
    while (!output.includes('READY')) {
      const { value, done } = await reader.read()
      if (done)
        break
      output += new TextDecoder().decode(value)
    }
    child.kill('SIGTERM')
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000)
    await child.exited
    clearTimeout(timeout)
    for (;;) {
      const { value, done } = await reader.read()
      if (done)
        break
      output += new TextDecoder().decode(value)
    }
    return { code: child.exitCode, signal: child.signalCode, output }
  }

  test('SIGTERM flushes what is buffered and still ends the process', async () => {
    const result = await run()
    expect(result.output).toContain('FLUSHED 7/requests=3')
    expect(result.signal).toBe('SIGTERM')
  })

  test('with two counters, SIGTERM flushes both and still ends the process', async () => {
    const result = await run({ TWO_COUNTERS: '1' })
    expect(result.output).toContain('FLUSHED 7/requests=3')
    expect(result.output).toContain('FLUSHED 8/sessions=2')
    expect(result.signal).toBe('SIGTERM')
  })

  test('leaves ending the process to another SIGTERM listener when there is one', async () => {
    const result = await run({ EXTRA_LISTENER: '1' })
    expect(result.output).toContain('FLUSHED 7/requests=3')
    expect(result.code).toBe(0)
    expect(result.signal).toBeNull()
  })
})


test('a failed MySQL total lookup does not replay the successful increment', async () => {
  let used = 0
  const store = sqlCounterStore({
    async unsafe(sql, params = []) {
      if (sql.startsWith('INSERT')) {
        used += Number(params[3])
        return []
      }
      throw new Error('read unavailable')
    },
  }, { dialect: 'mysql' })
  const counter = createCounter({ store, maxFlushRetries: 1, flushMs: 0, onError: () => {} })
  counter.record(1, 'emails', 3)
  await counter.flush()
  await counter.flush()
  expect(used).toBe(3)
  expect(counter.usageOf(1, 'emails')).toBe(3)
})

test('a read during a committed flush counts each unit only once', async () => {
  const durable = createMemoryCounterStore()
  const written = Promise.withResolvers<void>()
  const acknowledged = Promise.withResolvers<void>()
  const counter = createCounter({
    flushMs: 0,
    store: {
      ...durable,
      async add(delta) {
        const total = await durable.add(delta)
        written.resolve()
        await acknowledged.promise
        return total
      },
    },
  })
  counter.record('org', 'emails', 3)
  const flushing = counter.flush()
  await written.promise
  counter.record('org', 'emails', 2)
  const reading = counter.read('org', 'emails')
  acknowledged.resolve()
  await flushing
  expect(await reading).toBe(5)
})

test('priming during a committed flush counts acknowledged and pending units once', async () => {
  const durable = createMemoryCounterStore()
  await durable.add({ owner: 'org', meter: 'emails', period: periodOf(), delta: 7 })
  const written = Promise.withResolvers<void>()
  const acknowledged = Promise.withResolvers<void>()
  const counter = createCounter({
    flushMs: 0,
    store: {
      ...durable,
      async add(delta) {
        await durable.add(delta)
        written.resolve()
        await acknowledged.promise
        return null
      },
    },
  })
  counter.record('org', 'emails', 3)
  const flushing = counter.flush()
  await written.promise
  counter.record('org', 'emails', 2)
  const priming = counter.prime('org', 'emails')
  acknowledged.resolve()
  await Promise.all([flushing, priming])
  expect(counter.usageOf('org', 'emails')).toBe(12)
})

test('reset discards stale priming reads and lets the new period view load immediately', async () => {
  const stale = Promise.withResolvers<number>()
  let calls = 0
  const counter = createCounter({
    store: { ...createMemoryCounterStore(), read: async () => ++calls === 1 ? stale.promise : 4 },
    flushMs: 0,
  })
  const first = counter.prime(1, 'requests')
  counter.reset()
  const second = counter.prime(1, 'requests')
  stale.resolve(100)
  await Promise.all([first, second])
  expect(counter.usageOf(1, 'requests')).toBe(4)
})

test('a failed write from before reset cannot requeue stale units into a fresh counter', async () => {
  const writing = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<number>()
  const durable = createMemoryCounterStore()
  const counter = createCounter({
    store: {
      ...durable,
      async add(delta) {
        if (delta.delta !== 8)
          return durable.add(delta)
        writing.resolve()
        return failed.promise
      },
    },
    flushMs: 0,
    maxFlushRetries: 1,
    onError: () => {},
  })
  counter.record(1, 'requests', 8)
  const flushing = counter.flush()
  await writing.promise
  counter.reset()
  counter.record(1, 'requests', 3)
  failed.reject(new Error('write failed'))
  await flushing
  await counter.flush()
  expect(durable.totals().map(row => row.delta)).toEqual([3])
  expect(counter.usageOf(1, 'requests')).toBe(3)
})
