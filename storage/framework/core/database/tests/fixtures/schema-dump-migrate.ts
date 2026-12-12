// A subprocess for `schema-dump-migrate.test.ts`: the runner configures process-wide
// state (the query builder's config, the connection) that must not leak.
import process from 'node:process'

const database = await import('../../src')
const step = process.env.FIXTURE_STEP

try {
  if (step === 'migrate') {
    const result = await database.runDatabaseMigration()
    console.log(JSON.stringify(result.isOk ? { ok: true, message: result.value } : { ok: false, message: result.error.message }))
  }
  else if (step === 'dump') {
    if (process.env.FIXTURE_DISABLE_FEATURE)
      (await import('@stacksjs/config')).disableFeature(process.env.FIXTURE_DISABLE_FEATURE as 'forms')
    const dialect = process.env.FIXTURE_DIALECT as 'postgres' | undefined
    const result = await database.dumpDatabaseSchema({ dialect, outputPath: process.env.FIXTURE_OUTPUT, prune: process.env.FIXTURE_PRUNE === '1', migrationsDir: await database.activeMigrationDirectory() })
    console.log(JSON.stringify({ ok: true, ...result }))
  }
  else if (step === 'status') {
    const audit = await database.auditMigrationLedger()
    console.log(JSON.stringify({ ok: true, pending: await database.pendingMigrationFiles(), missing: await database.missingRecordedTables(), counts: audit.counts, history: audit.history, drift: audit.drift }))
  }
  else {
    console.log(JSON.stringify({ ok: false, message: `unknown FIXTURE_STEP ${step}` }))
  }
}
catch (error) {
  console.log(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }))
}

process.exit(0)
