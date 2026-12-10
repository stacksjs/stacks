import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Database } from 'bun:sqlite'

const models = resolve('app/Models')
const corpus = resolve('database/migrations')
const orm = resolve(import.meta.dir, '../../../orm/src/index.ts')
const validation = resolve(import.meta.dir, '../../../validation/src/schema.ts')
const imports = `import { defineModel } from ${JSON.stringify(orm)}
import { schema } from ${JSON.stringify(validation)}`

mkdirSync(models, { recursive: true })
writeFileSync(join(models, 'Purchase.ts'), `${imports}
export default defineModel({
  name: 'Purchase', table: 'purchases',
  attributes: { label: { required: true, validation: { rule: schema.string() } } },
} as const)`)
writeFileSync(join(models, 'Reimbursement.ts'), `${imports}
export default defineModel({
  name: 'Reimbursement', table: 'reimbursements',
  attributes: {
    purchaseId: { required: true, validation: { rule: schema.number() }, foreignKey: { table: 'purchases', onDelete: 'restrict' } },
  },
} as const)`)

const { generateMigrations, runDatabaseMigration } = await import('../../src/migrations')
const { hashMigrationPlan } = await import('@stacksjs/query-builder')
const { qbSnapshotDir } = await import('../../src/utils')
const snapshot = join(qbSnapshotDir(), 'model-snapshot.sqlite.json')
const initial = await generateMigrations({ trackIgnored: false })
assert.equal(initial.isOk, true, String(initial.isErr ? initial.error : ''))
const files = readdirSync(corpus).sort()
const reimbursement = join(corpus, files.find(file => file.endsWith('-create-reimbursements-table.sql'))!)
const withReference = readFileSync(reimbursement, 'utf8')
assert.match(withReference, /REFERENCES\s+"purchases"/i)
const completeSnapshot = JSON.parse(readFileSync(snapshot, 'utf8'))
completeSnapshot.plan.tables = completeSnapshot.plan.tables.filter((table: { table: string }) => table.table !== 'reimbursements')
completeSnapshot.hash = hashMigrationPlan(completeSnapshot.plan)
const incompleteSnapshot = JSON.stringify(completeSnapshot, null, 2)
writeFileSync(snapshot, incompleteSnapshot)
const withoutReference = withReference.replace(/\s+REFERENCES\s*"purchases"\s*\([^)]+\)\s*ON DELETE RESTRICT/i, '')
assert.doesNotMatch(withoutReference, /REFERENCES\s+"purchases"/i)
writeFileSync(reimbursement, withoutReference)

const result = await generateMigrations({ trackIgnored: false })
assert.equal(result.isErr, true, 'A skipped duplicate CREATE must not silently advance the incomplete snapshot')
assert.match(String(result.isErr ? result.error : ''), /reimbursements.*buddy migrate.*from-db/i)
assert.equal(readFileSync(snapshot, 'utf8'), incompleteSnapshot)
assert.deepEqual(readdirSync(corpus).sort(), files)

// Reusing the existing equivalent table creates no duplicate and can record
// a complete snapshot once the committed corpus has the modeled constraint.
writeFileSync(reimbursement, withReference.replace('CREATE TABLE IF NOT EXISTS', 'create table'))
const equivalent = await generateMigrations({ trackIgnored: false })
assert.equal(equivalent.isOk, true, String(equivalent.isErr ? equivalent.error : ''))
assert.deepEqual(readdirSync(corpus).sort(), files)
assert.match(readFileSync(snapshot, 'utf8'), /"table": "reimbursements"/)

// The suggested live diff must produce a migration that preserves existing rows.
writeFileSync(snapshot, incompleteSnapshot)
writeFileSync(reimbursement, withoutReference)
const applied = await runDatabaseMigration()
assert.equal(applied.isOk, true, String(applied.isErr ? applied.error : ''))
const database = new Database(process.env.DB_DATABASE_PATH!, { create: false })
try {
  database.run("INSERT INTO purchases (id, label) VALUES (1, 'Lunch')")
  database.run('INSERT INTO reimbursements (purchase_id) VALUES (1)')
  assert.deepEqual(database.query('PRAGMA foreign_key_list(reimbursements)').all(), [])

  const repaired = await generateMigrations({ fromDb: true, trackIgnored: false })
  assert.equal(repaired.isOk, true, String(repaired.isErr ? repaired.error : ''))
  const repairFiles = readdirSync(corpus).filter(file => !files.includes(file))
  const repairSql = repairFiles.map(file => readFileSync(join(corpus, file), 'utf8')).join('\n')
  assert.match(repairSql, /REFERENCES\s+"purchases"/i)
  const appliedRepair = await runDatabaseMigration()
  assert.equal(appliedRepair.isOk, true, String(appliedRepair.isErr ? appliedRepair.error : ''))
  assert.deepEqual(database.query('SELECT purchase_id FROM reimbursements').all(), [{ purchase_id: 1 }])
  assert.match(JSON.stringify(database.query('PRAGMA foreign_key_list(reimbursements)').all()), /"table":"purchases"/)
}
finally {
  database.close()
}
