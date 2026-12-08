/**
 * `buddy audit-log:verify`, `audit-log:export` and `audit-log:prune` (stacksjs/stacks#3611).
 * The chain itself is pinned on every dialect in
 * `core/database/tests/audit-chain.test.ts`; this file proves the output and
 * runs the real CLI against a seeded SQLite file.
 */
import type { AuditChainReport } from '@stacksjs/database'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { auditExportVerifyFailed, auditVerifyFailed, formatAuditExportVerify, formatAuditVerify, parseAuditDate } from '../src/commands/audit-log'

const HASH = 'a'.repeat(64)

function report(overrides: Partial<AuditChainReport>): AuditChainReport {
  return { chain: 'model_audits', status: 'ok', checked: 0, head: null, anchor: null, break: null, outside: 0, ...overrides }
}

describe('audit-log:verify output', () => {
  it('names each chain, and fails on anything it cannot vouch for', () => {
    const ok = report({ checked: 3, head: { seq: 5, hash: HASH }, anchor: { seq: 2, hash: HASH } })
    expect(formatAuditVerify([ok, report({ chain: 'auth_privileged_audits', status: 'absent' })])).toBe([
      `model_audits: ok, 3 rows checked from 3 to 5. Head 5 ${HASH}`,
      'auth_privileged_audits: not in this database.',
      '',
      'A chain proves its rows link up. Keep each head hash somewhere outside this database, so a rewrite of a whole chain shows too.',
      '',
    ].join('\n'))
    expect(auditVerifyFailed([ok, report({ status: 'absent' })])).toBe(false)
    expect(formatAuditVerify([report({ checked: 0, head: { seq: 0, hash: HASH }, anchor: { seq: 0, hash: HASH } })])).toBe('model_audits: ok, no rows yet.\n')

    for (const status of ['broken', 'unchained', 'starting'] as const)
      expect(auditVerifyFailed([ok, report({ status })])).toBe(true)
    expect(formatAuditVerify([report({ status: 'unchained' })])).toContain('Run `buddy migrate`')
    expect(formatAuditVerify([report({ status: 'broken', break: { seq: 4, id: '4', reason: 'edited', message: 'model_audits: row 4 (id 4) does not match its hash.' }, outside: 2 })])).toBe([
      'model_audits: row 4 (id 4) does not match its hash.',
      'model_audits: 2 rows are outside the chain: written around it, or put back after a prune.',
      '',
    ].join('\n'))
  })

  it('an export check fails on a break, and on a file with nothing in it', () => {
    const intact = { chain: 'model_audits', checked: 2, first: 3, last: { seq: 4, hash: HASH }, break: null }
    expect(auditExportVerifyFailed([intact])).toBe(false)
    expect(formatAuditExportVerify([intact])).toStartWith(`model_audits: 2 rows from 3 to 4 link up. Last 4 ${HASH}\n`)
    expect(auditExportVerifyFailed([])).toBe(true)
    expect(formatAuditExportVerify([])).toBe('The file has no audit rows.\n')
    expect(auditExportVerifyFailed([{ ...intact, break: { seq: 4, id: '4', reason: 'edited', message: 'x' } }])).toBe(true)
  })

  it('reads --from and --to as dates', () => {
    expect(parseAuditDate(undefined)).toBeUndefined()
    expect(parseAuditDate('2030-04-01')?.toISOString()).toBe('2030-04-01T00:00:00.000Z')
    expect(parseAuditDate('last tuesday')).toBeNull()
  })
})

const root = resolve(import.meta.dir, '../../../../..')
const CLI = join(root, 'storage/framework/core/buddy/src/cli.ts')
const KEY = `base64:${'k'.repeat(44)}`
const made: string[] = []

afterAll(() => {
  for (const directory of made) rmSync(directory, { recursive: true, force: true })
})

describe('buddy audit-log:*', () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-audit-log-'))
  made.push(directory)
  const database = join(directory, 'database/stacks.sqlite')
  const exported = join(directory, 'audit.jsonl')
  // A shell's env and the database, nothing from this repository's `.env`.
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), APP_KEY: KEY,
    APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: database }

  function run(args: string[]): { code: number, stdout: string, stderr: string } {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', CLI, ...args], { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' })
    return { code: child.exitCode ?? -1, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
  }

  it('verifies the seeded chain', () => {
    mkdirSync(join(directory, 'storage/framework/core'), { recursive: true })
    mkdirSync(join(directory, 'config'), { recursive: true })
    mkdirSync(join(directory, 'database'), { recursive: true })
    symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
    for (const name of ['buddy', 'actions'])
      symlinkSync(join(root, `storage/framework/core/${name}`), join(directory, `storage/framework/core/${name}`), 'dir')
    writeFileSync(join(directory, 'package.json'), '{"name":"audit-log-fixture","private":true}')
    writeFileSync(join(directory, 'bunfig.toml'), 'preload = []\n')
    writeFileSync(join(directory, 'config/database.ts'), `export default { default: 'sqlite', connections: { sqlite: { database: ${JSON.stringify(database)} } } }\n`)

    const seed = Bun.spawnSync([process.execPath, `--config=${join(directory, 'bunfig.toml')}`, '--no-env-file', join(import.meta.dir, 'fixtures/audit-log-seed.ts')], {
      cwd: join(root, 'storage/framework/core/buddy'), env, stdout: 'pipe', stderr: 'pipe',
    })
    expect(seed.exitCode, `${seed.stdout}\n${seed.stderr}`).toBe(0)

    const json = run(['audit-log:verify', '--json'])
    expect(json.code, json.stderr).toBe(0)
    const reports = JSON.parse(json.stdout) as AuditChainReport[]
    expect(reports.map(entry => [entry.chain, entry.status, entry.checked, entry.head?.seq])).toEqual([['model_audits', 'ok', 4, 4], ['auth_privileged_audits', 'absent', 0, undefined], ['security_events', 'absent', 0, undefined]])

    const text = run(['audit-log:verify'])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain(`model_audits: ok, 4 rows checked from 1 to 4. Head 4 ${reports[0]!.head!.hash}`)
  }, 120_000)

  it('exports a date range that verifies on its own, and catches an edited line', () => {
    const written = run(['audit-log:export', '--from', '2030-04-01', '--out', exported])
    expect(written.code, written.stderr).toBe(0)
    const lines = readFileSync(exported, 'utf8').trimEnd().split('\n')
    expect(lines.map(line => JSON.parse(line).seq)).toEqual([3, 4])

    const intact = run(['audit-log:verify', '--file', exported])
    expect(intact.code, intact.stdout).toBe(0)
    expect(intact.stdout).toContain('model_audits: 2 rows from 3 to 4 link up.')

    const first = JSON.parse(lines[0]!)
    first.row.new_values = '{"total":1000}'
    writeFileSync(exported, `${[JSON.stringify(first), lines[1]].join('\n')}\n`)
    const edited = run(['audit-log:verify', '--file', exported])
    expect(edited.code).toBe(1)
    expect(edited.stdout).toContain('model_audits: row 3 (id 3) does not match its hash.')

    // Without --out, standard output is the rows and nothing else.
    const piped = run(['audit-log:export', '--chain', 'model_audits'])
    expect(piped.code, piped.stderr).toBe(0)
    expect(piped.stdout.trimEnd().split('\n').map(line => JSON.parse(line).seq)).toEqual([1, 2, 3, 4])

    expect(run(['audit-log:export', '--chain', 'activities']).code).toBe(9)
    expect(run(['audit-log:export', '--from', 'last tuesday']).code).toBe(9)
  }, 60_000)

  it('prunes past the retention, keeps the rest verifiable, and reports an edited row', () => {
    // No profile and no setting: every row is kept.
    const kept = run(['audit-log:prune'])
    expect(kept.code, `${kept.stdout}\n${kept.stderr}`).toBe(0)
    expect(`${kept.stdout}${kept.stderr}`).toContain('Audit rows are kept forever')

    const pruned = run(['audit-log:prune', '--days', '365'])
    expect(pruned.code, `${pruned.stdout}\n${pruned.stderr}`).toBe(0)
    expect(`${pruned.stdout}${pruned.stderr}`).toContain('Removed 2 model_audits rows older than 365 days')
    const after = run(['audit-log:verify'])
    expect(after.code, after.stdout).toBe(0)
    expect(after.stdout).toContain('model_audits: ok, 2 rows checked from 3 to 4.')

    const sqlite = new Database(database)
    try { sqlite.run(`UPDATE model_audits SET event = 'deleted' WHERE chain_seq = 4`) }
    finally { sqlite.close() }
    const broken = run(['audit-log:verify'])
    expect(broken.code).toBe(1)
    expect(broken.stdout).toContain('model_audits: row 4 (id 4) does not match its hash.')
  }, 60_000)
})
