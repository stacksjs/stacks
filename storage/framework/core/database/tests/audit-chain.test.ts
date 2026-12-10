import { SQL } from 'bun'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AUDIT_CHAIN_SPECS,
  auditChainColumnSql,
  auditChainGenesis,
  auditChainHash,
  auditChainsTableSql,
  auditChainSpec,
  AuditChainWalker,
  canonicalAuditRow,
  verifyAuditChainExport,
} from '../src/audit-chain'

/**
 * Tamper-evident audit tables (stacksjs/stacks#3611). The pure parts are
 * pinned here; `fixtures/audit-chain.ts` runs the chain against SQLite, and
 * against Postgres or MySQL when STACKS_TEST_POSTGRES_URL /
 * STACKS_TEST_MYSQL_URL name a disposable local server, because each returns
 * dates and 64-bit integers in its own shape.
 */
describe('audit chain hashing', () => {
  const spec = auditChainSpec('model_audits')
  const row = { id: 3, auditable_type: 'Order', auditable_id: '3', event: 'updated', old_values: null, new_values: '{"total":4}', user_id: 7n, created_at: '2030-03-01T00:00:00.000' }

  test('reads a row the same way whatever shape the driver returned', () => {
    const expected = { id: '3', auditable_type: 'Order', auditable_id: '3', event: 'updated', old_values: null, new_values: '{"total":4}', user_id: '7', created_at: '2030-03-01T00:00:00.000Z' }
    expect(canonicalAuditRow(spec, row)).toEqual(expected)
    // PostgreSQL: a Date and a string id. The database clock's spelling. A
    // column the driver left out reads as null.
    expect(canonicalAuditRow(spec, { ...row, id: '3', user_id: '7', created_at: new Date('2030-03-01T00:00:00.000Z') })).toEqual(expected)
    expect(canonicalAuditRow(spec, { ...row, created_at: '2030-03-01 00:00:00' })).toEqual(expected)
    expect(canonicalAuditRow(spec, { ...row, old_values: undefined })).toEqual(expected)
    // Keys follow the spec, whatever order the row came in.
    const withContext = { ...row, ip_address: '203.0.113.15', user_agent: 'AuditFixture/1.0', request_id: 'audit-request-1' }
    expect(Object.keys(canonicalAuditRow(spec, Object.fromEntries(Object.entries(withContext).reverse())))).toEqual(spec.columns.map(column => column.name))
    // A schema upgrade must preserve hashes written before these columns existed.
    expect(canonicalAuditRow(spec, { ...row, ip_address: null, user_agent: null, request_id: null })).toEqual(expected)
    // An unreadable date is hashed as itself, never as a missing one.
    expect(canonicalAuditRow(spec, { ...row, created_at: 'yesterday' }).created_at).toBe('unreadable:yesterday')
  })

  test('the hash covers the previous hash, the chain, the position and every value', () => {
    const values = canonicalAuditRow(spec, row)
    const genesis = auditChainGenesis('model_audits')
    expect(genesis).toMatch(/^[0-9a-f]{64}$/)
    expect(genesis).not.toBe(auditChainGenesis('auth_privileged_audits'))
    const hash = auditChainHash(genesis, 'model_audits', 1, values)
    expect(hash).toBe(auditChainHash(genesis, 'model_audits', 1, { ...values }))
    for (const changed of [
      auditChainHash(auditChainGenesis('auth_privileged_audits'), 'model_audits', 1, values),
      auditChainHash(genesis, 'auth_privileged_audits', 1, values),
      auditChainHash(genesis, 'model_audits', 2, values),
      auditChainHash(genesis, 'model_audits', 1, { ...values, event: 'deleted' }),
      auditChainHash(genesis, 'model_audits', 1, { ...values, old_values: '' }),
    ]) expect(changed).not.toBe(hash)
  })

  test('every chained table is hashed on its key and its time column', () => {
    for (const candidate of AUDIT_CHAIN_SPECS) {
      const names = candidate.columns.map(column => column.name)
      expect(names).toContain(candidate.key)
      expect(names).toContain(candidate.time.column)
      expect(names).not.toContain('chain_seq')
      expect(names).not.toContain('chain_hash')
    }
    expect(() => auditChainSpec('activities')).toThrow(/not an audit chain/)
  })

  test('security events are a chain, hashed on everything a record carries (stacksjs/stacks#3608)', () => {
    const security = auditChainSpec('security_events')
    expect(security.columns.map(column => column.name)).toEqual(['id', 'event', 'user_id', 'actor_id', 'ip_address', 'user_agent', 'request_id', 'details', 'created_at'])
    expect(security.time).toEqual({ column: 'created_at', kind: 'datetime' })
    expect(AUDIT_CHAIN_SPECS.map(candidate => candidate.table)).toEqual(['model_audits', 'auth_privileged_audits', 'security_events'])
  })

  test('the DDL per dialect', () => {
    expect(auditChainColumnSql('model_audits', 'sqlite')).toEqual({
      columns: ['ALTER TABLE model_audits ADD COLUMN chain_seq INTEGER', 'ALTER TABLE model_audits ADD COLUMN chain_hash VARCHAR(64)'],
      index: 'CREATE UNIQUE INDEX IF NOT EXISTS model_audits_chain_seq_unique ON model_audits (chain_seq)',
    })
    expect(auditChainColumnSql('model_audits', 'postgres').columns[0]).toBe('ALTER TABLE model_audits ADD COLUMN chain_seq BIGINT')
    expect(auditChainColumnSql('model_audits', 'mysql').index).not.toContain('IF NOT EXISTS')
    expect(auditChainsTableSql('mysql')).toContain('ready_at DATETIME NULL')
  })
})

describe('audit chain walker', () => {
  const spec = auditChainSpec('model_audits')
  function chain(count: number) {
    let previous = auditChainGenesis('model_audits')
    return Array.from({ length: count }, (_, index) => {
      const seq = index + 1
      const row = canonicalAuditRow(spec, { id: seq, auditable_type: 'Order', auditable_id: seq, event: 'created', new_values: '{}', created_at: '2030-01-01T00:00:00.000' })
      const hash = auditChainHash(previous, 'model_audits', seq, row)
      const line = { chain: 'model_audits', seq, prev: previous, hash, row }
      previous = hash
      return line
    })
  }

  test('an intact chain reaches its head', () => {
    const rows = chain(4)
    const walker = new AuditChainWalker('model_audits', 0, auditChainGenesis('model_audits'))
    for (const row of rows) expect(walker.push(row.seq, String(row.seq), row.hash, row.row)).toBeNull()
    expect(walker.end({ seq: 4, hash: rows[3]!.hash })).toBeNull()
    expect(walker.checked).toBe(4)
  })

  test('reports the first missing, edited or unlinked row', () => {
    const rows = chain(5)
    const walk = (list: typeof rows, head = { seq: 5, hash: rows[4]!.hash }) => {
      const walker = new AuditChainWalker('model_audits', 0, auditChainGenesis('model_audits'))
      for (const row of list) if (walker.push(row.seq, String(row.seq), row.hash, row.row)) break
      return walker.end(head)
    }
    expect(walk(rows.filter(row => row.seq !== 3))).toMatchObject({ seq: 3, reason: 'missing', message: 'model_audits: Row 3 is missing.' })
    expect(walk(rows.filter(row => row.seq !== 2 && row.seq !== 3))?.message).toBe('model_audits: Rows 2 to 3 are missing.')
    expect(walk(rows.map(row => row.seq === 2 ? { ...row, row: { ...row.row, event: 'deleted' } } : row))).toMatchObject({ seq: 2, id: '2', reason: 'edited' })
    expect(walk(rows.slice(0, 3))).toMatchObject({ seq: 4, reason: 'missing', message: 'model_audits: rows 4 to 5 are missing from the end of the chain.' })
    expect(walk(rows, { seq: 5, hash: 'f'.repeat(64) })).toMatchObject({ seq: 5, reason: 'head' })
  })

  test('an export verifies on its own, from wherever it starts', () => {
    const lines = chain(6).map(line => JSON.stringify(line))
    expect(verifyAuditChainExport(lines)).toEqual([{ chain: 'model_audits', checked: 6, first: 1, last: { seq: 6, hash: JSON.parse(lines[5]!).hash }, break: null }])
    expect(verifyAuditChainExport(lines.slice(2))[0]).toMatchObject({ checked: 4, first: 3, break: null })
    expect(verifyAuditChainExport([...lines.slice(0, 2), ...lines.slice(3)])[0]!.break).toMatchObject({ seq: 3, reason: 'missing' })
    expect(verifyAuditChainExport([lines[0]!, 'not json'])[1]!.break).toMatchObject({ reason: 'unreadable', message: 'Line 2 is not an audit export line.' })
    expect(verifyAuditChainExport([JSON.stringify({ ...JSON.parse(lines[0]!), prev: null })])[0]!.break).toMatchObject({ seq: 1, reason: 'missing' })
  })
})

for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
  const connection = dialect === 'postgres' ? process.env.STACKS_TEST_POSTGRES_URL : process.env.STACKS_TEST_MYSQL_URL
  test.concurrent.skipIf(dialect !== 'sqlite' && !connection)(`${dialect} audit chain: append, verify, export and prune`, async () => {
    const url = dialect === 'sqlite' ? undefined : new URL(connection!)
    if (url && (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || ['5432', '3306'].includes(url.port)))
      throw new Error('The audit chain test needs a local disposable database server on a non-default port')
    const directory = await mkdtemp(join(tmpdir(), 'stacks-audit-chain-'))
    const name = `stacks_audit_chain_${crypto.randomUUID().replaceAll('-', '')}`
    const admin = url ? new SQL(url.href, { max: 1 }) : undefined
    const quoted = dialect === 'mysql' ? `\`${name}\`` : `"${name}"`
    let created = false
    try {
      const config = join(directory, 'bunfig.toml')
      await writeFile(config, 'preload = []\n')
      if (admin) { await admin.unsafe(`CREATE DATABASE ${quoted}`); created = true }
      const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/audit-chain.ts`], {
        cwd: join(import.meta.dir, '..'),
        env: {
          ...process.env, APP_ENV: 'test', DB_CONNECTION: dialect, DB_QUERY_LOGGING_ENABLED: 'false',
          DB_DATABASE_PATH: dialect === 'sqlite' ? join(directory, 'audit.sqlite') : ':memory:', STACKS_AUDIT_CHAIN_CONFIG: config,
          ...(url ? { DB_DATABASE: name, DB_HOST: url.hostname, DB_PORT: url.port, DB_USERNAME: decodeURIComponent(url.username),
            DB_PASSWORD: decodeURIComponent(url.password), DB_SSL: url.searchParams.get('ssl') === 'true' ? 'true' : 'false' } : {}),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const watchdog = setTimeout(() => child.kill(), 50_000)
      try {
        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
        expect(code, `${stdout}\n${stderr}`).toBe(0)
        expect(stdout).toContain('audit chain OK')
      }
      finally { clearTimeout(watchdog); child.kill(); await child.exited }
    }
    finally {
      try { if (created) await admin!.unsafe(`DROP DATABASE ${quoted}${dialect === 'postgres' ? ' WITH (FORCE)' : ''}`) }
      finally {
        try { await admin?.close() }
        finally { await rm(directory, { recursive: true, force: true }) }
      }
    }
  }, 60_000)
}
