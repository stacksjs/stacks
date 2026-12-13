import type { Result } from '@stacksjs/error-handling'
import type { MigrationResult } from '../migrations'
import { err, ok } from '@stacksjs/error-handling'
import { existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import Database from 'bun:sqlite'

// Use environment variables via @stacksjs/env for proper type coercion
import { env as envVars } from '@stacksjs/env'
import { resolvedDatabaseDriver } from '../dialect'
import { sqliteFilePath } from '../drivers/sqlite-path'
import { resolveMigrationDirectory } from '../migration-path'

function getMigrationsPath(): string {
  return resolveMigrationDirectory(resolvedDatabaseDriver())
}

function hasJobsMigrationBeenCreated(): boolean {
  try {
    const migrationsPath = getMigrationsPath()
    if (!existsSync(migrationsPath)) {
      return false
    }
    const files = readdirSync(migrationsPath)
    return files.some(file => file.includes('create-jobs-table'))
  }
  catch {
    return false
  }
}

async function jobBatchesTableExists(): Promise<boolean> {
  const driver = resolvedDatabaseDriver()
  if (driver === 'sqlite') {
    const sqlitePath = getDatabasePath()
    if (!existsSync(sqlitePath))
      return false
    try {
      const sqlite = new Database(sqlitePath)
      const result = sqlite.query(`SELECT name FROM sqlite_master WHERE type='table' AND name='job_batches'`).get()
      sqlite.close()
      return result !== null
    }
    catch {
      return false
    }
  }

  try {
    const { db } = await import('../utils')
    await db.selectFrom('job_batches').select('id').limit(1).execute()
    return true
  }
  catch {
    return false
  }
}

function getDatabasePath(): string {
  // Try APP_ROOT first (set by stacks), then fall back to cwd, and honor
  // DB_DATABASE_PATH / DB_DATABASE so custom SQLite files are never bypassed.
  const appRoot = process.env.APP_ROOT || envVars.APP_ROOT || process.cwd()
  const configured = process.env.DB_DATABASE_PATH || envVars.DB_DATABASE_PATH || process.env.DB_DATABASE || envVars.DB_DATABASE
  return sqliteFilePath(configured, appRoot)
}

async function shouldEmitTsJobsMigration(): Promise<boolean> {
  const envFmt = process.env.DB_MIGRATIONS_FORMAT?.trim().toLowerCase()
  if (envFmt === 'ts' || envFmt === 'typescript' || envFmt === 'schema')
    return true
  if (envFmt === 'sql')
    return false

  try {
    const { config, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})
    return (config?.database as { migrationsFormat?: string } | undefined)?.migrationsFormat?.toLowerCase() === 'ts'
  }
  catch {
    return false
  }
}

export function buildJobsMigrationTs(): string {
  return `import { Schema } from '@stacksjs/database'

export default async () => {
  await Schema.create('jobs', (table) => {
    table.id()
    table.string('queue').default('default')
    table.longText('payload')
    table.integer('attempts').default(0)
    table.integer('reserved_at').nullable()
    table.integer('available_at').nullable()
    table.timestamps()
  })

  await Schema.create('failed_jobs', (table) => {
    table.id()
    table.string('uuid')
    table.string('connection')
    table.string('queue')
    table.longText('payload')
    table.longText('exception')
    table.integer('attempts').nullable()
    table.integer('max_attempts').nullable()
    table.integer('duration_ms').nullable()
    table.timestamp('failed_at').useCurrent()
    table.timestamps()
  })

  await Schema.create('job_batches', (table) => {
    table.string('id').primary()
    table.string('name').default('')
    table.integer('total_jobs').default(0)
    table.integer('pending_jobs').default(0)
    table.integer('failed_jobs').default(0)
    table.longText('failed_job_ids')
    table.longText('options').nullable()
    table.timestamp('cancelled_at').nullable()
    table.timestamp('created_at').useCurrent()
    table.timestamp('finished_at').nullable()
    table.longText('then_handler').nullable()
    table.longText('catch_handler').nullable()
    table.longText('finally_handler').nullable()
  })

  await Schema.create('dead_letter_jobs', (table) => {
    table.id()
    table.string('uuid')
    table.string('connection')
    table.string('queue')
    table.longText('payload')
    table.longText('exception')
    table.string('reason')
    table.integer('total_failures').default(1)
    table.timestamp('first_failed_at').nullable()
    table.timestamp('last_failed_at').nullable()
    table.timestamp('dead_lettered_at').useCurrent()
  })

  await Schema.create('job_quarantine', (table) => {
    table.id()
    table.string('job_name')
    table.string('payload_hash', 64)
    table.integer('failure_count').default(0)
    table.timestamp('window_start').useCurrent()
    table.timestamp('quarantined_at').nullable()
    table.unique(['job_name', 'payload_hash'])
  })

  await Schema.create('queue_circuit_state', (table) => {
    table.string('queue_name').primary()
    table.integer('success_count').default(0)
    table.integer('failure_count').default(0)
    table.timestamp('window_start').useCurrent()
    table.timestamp('paused_at').nullable()
    table.timestamp('resume_at').nullable()
  })

  await Schema.create('job_idempotency', (table) => {
    table.id()
    table.string('idempotency_key').unique()
    table.string('job_name')
    table.string('queue').default('default')
    table.timestamp('dispatched_at').useCurrent()
  })
}
`
}

async function jobsTableExists(): Promise<boolean> {
  const driver = resolvedDatabaseDriver()

  if (driver === 'sqlite') {
    const sqlitePath = getDatabasePath()
    if (!existsSync(sqlitePath))
      return false
    try {
      const sqlite = new Database(sqlitePath)
      const result = sqlite.query(`SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'`).get()
      sqlite.close()
      return result !== null
    }
    catch {
      return false
    }
  }

  try {
    const { db } = await import('../utils')
    await db.selectFrom('jobs').select('id').limit(1).execute()
    return true
  }
  catch {
    return false
  }
}

async function ensureQueueSupportTables(driver: string): Promise<void> {
  const sqliteStatements = [
    `CREATE TABLE IF NOT EXISTS dead_letter_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT NOT NULL,
      connection TEXT NOT NULL,
      queue TEXT NOT NULL,
      payload TEXT NOT NULL,
      exception TEXT NOT NULL,
      reason TEXT NOT NULL,
      total_failures INTEGER NOT NULL DEFAULT 1,
      first_failed_at DATETIME,
      last_failed_at DATETIME,
      dead_lettered_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS job_quarantine (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_name TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      failure_count INTEGER NOT NULL DEFAULT 0,
      window_start DATETIME DEFAULT CURRENT_TIMESTAMP,
      quarantined_at DATETIME,
      UNIQUE(job_name, payload_hash)
    )`,
    `CREATE TABLE IF NOT EXISTS queue_circuit_state (
      queue_name TEXT PRIMARY KEY,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      window_start DATETIME DEFAULT CURRENT_TIMESTAMP,
      paused_at DATETIME,
      resume_at DATETIME
    )`,
    `CREATE TABLE IF NOT EXISTS job_idempotency (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key TEXT NOT NULL UNIQUE,
      job_name TEXT NOT NULL,
      queue TEXT NOT NULL DEFAULT 'default',
      dispatched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  ]

  if (driver === 'sqlite') {
    const sqlite = new Database(getDatabasePath())
    for (const statement of sqliteStatements)
      sqlite.run(statement)
    sqlite.close()
    return
  }

  const mysqlStatements = [
    `CREATE TABLE IF NOT EXISTS dead_letter_jobs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      uuid VARCHAR(255) NOT NULL,
      connection VARCHAR(255) NOT NULL,
      queue VARCHAR(255) NOT NULL,
      payload LONGTEXT NOT NULL,
      exception LONGTEXT NOT NULL,
      reason VARCHAR(64) NOT NULL,
      total_failures INT NOT NULL DEFAULT 1,
      first_failed_at TIMESTAMP NULL,
      last_failed_at TIMESTAMP NULL,
      dead_lettered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS job_quarantine (
      id INT AUTO_INCREMENT PRIMARY KEY,
      job_name VARCHAR(255) NOT NULL,
      payload_hash VARCHAR(64) NOT NULL,
      failure_count INT NOT NULL DEFAULT 0,
      window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      quarantined_at TIMESTAMP NULL,
      UNIQUE KEY job_quarantine_unique (job_name, payload_hash)
    )`,
    `CREATE TABLE IF NOT EXISTS queue_circuit_state (
      queue_name VARCHAR(255) PRIMARY KEY,
      success_count INT NOT NULL DEFAULT 0,
      failure_count INT NOT NULL DEFAULT 0,
      window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      paused_at TIMESTAMP NULL,
      resume_at TIMESTAMP NULL
    )`,
    `CREATE TABLE IF NOT EXISTS job_idempotency (
      id INT AUTO_INCREMENT PRIMARY KEY,
      idempotency_key VARCHAR(255) NOT NULL,
      job_name VARCHAR(255) NOT NULL,
      queue VARCHAR(255) NOT NULL DEFAULT 'default',
      dispatched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY job_idempotency_key_unique (idempotency_key)
    )`,
  ]

  const postgresStatements = [
    `CREATE TABLE IF NOT EXISTS dead_letter_jobs (
      id SERIAL PRIMARY KEY,
      uuid VARCHAR(255) NOT NULL,
      connection VARCHAR(255) NOT NULL,
      queue VARCHAR(255) NOT NULL,
      payload TEXT NOT NULL,
      exception TEXT NOT NULL,
      reason VARCHAR(64) NOT NULL,
      total_failures INTEGER NOT NULL DEFAULT 1,
      first_failed_at TIMESTAMP,
      last_failed_at TIMESTAMP,
      dead_lettered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS job_quarantine (
      id SERIAL PRIMARY KEY,
      job_name VARCHAR(255) NOT NULL,
      payload_hash VARCHAR(64) NOT NULL,
      failure_count INTEGER NOT NULL DEFAULT 0,
      window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      quarantined_at TIMESTAMP,
      UNIQUE (job_name, payload_hash)
    )`,
    `CREATE TABLE IF NOT EXISTS queue_circuit_state (
      queue_name VARCHAR(255) PRIMARY KEY,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      paused_at TIMESTAMP,
      resume_at TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS job_idempotency (
      id SERIAL PRIMARY KEY,
      idempotency_key VARCHAR(255) NOT NULL UNIQUE,
      job_name VARCHAR(255) NOT NULL,
      queue VARCHAR(255) NOT NULL DEFAULT 'default',
      dispatched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  ]

  const statements = driver === 'mysql' ? mysqlStatements : postgresStatements
  const { db } = await import('../utils')
  for (const statement of statements)
    await db.unsafe(statement).execute()
}

export async function createJobsMigration(): Promise<Result<MigrationResult[] | string, Error>> {
  try {
    const driver = resolvedDatabaseDriver()
    if (['sqlite', 'mysql', 'postgres'].includes(driver)) {
      const hasBeenMigrated = hasJobsMigrationBeenCreated()

      if (!hasBeenMigrated) {
        // Generate SQL based on driver
        let migrationContent = ''

        if (driver === 'sqlite') {
          migrationContent = `-- Create jobs table
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  queue TEXT NOT NULL DEFAULT 'default',
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  reserved_at INTEGER,
  available_at INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME
);

-- Create failed_jobs table
CREATE TABLE IF NOT EXISTS failed_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL,
  connection TEXT NOT NULL,
  queue TEXT NOT NULL,
  payload TEXT NOT NULL,
  exception TEXT NOT NULL,
  attempts INTEGER,
  max_attempts INTEGER,
  duration_ms INTEGER,
  failed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME
);

-- Create job_batches table
-- then_handler / catch_handler / finally_handler columns persist
-- the terminal handlers across worker restarts
-- (stacksjs/stacks#1883). Each holds JSON for one
-- PersistentBatchHandler. Nullable so callers that only use the
-- in-memory then(fn) API does not need to populate them.
CREATE TABLE IF NOT EXISTS job_batches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  total_jobs INTEGER NOT NULL DEFAULT 0,
  pending_jobs INTEGER NOT NULL DEFAULT 0,
  failed_jobs INTEGER NOT NULL DEFAULT 0,
  failed_job_ids TEXT NOT NULL DEFAULT '[]',
  options TEXT,
  cancelled_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME,
  then_handler TEXT,
  catch_handler TEXT,
  finally_handler TEXT
);

-- Dead-letter queue (stacksjs/stacks#1885). Jobs that have already
-- been retried and failed again land here instead of cycling back
-- through the queue. \`reason\` distinguishes "repeat-failure" from
-- "poison-detected" / "circuit-broken" for operator triage.
CREATE TABLE IF NOT EXISTS dead_letter_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL,
  connection TEXT NOT NULL,
  queue TEXT NOT NULL,
  payload TEXT NOT NULL,
  exception TEXT NOT NULL,
  reason TEXT NOT NULL,
  total_failures INTEGER NOT NULL DEFAULT 1,
  first_failed_at DATETIME,
  last_failed_at DATETIME,
  dead_lettered_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Poison-message quarantine (stacksjs/stacks#1885). Tracks
-- failure counts per (jobName + payload-hash) over a rolling
-- window. When the count breaches the configured threshold, new
-- dispatches of that exact job+payload combination go directly to
-- the DLQ instead of the queue.
CREATE TABLE IF NOT EXISTS job_quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_name TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  failure_count INTEGER NOT NULL DEFAULT 0,
  window_start DATETIME DEFAULT CURRENT_TIMESTAMP,
  quarantined_at DATETIME,
  UNIQUE(job_name, payload_hash)
);

-- Per-queue circuit-breaker state (stacksjs/stacks#1885). Tracks
-- success/failure counts in a rolling window so the worker can
-- pause a queue with a sustained high failure rate. Reads + writes
-- are best-effort; a missing row means "not tripped".
CREATE TABLE IF NOT EXISTS queue_circuit_state (
  queue_name TEXT PRIMARY KEY,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  window_start DATETIME DEFAULT CURRENT_TIMESTAMP,
  paused_at DATETIME,
  resume_at DATETIME
);

-- Dispatch idempotency (stacksjs/stacks#1872). The unique business key is
-- claimed before a queue push and released if the driver rejects it.
CREATE TABLE IF NOT EXISTS job_idempotency (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  job_name TEXT NOT NULL,
  queue TEXT NOT NULL DEFAULT 'default',
  dispatched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`
        }
        else if (driver === 'mysql') {
          migrationContent = `-- Create jobs table
CREATE TABLE IF NOT EXISTS jobs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  queue VARCHAR(255) NOT NULL DEFAULT 'default',
  payload LONGTEXT NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  reserved_at INT UNSIGNED NULL,
  available_at INT UNSIGNED NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL
);

-- Create failed_jobs table
CREATE TABLE IF NOT EXISTS failed_jobs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(255) NOT NULL,
  connection VARCHAR(255) NOT NULL,
  queue VARCHAR(255) NOT NULL,
  payload LONGTEXT NOT NULL,
  exception LONGTEXT NOT NULL,
  attempts INT NULL,
  max_attempts INT NULL,
  duration_ms INT NULL,
  failed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL
);

-- Create job_batches table
-- then_handler / catch_handler / finally_handler persist
-- terminal handlers across worker restarts (stacksjs/stacks#1883).
CREATE TABLE IF NOT EXISTS job_batches (
  id VARCHAR(255) PRIMARY KEY,
  name VARCHAR(255) NOT NULL DEFAULT '',
  total_jobs INT NOT NULL DEFAULT 0,
  pending_jobs INT NOT NULL DEFAULT 0,
  failed_jobs INT NOT NULL DEFAULT 0,
  failed_job_ids LONGTEXT NOT NULL,
  options LONGTEXT,
  cancelled_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMP NULL,
  then_handler LONGTEXT,
  catch_handler LONGTEXT,
  finally_handler LONGTEXT
);

-- DLQ + poison-quarantine + circuit-breaker (stacksjs/stacks#1885)
CREATE TABLE IF NOT EXISTS dead_letter_jobs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(255) NOT NULL,
  connection VARCHAR(255) NOT NULL,
  queue VARCHAR(255) NOT NULL,
  payload LONGTEXT NOT NULL,
  exception LONGTEXT NOT NULL,
  reason VARCHAR(64) NOT NULL,
  total_failures INT NOT NULL DEFAULT 1,
  first_failed_at TIMESTAMP NULL,
  last_failed_at TIMESTAMP NULL,
  dead_lettered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS job_quarantine (
  id INT AUTO_INCREMENT PRIMARY KEY,
  job_name VARCHAR(255) NOT NULL,
  payload_hash VARCHAR(64) NOT NULL,
  failure_count INT NOT NULL DEFAULT 0,
  window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  quarantined_at TIMESTAMP NULL,
  UNIQUE KEY job_quarantine_unique (job_name, payload_hash)
);

CREATE TABLE IF NOT EXISTS queue_circuit_state (
  queue_name VARCHAR(255) PRIMARY KEY,
  success_count INT NOT NULL DEFAULT 0,
  failure_count INT NOT NULL DEFAULT 0,
  window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  paused_at TIMESTAMP NULL,
  resume_at TIMESTAMP NULL
);

CREATE TABLE IF NOT EXISTS job_idempotency (
  id INT AUTO_INCREMENT PRIMARY KEY,
  idempotency_key VARCHAR(255) NOT NULL,
  job_name VARCHAR(255) NOT NULL,
  queue VARCHAR(255) NOT NULL DEFAULT 'default',
  dispatched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY job_idempotency_key_unique (idempotency_key)
);
`
        }
        else if (driver === 'postgres') {
          migrationContent = `-- Create jobs table
CREATE TABLE IF NOT EXISTS jobs (
  id SERIAL PRIMARY KEY,
  queue VARCHAR(255) NOT NULL DEFAULT 'default',
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  reserved_at INTEGER,
  available_at INTEGER,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP
);

-- Create failed_jobs table
CREATE TABLE IF NOT EXISTS failed_jobs (
  id SERIAL PRIMARY KEY,
  uuid VARCHAR(255) NOT NULL,
  connection VARCHAR(255) NOT NULL,
  queue VARCHAR(255) NOT NULL,
  payload TEXT NOT NULL,
  exception TEXT NOT NULL,
  attempts INTEGER,
  max_attempts INTEGER,
  duration_ms INTEGER,
  failed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP
);

-- Create job_batches table
-- then_handler / catch_handler / finally_handler persist
-- terminal handlers across worker restarts (stacksjs/stacks#1883).
CREATE TABLE IF NOT EXISTS job_batches (
  id VARCHAR(255) PRIMARY KEY,
  name VARCHAR(255) NOT NULL DEFAULT '',
  total_jobs INTEGER NOT NULL DEFAULT 0,
  pending_jobs INTEGER NOT NULL DEFAULT 0,
  failed_jobs INTEGER NOT NULL DEFAULT 0,
  failed_job_ids TEXT NOT NULL DEFAULT '[]',
  options TEXT,
  cancelled_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMP,
  then_handler TEXT,
  catch_handler TEXT,
  finally_handler TEXT
);

-- DLQ + poison-quarantine + circuit-breaker (stacksjs/stacks#1885)
CREATE TABLE IF NOT EXISTS dead_letter_jobs (
  id SERIAL PRIMARY KEY,
  uuid VARCHAR(255) NOT NULL,
  connection VARCHAR(255) NOT NULL,
  queue VARCHAR(255) NOT NULL,
  payload TEXT NOT NULL,
  exception TEXT NOT NULL,
  reason VARCHAR(64) NOT NULL,
  total_failures INTEGER NOT NULL DEFAULT 1,
  first_failed_at TIMESTAMP,
  last_failed_at TIMESTAMP,
  dead_lettered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS job_quarantine (
  id SERIAL PRIMARY KEY,
  job_name VARCHAR(255) NOT NULL,
  payload_hash VARCHAR(64) NOT NULL,
  failure_count INTEGER NOT NULL DEFAULT 0,
  window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  quarantined_at TIMESTAMP,
  UNIQUE (job_name, payload_hash)
);

CREATE TABLE IF NOT EXISTS queue_circuit_state (
  queue_name VARCHAR(255) PRIMARY KEY,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  paused_at TIMESTAMP,
  resume_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS job_idempotency (
  id SERIAL PRIMARY KEY,
  idempotency_key VARCHAR(255) NOT NULL UNIQUE,
  job_name VARCHAR(255) NOT NULL,
  queue VARCHAR(255) NOT NULL DEFAULT 'default',
  dispatched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`
        }

        const timestamp = new Date().getTime().toString()
        const useTs = await shouldEmitTsJobsMigration()
        const migrationFileName = `${timestamp}-create-jobs-table.${useTs ? 'ts' : 'sql'}`
        const migrationsPath = getMigrationsPath()

        // Ensure migrations directory exists
        if (!existsSync(migrationsPath)) {
          mkdirSync(migrationsPath, { recursive: true })
        }

        const migrationFilePath = join(migrationsPath, migrationFileName)
        writeFileSync(migrationFilePath, useTs ? buildJobsMigrationTs() : migrationContent)

        console.log('✓ Created jobs migration file')
      }
      else {
        console.log('✓ Jobs migration file already exists')
      }

      // Now run the migration if tables don't exist
      const tablesExist = await jobsTableExists()

      if (!tablesExist) {
        console.log('  Running migration...')

        // Check if SQLite driver is active - use SQLite directly
        const sqlitePath = getDatabasePath()
        if (driver === 'sqlite') {
          const sqlite = new Database(sqlitePath)

          sqlite.run(`CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            queue TEXT NOT NULL DEFAULT 'default',
            payload TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            reserved_at INTEGER,
            available_at INTEGER,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME
          )`)

          sqlite.run(`CREATE TABLE IF NOT EXISTS failed_jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            uuid TEXT NOT NULL,
            connection TEXT NOT NULL,
            queue TEXT NOT NULL,
            payload TEXT NOT NULL,
            exception TEXT NOT NULL,
            attempts INTEGER,
            max_attempts INTEGER,
            duration_ms INTEGER,
            failed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME
          )`)

          sqlite.close()
        }
        else if (driver === 'mysql') {
          const { db } = await import('../utils')
          await db.unsafe(`CREATE TABLE IF NOT EXISTS jobs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            queue VARCHAR(255) NOT NULL DEFAULT 'default',
            payload LONGTEXT NOT NULL,
            attempts INT NOT NULL DEFAULT 0,
            reserved_at INT UNSIGNED NULL,
            available_at INT UNSIGNED NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL
          )`).execute()

          await db.unsafe(`CREATE TABLE IF NOT EXISTS failed_jobs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            uuid VARCHAR(255) NOT NULL,
            connection VARCHAR(255) NOT NULL,
            queue VARCHAR(255) NOT NULL,
            payload LONGTEXT NOT NULL,
            exception LONGTEXT NOT NULL,
            attempts INT NULL,
            max_attempts INT NULL,
            duration_ms INT NULL,
            failed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL
          )`).execute()
        }
        else if (driver === 'postgres') {
          const { db } = await import('../utils')
          await db.unsafe(`CREATE TABLE IF NOT EXISTS jobs (
            id SERIAL PRIMARY KEY,
            queue VARCHAR(255) NOT NULL DEFAULT 'default',
            payload TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            reserved_at INTEGER,
            available_at INTEGER,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP
          )`).execute()

          await db.unsafe(`CREATE TABLE IF NOT EXISTS failed_jobs (
            id SERIAL PRIMARY KEY,
            uuid VARCHAR(255) NOT NULL,
            connection VARCHAR(255) NOT NULL,
            queue VARCHAR(255) NOT NULL,
            payload TEXT NOT NULL,
            exception TEXT NOT NULL,
            attempts INTEGER,
            max_attempts INTEGER,
            duration_ms INTEGER,
            failed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP
          )`).execute()
        }

        console.log('✓ Jobs and failed_jobs tables created')
      }
      else {
        console.log('✓ Jobs tables already exist')
      }

      // Create job_batches table if it doesn't exist
      const batchesExist = await jobBatchesTableExists()

      if (!batchesExist) {
        console.log('  Creating job_batches table...')

        const sqlitePath = getDatabasePath()
        if (driver === 'sqlite') {
          const sqlite = new Database(sqlitePath)

          sqlite.run(`CREATE TABLE IF NOT EXISTS job_batches (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            total_jobs INTEGER NOT NULL DEFAULT 0,
            pending_jobs INTEGER NOT NULL DEFAULT 0,
            failed_jobs INTEGER NOT NULL DEFAULT 0,
            failed_job_ids TEXT NOT NULL DEFAULT '[]',
            options TEXT,
            cancelled_at DATETIME,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            finished_at DATETIME,
            then_handler TEXT,
            catch_handler TEXT,
            finally_handler TEXT
          )`)

          sqlite.close()
        }
        else if (driver === 'mysql') {
          const { db } = await import('../utils')
          await db.unsafe(`CREATE TABLE IF NOT EXISTS job_batches (
            id VARCHAR(255) PRIMARY KEY,
            name VARCHAR(255) NOT NULL DEFAULT '',
            total_jobs INT NOT NULL DEFAULT 0,
            pending_jobs INT NOT NULL DEFAULT 0,
            failed_jobs INT NOT NULL DEFAULT 0,
            failed_job_ids LONGTEXT NOT NULL,
            options LONGTEXT,
            cancelled_at TIMESTAMP NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            finished_at TIMESTAMP NULL,
            then_handler LONGTEXT,
            catch_handler LONGTEXT,
            finally_handler LONGTEXT
          )`).execute()
        }
        else if (driver === 'postgres') {
          const { db } = await import('../utils')
          await db.unsafe(`CREATE TABLE IF NOT EXISTS job_batches (
            id VARCHAR(255) PRIMARY KEY,
            name VARCHAR(255) NOT NULL DEFAULT '',
            total_jobs INTEGER NOT NULL DEFAULT 0,
            pending_jobs INTEGER NOT NULL DEFAULT 0,
            failed_jobs INTEGER NOT NULL DEFAULT 0,
            failed_job_ids TEXT NOT NULL DEFAULT '[]',
            options TEXT,
            cancelled_at TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            finished_at TIMESTAMP,
            then_handler TEXT,
            catch_handler TEXT,
            finally_handler TEXT
          )`).execute()
        }

        console.log('✓ job_batches table created')
      }
      else {
        console.log('✓ job_batches table already exists')
      }

      await ensureQueueSupportTables(driver)
      console.log('✓ Queue safeguard tables ready')
    }

    // `Result` is invariant in its success type, so the literal has to be
    // widened to the union this function declares.
    return ok<string | MigrationResult[], Error>('Migration created and executed.')
  }
  catch (error) {
    return err(error instanceof Error ? error : new Error(String(error)))
  }
}
