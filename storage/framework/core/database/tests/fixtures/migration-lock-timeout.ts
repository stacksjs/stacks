/**
 * Runs in its own process (migration-lock-timeout.test.ts), in a directory
 * holding only an app's config/database.ts.
 *
 * `wiring`: what the migration run and the app's own connection are configured
 * with. No server answers. `live`: a migration that alters a table another
 * transaction holds has to fail at the timeout.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { overridesReady } from '@stacksjs/config'
import { config as queryBuilderConfig } from '@stacksjs/query-builder'
import { activeMigrationDirectory, runDatabaseMigration } from '../../src/migrations'
import { ensureDatabaseConfigLoaded, initializeDbConfig } from '../../src/utils'

await overridesReady
await ensureDatabaseConfigLoaded()

const sessionParameters = (): unknown => (queryBuilderConfig.database as { sessionParameters?: unknown }).sessionParameters

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

if (process.argv[2] === 'live') {
  const directory = await activeMigrationDirectory()
  mkdirSync(directory, { recursive: true })
  writeFileSync(`${directory}/0000000001-alter-held-table.sql`, 'ALTER TABLE "held" ADD COLUMN "note" text;\n')
  const startedAt = Date.now()
  const result = await runDatabaseMigration()
  if (!result.isErr)
    fail('the migration went through a held table')
  if (Date.now() - startedAt > 20_000)
    fail('the migration waited far longer than its timeout')
}
else {
  const expected = Number(process.env.EXPECTED_LOCK_TIMEOUT)
  if (sessionParameters() !== undefined)
    fail(`the app connection has session parameters before migrating: ${JSON.stringify(sessionParameters())}`)

  await runDatabaseMigration()
  if (JSON.stringify(sessionParameters()) !== JSON.stringify({ lock_timeout: expected }))
    fail(`expected a lock_timeout of ${expected} while migrating, got ${JSON.stringify(sessionParameters())}`)

  // An app that configures its connection afterwards, in the same process,
  // must not keep the migration's limit.
  initializeDbConfig({ database: { default: 'postgres' } } as never)
  if (sessionParameters() !== undefined)
    fail(`the app connection kept the migration's session parameters: ${JSON.stringify(sessionParameters())}`)
}
process.exit(0)
