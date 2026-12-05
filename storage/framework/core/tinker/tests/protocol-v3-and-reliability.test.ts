import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertReadOnlySql,
  createFrameReader,
  createTinkerSession,
  encodeFrame,
  FRAME_MARKER,
  PROTOCOL_VERSION,
  serveTinker,
} from '../src'

describe('@stacksjs/tinker v3 — sandbox, readOnly, live ops, and reliability', () => {
  test('sandbox mode rolls back DB mutations on both success and error for eval and sql', async () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, balance INTEGER NOT NULL)')
    db.exec("INSERT INTO accounts (name, balance) VALUES ('Alice', 100), ('Bob', 200)")

    const session = await createTinkerSession({ boot: false, db, globals: { db } })
    try {
      // 1. Sandbox eval that mutates DB and succeeds: sees mutation inside tx, rolled back after!
      const evalOk = await session.evaluate(`
        db.exec("UPDATE accounts SET balance = 999 WHERE name = 'Alice'")
        db.query("SELECT balance FROM accounts WHERE name = 'Alice'").get().balance
      `, { sandbox: true })
      expect(evalOk.ok).toBe(true)
      expect(evalOk.value).toBe(999)
      expect(evalOk.sandboxed).toBe(true)
      expect(evalOk.rolledBack).toBe(true)
      expect(evalOk.frames.find(f => f.type === 'result')).toMatchObject({ sandboxed: true, rolledBack: true })
      expect(evalOk.frames.find(f => f.type === 'done')).toMatchObject({ ok: true, sandboxed: true, rolledBack: true })

      // Verify DB was rolled back!
      const afterOk = db.query("SELECT balance FROM accounts WHERE name = 'Alice'").get() as { balance: number }
      expect(afterOk.balance).toBe(100)

      // 2. Sandbox eval that mutates DB then throws: still rolled back!
      const evalErr = await session.evaluate(`
        db.exec("DELETE FROM accounts")
        throw new Error('boom inside sandbox')
      `, { sandbox: true })
      expect(evalErr.ok).toBe(false)
      expect(evalErr.sandboxed).toBe(true)
      expect(evalErr.rolledBack).toBe(true)
      expect(evalErr.frames.find(f => f.type === 'error')).toMatchObject({ sandboxed: true, rolledBack: true })
      expect((db.query('SELECT COUNT(*) AS n FROM accounts').get() as { n: number }).n).toBe(2)

      // 3. Sandbox SQL write: rolled back!
      const sqlRes = await session.sql("INSERT INTO accounts (name, balance) VALUES ('Ghost', 50)", [], { sandbox: true })
      expect(sqlRes.sandboxed).toBe(true)
      expect(sqlRes.rolledBack).toBe(true)
      expect((db.query('SELECT COUNT(*) AS n FROM accounts').get() as { n: number }).n).toBe(2)
    }
    finally {
      session.dispose()
      db.close()
    }
  })

  test('readOnly guard rejects mutating SQL verbs, writable CTEs, stacked queries, and enforces SQLite PRAGMA query_only', async () => {
    // Allowed read-only queries
    expect(() => assertReadOnlySql('SELECT * FROM users')).not.toThrow()
    expect(() => assertReadOnlySql('/* comment */ -- line\nWITH cte AS (SELECT 1 AS x) SELECT * FROM cte')).not.toThrow()
    expect(() => assertReadOnlySql('SELECT \'; DROP TABLE users;\' AS literal')).not.toThrow()
    expect(() => assertReadOnlySql('PRAGMA table_info(users)')).not.toThrow()

    // Rejected mutating queries
    expect(() => assertReadOnlySql('INSERT INTO users VALUES (1)')).toThrow(/Read-only/)
    expect(() => assertReadOnlySql('UPDATE users SET role = \'admin\'')).toThrow(/Read-only/)
    expect(() => assertReadOnlySql('DELETE FROM users')).toThrow(/Read-only/)
    expect(() => assertReadOnlySql('DROP TABLE users')).toThrow(/Read-only/)
    expect(() => assertReadOnlySql('SELECT 1; DELETE FROM users')).toThrow(/multi-statement/i)
    expect(() => assertReadOnlySql('WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d')).toThrow(/mutating/i)
    expect(() => assertReadOnlySql('PRAGMA query_only = OFF')).toThrow(/mutating PRAGMA/i)
    expect(() => assertReadOnlySql('EXPLAIN ANALYZE SELECT * FROM users')).toThrow(/EXPLAIN ANALYZE/i)

    const db = new Database(':memory:')
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT)')
    db.exec("INSERT INTO items (title) VALUES ('keep')")
    const session = await createTinkerSession({ boot: false, db, globals: { db } })
    try {
      // readOnly sql rejects write verb before DB
      await expect(session.sql("DELETE FROM items", [], { readOnly: true })).rejects.toThrow(/Read-only/)
      // readOnly sql allows SELECT
      const readRes = await session.sql('SELECT title FROM items', [], { readOnly: true })
      expect(readRes.readOnly).toBe(true)
      expect(readRes.rows).toEqual([{ title: 'keep' }])

      // readOnly eval enforces SQLite PRAGMA query_only = ON
      const evalWrite = await session.evaluate(`db.exec("INSERT INTO items (title) VALUES ('blocked')")`, { readOnly: true })
      expect(evalWrite.ok).toBe(false)
      expect(evalWrite.readOnly).toBe(true)
      expect((db.query('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n).toBe(1)

      // After readOnly eval finishes, PRAGMA query_only is restored so normal writes work again
      const normalWrite = await session.evaluate(`db.exec("INSERT INTO items (title) VALUES ('allowed')"); true`)
      expect(normalWrite.ok).toBe(true)
      expect((db.query('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n).toBe(2)
    }
    finally {
      session.dispose()
      db.close()
    }
  })

  test('Live Ops Protocol v3: explain, queue, cache (redacted), and features work over serveTinker wire protocol', async () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, total INTEGER)')
    db.exec('CREATE INDEX idx_orders_customer ON orders (customer_id)')
    db.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY, queue TEXT)')
    db.exec("INSERT INTO jobs (queue) VALUES ('default'), ('default'), ('emails')")
    db.exec('CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY, queue TEXT, payload TEXT, exception TEXT, failed_at TEXT)')
    db.exec(`INSERT INTO failed_jobs (queue, payload, exception, failed_at) VALUES ('emails', '{"to":"a@b.com","apiKey":"secret-key-123"}', 'SMTP timeout', '2026-12-01T00:00:00Z')`)
    db.exec('CREATE TABLE dead_letter_jobs (id INTEGER PRIMARY KEY)')
    db.exec('INSERT INTO dead_letter_jobs DEFAULT VALUES')
    db.exec('CREATE TABLE feature_flags (name TEXT PRIMARY KEY, enabled INTEGER, description TEXT)')
    db.exec("INSERT INTO feature_flags (name, enabled, description) VALUES ('new-checkout', 1, 'v2 checkout')")

    const cacheStore = new Map<string, unknown>([
      ['app:stats', { users: 42, apiSecret: 'nested-secret' }],
      ['auth:token:user1', 'jwt-secret-value'],
      ['app:version', '3.0.0'],
    ])

    const requests = [
      JSON.stringify({ op: 'explain', id: 'ex1', query: 'SELECT * FROM orders WHERE customer_id = 5' }),
      JSON.stringify({ op: 'explain', id: 'ex-bad', query: 'DELETE FROM orders' }),
      JSON.stringify({ op: 'queue', id: 'q1', limit: 10 }),
      JSON.stringify({ op: 'cache', id: 'c1', prefix: 'app:' }),
      JSON.stringify({ op: 'cache', id: 'c2', key: 'auth:token:user1' }),
      JSON.stringify({ op: 'features', id: 'f1' }),
      JSON.stringify({ op: 'eval', id: 'sb1', code: 'db.exec("INSERT INTO orders (customer_id, total) VALUES (1, 500)"); 1', sandbox: true }),
      JSON.stringify({ op: 'exit' }),
    ].join('\n') + '\n'

    const frames: Array<Record<string, unknown>> = []
    const reader = createFrameReader()
    const { ok, session } = await serveTinker({
      boot: false,
      db,
      globals: { db },
      cache: cacheStore as unknown as Record<string, unknown>,
      config: {
        queue: { default: 'database' },
        cache: { driver: 'memory' },
        features: { 'dark-mode': true, 'new-checkout': false },
      },
      input: (async function* () { yield new TextEncoder().encode(requests) })(),
      write: (text) => {
        for (const item of reader.push(text)) {
          if ('frame' in item)
            frames.push(item.frame as Record<string, unknown>)
        }
      },
    })
    session.dispose()

    expect(ok).toBe(true)
    expect(frames[0]).toMatchObject({ type: 'ready', protocol: PROTOCOL_VERSION })
    expect(PROTOCOL_VERSION).toBe(3)

    // explain succeeded on SELECT and rejected DELETE
    const ex1 = frames.find(f => f.type === 'explain' && f.id === 'ex1') as { dialect: string, plan: unknown[] }
    expect(ex1.dialect).toBe('sqlite')
    expect(ex1.plan.length).toBeGreaterThan(0)
    const exBad = frames.find(f => f.type === 'protocol-error' && f.id === 'ex-bad') as { message: string }
    expect(exBad.message).toMatch(/Read-only/)

    // queue status + redacted failed job payload
    const q1 = frames.find(f => f.type === 'queue' && f.id === 'q1') as { status: any }
    expect(q1.status.pending).toBe(3)
    expect(q1.status.failed).toBe(1)
    expect(q1.status.deadLetter).toBe(1)
    expect(q1.status.recentFailed[0].payload).toEqual({ to: 'a@b.com', apiKey: '[REDACTED]' })

    // cache prefix scan + secret redaction
    const c1 = frames.find(f => f.type === 'cache' && f.id === 'c1') as { result: any }
    expect(c1.result.entries.map((e: any) => e.key)).toEqual(['app:stats', 'app:version'])
    expect(c1.result.entries[0].value).toEqual({ users: 42, apiSecret: '[REDACTED]' })

    const c2 = frames.find(f => f.type === 'cache' && f.id === 'c2') as { result: any }
    expect(c2.result.found).toBe(true)
    expect(c2.result.entries[0]).toMatchObject({ key: 'auth:token:user1', value: '[REDACTED]', redacted: true })

    // features list (DB overrides config)
    const f1 = frames.find(f => f.type === 'features' && f.id === 'f1') as { features: any[] }
    expect(f1.features.find(f => f.name === 'dark-mode')).toMatchObject({ enabled: true, source: 'config' })
    expect(f1.features.find(f => f.name === 'new-checkout')).toMatchObject({ enabled: true, source: 'database' })

    // sandbox eval over wire protocol rolled back
    const sb1 = frames.find(f => f.type === 'result' && f.id === 'sb1')
    expect(sb1).toMatchObject({ sandboxed: true, rolledBack: true })
    expect((db.query('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n).toBe(0)
    db.close()
  })

  test('createFrameReader().flush() parses a final valid FRAME_MARKER frame lacking a trailing newline', () => {
    const reader = createFrameReader()
    const noNewline = encodeFrame({ type: 'pong', id: 'last' }).replace(/\n$/, '')
    expect(reader.push(noNewline)).toEqual([])
    expect(reader.flush()).toEqual([{ frame: { type: 'pong', id: 'last' } }])

    // Non-frame trailing text is still returned as stray
    const reader2 = createFrameReader()
    expect(reader2.push('plain-tail')).toEqual([])
    expect(reader2.flush()).toEqual([{ stray: 'plain-tail' }])

    // Corrupt FRAME_MARKER trailing text is still returned as stray
    const reader3 = createFrameReader()
    expect(reader3.push(`${FRAME_MARKER}{broken`)).toEqual([])
    expect(reader3.flush()).toEqual([{ stray: `${FRAME_MARKER}{broken` }])
  })

  test('op: exit aborts hanging evaluations so shutdown finishes cleanly without blocking', async () => {
    const entryDir = mkdtempSync(join(tmpdir(), 'tinker-exit-abort-'))
    const entry = join(entryDir, 'serve.ts')
    writeFileSync(entry, `import { serveTinker } from ${JSON.stringify(join(import.meta.dir, '../src/protocol.ts'))}
await serveTinker({ boot: false })
process.exit(0)
`)
    const started = performance.now()
    const proc = Bun.spawn([process.execPath, entry], { cwd: entryDir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    proc.stdin.write(`${JSON.stringify({ op: 'eval', id: 'hang', code: 'await new Promise(() => {})' })}\n`)
    await proc.stdin.flush()
    await Bun.sleep(60)
    proc.stdin.write(`${JSON.stringify({ op: 'exit' })}\n`)
    proc.stdin.end()

    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    const elapsed = performance.now() - started
    expect(code).toBe(0)
    expect(elapsed).toBeLessThan(2000)

    const reader = createFrameReader()
    const items = [...reader.push(out), ...reader.flush()]
    const frames = items.flatMap(item => 'frame' in item ? [item.frame as any] : [])
    expect(frames.some(f => f.type === 'cancelled' && f.id === 'hang')).toBe(true)
  })

  test('per-run output byte cap truncates runaway stdout and appends [output truncated]', async () => {
    const session = await createTinkerSession({ boot: false, maxOutputBytes: 2048 })
    try {
      const evaluation = await session.evaluate(`
        for (let i = 0; i < 200; i++) console.log('A'.repeat(100))
        'done'
      `)
      expect(evaluation.ok).toBe(true)
      expect(evaluation.value).toBe('done')
      const stdoutFrames = evaluation.frames.filter(f => f.type === 'stdout') as Array<{ type: 'stdout', text: string }>
      const combined = stdoutFrames.map(f => f.text).join('')
      expect(combined).toContain('[output truncated]')
      expect(Buffer.byteLength(combined, 'utf8')).toBeLessThan(2200)
    }
    finally {
      session.dispose()
    }
  })

  test('AsyncLocalStorage scopes eval ID so late async timers from a cancelled Eval 1 never stamp Eval 2', async () => {
    const allFrames: Array<{ type: string, id?: string, text?: string }> = []
    const session = await createTinkerSession({
      boot: false,
      onFrame: frame => allFrames.push(frame as { type: string, id?: string, text?: string }),
    })
    try {
      // Eval 1 schedules a timer that fires after 90ms, then hangs until cancelled
      const p1 = session.evaluate(`
        setTimeout(() => console.log('late-from-eval-1'), 90)
        await new Promise(() => {})
      `, { id: 'eval-1' })
      await Bun.sleep(25)
      expect(session.cancel('eval-1')).toBe(true)
      const r1 = await p1
      expect(r1.cancelled).toBe(true)

      // Eval 2 runs while Eval 1's timer fires
      const r2 = await session.evaluate(`
        console.log('from-eval-2')
        await new Promise(resolve => setTimeout(resolve, 140))
        'eval-2-result'
      `, { id: 'eval-2' })
      expect(r2.ok).toBe(true)
      expect(r2.value).toBe('eval-2-result')

      // Eval 2's frames MUST NOT contain Eval 1's late log
      const eval2Stdout = r2.frames.filter(f => f.type === 'stdout').map(f => (f as { text: string }).text).join('')
      expect(eval2Stdout).toContain('from-eval-2')
      expect(eval2Stdout).not.toContain('late-from-eval-1')

      // And on the global stream, the late log MUST be stamped with 'eval-1', never 'eval-2'!
      const lateFrame = allFrames.find(f => f.type === 'stdout' && f.text?.includes('late-from-eval-1'))
      expect(lateFrame).toBeDefined()
      expect(lateFrame?.id).toBe('eval-1')
    }
    finally {
      session.dispose()
    }
  })
})
