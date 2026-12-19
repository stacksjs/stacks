import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditMigrationLedger, historyRows, planLedgerRemap } from '../src/migration-ledger'

/**
 * Whether a database can ever pass `migrate:status`, and whether a deploy can
 * ask it "did every migration run" (stacksjs/stacks#3594).
 *
 * Ledger rows for migrations renamed or regenerated long ago counted as drift
 * forever, because no reconcile removes them, so five long-lived production
 * databases with fully current schemas all exited 1. And a pending migration
 * was not drift at all, so the exit code could not catch a release whose
 * migrations never ran.
 */
describe('ledger rows that are history', () => {
  let dir: string
  let db: Database
  const run = async (sql: string): Promise<any[]> => db.query(sql).all() as any[]
  const file = (name: string, sql: string): void => writeFileSync(join(dir, name), sql)
  const record = (...names: string[]): void => {
    for (const name of names)
      db.run(`INSERT INTO migrations (migration) VALUES ('${name}')`)
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ledger-history-'))
    db = new Database(':memory:')
    db.run('CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration VARCHAR(255) NOT NULL UNIQUE, executed_at DATETIME DEFAULT CURRENT_TIMESTAMP)')
    db.run('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT)')
    db.run('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)')
    file('0000000001-create-teams-table.sql', 'CREATE TABLE IF NOT EXISTS "teams" ("id" INTEGER PRIMARY KEY, "name" TEXT);')
    file('0000000002-auto-misc.sql', 'CREATE TABLE IF NOT EXISTS "posts" ("id" INTEGER PRIMARY KEY, "title" TEXT);')
    file('0000000003-auto-misc.sql', 'CREATE INDEX IF NOT EXISTS "posts_title_index" ON "posts" ("title");')
    db.run('CREATE INDEX posts_title_index ON posts (title)')
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('a row for a migration that is gone, with no file of its name, is history and not drift', async () => {
    record('0000000001-create-teams-table.sql', '0000000002-auto-misc.sql', '0000000003-auto-misc.sql', '0000000040-create-widgets-table.sql')

    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run })

    expect(audit.history).toEqual(['0000000040-create-widgets-table.sql'])
    expect(audit.orphans).toEqual([])
    expect(audit.drift).toBe(false)
    expect(audit.behind).toBe(false)
  })

  it('an ambiguous row is history when every file of its name is recorded under its own', async () => {
    // `auto-misc` is the generator's catch-all: two files share the name and
    // both are recorded, so the old row can be the record of neither.
    record('0000000001-create-teams-table.sql', '0000000002-auto-misc.sql', '0000000003-auto-misc.sql', '0000000009-auto-misc.sql')

    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run })

    expect(audit.remapPlan.ambiguous).toEqual(['0000000009-auto-misc.sql'])
    expect(audit.history).toEqual(['0000000009-auto-misc.sql'])
    expect(audit.drift).toBe(false)
  })

  it('an ambiguous row stays drift while a file it may be the record of is unrecorded', async () => {
    // 0003 is not recorded. The old row may be its record under an older
    // number, and the next migrate would run it again: that has to show.
    record('0000000001-create-teams-table.sql', '0000000002-auto-misc.sql', '0000000009-auto-misc.sql')

    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run })

    expect(audit.history).toEqual([])
    expect(audit.orphans.map(orphan => orphan.migration)).toEqual(['0000000009-auto-misc.sql'])
    expect(audit.drift).toBe(true)
  })

  it('a duplicate row reconcile can prune is still drift, so reconcile is still offered', async () => {
    record('0000000001-create-teams-table.sql', '0000000002-auto-misc.sql', '0000000003-auto-misc.sql', '0000000007-create-teams-table.sql')

    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run })

    expect(audit.remapPlan.superseded).toEqual(['0000000007-create-teams-table.sql'])
    expect(audit.history).toEqual([])
    expect(audit.drift).toBe(true)
  })
})

describe('whether the next migrate would run anything', () => {
  let dir: string
  let db: Database
  const run = async (sql: string): Promise<any[]> => db.query(sql).all() as any[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ledger-behind-'))
    db = new Database(':memory:')
    db.run('CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration VARCHAR(255) NOT NULL UNIQUE, executed_at DATETIME DEFAULT CURRENT_TIMESTAMP)')
    writeFileSync(join(dir, '0000000001-create-teams-table.sql'), 'CREATE TABLE IF NOT EXISTS "teams" ("id" INTEGER PRIMARY KEY, "name" TEXT);')
    db.run('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT)')
    db.run(`INSERT INTO migrations (migration) VALUES ('0000000001-create-teams-table.sql')`)
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('every file recorded: not behind', async () => {
    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run })
    expect(audit.behind).toBe(false)
    expect(audit.drift).toBe(false)
  })

  it('a pending migration is behind, and still not drift', async () => {
    writeFileSync(join(dir, '0000000002-create-posts-table.sql'), 'CREATE TABLE IF NOT EXISTS "posts" ("id" INTEGER PRIMARY KEY);')
    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run })
    expect(audit.counts.pending).toBe(1)
    expect(audit.behind).toBe(true)
    expect(audit.drift).toBe(false)
  })

  it('keeps failed TypeScript captures visible to --require-applied until recorded', async () => {
    const file = '0000000002-alter-teams.ts'
    writeFileSync(join(dir, file), "export default () => { throw new Error('capture failed') }")
    const before = await auditMigrationLedger({ dir, dialect: 'sqlite', run })
    expect(before.behind).toBe(true)
    expect(before.entries.find(entry => entry.file === file)).toMatchObject({ recorded: false, status: 'unverifiable' })

    db.run('INSERT INTO migrations (migration) VALUES (?)', [file])
    const after = await auditMigrationLedger({ dir, dialect: 'sqlite', run })
    expect(after.behind).toBe(false)
    expect(after.entries.find(entry => entry.file === file)).toMatchObject({ recorded: true, status: 'unverifiable' })
    expect(after.orphans).toEqual([])
  })

  it('a data migration that has not run is behind, though the schema cannot show it', async () => {
    writeFileSync(join(dir, '0000000002-seed-teams.sql'), `INSERT INTO "teams" ("name") VALUES ('first');`)
    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run })
    expect(audit.counts.unverifiable).toBe(1)
    expect(audit.counts.pending).toBe(0)
    expect(audit.behind).toBe(true)
  })

  it('a file of a disabled feature will not run, so it is not behind', async () => {
    writeFileSync(join(dir, '0000000002-create-boards-table.sql'), 'CREATE TABLE IF NOT EXISTS "boards" ("id" INTEGER PRIMARY KEY);')
    const gate = { exclude: new Set(['0000000002-create-boards-table.sql']), rewrite: (sql: string) => sql }
    const audit = await auditMigrationLedger({ dir, dialect: 'sqlite', run, gate })
    expect(audit.gated).toEqual(['0000000002-create-boards-table.sql'])
    expect(audit.behind).toBe(false)
  })
})

describe('historyRows', () => {
  it('takes dropped rows, and ambiguous rows only when every file of their name is recorded', () => {
    const corpus = ['0000000002-auto-misc.sql', '0000000003-auto-misc.sql', '0000000004-auto-misc.sql']
    const settled = planLedgerRemap(['0000000002-auto-misc.sql', '0000000003-auto-misc.sql', '0000000004-auto-misc.sql', '0000000001-auto-misc.sql', '0000000050-create-gone-table.sql'], corpus)
    expect(historyRows(settled, corpus, new Set(['0000000002-auto-misc.sql', '0000000003-auto-misc.sql', '0000000004-auto-misc.sql']))).toEqual([
      '0000000001-auto-misc.sql',
      '0000000050-create-gone-table.sql',
    ])

    // Two free files: the row may be the record of either, so it is not history.
    const open = planLedgerRemap(['0000000002-auto-misc.sql', '0000000001-auto-misc.sql'], corpus)
    expect(open.ambiguous).toEqual(['0000000001-auto-misc.sql'])
    expect(historyRows(open, corpus, new Set(['0000000002-auto-misc.sql']))).toEqual([])
  })
})
