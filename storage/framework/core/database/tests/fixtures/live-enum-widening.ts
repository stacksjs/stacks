/**
 * A live enum (`schema.enum(() => values)`, as `TeamMember.role` reads
 * `config.auth.teams.roles`) that gains values between two generations must
 * produce a migration that widens the column, so the database accepts the new
 * value (stacksjs/stacks#3590). For `live-enum-widening.test.ts`.
 *
 * Runs in a disposable app directory (the cwd): SQLite by default, Postgres
 * when LIVE_ENUM_PG names a scratch database. Prints `live enum widening OK`.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import { SQL } from 'bun'

const root = realpathSync(process.cwd())
const dir = join(root, 'database/migrations')
mkdirSync(dir, { recursive: true })
mkdirSync(join(root, 'app/Models'), { recursive: true })
spawnSync('git', ['init', '-q'], { cwd: root })
const orm = resolve(import.meta.dir, '../../../orm/src/index.ts')
const validation = resolve(import.meta.dir, '../../../validation/src/schema.ts')
const roles = globalThis as { __roles?: string[] }
roles.__roles = ['owner', 'admin', 'member', 'viewer']
writeFileSync(join(root, 'app/Models/Member.ts'), `
import { defineModel } from ${JSON.stringify(orm)}
import { schema } from ${JSON.stringify(validation)}
export default defineModel({ name: 'Member', table: 'members', traits: { useTimestamps: true }, attributes: {
  role: { fillable: true, required: true, default: 'member', validation: { rule: schema.enum(() => (globalThis as { __roles?: string[] }).__roles ?? []) } },
} } as const)
`)

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('../../src/utils')
await ensureDatabaseConfigLoaded()
const pg = process.env.LIVE_ENUM_PG ? new URL(process.env.LIVE_ENUM_PG) : undefined
const common = { models: { includeFrameworkDefaults: false }, queryLogging: { enabled: false } }
initializeDbConfig({
  app: { env: 'test' },
  database: pg
    ? { default: 'postgres', connections: { postgres: { name: pg.pathname.slice(1), host: pg.hostname, port: Number(pg.port || 5432), username: decodeURIComponent(pg.username), password: decodeURIComponent(pg.password) } }, ...common }
    : { default: 'sqlite', connections: { sqlite: { database: join(root, 'app.sqlite') } }, ...common },
} as never)
const { generateMigrations, runDatabaseMigration } = await import('../../src/migrations')
const files = (): string[] => readdirSync(dir).filter(file => file.endsWith('.sql')).sort()

async function insertRole(role: string): Promise<void> {
  if (pg) {
    // Bun's PGDATABASE default (CI's Pantry sets one) otherwise overrides the URL path.
    const client = new SQL(process.env.LIVE_ENUM_PG!, { database: pg.pathname.slice(1) })
    try { await client.unsafe(`INSERT INTO members (role) VALUES ('${role}')`) }
    finally { await client.close() }
    return
  }
  const file = new Database(join(root, 'app.sqlite'))
  try { file.run('INSERT INTO members (role) VALUES (?)', [role]) }
  finally { file.close() }
}

try {
  const first = await generateMigrations()
  assert(first.isOk, String(first.error))
  const migrated = await runDatabaseMigration()
  assert(migrated.isOk, String(migrated.error))
  const before = files()
  await assert.rejects(insertRole('developer'), 'the first schema allows only the four default roles')

  roles.__roles = ['owner', 'admin', 'developer', 'billing', 'member', 'viewer']
  const second = await generateMigrations()
  assert(second.isOk, String(second.error))
  const added = files().filter(file => !before.includes(file))
  assert(added.length > 0, 'adding values to a live enum generates a migration')
  const sql = added.map(file => readFileSync(join(dir, file), 'utf8')).join('\n')
  assert.match(sql, /developer/)
  assert.match(sql, /billing/)
  const widened = await runDatabaseMigration()
  assert(widened.isOk, String(widened.error))
  await insertRole('developer')
  await insertRole('billing')
  await assert.rejects(insertRole('intern'), 'values outside the enum are still refused')

  const third = await generateMigrations()
  assert(third.isOk, String(third.error))
  assert.deepEqual(files().filter(file => !before.includes(file) && !added.includes(file)), [], 'an unchanged enum generates nothing')
  console.log('live enum widening OK')
}
finally { resetDatabaseConnection() }
