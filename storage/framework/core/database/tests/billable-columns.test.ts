import { afterAll, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { billableColumnSql, findBillableTables } from '../src/billable-columns'

/**
 * `billable: true` on a model other than User (a Team that is its own Stripe
 * customer) gave it Stripe methods that read and write `stripe_id`, a column
 * nothing ever created: its first checkout failed. `ensureBillableColumns`
 * guarantee-ALTERs it onto every billable model's table.
 */

const dir = mkdtempSync(join(tmpdir(), 'billable-models-'))
mkdirSync(join(dir, 'Billing'))
writeFileSync(join(dir, 'Team.ts'), `export default { name: 'Team', table: 'teams', traits: { billable: true } }\n`)
writeFileSync(join(dir, 'Billing', 'Workspace.ts'), `export default { name: 'Workspace', table: 'workspaces', traits: { billable: true, useUuid: true } }\n`)
writeFileSync(join(dir, 'Post.ts'), `export default { name: 'Post', table: 'posts', traits: { useUuid: true } }\n`)
writeFileSync(join(dir, 'Member.ts'), `export default { name: 'Member', table: 'members', traits: { billable: false } }\n`)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('billable column guarantee', () => {
  test('finds every billable model\'s table, nested ones included, and no other', async () => {
    expect((await findBillableTables([dir])).sort()).toEqual(['teams', 'workspaces'])
  })

  test('adds the same stripe_id column users has, after which a billable row stores its customer', () => {
    expect(billableColumnSql('teams')).toBe('ALTER TABLE teams ADD COLUMN stripe_id VARCHAR(255)')
    const db = new Database(':memory:')
    db.exec('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT)')
    db.run('INSERT INTO teams (name) VALUES (?)', ['Acme'])
    expect(() => db.run('UPDATE teams SET stripe_id = ? WHERE id = 1', ['cus_team'])).toThrow(/no such column/i)
    db.exec(billableColumnSql('teams'))
    db.run('UPDATE teams SET stripe_id = ? WHERE id = 1', ['cus_team'])
    expect(db.query('SELECT stripe_id FROM teams WHERE id = 1').get()).toEqual({ stripe_id: 'cus_team' })
    // A second run fails on the existing column, which ensureBillableColumns ignores.
    expect(() => db.exec(billableColumnSql('teams'))).toThrow(/duplicate column/i)
    db.close()
  })
})
