import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database as BunSqlite } from 'bun:sqlite'
import {
  acquireDbConfigLock,
  clearSlowQueryListeners,
  Database,
  db,
  DB,
  DestructiveCommandProhibitedError,
  dumpDatabaseSchema,
  ensureMigrationBatchColumn,
  ensureOutboxTable,
  getAppliedMigrations,
  initializeDbConfig,
  loadSchemaDump,
  Outbox,
  recordMigrationBatch,
  recordQueryExecution,
  refreshMigrations,
  registerPulseQueryBridge,
  resetDatabaseConnection,
  rollbackMigrations,
  runWithQueryDurationBudget,
  wipeDatabase,
} from '../src'

describe('Database Round 2: pretend, unless, slow queries, outbox, rollback & schema dump', () => {
  let releaseLock: () => void
  let tempDir: string
  let dbPath: string

  beforeAll(async () => {
    releaseLock = await acquireDbConfigLock()
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-db-round2-'))
    dbPath = join(tempDir, 'test.sqlite')
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: {
          sqlite: { database: dbPath },
        },
        queryLogging: { enabled: false },
      },
    })
  })

  afterEach(() => {
    DB.prohibitDestructiveCommands(false)
    clearSlowQueryListeners()
    registerPulseQueryBridge(null)
  })

  afterAll(async () => {
    DB.prohibitDestructiveCommands(false)
    clearSlowQueryListeners()
    registerPulseQueryBridge(null)
    resetDatabaseConnection()
    try { rmSync(tempDir, { recursive: true, force: true }) }
    catch {}
    releaseLock()
  })

  describe('DB.pretend() and .unless()', () => {
    beforeEach(async () => {
      await db.unsafe('DROP TABLE IF EXISTS pretend_users').execute()
      await db.unsafe(`CREATE TABLE pretend_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        active INTEGER NOT NULL DEFAULT 1
      )`).execute()
      await db.unsafe(`INSERT INTO pretend_users (name, role, active) VALUES ('Ada', 'admin', 1), ('Bob', 'member', 0)`).execute()
    })

    it('captures SELECT, INSERT, UPDATE, DELETE, and unsafe queries without mutating the DB', async () => {
      const queries = await DB.pretend(async () => {
        const rows = await DB.selectFrom('pretend_users').where('active', '=', 1).get()
        expect(rows).toEqual([])
        await DB.insertInto('pretend_users').values({ name: 'Ghost', role: 'member', active: 1 }).execute()
        await DB.updateTable('pretend_users').set({ role: 'superadmin' }).where('name', '=', 'Ada').execute()
        await DB.deleteFrom('pretend_users').where('name', '=', 'Bob').execute()
        await DB.unsafe('DELETE FROM pretend_users WHERE id = ?', [1]).execute()
      })

      expect(queries.length).toBe(5)
      expect(queries.every(q => q.time === 0)).toBe(true)
      expect(queries[0]!.sql.toUpperCase()).toContain('SELECT')
      expect(queries[0]!.bindings).toContain(1)
      expect(queries[1]!.sql.toUpperCase()).toContain('INSERT')
      expect(queries[1]!.bindings).toContain('Ghost')
      expect(queries[2]!.sql.toUpperCase()).toContain('UPDATE')
      expect(queries[2]!.bindings).toContain('superadmin')
      expect(queries[3]!.sql.toUpperCase()).toContain('DELETE')
      expect(queries[3]!.bindings).toContain('Bob')
      expect(queries[4]!.sql).toBe('DELETE FROM pretend_users WHERE id = ?')
      expect(queries[4]!.bindings).toEqual([1])

      // Verify zero mutations actually occurred
      const realRows = await db.selectFrom('pretend_users').orderBy('id', 'asc').get() as Array<Record<string, unknown>>
      expect(realRows.length).toBe(2)
      expect(realRows[0]!.name).toBe('Ada')
      expect(realRows[0]!.role).toBe('admin')
      expect(realRows[1]!.name).toBe('Bob')
    })

    it('isolates pretend scopes across concurrent async calls and Database.pretend', async () => {
      const [a, b] = await Promise.all([
        Database.pretend(async () => {
          await DB.unsafe('SELECT 1 AS a', ['a']).execute()
        }),
        DB.pretend(async () => {
          await DB.unsafe('SELECT 2 AS b', ['b']).execute()
          await DB.unsafe('SELECT 3 AS c', ['c']).execute()
        }),
      ])

      expect(a.map(q => q.sql)).toEqual(['SELECT 1 AS a'])
      expect(b.map(q => q.sql)).toEqual(['SELECT 2 AS b', 'SELECT 3 AS c'])
    })

    it('supports .unless(condition, callback, defaultCallback?) on db query chains', async () => {
      const onlyAdmins = await db
        .selectFrom('pretend_users')
        .unless(false, q => q.where('role', '=', 'admin'))
        .get() as Array<Record<string, unknown>>
      expect(onlyAdmins.map(r => r.name)).toEqual(['Ada'])

      const fallbackMembers = await db
        .selectFrom('pretend_users')
        .unless(
          true,
          q => q.where('role', '=', 'admin'),
          q => q.where('role', '=', 'member'),
        )
        .get() as Array<Record<string, unknown>>
      expect(fallbackMembers.map(r => r.name)).toEqual(['Bob'])
    })
  })

  describe('DB.whenQueryingForLongerThan() and Pulse query bridge', () => {
    it('fires per-query callbacks and cumulative-per-request budget callbacks', async () => {
      const perQueryEvents: Array<{ sql: string, durationMs: number, scope: string }> = []
      const cumulativeEvents: Array<{ cumulativeDurationMs: number, scope: string }> = []

      const unsub1 = DB.whenQueryingForLongerThan(50, (ev) => {
        perQueryEvents.push({ sql: ev.sql, durationMs: ev.durationMs, scope: ev.scope })
      }, { mode: 'query' })

      const unsub2 = Database.whenQueryingForLongerThan(100, (ev) => {
        cumulativeEvents.push({ cumulativeDurationMs: ev.cumulativeDurationMs, scope: ev.scope })
      }, { mode: 'cumulative' })

      await runWithQueryDurationBudget(async () => {
        recordQueryExecution({ sql: 'SELECT 1', durationMs: 40 })
        expect(perQueryEvents.length).toBe(0)
        expect(cumulativeEvents.length).toBe(0)

        recordQueryExecution({ sql: 'SELECT 2', durationMs: 40 })
        expect(cumulativeEvents.length).toBe(0)

        // Cumulative now 140ms (> 100) AND single query 60ms (> 50)
        recordQueryExecution({ sql: 'SELECT 3', durationMs: 60 })
        expect(perQueryEvents.length).toBe(1)
        expect(perQueryEvents[0]!.sql).toBe('SELECT 3')
        expect(cumulativeEvents.length).toBe(1)
        expect(cumulativeEvents[0]!.cumulativeDurationMs).toBe(140)

        // Cumulative fires once per request scope
        recordQueryExecution({ sql: 'SELECT 4', durationMs: 20 })
        expect(cumulativeEvents.length).toBe(1)
      })

      unsub1()
      unsub2()
    })

    it('wires a non-blocking Pulse query bridge and isolates callback errors', () => {
      const recorded: Array<{ sql: string, durationMs: number, slow: boolean }> = []
      DB.whenQueryingForLongerThan(10, () => {
        throw new Error('listener exploded')
      })
      const unreg = registerPulseQueryBridge((entry) => {
        recorded.push({ sql: entry.sql, durationMs: entry.durationMs, slow: entry.slow })
      })

      expect(() => {
        recordQueryExecution({ sql: 'SELECT * FROM orders', durationMs: 25, connection: 'sqlite' })
      }).not.toThrow()

      expect(recorded.length).toBe(1)
      expect(recorded[0]).toEqual({ sql: 'SELECT * FROM orders', durationMs: 25, slow: true })
      unreg()
    })
  })

  describe('Transactional Outbox Pattern', () => {
    beforeEach(async () => {
      await db.unsafe('DROP TABLE IF EXISTS outbox_messages').execute()
      await db.unsafe('DROP TABLE IF EXISTS outbox_orders').execute()
      await db.unsafe('CREATE TABLE outbox_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, total INTEGER)').execute()
      await ensureOutboxTable()
    })

    it('rolls back outbox messages atomically when the surrounding DB transaction rolls back', async () => {
      let failed = false
      try {
        await db.transaction(async (tx) => {
          await tx.unsafe('INSERT INTO outbox_orders (total) VALUES (?)', [500]).execute()
          await Outbox.record({ topic: 'order.created', payload: { total: 500 } }, tx)
          throw new Error('payment declined')
        })
      }
      catch {
        failed = true
      }

      expect(failed).toBe(true)
      expect(await Outbox.pendingCount()).toBe(0)
      const orders = await db.unsafe('SELECT * FROM outbox_orders').execute() as unknown[]
      expect(orders.length).toBe(0)

      // Now commit cleanly
      await db.transaction(async (tx) => {
        await tx.unsafe('INSERT INTO outbox_orders (total) VALUES (?)', [750]).execute()
        await Outbox.record({ topic: 'order.created', payload: { total: 750 }, idempotencyKey: 'ord-750' }, tx)
      })
      expect(await Outbox.pendingCount('order.created')).toBe(1)

      // Idempotency key prevents duplicates
      const dup = await Outbox.record({ topic: 'order.created', payload: { total: 750 }, idempotencyKey: 'ord-750' })
      expect(dup.idempotencyKey).toBe('ord-750')
      expect(await Outbox.pendingCount('order.created')).toBe(1)
    })

    it('relays pending messages, retries with exponential backoff, marks dead-letters, and prunes', async () => {
      const baseTime = new Date('2026-06-01T12:00:00.000Z')
      const delivered: Array<{ id: string, payload: unknown }> = []

      const okMsg = await Outbox.record({
        topic: 'email.send',
        payload: { to: 'ada@example.com' },
        availableAt: baseTime,
      })
      const flakyMsg = await Outbox.record({
        topic: 'webhook.deliver',
        payload: { url: 'https://example.test/hook' },
        maxAttempts: 2,
        availableAt: baseTime,
      })

      // First relay: okMsg succeeds, flakyMsg fails attempt 1 -> retried with backoff
      const r1 = await Outbox.relay({
        now: baseTime,
        baseBackoffMs: 1000,
        handler: async (msg) => {
          if (msg.id === flakyMsg.id) throw new Error('503 Service Unavailable')
          delivered.push({ id: msg.id, payload: msg.payload })
        },
      })

      expect(r1.claimed).toBe(2)
      expect(r1.published).toBe(1)
      expect(r1.retried).toBe(1)
      expect(r1.failed).toBe(0)
      expect(delivered).toEqual([{ id: okMsg.id, payload: { to: 'ada@example.com' } }])

      // Before backoff expires (+500ms), flakyMsg is not due yet
      const rEarly = await Outbox.relay({
        now: new Date(baseTime.getTime() + 500),
        handler: async () => {},
      })
      expect(rEarly.claimed).toBe(0)

      // After backoff expires (+1500ms), flakyMsg fails attempt 2 -> dead-letter 'failed'
      const r2 = await Outbox.relay({
        now: new Date(baseTime.getTime() + 1500),
        handler: async () => {
          throw new Error('502 Bad Gateway')
        },
      })
      expect(r2.claimed).toBe(1)
      expect(r2.failed).toBe(1)
      expect(await Outbox.pendingCount()).toBe(0)

      const failedRow = (await db.unsafe('SELECT status, attempts, last_error FROM outbox_messages WHERE id = ?', [flakyMsg.id]).execute() as Array<Record<string, unknown>>)[0]!
      expect(failedRow.status).toBe('failed')
      expect(failedRow.attempts).toBe(2)
      expect(failedRow.last_error).toBe('502 Bad Gateway')

      // Prune published messages older than 24h (using now = baseTime + 48h)
      const pruned = await Outbox.prune(24, { now: new Date(baseTime.getTime() + 48 * 3_600_000) })
      expect(pruned).toBe(1)
    })
  })

  describe('Migration rollback, refresh, wipe, and schema dump', () => {
    let migrationsDir: string

    beforeEach(async () => {
      await wipeDatabase()
      migrationsDir = join(tempDir, `migs-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      mkdirSync(migrationsDir, { recursive: true })

      writeFileSync(
        join(migrationsDir, '001_create_widgets.sql'),
        `CREATE TABLE widgets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);`,
      )
      writeFileSync(
        join(migrationsDir, '002_create_gadgets.sql'),
        `CREATE TABLE gadgets (id INTEGER PRIMARY KEY AUTOINCREMENT, widget_id INTEGER, title TEXT);
-- down
DROP TABLE IF EXISTS gadgets;`,
      )
      writeFileSync(
        join(migrationsDir, '003_add_gadget_index.sql'),
        `CREATE INDEX idx_gadgets_title ON gadgets (title);
-- down
DROP INDEX IF EXISTS idx_gadgets_title;`,
      )

      await ensureMigrationBatchColumn()
      await db.unsafe('CREATE TABLE widgets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)').execute()
      await recordMigrationBatch(['001_create_widgets.sql'], 1)
      await db.unsafe('CREATE TABLE gadgets (id INTEGER PRIMARY KEY AUTOINCREMENT, widget_id INTEGER, title TEXT)').execute()
      await db.unsafe('CREATE INDEX idx_gadgets_title ON gadgets (title)').execute()
      await recordMigrationBatch(['002_create_gadgets.sql', '003_add_gadget_index.sql'], 2)
    })

    it('blocks rollbackMigrations, refreshMigrations, and wipeDatabase when destructive commands are prohibited', async () => {
      DB.prohibitDestructiveCommands(true)
      await expect(rollbackMigrations({ migrationsDir })).rejects.toBeInstanceOf(DestructiveCommandProhibitedError)
      await expect(refreshMigrations({ migrationsDir })).rejects.toBeInstanceOf(DestructiveCommandProhibitedError)
      await expect(wipeDatabase()).rejects.toBeInstanceOf(DestructiveCommandProhibitedError)
    })

    it('supports pretend rollback without mutating tables or migration records', async () => {
      const res = await rollbackMigrations({ migrationsDir, pretend: true })
      expect(res.pretended).toBe(true)
      expect(res.rolledBack).toEqual(['003_add_gadget_index.sql', '002_create_gadgets.sql'])
      expect(res.statements.map(s => s.sql)).toEqual([
        'DROP INDEX IF EXISTS idx_gadgets_title',
        'DROP TABLE IF EXISTS gadgets',
      ])
      expect((await getAppliedMigrations()).length).toBe(3)
    })

    it('rolls back latest batch, then rolls back batch 1 via CREATE TABLE reversal', async () => {
      // Roll back latest batch (batch 2: 003 and 002)
      const r1 = await rollbackMigrations({ migrationsDir })
      expect(r1.batch).toBe(2)
      expect(r1.rolledBack).toEqual(['003_add_gadget_index.sql', '002_create_gadgets.sql'])
      expect((await getAppliedMigrations()).map(m => m.migration)).toEqual(['001_create_widgets.sql'])

      const tablesAfterB2 = (await db.unsafe(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).execute() as Array<{ name: string }>).map(t => t.name)
      expect(tablesAfterB2).toContain('widgets')
      expect(tablesAfterB2).not.toContain('gadgets')

      // Roll back remaining migration (001 has no -- down section -> auto-drops widgets)
      const r2 = await rollbackMigrations({ migrationsDir, step: 1 })
      expect(r2.rolledBack).toEqual(['001_create_widgets.sql'])
      expect((await getAppliedMigrations()).length).toBe(0)

      const tablesAfterB1 = (await db.unsafe(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).execute() as Array<{ name: string }>).map(t => t.name)
      expect(tablesAfterB1).not.toContain('widgets')
    })

    it('refreshes migrations cleanly and runs optional seeder', async () => {
      let seededCount = 0
      const res = await refreshMigrations({
        migrationsDir,
        seed: true,
        seeder: async () => {
          await db.unsafe(`INSERT INTO widgets (name) VALUES ('Sprocket')`).execute()
          seededCount++
        },
      })

      expect(res.rolledBack.length).toBe(3)
      expect(res.migrated).toEqual(['001_create_widgets.sql', '002_create_gadgets.sql', '003_add_gadget_index.sql'])
      expect(res.seeded).toBe(true)
      expect(seededCount).toBe(1)

      const widgets = await db.selectFrom('widgets').get() as Array<Record<string, unknown>>
      expect(widgets.length).toBe(1)
      expect(widgets[0]!.name).toBe('Sprocket')
    })

    it('wipes all user tables and views cleanly', async () => {
      await db.unsafe('CREATE VIEW v_widgets AS SELECT id, name FROM widgets').execute()
      const res = await wipeDatabase({ dropViews: true })
      expect(res.droppedViews).toContain('v_widgets')
      expect(res.droppedTables).toContain('widgets')
      expect(res.droppedTables).toContain('gadgets')

      const remaining = await db.unsafe(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'`).execute() as unknown[]
      expect(remaining.length).toBe(0)
    })

    it('dumps deterministic SQLite schema + migrations, refuses to prune into a path buddy migrate never loads, and loads into a fresh DB', async () => {
      const dumpPath = join(tempDir, 'schema', 'sqlite-schema.sql')
      const dump1 = await dumpDatabaseSchema({
        dialect: 'sqlite',
        outputPath: dumpPath,
        migrationsDir,
        prune: false,
      })
      const dump2 = await dumpDatabaseSchema({
        dialect: 'sqlite',
        outputPath: dumpPath,
        migrationsDir,
        prune: false,
      })

      expect(dump1.sql).toBe(dump2.sql) // deterministic!
      expect(existsSync(dumpPath)).toBe(true)
      expect(dump1.tableCount).toBeGreaterThanOrEqual(3)
      expect(dump1.migrationCount).toBe(3)
      await expect(dumpDatabaseSchema({ dialect: 'sqlite', outputPath: dumpPath, migrationsDir, prune: true })).rejects.toThrow('never loads')
      expect(readdirSync(migrationsDir).sort()).toEqual(['001_create_widgets.sql', '002_create_gadgets.sql', '003_add_gadget_index.sql'])

      const sqlText = readFileSync(dumpPath, 'utf8')
      expect(sqlText).toContain('CREATE TABLE IF NOT EXISTS widgets')
      expect(sqlText).toContain('CREATE TABLE IF NOT EXISTS gadgets')
      expect(sqlText).toContain('CREATE INDEX IF NOT EXISTS idx_gadgets_title')
      expect(sqlText).toContain('001_create_widgets.sql')

      // Bootstrap a brand-new SQLite database from the dump
      const freshDbPath = join(tempDir, 'bootstrapped.sqlite')
      const loaded = await loadSchemaDump(dumpPath, { databasePath: freshDbPath, dialect: 'sqlite' })
      expect(loaded.statementsExecuted).toBeGreaterThanOrEqual(6)

      const verifyDb = new BunSqlite(freshDbPath, { readonly: true })
      try {
        const tables = (verifyDb.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map(r => r.name)
        expect(tables).toEqual(['gadgets', 'migrations', 'widgets'])
        const migs = (verifyDb.query('SELECT migration FROM migrations ORDER BY id ASC').all() as Array<{ migration: string }>).map(r => r.migration)
        expect(migs).toEqual(['001_create_widgets.sql', '002_create_gadgets.sql', '003_add_gadget_index.sql'])
      }
      finally {
        verifyDb.close()
      }
    })
  })
})
