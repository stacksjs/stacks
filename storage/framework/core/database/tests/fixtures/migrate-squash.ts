// A subprocess for `migrate-squash.test.ts`: the runner configures process-wide
// state (the query builder's config, the connection) that must not leak.
import process from 'node:process'

const database = await import('../../src')
const step = process.env.FIXTURE_STEP

try {
  if (step === 'migrate') {
    const result = await database.runDatabaseMigration()
    console.log(JSON.stringify(result.isOk ? { ok: true, message: result.value } : { ok: false, message: result.error.message }))
  }
  else if (step === 'squash') {
    const result = await database.squashMigrations({ prune: process.env.FIXTURE_PRUNE === '1' })
    console.log(JSON.stringify({ ok: true, ...result }))
  }
  else if (step === 'pending') {
    console.log(JSON.stringify({ ok: true, pending: await database.pendingMigrationFiles() }))
  }
  else {
    console.log(JSON.stringify({ ok: false, message: `unknown FIXTURE_STEP ${step}` }))
  }
}
catch (error) {
  console.log(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }))
}

process.exit(0)
