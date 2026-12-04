import assert from 'node:assert/strict'
import { basename, dirname } from 'node:path'

// The audit hash chain against a real database (stacksjs/stacks#3611): rows
// written before the chain are added to it, appends link, and every edit,
// deletion, insertion around the chain and prune is reported where it
// happened.
const dialect = process.env.DB_CONNECTION
assert(dialect === 'sqlite' || dialect === 'postgres' || dialect === 'mysql')
const configPath = process.env.STACKS_AUDIT_CHAIN_CONFIG
assert(configPath && basename(dirname(configPath)).startsWith('stacks-audit-chain-'))

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const {
  appendToAuditChain, canonicalAuditRow, auditChainSpec, closeDatabaseConnection, db, ensureDatabaseConfigLoaded, exportAuditChain,
  initializeDbConfig, migrateAuditChains, modelAuditsTableSql, pruneAuditChain, sqlDateTime, sqlHelpers, verifyAuditChain, verifyAuditChainExport,
} = await import('../../src')
await ensureDatabaseConfigLoaded()
const connection = dialect === 'sqlite' ? { database: process.env.DB_DATABASE_PATH } : {
  name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD,
}
initializeDbConfig({ app: { env: 'test' }, database: { default: dialect, connections: { [dialect]: connection }, queryLogging: { enabled: false } } })

const sql = sqlHelpers(dialect)
const at = (iso: string) => sqlDateTime(new Date(iso))
const audit = (n: number, created = '2030-03-01T00:00:00.000Z') => ({
  auditable_type: 'Order', auditable_id: String(n), event: 'updated', old_values: JSON.stringify({ total: n }), new_values: JSON.stringify({ total: n + 1, note: 'é "quoted"\n' }), user_id: 7, created_at: at(created),
})
async function raw(statement: string, values: unknown[] = []) {
  return await db.unsafe(statement, values).execute() as Array<Record<string, unknown>>
}
async function report(table = 'model_audits') {
  return await verifyAuditChain(table, { batchSize: 3 })
}
async function lines(table = 'model_audits', range: { from?: Date, to?: Date } = {}) {
  const out: string[] = []
  for await (const line of exportAuditChain(table, { ...range, batchSize: 2 })) out.push(JSON.stringify(line))
  return out
}

try {
  await raw(modelAuditsTableSql(sql))
  await raw(`CREATE TABLE auth_privileged_audits (
    id VARCHAR(36) PRIMARY KEY, session_id VARCHAR(36),
    actor_id BIGINT NOT NULL, subject_id BIGINT, event VARCHAR(64) NOT NULL,
    occurred_at BIGINT NOT NULL, details TEXT NOT NULL
  )`)

  // Before migrate: written as always, and reported as not a chain.
  for (const n of [1, 2]) assert.deepEqual(await appendToAuditChain('model_audits', audit(n, '2029-01-01T00:00:00.000Z')), { chained: false })
  assert.equal((await report()).status, 'unchained')

  // migrate adds the two existing rows, oldest first, and is idempotent.
  const migrated = await migrateAuditChains({ batchSize: 1 })
  assert(migrated.success, migrated.error)
  assert.deepEqual(migrated.chains, [{ chain: 'model_audits', added: 2 }, { chain: 'auth_privileged_audits', added: 0 }])
  assert.deepEqual((await migrateAuditChains()).chains, [{ chain: 'model_audits', added: 0 }, { chain: 'auth_privileged_audits', added: 0 }])
  let checked = await report()
  assert.equal(checked.status, 'ok', JSON.stringify(checked))
  assert.equal(checked.checked, 2)

  for (const n of [3, 4, 5, 6, 7]) assert.deepEqual(await appendToAuditChain('model_audits', audit(n)), { chained: true })
  // A write rolled back with the caller's transaction leaves neither a row nor a moved head.
  await assert.rejects(db.transaction(async () => {
    await appendToAuditChain('model_audits', audit(99))
    throw new Error('roll back')
  }))
  // Concurrent writers each get their own position.
  await Promise.all([8, 9, 10, 11, 12].map(n => appendToAuditChain('model_audits', audit(n, '2030-04-01T00:00:00.000Z'))))
  checked = await report()
  assert.equal(checked.status, 'ok', JSON.stringify(checked))
  assert.equal(checked.checked, 12)
  assert.equal(checked.head!.seq, 12)
  assert.equal(checked.outside, 0)
  const seqs = (await raw('SELECT chain_seq FROM model_audits ORDER BY chain_seq')).map(row => Number(row.chain_seq))
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])

  // The export carries every row as stored, and verifies on its own.
  const all = await lines()
  assert.equal(all.length, 12)
  assert.deepEqual(verifyAuditChainExport(all).map(entry => [entry.chain, entry.checked, entry.first, entry.break]), [['model_audits', 12, 1, null]])
  const spec = auditChainSpec('model_audits')
  const stored = await raw('SELECT * FROM model_audits ORDER BY chain_seq')
  assert.deepEqual(all.map(line => JSON.parse(line).row), stored.map(row => canonicalAuditRow(spec, row)))
  assert.deepEqual(JSON.parse(all[2]!).row, {
    id: '3', auditable_type: 'Order', auditable_id: '3', event: 'updated', old_values: '{"total":3}', new_values: '{"total":4,"note":"é \\"quoted\\"\\n"}', user_id: '7', created_at: '2030-03-01T00:00:00.000Z',
  })
  // A date range is widened to a run with no gaps, and still verifies.
  const april = await lines('model_audits', { from: new Date('2030-04-01T00:00:00.000Z'), to: new Date('2030-05-01T00:00:00.000Z') })
  assert.deepEqual(april.map(line => JSON.parse(line).seq), [8, 9, 10, 11, 12])
  assert.equal(verifyAuditChainExport(april)[0]!.break, null)
  // An edited line, and a missing line, break the file where they are.
  const edited = all.map((line, index) => {
    if (index !== 4) return line
    const parsed = JSON.parse(line)
    parsed.row.new_values = '{}'
    return JSON.stringify(parsed)
  })
  assert.deepEqual(verifyAuditChainExport(edited)[0]!.break?.seq, 5)
  const dropped = all.filter((_, index) => index !== 6)
  assert.deepEqual(verifyAuditChainExport(dropped)[0]!.break?.seq, 7)

  // Editing a row breaks verification at that row.
  await raw(`UPDATE model_audits SET new_values = ${sql.param(1)} WHERE chain_seq = 5`, ['{"total":1000}'])
  checked = await report()
  assert.deepEqual([checked.status, checked.break?.seq, checked.break?.reason, checked.break?.id, checked.checked], ['broken', 5, 'edited', '5', 4])
  await raw(`UPDATE model_audits SET new_values = ${sql.param(1)} WHERE chain_seq = 5`, [audit(5).new_values])
  assert.equal((await report()).status, 'ok')

  // Covering the edit with a recomputed hash moves the break to the next row.
  const five = (await raw('SELECT * FROM model_audits WHERE chain_seq = 4 OR chain_seq = 5 ORDER BY chain_seq'))
  const { auditChainHash } = await import('../../src')
  const forged = auditChainHash(String(five[0]!.chain_hash), 'model_audits', 5, canonicalAuditRow(spec, { ...five[1], new_values: '{"total":1000}' }))
  await raw(`UPDATE model_audits SET new_values = ${sql.param(1)}, chain_hash = ${sql.param(2)} WHERE chain_seq = 5`, ['{"total":1000}', forged])
  checked = await report()
  assert.deepEqual([checked.break?.seq, checked.break?.reason], [6, 'edited'])
  await raw(`UPDATE model_audits SET new_values = ${sql.param(1)}, chain_hash = ${sql.param(2)} WHERE chain_seq = 5`, [audit(5).new_values, five[1]!.chain_hash])
  assert.equal((await report()).status, 'ok')

  // Deleting a row breaks it there; deleting the newest breaks it at the end.
  const six = (await raw('SELECT * FROM model_audits WHERE chain_seq = 6'))[0]!
  await raw('DELETE FROM model_audits WHERE chain_seq = 6')
  checked = await report()
  assert.deepEqual([checked.break?.seq, checked.break?.reason], [6, 'missing'])
  await db.insertInto('model_audits').values(six as never).execute()
  assert.equal((await report()).status, 'ok')
  const twelve = (await raw('SELECT * FROM model_audits WHERE chain_seq = 12'))[0]!
  await raw('DELETE FROM model_audits WHERE chain_seq = 12')
  checked = await report()
  assert.deepEqual([checked.break?.seq, checked.break?.reason], [12, 'missing'])
  await db.insertInto('model_audits').values(twelve as never).execute()
  assert.equal((await report()).status, 'ok')

  // A row inserted around the chain is reported, though every link holds.
  await db.insertInto('model_audits').values(audit(50) as never).execute()
  checked = await report()
  assert.deepEqual([checked.status, checked.break, checked.outside], ['broken', null, 1])
  await raw('DELETE FROM model_audits WHERE chain_seq IS NULL')

  // Pruning deletes the oldest rows and keeps the rest verifiable from the new anchor.
  const pruned = await pruneAuditChain('model_audits', { before: new Date('2030-02-01T00:00:00.000Z'), batchSize: 1 })
  assert.deepEqual([pruned.pruned, pruned.anchor?.seq, pruned.stopped], [2, 2, null])
  checked = await report()
  assert.deepEqual([checked.status, checked.checked, checked.anchor?.seq], ['ok', 10, 2])
  assert.equal(verifyAuditChainExport(await lines())[0]!.break, null)
  // An old row that does not verify is kept, with everything after it.
  await raw(`UPDATE model_audits SET event = 'deleted' WHERE chain_seq = 5`)
  const stopped = await pruneAuditChain('model_audits', { before: new Date('2030-03-15T00:00:00.000Z') })
  assert.deepEqual([stopped.pruned, stopped.anchor?.seq, stopped.stopped?.seq], [2, 4, 5])
  checked = await report()
  assert.deepEqual([checked.anchor?.seq, checked.break?.seq, checked.break?.reason], [4, 5, 'edited'])
  assert.equal(Number((await raw('SELECT COUNT(*) AS n FROM model_audits'))[0]!.n), 8)

  // The privileged-access chain: text ids, epoch milliseconds.
  for (const [index, event] of ['started', 'accessed', 'ended'].entries()) {
    await appendToAuditChain('auth_privileged_audits', {
      id: crypto.randomUUID(), session_id: 'session-1', actor_id: 1, subject_id: 2, event, occurred_at: Date.UTC(2030, 0, 1) + index, details: '{}',
    })
  }
  checked = await report('auth_privileged_audits')
  assert.deepEqual([checked.status, checked.checked], ['ok', 3])
  const privileged = await lines('auth_privileged_audits', { from: new Date(Date.UTC(2030, 0, 1) + 1) })
  assert.deepEqual(privileged.map(line => JSON.parse(line).row.event), ['accessed', 'ended'])
  assert.equal(verifyAuditChainExport(privileged)[0]!.break, null)
  await raw(`UPDATE auth_privileged_audits SET subject_id = 3 WHERE event = 'accessed'`)
  assert.deepEqual([(await report('auth_privileged_audits')).break?.seq], [2])

  console.log('audit chain OK')
}
finally {
  await closeDatabaseConnection()
}
