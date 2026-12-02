/**
 * `buddy migrate:status`'s exit code as a deploy gate, through the real CLI
 * (stacksjs/stacks#3594).
 *
 * It exited 0 with migrations pending, so a release whose migrations never
 * ran passed it, and it exited 1 forever on a ledger row for a migration
 * renamed long ago, which no reconcile removes, so apps ran it with `|| true`.
 */
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const framework = resolve(import.meta.dir, '../../../../..')
let root: string
let env: Record<string, string | undefined>

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-status-gate-'))
  await mkdir(join(root, 'config'), { recursive: true })
  await mkdir(join(root, 'database/migrations'), { recursive: true })
  await symlink(join(framework, 'node_modules'), join(root, 'node_modules'), 'junction')
  await writeFile(join(root, 'bunfig.toml'), 'preload = []\n')
  await writeFile(join(root, 'package.json'), '{"name":"status-gate-fixture"}')
  await writeFile(join(root, 'config/database.ts'), `export default { default: 'sqlite', connections: { sqlite: { database: 'database/app.sqlite', prefix: '' } } }\n`)
  await writeFile(join(root, 'database/migrations/0000000001-create-teams-table.sql'), 'CREATE TABLE IF NOT EXISTS "teams" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT);\n')
  env = { ...process.env, APP_ENV: 'local', DB_CONNECTION: 'sqlite', STACKS_HOME: join(root, 'state') }
  for (const key of ['DB_DATABASE_PATH', 'DB_MIGRATIONS_PATH', 'DB_SNAPSHOT_PATH', 'STACKS_MIGRATE_STRICT'])
    delete env[key]
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function buddy(...args: string[]): Promise<{ code: number, audit?: Record<string, any>, output: string }> {
  const child = Bun.spawn([process.execPath, '--no-env-file', `--config=${join(root, 'bunfig.toml')}`, join(framework, 'storage/framework/core/buddy/src/cli.ts'), ...args], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  const start = stdout.indexOf('{\n')
  let audit: Record<string, any> | undefined
  try {
    audit = start >= 0 ? JSON.parse(stdout.slice(start)) : undefined
  }
  catch {}
  return { code, audit, output: `${stdout}\n${stderr}` }
}

describe('migrate:status as a deploy gate', () => {
  it('passes a pending migration by default, and fails it with --require-applied', async () => {
    const plain = await buddy('migrate:status', '--json')
    expect(plain.audit?.counts.pending).toBe(1)
    expect(plain.audit?.behind).toBe(true)
    expect(plain.code).toBe(0)

    const gate = await buddy('migrate:status', '--json', '--require-applied')
    expect(gate.code).toBe(1)
  }, 60_000)

  it('passes --require-applied once migrate has run', async () => {
    const migrated = await buddy('migrate', '--no-generate')
    expect(migrated.code, migrated.output).toBe(0)

    const gate = await buddy('migrate:status', '--json', '--require-applied')
    expect(gate.audit?.behind).toBe(false)
    expect(gate.code).toBe(0)
  }, 60_000)

  it('reports a row for a long-gone migration as history, and does not fail on it', async () => {
    const db = new Database(join(root, 'database/app.sqlite'))
    try {
      db.run(`INSERT INTO migrations (migration) VALUES ('0000000040-create-widgets-table.sql')`)
    }
    finally {
      db.close()
    }

    const gate = await buddy('migrate:status', '--json', '--require-applied')
    expect(gate.audit?.history).toEqual(['0000000040-create-widgets-table.sql'])
    expect(gate.audit?.orphans).toEqual([])
    expect(gate.audit?.drift).toBe(false)
    expect(gate.code).toBe(0)

    const report = await buddy('migrate:status')
    expect(report.output).toContain('history, not drift')
    expect(report.code).toBe(0)
  }, 60_000)
})
