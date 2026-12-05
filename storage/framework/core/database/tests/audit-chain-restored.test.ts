import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireDbConfigLock, appendToAuditChain, migrateAuditChains, migrateTraitTables, verifyAuditChain } from '../src/index'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig, sqlDateTime } from '../src/runtime'

const dir = mkdtempSync(join(tmpdir(), 'stacks-db-audit-restored-'))
const file = join(dir, 'audit_restored.sqlite')

let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()
  initializeDbConfig({
    database: {
      default: 'sqlite',
      connections: { ...previous.connections, sqlite: { database: file } },
      queryLogging: { enabled: false },
    },
  })

  expect(await migrateTraitTables()).toEqual({ success: true })
  expect((await migrateAuditChains()).success).toBe(true)
})

afterAll(() => {
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

describe('audit chain with restored events', () => {
  test('chains created, updated, deleted, and restored entries and verifies cleanly', async () => {
    const events: Array<{ event: string, old_values: string | null, new_values: string | null }> = [
      { event: 'created', old_values: null, new_values: JSON.stringify({ id: 1, name: 'v1' }) },
      { event: 'updated', old_values: JSON.stringify({ name: 'v1' }), new_values: JSON.stringify({ name: 'v2' }) },
      { event: 'deleted', old_values: JSON.stringify({ id: 1, name: 'v2' }), new_values: null },
      { event: 'restored', old_values: null, new_values: JSON.stringify({ id: 1, name: 'v1' }) },
    ]

    for (const entry of events) {
      const res = await appendToAuditChain('model_audits', {
        auditable_type: 'ChainItem',
        auditable_id: 1,
        event: entry.event,
        old_values: entry.old_values,
        new_values: entry.new_values,
        user_id: 42,
        created_at: sqlDateTime(),
      })
      expect(res.chained).toBe(true)
    }

    const report = await verifyAuditChain('model_audits')
    expect(report).toMatchObject({
      chain: 'model_audits',
      status: 'ok',
      checked: 4,
      outside: 0,
      break: null,
    })

    const rows = (await db.unsafe('SELECT event, chain_seq FROM model_audits ORDER BY chain_seq ASC').execute()) as unknown as Array<{ event: string, chain_seq: number }>
    expect(rows.map(r => r.event)).toEqual(['created', 'updated', 'deleted', 'restored'])
    expect(rows.map(r => r.chain_seq)).toEqual([1, 2, 3, 4])
  })
})
