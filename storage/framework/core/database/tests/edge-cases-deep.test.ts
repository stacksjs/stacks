import { Database as BunSqlite } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireDbConfigLock,
  appendToAuditChain,
  assertDestructiveCommandAllowed,
  assertSafeMigrationSql,
  AUDIT_CHAINS_TABLE,
  auditChainGenesis,
  auditChainHash,
  auditChainSpec,
  AuditChainWalker,
  canonicalAuditRow,
  claimRowLease,
  db,
  DB,
  DestructiveCommandProhibitedError,
  ensureOutboxTable,
  exportAuditChain,
  extractBuilderSql,
  extractCreatedTables,
  extractDownStatements,
  extractUpSql,
  getAppliedMigrations,
  initializeDbConfig,
  isDestructiveCommandsProhibited,
  isDestructiveSql,
  isPretending,
  migrateAuditChains,
  Outbox,
  pretend,
  prohibitDestructiveCommands,
  pruneAuditChain,
  pruneAuditChains,
  recordMigrationBatch,
  recordPretendedQuery,
  resetDatabaseConnection,
  rollbackMigrations,
  splitSqlStatements,
  verifyAuditChain,
  verifyAuditChainExport,
  wipeDatabase,
} from '../src'

describe('@stacksjs/database deep edge cases', () => {
  describe('destructive-commands SQL comment/string scanner & state guard', () => {
    afterEach(() => {
      prohibitDestructiveCommands(false)
    })

    test('defeats comment-in-string bypasses while ignoring destructive keywords inside string literals and comments', () => {
      // Bypass attempts where comment delimiters appear inside single-quoted string literals
      expect(isDestructiveSql(`INSERT INTO t VALUES ('--'); DROP TABLE users;`)).toBe(true)
      expect(isDestructiveSql(`INSERT INTO t VALUES ('/*'); DROP TABLE users; SELECT '*/'`)).toBe(true)
      expect(isDestructiveSql(`INSERT INTO t VALUES ('it''s -- ok'); TRUNCATE TABLE logs;`)).toBe(true)
      expect(isDestructiveSql(`DROP /* inline comment */ TABLE users;`)).toBe(true)
      expect(isDestructiveSql(`DROP -- comment\nCOLUMN bio;`)).toBe(true)
      expect(isDestructiveSql(`DROP SCHEMA public;`)).toBe(true)
      expect(isDestructiveSql(`TRUNCATE "sessions";`)).toBe(true)
      expect(isDestructiveSql('TRUNCATE `sessions`;')).toBe(true)

      // Non-destructive: keywords solely inside string literals or comments must NOT false-positive
      expect(isDestructiveSql(`INSERT INTO notes (body) VALUES ('never run DROP TABLE users or TRUNCATE logs')`)).toBe(false)
      expect(isDestructiveSql(`-- DROP TABLE users\n/* TRUNCATE TABLE sessions */\nSELECT 'DROP DATABASE prod';`)).toBe(false)
      expect(isDestructiveSql('')).toBe(false)
      expect(isDestructiveSql(null as any)).toBe(false)
      expect(isDestructiveSql(undefined as any)).toBe(false)
    })

    test('assertDestructiveCommandAllowed & assertSafeMigrationSql enforce prohibition with structured error metadata', () => {
      expect(isDestructiveCommandsProhibited()).toBe(false)
      expect(() => assertSafeMigrationSql('DROP TABLE users;')).not.toThrow()

      prohibitDestructiveCommands(true)
      try {
        assertDestructiveCommandAllowed('migrate:rollback')
        throw new Error('Expected DestructiveCommandProhibitedError')
      }
      catch (err) {
        expect(err).toBeInstanceOf(DestructiveCommandProhibitedError)
        expect((err as DestructiveCommandProhibitedError).name).toBe('DestructiveCommandProhibitedError')
        expect((err as DestructiveCommandProhibitedError).command).toBe('migrate:rollback')
      }

      expect(() => assertSafeMigrationSql(`INSERT INTO x VALUES ('--'); DROP TABLE y;`, 'custom-mig')).toThrow(DestructiveCommandProhibitedError)
      expect(() => assertSafeMigrationSql(`INSERT INTO x VALUES ('DROP TABLE y');`)).not.toThrow()
    })
  })

  describe('rollback SQL statement splitter & UP/DOWN extractors', () => {
    test('splitSqlStatements respects quotes, escaped quotes/backticks, comments, and CASE...END inside triggers', () => {
      const sql = [
        `-- leading comment; not a split`,
        `INSERT INTO items VALUES ('a;b', 'it''s;here');`,
        `CREATE TABLE "weird;""name" (\`col\`\`a;b\` TEXT);`,
        `/* block; comment */`,
        `CREATE TRIGGER trg_items AFTER INSERT ON items BEGIN`,
        `  UPDATE stats SET flag = CASE WHEN NEW.id > 0 THEN 1 ELSE 0 END;`,
        `  INSERT INTO logs VALUES ('done;ok');`,
        `END;`,
        `SELECT 1`,
      ].join('\n')

      const stmts = splitSqlStatements(sql)
      expect(stmts).toHaveLength(4)
      expect(stmts[0]).toBe(`INSERT INTO items VALUES ('a;b', 'it''s;here')`)
      expect(stmts[1]).toBe('CREATE TABLE "weird;""name" (`col``a;b` TEXT)')
      expect(stmts[2]).toContain('CREATE TRIGGER trg_items')
      expect(stmts[2]).toContain('CASE WHEN NEW.id > 0 THEN 1 ELSE 0 END;')
      expect(stmts[2]).toContain(`INSERT INTO logs VALUES ('done;ok');`)
      expect(stmts[2]).toEndWith('END')
      expect(stmts[3]).toBe('SELECT 1')

      expect(splitSqlStatements('   -- just comment\n/* and block */  ')).toEqual([])
      expect(splitSqlStatements('')).toEqual([])
    })

    test('extractUpSql, extractCreatedTables, and extractDownStatements handle markers, schema prefixes, comments, and reverse order', () => {
      const withDown = `
        CREATE TABLE parent_tbl (id INT);
        CREATE TABLE child_tbl (id INT);
        -- @down
        DROP TABLE child_tbl;
        DROP TABLE parent_tbl;
      `
      expect(extractUpSql(withDown)).toContain('CREATE TABLE parent_tbl')
      expect(extractUpSql(withDown)).not.toContain('DROP TABLE')
      expect(extractDownStatements(withDown)).toEqual(['DROP TABLE child_tbl', 'DROP TABLE parent_tbl'])

      // Implicit down reverses creation order, deduplicates, ignores commented CREATE TABLE, strips schema prefix
      const implicit = `
        -- CREATE TABLE commented_out (id INT);
        /* CREATE TABLE also_commented (id INT); */
        CREATE TABLE IF NOT EXISTS "public"."first_tbl" (id INT);
        CREATE TEMPORARY TABLE second_tbl (id INT);
        CREATE TABLE IF NOT EXISTS first_tbl (id INT);
      `
      expect(extractCreatedTables(implicit)).toEqual(['first_tbl', 'second_tbl'])
      expect(extractDownStatements(implicit, 'sqlite')).toEqual([
        'DROP TABLE IF EXISTS "second_tbl"',
        'DROP TABLE IF EXISTS "first_tbl"',
      ])
      expect(extractDownStatements(implicit, 'mysql')).toEqual([
        'DROP TABLE IF EXISTS `second_tbl`',
        'DROP TABLE IF EXISTS `first_tbl`',
      ])

      // ALTER-only migration with no -- down produces empty down list
      expect(extractDownStatements('ALTER TABLE users ADD COLUMN bio TEXT;')).toEqual([])
    })
  })

  describe('pretend dry-run scope isolation & extractBuilderSql', () => {
    test('isolates nested pretend scopes, restores state on throw, and defensively clones bindings', async () => {
      expect(isPretending()).toBe(false)
      // Recording outside pretend is a safe no-op
      recordPretendedQuery('SELECT 0', [1])

      const bindings = [1, 2]
      const outer = await pretend(async () => {
        expect(isPretending()).toBe(true)
        recordPretendedQuery('SELECT outer_1', bindings)
        bindings.push(999) // mutating caller array must not affect recorded bindings

        const inner = await pretend(async () => {
          recordPretendedQuery('SELECT inner_1', ['x'])
        })
        expect(inner).toEqual([{ sql: 'SELECT inner_1', bindings: ['x'], time: 0 }])

        recordPretendedQuery('SELECT outer_2', [])
      })

      expect(isPretending()).toBe(false)
      expect(outer).toEqual([
        { sql: 'SELECT outer_1', bindings: [1, 2], time: 0 },
        { sql: 'SELECT outer_2', bindings: [], time: 0 },
      ])

      // Throwing inside pretend restores isPretending() to false
      await expect(pretend(async () => {
        expect(isPretending()).toBe(true)
        throw new Error('boom inside pretend')
      })).rejects.toThrow('boom inside pretend')
      expect(isPretending()).toBe(false)
    })

    test('extractBuilderSql handles all builder shapes and invalid inputs safely', () => {
      expect(extractBuilderSql(null, [1])).toEqual({ sql: '', bindings: [1] })
      expect(extractBuilderSql('not-obj', [2])).toEqual({ sql: '', bindings: [2] })
      expect(extractBuilderSql({ toSQL: () => 'SELECT 1', toParams: () => ['p'] })).toEqual({ sql: 'SELECT 1', bindings: ['p'] })
      expect(extractBuilderSql({ toSQL: () => ({ sql: 'SELECT ?', bindings: [42] }) })).toEqual({ sql: 'SELECT ?', bindings: [42] })
      expect(extractBuilderSql({ toSQL: () => ({ sql: 'SELECT ?', params: [7] }) })).toEqual({ sql: 'SELECT ?', bindings: [7] })
      expect(extractBuilderSql({ toSql: () => ({ sql: 'SELECT ?', params: ['a'] }) })).toEqual({ sql: 'SELECT ?', bindings: ['a'] })
      expect(extractBuilderSql({ toText: () => 'SELECT raw' }, ['r'])).toEqual({ sql: 'SELECT raw', bindings: ['r'] })
      expect(extractBuilderSql({})).toEqual({ sql: '', bindings: [] })
    })
  })

  describe('audit-chain pure verification & offline export verification', () => {
    test('rejects unknown chains (including prototype keys) and canonicalizes dates, nulls, and unreadable timestamps', () => {
      for (const bad of ['unknown_table', 'toString', '__proto__', 'constructor', '']) {
        expect(() => auditChainSpec(bad)).toThrow(/is not an audit chain/)
      }

      const spec = auditChainSpec('model_audits')
      const g1 = auditChainGenesis('model_audits')
      const g2 = auditChainGenesis('auth_privileged_audits')
      expect(g1).toMatch(/^[0-9a-f]{64}$/)
      expect(g1).not.toBe(g2)

      const row = canonicalAuditRow(spec, {
        id: 42n,
        auditable_type: 'User',
        auditable_id: 7,
        event: 'updated',
        old_values: null,
        new_values: undefined,
        user_id: 1,
        created_at: 'not-a-valid-date',
      })
      expect(row.id).toBe('42')
      expect(row.old_values).toBeNull()
      expect(row.new_values).toBeNull()
      expect(row.created_at).toBe('unreadable:not-a-valid-date')

      const isoRow = canonicalAuditRow(spec, {
        id: 1,
        auditable_type: 'User',
        auditable_id: 1,
        event: 'created',
        old_values: null,
        new_values: '{}',
        user_id: null,
        created_at: new Date('2026-03-04T05:06:07.000Z'),
      })
      expect(isoRow.created_at).toBe('2026-03-04T05:06:07.000Z')
    })

    test('AuditChainWalker detects gaps, out-of-order sequences, edited rows, trailing missing rows, head mismatch, and stays sticky once broken', () => {
      const chain = 'model_audits'
      const genesis = auditChainGenesis(chain)
      const r1 = { id: '1', event: 'created' }
      const h1 = auditChainHash(genesis, chain, 1, r1)
      const r2 = { id: '2', event: 'updated' }
      const h2 = auditChainHash(h1, chain, 2, r2)

      // Happy path
      const ok = new AuditChainWalker(chain, 0, genesis)
      expect(ok.push(1, '1', h1, r1)).toBeNull()
      expect(ok.push(2, '2', h2, r2)).toBeNull()
      expect(ok.end({ seq: 2, hash: h2 })).toBeNull()
      expect(ok.checked).toBe(2)
      expect(ok.last).toEqual({ seq: 2, hash: h2 })

      // Single gap vs multi-row gap + sticky break
      const gap1 = new AuditChainWalker(chain, 0, genesis)
      const b1 = gap1.push(2, '2', h2, r2)
      expect(b1?.reason).toBe('missing')
      expect(b1?.message).toContain('Row 1 is missing')
      // Subsequent push returns the original break without advancing
      expect(gap1.push(1, '1', h1, r1)).toBe(b1)
      expect(gap1.checked).toBe(0)

      const gapMulti = new AuditChainWalker(chain, 0, genesis)
      expect(gapMulti.push(4, '4', 'x', r1)?.message).toContain('Rows 1 to 3 are missing')

      // Out-of-order / duplicate sequence
      const dup = new AuditChainWalker(chain, 0, genesis)
      expect(dup.push(1, '1', h1, r1)).toBeNull()
      expect(dup.push(1, '1', h1, r1)?.message).toContain('out of order')

      // Edited row
      const edited = new AuditChainWalker(chain, 0, genesis)
      expect(edited.push(1, '1', h1, { id: '1', event: 'tampered' })?.reason).toBe('edited')

      // Missing tail rows in end()
      const short = new AuditChainWalker(chain, 0, genesis)
      short.push(1, '1', h1, r1)
      expect(short.end({ seq: 3, hash: 'any' })?.reason).toBe('missing')

      // Head hash mismatch
      const badHead = new AuditChainWalker(chain, 0, genesis)
      badHead.push(1, '1', h1, r1)
      expect(badHead.end({ seq: 1, hash: '0'.repeat(64) })?.reason).toBe('head')
    })

    test('verifyAuditChainExport handles blank lines, malformed lines, null prev anchor, and interleaved chains', () => {
      const gA = auditChainGenesis('model_audits')
      const rA1 = { id: '1', event: 'a' }
      const hA1 = auditChainHash(gA, 'model_audits', 1, rA1)
      const rA2 = { id: '2', event: 'b' }
      const hA2 = auditChainHash(hA1, 'model_audits', 2, rA2)

      const reports = verifyAuditChainExport([
        '',
        '   ',
        JSON.stringify({ chain: 'model_audits', seq: 1, prev: gA, hash: hA1, row: rA1 }),
        'not valid json',
        JSON.stringify({ chain: 'auth_privileged_audits', seq: 5, prev: null, hash: 'abc', row: { id: '5' } }),
        JSON.stringify({ chain: 'model_audits', seq: 2, prev: hA1, hash: hA2, row: rA2 }),
        JSON.stringify({ chain: 'bad', seq: 1.5, prev: 'x', hash: 'y', row: {} }),
      ])

      const modelReport = reports.find(r => r.chain === 'model_audits')!
      expect(modelReport.checked).toBe(2)
      expect(modelReport.first).toBe(1)
      expect(modelReport.last).toEqual({ seq: 2, hash: hA2 })
      expect(modelReport.break).toBeNull()

      const nullPrevReport = reports.find(r => r.chain === 'auth_privileged_audits')!
      expect(nullPrevReport.break?.reason).toBe('missing')
      expect(nullPrevReport.checked).toBe(0)

      const unreadable = reports.filter(r => r.break?.reason === 'unreadable')
      expect(unreadable).toHaveLength(2)
    })

    test('pruneAuditChain & pruneAuditChains validate date and retentionDays bounds', async () => {
      await expect(pruneAuditChain('model_audits', { before: new Date('invalid') })).rejects.toThrow(RangeError)
      await expect(pruneAuditChains({ retentionDays: -1 })).rejects.toThrow(RangeError)
      await expect(pruneAuditChains({ retentionDays: Number.NaN })).rejects.toThrow(RangeError)
      await expect(pruneAuditChains({ retentionDays: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError)
      expect(await pruneAuditChains({ retentionDays: 0 })).toEqual([])
    })
  })

  describe('Outbox isolated :memory: SQLite edge cases', () => {
    test('validates inputs, handles NaN limits/backoff safely, deduplicates idempotency keys, retries with backoff, dead-letters, and prunes', async () => {
      const mem = new BunSqlite(':memory:')
      try {
        await ensureOutboxTable(mem)

        await expect(Outbox.record({ topic: '', payload: {} }, mem)).rejects.toThrow(/non-empty topic/)
        await expect(Outbox.relay({ handler: null as any, db: mem })).rejects.toThrow(/handler function/)

        const baseNow = new Date('2026-06-01T00:00:00.000Z')

        // Idempotency deduplication returns existing row without creating duplicate
        const first = await Outbox.record({
          topic: 'orders.created',
          payload: { orderId: 101 },
          idempotencyKey: 'order-101',
          maxAttempts: Number.NaN, // safely defaults to 5
          availableAt: baseNow,
        }, mem)
        const dup = await Outbox.record({
          topic: 'orders.created',
          payload: { orderId: 999 },
          idempotencyKey: 'order-101',
          availableAt: baseNow,
        }, mem)
        expect(dup.id).toBe(first.id)
        expect(dup.payload).toEqual({ orderId: 101 })
        expect(dup.maxAttempts).toBe(5)

        // Future-scheduled message must NOT be claimed yet
        await Outbox.record({
          topic: 'orders.created',
          payload: { orderId: 202 },
          availableAt: new Date('2026-06-01T01:00:00.000Z'),
        }, mem)

        // Other topic message with maxAttempts=2 to test retry -> dead-letter
        const flaky = await Outbox.record({
          topic: 'emails.send',
          payload: { to: 'ada@example.com' },
          maxAttempts: 2,
          availableAt: baseNow,
        }, mem)

        expect(await Outbox.pendingCount(undefined, mem)).toBe(3)
        expect(await Outbox.pendingCount('orders.created', mem)).toBe(2)

        // Relay orders.created with NaN batchSize (defaults safely) -> claims only the due row
        const delivered: unknown[] = []
        const r1 = await Outbox.relay({
          topic: 'orders.created',
          now: baseNow,
          batchSize: Number.NaN,
          db: mem,
          handler: (msg) => { delivered.push(msg.payload) },
        })
        expect(r1).toEqual({ claimed: 1, published: 1, retried: 0, failed: 0, errors: [] })
        expect(delivered).toEqual([{ orderId: 101 }])

        // Relay emails.send attempt 1 fails with baseBackoffMs=0 -> stays pending with 0ms delay (no NaN RangeError)
        const r2 = await Outbox.relay({
          topic: 'emails.send',
          now: baseNow,
          baseBackoffMs: 0,
          db: mem,
          handler: () => { throw new Error('smtp down') },
        })
        expect(r2.claimed).toBe(1)
        expect(r2.retried).toBe(1)
        expect(r2.failed).toBe(0)
        expect(r2.errors).toEqual([{ id: flaky.id, error: 'smtp down' }])

        // Relay emails.send attempt 2 fails -> transitions to dead-letter 'failed'
        const r3 = await Outbox.relay({
          topic: 'emails.send',
          now: baseNow,
          db: mem,
          handler: () => { throw new Error('smtp permanently down') },
        })
        expect(r3.claimed).toBe(1)
        expect(r3.retried).toBe(0)
        expect(r3.failed).toBe(1)

        // Prune with NaN olderThanHours safely clamps to 0 without throwing RangeError
        const prunedPublished = await Outbox.prune(Number.NaN, { now: new Date('2026-06-02T00:00:00.000Z'), db: mem })
        expect(prunedPublished).toBe(1)

        // Failed row remains until includeFailed: true
        const failedRowsBefore = mem.query(`SELECT id FROM outbox_messages WHERE status = 'failed'`).all()
        expect(failedRowsBefore).toHaveLength(1)

        const prunedFailed = await Outbox.prune(0, { now: new Date('2027-01-01T00:00:00.000Z'), includeFailed: true, db: mem })
        expect(prunedFailed).toBe(1)
      }
      finally {
        mem.close()
      }
    })
  })

  describe('isolated SQLite integration: row-lease fencing, rollback pretend/wipe & audit-chain tamper-stop', () => {
    let releaseLock: () => void
    let tempDir: string

    beforeAll(async () => {
      releaseLock = await acquireDbConfigLock()
      tempDir = mkdtempSync(join(tmpdir(), 'stacks-db-deep-'))
      initializeDbConfig({
        app: { env: 'testing' },
        database: {
          default: 'sqlite',
          connections: { sqlite: { database: join(tempDir, 'deep.sqlite') } },
          queryLogging: { enabled: false },
        },
      })
    })

    afterEach(() => {
      DB.prohibitDestructiveCommands(false)
    })

    afterAll(() => {
      DB.prohibitDestructiveCommands(false)
      resetDatabaseConnection()
      rmSync(tempDir, { recursive: true, force: true })
      releaseLock()
    })

    test('claimRowLease validates inputs, enforces unique scope, fences stale workers, and releases cleanly', async () => {
      // Invalid scope / TTL / identifiers rejected before touching DB
      await expect(claimRowLease('leases', {}, { token: 't', heartbeat: 'h' }, 1000)).rejects.toThrow(RangeError)
      await expect(claimRowLease('leases', { id: 1 }, { token: 't', heartbeat: 'h' }, 0)).rejects.toThrow(RangeError)
      await expect(claimRowLease('leases', { id: 1 }, { token: 't', heartbeat: 'h' }, 1.5)).rejects.toThrow(RangeError)
      await expect(claimRowLease('leases; DROP TABLE x', { id: 1 }, { token: 't', heartbeat: 'h' }, 1000)).rejects.toThrow()
      await expect(claimRowLease('leases', { __proto__: 1 } as any, { token: 't', heartbeat: 'h' }, 1000)).rejects.toThrow()

      await db.unsafe('DROP TABLE IF EXISTS deep_jobs').execute()
      await db.unsafe('CREATE TABLE deep_jobs (id INTEGER PRIMARY KEY, group_id INTEGER, lease_token TEXT, heartbeat_at TEXT)').execute()
      await db.unsafe('INSERT INTO deep_jobs (id, group_id) VALUES (1, 10), (2, 20), (3, 20)').execute()

      // Non-unique scope (matches rows 2 and 3) throws and leaves rows unclaimed
      await expect(claimRowLease('deep_jobs', { group_id: 20 }, { token: 'lease_token', heartbeat: 'heartbeat_at' }, 60_000)).rejects.toThrow(/unique scope/)

      // Missing row returns null
      expect(await claimRowLease('deep_jobs', { id: 999 }, { token: 'lease_token', heartbeat: 'heartbeat_at' }, 60_000)).toBeNull()

      // Claim row 1
      const lease1 = await claimRowLease('deep_jobs', { id: 1 }, { token: 'lease_token', heartbeat: 'heartbeat_at' }, 60_000)
      expect(lease1).not.toBeNull()
      // Second claim while active returns null
      expect(await claimRowLease('deep_jobs', { id: 1 }, { token: 'lease_token', heartbeat: 'heartbeat_at' }, 60_000)).toBeNull()

      expect(await lease1!.renew()).toBe(true)
      const committed = await lease1!.commit(async () => 'committed-ok')
      expect(committed).toBe('committed-ok')

      // Release lease1 and let lease2 take ownership -> lease1 is now fenced!
      await lease1!.release()
      const lease2 = await claimRowLease('deep_jobs', { id: 1 }, { token: 'lease_token', heartbeat: 'heartbeat_at' }, 60_000)
      expect(lease2).not.toBeNull()
      expect(lease2!.token).not.toBe(lease1!.token)

      await expect(lease1!.assertOwned()).rejects.toThrow(/ownership was lost/)
      expect(await lease1!.renew()).toBe(false)
      await expect(lease1!.commit(async () => 'should-not-run')).rejects.toThrow(/ownership was lost/)
      // Releasing stale lease1 must NOT clear lease2's token!
      await lease1!.release()
      await expect(lease2!.assertOwned()).resolves.toBeUndefined()
      await lease2!.release()
    })

    test('rollbackMigrations pretend mode leaves DB untouched, step: 0 is no-op, and wipeDatabase respects dropViews: false', async () => {
      const migDir = join(tempDir, 'migs')
      rmSync(migDir, { recursive: true, force: true })
      const { mkdirSync } = await import('node:fs')
      mkdirSync(migDir, { recursive: true })

      writeFileSync(join(migDir, '001_init.sql'), `CREATE TABLE rb_alpha (id INTEGER PRIMARY KEY);\n-- down\nDROP TABLE IF EXISTS rb_alpha;`)
      await db.unsafe('CREATE TABLE IF NOT EXISTS rb_alpha (id INTEGER PRIMARY KEY)').execute()
      await db.unsafe('CREATE VIEW IF NOT EXISTS rb_view AS SELECT id FROM rb_alpha').execute()
      await recordMigrationBatch(['001_init.sql'], 1)

      // step: 0 rolls back nothing
      const zero = await rollbackMigrations({ step: 0, migrationsDir: migDir })
      expect(zero.rolledBack).toEqual([])

      // pretend: true records SQL without executing DROP TABLE or deleting ledger row
      const pretended = await rollbackMigrations({ batch: 1, pretend: true, migrationsDir: migDir })
      expect(pretended.pretended).toBe(true)
      expect(pretended.rolledBack).toEqual(['001_init.sql'])
      expect(pretended.statements).toEqual([{ migration: '001_init.sql', sql: 'DROP TABLE IF EXISTS rb_alpha' }])
      expect((await getAppliedMigrations()).some(m => m.migration === '001_init.sql')).toBe(true)

      // Destructive prohibition blocks rollback and wipe
      DB.prohibitDestructiveCommands(true)
      await expect(rollbackMigrations({ migrationsDir: migDir })).rejects.toThrow(DestructiveCommandProhibitedError)
      await expect(wipeDatabase()).rejects.toThrow(DestructiveCommandProhibitedError)
      DB.prohibitDestructiveCommands(false)

      // wipeDatabase with dropViews: false drops tables but leaves views untouched
      const wiped = await wipeDatabase({ dropViews: false })
      expect(wiped.droppedTables).toContain('rb_alpha')
      expect(wiped.droppedViews).toEqual([])
      const remainingViews = await db.unsafe(`SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'rb_view'`).execute() as Array<{ name: string }>
      expect(remainingViews).toHaveLength(1)

      // Full wipe cleans up view too
      const wipedAll = await wipeDatabase({ dropViews: true })
      expect(wipedAll.droppedViews).toContain('rb_view')
    })

    test('audit-chain end-to-end: append, export, verify, tamper detection, and prune stopping before tampered row', async () => {
      await db.unsafe(`DROP TABLE IF EXISTS ${AUDIT_CHAINS_TABLE}`).execute()
      await db.unsafe('DROP TABLE IF EXISTS model_audits').execute()
      await db.unsafe(`CREATE TABLE model_audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        auditable_type TEXT NOT NULL,
        auditable_id TEXT NOT NULL,
        event TEXT NOT NULL,
        old_values TEXT,
        new_values TEXT,
        user_id TEXT,
        created_at TEXT NOT NULL
      )`).execute()

      // Before migration, verify reports 'unchained'
      expect((await verifyAuditChain('model_audits')).status).toBe('unchained')

      const mig = await migrateAuditChains()
      expect(mig.success).toBe(true)

      await appendToAuditChain('model_audits', {
        auditable_type: 'User',
        auditable_id: '1',
        event: 'created',
        old_values: null,
        new_values: '{"name":"Ada"}',
        user_id: '1',
        created_at: '2025-01-01 00:00:00',
      })
      await appendToAuditChain('model_audits', {
        auditable_type: 'User',
        auditable_id: '1',
        event: 'updated',
        old_values: '{"name":"Ada"}',
        new_values: '{"name":"Grace"}',
        user_id: '1',
        created_at: '2025-01-02 00:00:00',
      })

      const verified = await verifyAuditChain('model_audits')
      expect(verified.status).toBe('ok')
      expect(verified.checked).toBe(2)

      // Export & verify offline
      const exportedLines: string[] = []
      for await (const line of exportAuditChain('model_audits')) {
        exportedLines.push(JSON.stringify(line))
      }
      expect(exportedLines).toHaveLength(2)
      const offline = verifyAuditChainExport(exportedLines)
      expect(offline[0]!.checked).toBe(2)
      expect(offline[0]!.break).toBeNull()

      // Tamper row 2 in-place
      await db.unsafe(`UPDATE model_audits SET new_values = '{"name":"Evil"}' WHERE chain_seq = 2`).execute()
      const broken = await verifyAuditChain('model_audits')
      expect(broken.status).toBe('broken')
      expect(broken.break?.reason).toBe('edited')
      expect(broken.break?.seq).toBe(2)

      // Pruning with future cutoff prunes valid row 1 and STOPS before tampered row 2 so evidence is preserved!
      const pruned = await pruneAuditChain('model_audits', { before: new Date('2026-01-01T00:00:00Z') })
      expect(pruned.pruned).toBe(1)
      expect(pruned.anchor?.seq).toBe(1)
      expect(pruned.stopped?.reason).toBe('edited')
      expect(pruned.stopped?.seq).toBe(2)
    })
  })
})
