/**
 * Exercises `regenerateMigrationCorpus({ dialect: 'postgres', onlyExistingTables: true })`
 * in a disposable app with an enum-bearing model (`MapTheme`) and an existing
 * corpus where a table migration sorts before an older `create-database-types.sql`
 * (stacksjs/stacks#3715).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

const root = process.cwd()
const dir = join(root, 'database/migrations')
mkdirSync(dir, { recursive: true })
mkdirSync(join(root, 'app/Models'), { recursive: true })

const orm = resolve(import.meta.dir, '../../../orm/src/index.ts')
const validation = resolve(import.meta.dir, '../../../validation/src/schema.ts')

writeFileSync(join(root, 'app/Models/MapTheme.ts'), `
import { defineModel } from ${JSON.stringify(orm)}
import { schema } from ${JSON.stringify(validation)}
export default defineModel({
  name: 'MapTheme',
  table: 'map_themes',
  traits: { useTimestamps: true },
  attributes: {
    name: { fillable: true, validation: { rule: schema.string().required().max(100) } },
    mode: { fillable: true, default: 'light', validation: { rule: schema.enum(['light', 'dark', 'auto']) } },
  },
} as const)
`)

// Corpus mirroring #3715: table migration before an earlier types file, using CHECK before regenerate.
writeFileSync(
  join(dir, '1796875103816-create-map_themes-tables.sql'),
  `CREATE TABLE IF NOT EXISTS "map_themes" ("id" INTEGER PRIMARY KEY, "name" TEXT not null, "mode" TEXT CHECK ("mode" IN ('light', 'dark', 'auto')) not null default 'light');\n`,
)
writeFileSync(
  join(dir, '1796875103817-create-database-types.sql'),
  `DO $stacks$ BEGIN CREATE TYPE "map_themes_mode_type" AS ENUM ('light', 'dark', 'auto'); EXCEPTION WHEN duplicate_object THEN null; END $stacks$;\n`,
)

const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { ensureDatabaseConfigLoaded, initializeDbConfig } = await import('../../src/utils')
await ensureDatabaseConfigLoaded()
initializeDbConfig({
  app: { env: 'test' },
  database: { default: 'sqlite', connections: { sqlite: { database: join(root, 'app.sqlite') } }, queryLogging: { enabled: false } },
} as any)

const { regenerateMigrationCorpus } = await import('../../src/migrations')
const res = await regenerateMigrationCorpus({ dialect: 'postgres', dir, onlyExistingTables: true })
if (!res.isOk) {
  console.log(JSON.stringify({ error: String(res.error) }))
  process.exit(1)
}

const diskFiles = readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
const contents = Object.fromEntries(diskFiles.map(f => [f, readFileSync(join(dir, f), 'utf8')]))
console.log(JSON.stringify({ corpus: res.value, diskFiles, contents }))
process.exit(0)
