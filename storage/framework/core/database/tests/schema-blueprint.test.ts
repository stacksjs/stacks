import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  activitiesTableSql,
  auditMigrationLedger,
  auditMissingTables,
  Blueprint,
  compileBlueprint,
  compileTypeScriptMigrationSql,
  defineMigration,
  duplicateMigrationOrdinals,
  executeTypeScriptMigration,
  extractDownStatements,
  findMigrationFilePath,
  inferReferencedTable,
  isMigrationFile,
  isTypeScriptMigrationFile,
  loadTypeScriptMigration,
  pretend,
  rawSql,
  reconcileMigrationLedger,
  recordSchemaSql,
  runWithSchemaContext,
  Schema,
  sqlHelpers,
  type SchemaSqlExecutor,
} from '../src'
import { notificationDeliveriesTableSql, notificationsTableSql } from '../src/notification-tables'

const tempDirs: string[] = []
const databaseEntryUrl = pathToFileURL(resolve(import.meta.dir, '../src/index.ts')).href

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** Minimal `SchemaSqlExecutor` backed by a real in-memory or file `bun:sqlite` DB. */
function sqliteExecutor(sqlite: Database): SchemaSqlExecutor & {
  transaction: <T>(fn: (tx: SchemaSqlExecutor) => Promise<T>) => Promise<T>
} {
  const exec: SchemaSqlExecutor = {
    unsafe(sql: string, params?: unknown[]) {
      return {
        async execute() {
          const trimmed = sql.trim()
          if (/^(?:SELECT|PRAGMA\s+table_info|PRAGMA\s+index_list|PRAGMA\s+index_info|PRAGMA\s+foreign_key_list)\b/i.test(trimmed)) {
            const stmt = sqlite.query(sql)
            return params?.length ? stmt.all(...(params as any[])) : stmt.all()
          }
          if (params?.length) {
            sqlite.query(sql).run(...(params as any[]))
          }
          else {
            sqlite.exec(sql)
          }
          return []
        },
      }
    },
  }

  return {
    ...exec,
    async transaction<T>(fn: (tx: SchemaSqlExecutor) => Promise<T>): Promise<T> {
      sqlite.exec('BEGIN')
      try {
        const result = await fn(exec)
        sqlite.exec('COMMIT')
        return result
      }
      catch (error) {
        if (sqlite.inTransaction)
          sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Blueprint & Schema SQL compilation', () => {
  it('compiles a full Laravel-style CREATE TABLE across sqlite, postgres, and mysql', () => {
    const bp = new Blueprint('invoices', 'create')
    bp.id()
    bp.foreignId('user_id').constrained().cascadeOnDelete()
    bp.string('number', 64).unique()
    bp.integer('amount_cents')
    bp.decimal('tax_rate', 5, 4).default(0)
    bp.boolean('is_paid').default(false)
    bp.enum('status', ['draft', 'open', 'paid', 'void']).default('draft')
    bp.json('metadata').nullable()
    bp.timestamp('paid_at').nullable()
    bp.timestamps()
    bp.softDeletes()
    bp.index(['user_id', 'status'])

    const sqliteSql = compileBlueprint(bp, 'sqlite')
    expect(sqliteSql).toHaveLength(2)
    expect(sqliteSql[0]).toContain('CREATE TABLE "invoices"')
    expect(sqliteSql[0]).toContain('"id" INTEGER PRIMARY KEY AUTOINCREMENT')
    expect(sqliteSql[0]).toContain('"user_id" INTEGER NOT NULL')
    expect(sqliteSql[0]).toContain('"number" VARCHAR(64) NOT NULL UNIQUE')
    expect(sqliteSql[0]).toContain('"is_paid" BOOLEAN NOT NULL DEFAULT 0')
    expect(sqliteSql[0]).toContain('"status" VARCHAR(255) NOT NULL DEFAULT \'draft\' CHECK ("status" IN (\'draft\', \'open\', \'paid\', \'void\'))')
    expect(sqliteSql[0]).toContain('"metadata" TEXT')
    expect(sqliteSql[0]).toContain('"created_at" DATETIME DEFAULT CURRENT_TIMESTAMP')
    expect(sqliteSql[0]).toContain('"deleted_at" DATETIME')
    expect(sqliteSql[0]).toContain('FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE')
    expect(sqliteSql[1]).toBe('CREATE INDEX "invoices_user_id_status_index" ON "invoices" ("user_id", "status")')

    const pgSql = compileBlueprint(bp, 'postgres')
    expect(pgSql[0]).toContain('"id" BIGSERIAL PRIMARY KEY')
    expect(pgSql[0]).toContain('"user_id" BIGINT NOT NULL')
    expect(pgSql[0]).toContain('"is_paid" BOOLEAN NOT NULL DEFAULT FALSE')
    expect(pgSql[0]).toContain('"metadata" JSON')
    expect(pgSql[0]).toContain('CONSTRAINT "invoices_user_id_foreign" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE')

    const mysqlSql = compileBlueprint(bp, 'mysql')
    expect(mysqlSql[0]).toContain('CREATE TABLE `invoices`')
    expect(mysqlSql[0]).toContain('`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY')
    expect(mysqlSql[0]).toContain('`user_id` BIGINT UNSIGNED NOT NULL')
    expect(mysqlSql[0]).toContain('`is_paid` TINYINT(1) NOT NULL DEFAULT 0')
    expect(mysqlSql[0]).toContain('`status` ENUM(\'draft\', \'open\', \'paid\', \'void\') NOT NULL DEFAULT \'draft\'')
    expect(mysqlSql[1]).toBe('CREATE INDEX `invoices_user_id_status_index` ON `invoices` (`user_id`, `status`)')
  })

  it('infers plural referenced table names for foreignId().constrained()', () => {
    expect(inferReferencedTable('user_id')).toBe('users')
    expect(inferReferencedTable('category_id')).toBe('categories')
    expect(inferReferencedTable('organization_uuid')).toBe('organizations')
  })

  it('compiles morphs, uuid/ulid, rawSql defaults, and createIfNotExists', async () => {
    const sql = await Schema.toSql('postgres', async () => {
      await Schema.createIfNotExists('comments', (table) => {
        table.uuid('id').primary()
        table.ulid('trace_id').unique('comments_trace_unique')
        table.morphs('commentable')
        table.text('body')
        table.timestampTz('published_at').default(rawSql('NOW()'))
      })
    })

    expect(sql[0]).toContain('CREATE TABLE IF NOT EXISTS "comments"')
    expect(sql[0]).toContain('"id" UUID NOT NULL PRIMARY KEY')
    expect(sql[0]).toContain('"trace_id" CHAR(26) NOT NULL')
    expect(sql[0]).toContain('"commentable_type" VARCHAR(255) NOT NULL')
    expect(sql[0]).toContain('"commentable_id" BIGINT NOT NULL')
    expect(sql[0]).toContain('"published_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()')
    expect(sql[1]).toBe('CREATE UNIQUE INDEX "comments_trace_unique" ON "comments" ("trace_id")')
    expect(sql[2]).toBe('CREATE INDEX "comments_commentable_type_commentable_id_index" ON "comments" ("commentable_type", "commentable_id")')
  })

  it('compiles ALTER TABLE operations safely for SQLite, Postgres, and MySQL', async () => {
    const sqliteSql = await recordSchemaSql('sqlite', () => {
      Schema.table('posts', (table) => {
        table.string('slug').unique()
        table.foreignId('category_id').nullable().constrained().nullOnDelete()
        table.renameColumn('body', 'content')
        table.dropColumn('legacy_flag')
        table.dropIndex(['author_id'])
      })
    })

    // SQLite rejects inline UNIQUE on ADD COLUMN, so it emits a separate unique index,
    // and inlines REFERENCES onto ADD COLUMN.
    expect(sqliteSql).toEqual([
      'ALTER TABLE "posts" ADD COLUMN "slug" VARCHAR(255) NOT NULL',
      'CREATE UNIQUE INDEX "posts_slug_unique" ON "posts" ("slug")',
      'ALTER TABLE "posts" ADD COLUMN "category_id" INTEGER REFERENCES "categories" ("id") ON DELETE SET NULL',
      'ALTER TABLE "posts" RENAME COLUMN "body" TO "content"',
      'ALTER TABLE "posts" DROP COLUMN "legacy_flag"',
      'DROP INDEX IF EXISTS "posts_author_id_index"',
    ])

    const pgSql = await recordSchemaSql('postgres', () => {
      Schema.table('posts', (table) => {
        table.string('title', 500).nullable().comment('Post heading').change()
        table.dropForeign(['user_id'])
      })
    })

    expect(pgSql).toEqual([
      'ALTER TABLE "posts" ALTER COLUMN "title" TYPE VARCHAR(500)',
      'ALTER TABLE "posts" ALTER COLUMN "title" DROP NOT NULL',
      'COMMENT ON COLUMN "posts"."title" IS \'Post heading\'',
      'ALTER TABLE "posts" DROP CONSTRAINT IF EXISTS "posts_user_id_foreign"',
    ])

    const mysqlSql = await recordSchemaSql('mysql', () => {
      Schema.table('posts', (table) => {
        table.string('summary').nullable().after('title')
        table.dropIndex(['author_id'])
        table.dropForeign(['user_id'])
      })
    })

    expect(mysqlSql).toEqual([
      'ALTER TABLE `posts` ADD COLUMN `summary` VARCHAR(255) AFTER `title`',
      'ALTER TABLE `posts` DROP INDEX `posts_author_id_index`',
      'ALTER TABLE `posts` DROP FOREIGN KEY `posts_user_id_foreign`',
    ])
  })

  it('captures Schema operations under DB.pretend() without touching a database', async () => {
    const queries = await pretend(async () => {
      await Schema.create('widgets', (table) => {
        table.id()
        table.string('name')
      })
      await Schema.rename('widgets', 'gadgets')
      await Schema.dropIfExists('gadgets')
    })

    expect(queries.map(q => q.sql)).toEqual([
      'CREATE TABLE "widgets" (\n  "id" INTEGER PRIMARY KEY AUTOINCREMENT,\n  "name" VARCHAR(255) NOT NULL\n)',
      'ALTER TABLE "widgets" RENAME TO "gadgets"',
      'DROP TABLE IF EXISTS "gadgets"',
    ])
  })
})

describe('TypeScript migrations — execution, ledger, and no down() required', () => {
  it('identifies runnable .ts and .sql migration files accurately', () => {
    expect(isTypeScriptMigrationFile('1789486699000-create-invoices-table.ts')).toBe(true)
    expect(isTypeScriptMigrationFile('types.d.ts')).toBe(false)
    expect(isTypeScriptMigrationFile('invoices.test.ts')).toBe(false)
    expect(isTypeScriptMigrationFile('invoices.spec.ts')).toBe(false)
    expect(isTypeScriptMigrationFile('0001-create-users.sql')).toBe(false)

    expect(isMigrationFile('1789486699000-create-invoices-table.ts')).toBe(true)
    expect(isMigrationFile('0001-create-users.sql')).toBe(true)
    expect(isMigrationFile('notes.md')).toBe(false)
  })

  it('captures data-only handlers without running writes and rejects unsupported schema APIs', async () => {
    const dir = makeTempDir('stacks-ts-data-')
    const data = join(dir, 'data.ts')
    writeFileSync(data, `export default async ({ db }) => {
      await db.unsafe('UPDATE non_existent_fixture SET value = 1').execute()
    }`)
    expect(await compileTypeScriptMigrationSql(data, 'sqlite')).toEqual([])

    const unsupported = join(dir, 'unsupported.ts')
    writeFileSync(unsupported, "export default async ({ db }) => db.schema.createTable('teams').execute()")
    await expect(compileTypeScriptMigrationSql(unsupported, 'sqlite')).rejects.toThrow('db.schema')
  })

  it('executes zero-wrapper default functions, top-level await, defineMigration(fn), and legacy up() exports against real SQLite', async () => {
    const dir = makeTempDir('stacks-ts-mig-')
    const sqlite = new Database(':memory:')
    const exec = sqliteExecutor(sqlite)

    // 1. Direct default function — NO up() or down() wrapper!
    const file1 = join(dir, '0000000001-create-accounts-table.ts')
    writeFileSync(file1, `
import { Schema } from '${databaseEntryUrl}'

export default async () => {
  await Schema.create('accounts', (table) => {
    table.id()
    table.string('email').unique()
    table.string('name')
    table.boolean('active').default(true)
    table.timestamps()
  })
}
`)

    // 2. Top-level await — literally ZERO wrapper at all!
    const file2 = join(dir, '0000000002-create-invoices-table.ts')
    writeFileSync(file2, `
import { Schema } from '${databaseEntryUrl}'

await Schema.create('invoices', (table) => {
  table.id()
  table.foreignId('account_id').constrained().cascadeOnDelete()
  table.integer('amount_cents')
  table.string('currency', 3).default('USD')
  table.timestamps()
  table.index(['account_id'])
})
`)

    // 3. defineMigration(async ({ schema }) => ...) without up() wrapper
    const file3 = join(dir, '0000000003-add-status-to-invoices.ts')
    writeFileSync(file3, `
import { defineMigration } from '${databaseEntryUrl}'

export default defineMigration(async ({ schema }) => {
  if (await schema.hasTable('invoices') && !(await schema.hasColumn('invoices', 'status'))) {
    await schema.table('invoices', (table) => {
      table.string('status').default('draft')
      table.softDeletes()
    })
  }
})
`)

    try {
      expect(await compileTypeScriptMigrationSql(file3, 'sqlite')).toEqual([])
      const r1 = await executeTypeScriptMigration(file1, { dialect: 'sqlite', executor: exec, recordInLedger: true, batch: 1 })
      const r2 = await executeTypeScriptMigration(file2, { dialect: 'sqlite', executor: exec, recordInLedger: true, batch: 1 })
      const before = await auditMigrationLedger({ dir, dialect: 'sqlite', run: async sql => sqlite.query(sql).all() as Record<string, unknown>[] })
      expect(before.behind).toBe(true)
      expect(before.entries.find(entry => entry.file.endsWith('add-status-to-invoices.ts'))?.status).toBe('pending')
      const r3 = await executeTypeScriptMigration(file3, { dialect: 'sqlite', executor: exec, recordInLedger: true, batch: 1 })

      expect(r1.migration).toBe('0000000001-create-accounts-table.ts')
      expect(r2.migration).toBe('0000000002-create-invoices-table.ts')
      expect(r3.migration).toBe('0000000003-add-status-to-invoices.ts')

      // Verify actual SQLite schema
      const accountCols = (sqlite.query(`PRAGMA table_info('accounts')`).all() as Array<{ name: string }>).map(c => c.name)
      expect(accountCols).toEqual(['id', 'email', 'name', 'active', 'created_at', 'updated_at'])

      const invoiceCols = (sqlite.query(`PRAGMA table_info('invoices')`).all() as Array<{ name: string }>).map(c => c.name)
      expect(invoiceCols).toEqual(['id', 'account_id', 'amount_cents', 'currency', 'created_at', 'updated_at', 'status', 'deleted_at'])

      // Verify migrations ledger recorded all 3 .ts files with batch = 1
      const ledger = sqlite.query('SELECT migration, batch FROM migrations ORDER BY id').all() as Array<{ migration: string, batch: number }>
      expect(ledger).toEqual([
        { migration: '0000000001-create-accounts-table.ts', batch: 1 },
        { migration: '0000000002-create-invoices-table.ts', batch: 1 },
        { migration: '0000000003-add-status-to-invoices.ts', batch: 1 },
      ])

      // Verify compileTypeScriptMigrationSql compiles BOTH default-fn and top-level-await files cleanly
      const compiledDefault = await compileTypeScriptMigrationSql(file1, 'postgres')
      expect(compiledDefault[0]).toContain('CREATE TABLE "accounts"')
      expect(compiledDefault[0]).toContain('"id" BIGSERIAL PRIMARY KEY')

      const compiledTopLevel = await compileTypeScriptMigrationSql(file2, 'mysql')
      expect(compiledTopLevel[0]).toContain('CREATE TABLE `invoices`')
      expect(compiledTopLevel[0]).toContain('`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY')

      // Verify auditMigrationLedger recognizes .ts migrations (including top-level await) as applied!
      const audit = await auditMigrationLedger({
        dir,
        dialect: 'sqlite',
        run: async (sql) => {
          const rows = sqlite.query(sql).all() as Record<string, unknown>[]
          return rows
        },
        gate: { exclude: new Set(), rewrite: s => s, frameworkRenames: [] },
      })
      const byFile = new Map(audit.entries.map(e => [e.file, e.status]))
      expect(byFile.get('0000000001-create-accounts-table.ts')).toBe('applied')
      expect(byFile.get('0000000002-create-invoices-table.ts')).toBe('applied')
      expect(byFile.get('0000000003-add-status-to-invoices.ts')).toBe('applied')
      expect(audit.orphans).toEqual([])
    }
    finally {
      sqlite.close()
    }
  })

  it('rolls back the entire migration transaction when a top-level await migration throws midway', async () => {
    const dir = makeTempDir('stacks-ts-mig-fail-')
    const sqlite = new Database(':memory:')
    const exec = sqliteExecutor(sqlite)

    const file = join(dir, '0000000001-failing-migration.ts')
    writeFileSync(file, `
import { Schema } from '${databaseEntryUrl}'

await Schema.create('partial_table', (table) => {
  table.id()
})
throw new Error('boom midway')
`)

    try {
      await expect(
        executeTypeScriptMigration(file, { dialect: 'sqlite', executor: exec, recordInLedger: true, batch: 1 }),
      ).rejects.toThrow('boom midway')

      const tables = (sqlite.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_table'`).all() as Array<{ name: string }>)
      expect(tables).toHaveLength(0)

      const ledger = sqlite.query('SELECT migration FROM migrations').all()
      expect(ledger).toHaveLength(0)
    }
    finally {
      sqlite.close()
    }
  })

  it('defineMigration supports a direct function with no up() or down() wrapper', () => {
    const migration = defineMigration(async () => {
      await Schema.create('notes', (table) => {
        table.id()
        table.text('body')
      })
    }, { transaction: false })
    expect(typeof migration).toBe('function')
    expect(migration.transaction).toBe(false)
  })

  it('findMigrationFilePath resolves .ts migrations and in-code table DDL supports inline user FKs', () => {
    const dir = makeTempDir('stacks-ts-find-')
    const file = join(dir, '0000000001-create-invoices-table.ts')
    writeFileSync(file, `export default async () => {}\n`)

    expect(findMigrationFilePath(dir, '0000000001-create-invoices-table.ts')).toBe(file)
    expect(findMigrationFilePath(dir, '0000000001-create-invoices-table')).toBe(file)

    const helpers = sqlHelpers('sqlite')
    expect(notificationsTableSql(helpers, { withUserFk: true })).toContain('REFERENCES users(id) ON DELETE CASCADE')
    expect(notificationDeliveriesTableSql(helpers, { withUserFk: true })).toContain('REFERENCES users(id) ON DELETE CASCADE')
    expect(activitiesTableSql(helpers, { withUserFk: true })).toContain('REFERENCES users(id) ON DELETE CASCADE')
  })

  it('supports .ts migrations across duplicate ordinal checks, ledger reconciliation, missing-table detection, and auto-derived rollbacks', async () => {
    // 1. Duplicate ordinal detection spans .ts and .sql files
    expect(duplicateMigrationOrdinals([
      '0000000001-create-users-table.ts',
      '0000000001-create-posts-table.sql',
      '0000000002-create-tags-table.ts',
    ])).toEqual([
      {
        ordinal: '0000000001',
        files: ['0000000001-create-posts-table.sql', '0000000001-create-users-table.ts'],
      },
    ])

    const dir = makeTempDir('stacks-ts-parity-')
    const sqlite = new Database(':memory:')
    const run = async (sql: string) => sqlite.query(sql).all() as Record<string, unknown>[]
    const file = join(dir, '0000000001-create-widgets-table.ts')
    writeFileSync(file, `
import { Schema } from '${databaseEntryUrl}'

await Schema.create('widgets', (table) => {
  table.id()
  table.string('name')
})
`)

    try {
      // 2. Auto-derived rollback SQL for a zero-wrapper .ts migration (no down() method needed)
      const compiled = (await compileTypeScriptMigrationSql(file, 'sqlite')).join(';\n')
      const down = extractDownStatements(compiled)
      expect(down).toContain('DROP TABLE IF EXISTS "widgets"')

      // 3. Reconciling a stranded .ts migration (table exists, ledger row missing) accepts .ts filenames
      sqlite.exec('CREATE TABLE migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration TEXT NOT NULL UNIQUE, batch INTEGER NOT NULL DEFAULT 1, executed_at TEXT DEFAULT CURRENT_TIMESTAMP)')
      sqlite.exec('CREATE TABLE "widgets" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT NOT NULL)')
      const reconciled = await reconcileMigrationLedger({
        dir,
        dialect: 'sqlite',
        run,
        gate: { exclude: new Set(), rewrite: s => s, frameworkRenames: [] },
      })
      expect(reconciled.recorded).toEqual(['0000000001-create-widgets-table.ts'])
      expect(reconciled.skipped).toEqual([])

      // 4. Dropping the table while the .ts migration is recorded is detected by auditMissingTables
      sqlite.exec('DROP TABLE "widgets"')
      const missing = await auditMissingTables({
        dir,
        dialect: 'sqlite',
        run,
        gate: { exclude: new Set(), rewrite: s => s, frameworkRenames: [] },
      })
      expect(missing.missing).toEqual(['widgets'])
    }
    finally {
      sqlite.close()
    }
  })
})

describe('runDatabaseMigration end-to-end with interleaved .sql and .ts migrations', () => {
  async function runFixture(root: string, databasePath: string, name: string, env: Record<string, string> = {}): Promise<Record<string, any>> {
    const child = Bun.spawn([
      process.execPath,
      `--config=${join(root, 'bunfig.toml')}`,
      '--no-env-file',
      `${import.meta.dir}/fixtures/schema-dump-migrate.ts`,
    ], {
      cwd: root,
      env: {
        ...process.env,
        APP_ENV: 'test',
        FIXTURE_STEP: name,
        DB_CONNECTION: 'sqlite',
        DB_DATABASE_PATH: databasePath,
        STACKS_CANONICAL_FEATURES: '1',
        STACKS_SKIP_FEATURE_TABLES: '1',
        ...env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const line = stdout.trim().split('\n').reverse().find(candidate => candidate.startsWith('{'))
    if (code !== 0 || !line)
      throw new Error(`fixture step ${name} exited ${code}\n${stdout}\n${stderr}`)
    return JSON.parse(line)
  }

  it('runs .sql and .ts migrations in chronological order, records ledger, reports clean status, and supports schema:dump --prune', async () => {
    const root = makeTempDir('stacks-e2e-ts-mig-')
    const migDir = join(root, 'database', 'migrations')
    const dbPath = join(root, 'database', 'app.sqlite')
    mkdirSync(migDir, { recursive: true })
    mkdirSync(join(root, 'storage', 'framework', 'runtime'), { recursive: true })
    writeFileSync(join(root, 'bunfig.toml'), '[test]\n')

    // 001 (.sql): create orgs
    writeFileSync(join(migDir, '0000000001-create-orgs-table.sql'), `-- qb:generated\nCREATE TABLE "orgs" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT NOT NULL);\n`)

    // 002 (.ts): create projects referencing orgs (zero-wrapper default export!)
    writeFileSync(join(migDir, '0000000002-create-projects-table.ts'), `
import { Schema } from '${databaseEntryUrl}'

export default async () => {
  await Schema.create('projects', (table) => {
    table.id()
    table.foreignId('org_id').constrained('orgs').cascadeOnDelete()
    table.string('name')
    table.timestamps()
  })
}
`)

    // 003 (.sql): alter projects (depends on 002 having run!)
    writeFileSync(join(migDir, '0000000003-add-slug-to-projects.sql'), `-- qb:generated\nALTER TABLE "projects" ADD COLUMN "slug" VARCHAR(255);\n`)

    // 004 (.ts): top-level await alter projects using Schema.hasColumn('projects', 'slug') (depends on 003!)
    writeFileSync(join(migDir, '0000000004-add-billing-to-projects.ts'), `
import { Schema } from '${databaseEntryUrl}'

if (await Schema.hasColumn('projects', 'slug')) {
  await Schema.table('projects', (table) => {
    table.string('billing_tier').default('free')
  })
}
`)

    // Before migrate: all 4 pending
    const beforeStatus = await runFixture(root, dbPath, 'status')
    expect(beforeStatus.ok).toBe(true)
    expect(beforeStatus.pending).toEqual([
      '0000000001-create-orgs-table.sql',
      '0000000002-create-projects-table.ts',
      '0000000003-add-slug-to-projects.sql',
      '0000000004-add-billing-to-projects.ts',
    ])

    // First migrate: applies all 4 in exact order
    const first = await runFixture(root, dbPath, 'migrate')
    expect(first.ok).toBe(true)
    expect(first.message).toBe('Applied 4 migrations.')

    // Verify SQLite schema has columns from all 4 files
    const sqlite = new Database(dbPath)
    try {
      const cols = (sqlite.query(`PRAGMA table_info('projects')`).all() as Array<{ name: string }>).map(c => c.name)
      expect(cols).toEqual(['id', 'org_id', 'name', 'created_at', 'updated_at', 'slug', 'billing_tier'])

      const ledger = sqlite.query('SELECT migration, batch FROM migrations ORDER BY migration').all() as Array<{ migration: string, batch: number }>
      expect(ledger).toEqual([
        { migration: '0000000001-create-orgs-table.sql', batch: 1 },
        { migration: '0000000002-create-projects-table.ts', batch: 1 },
        { migration: '0000000003-add-slug-to-projects.sql', batch: 1 },
        { migration: '0000000004-add-billing-to-projects.ts', batch: 1 },
      ])
    }
    finally {
      sqlite.close()
    }

    // Second migrate: idempotent no-op
    const second = await runFixture(root, dbPath, 'migrate')
    expect(second.ok).toBe(true)
    expect(second.message).toBe('Nothing to migrate.')

    // Status after migrate: clean!
    const afterStatus = await runFixture(root, dbPath, 'status')
    expect(afterStatus.ok).toBe(true)
    expect(afterStatus.pending).toEqual([])
    expect(afterStatus.drift).toBe(false)

    // schema:dump --prune prunes both .sql and .ts migrations
    const dump = await runFixture(root, dbPath, 'dump', { FIXTURE_PRUNE: '1' })
    expect(dump.ok).toBe(true)
    expect(dump.prunedMigrations).toEqual([
      '0000000001-create-orgs-table.sql',
      '0000000002-create-projects-table.ts',
      '0000000003-add-slug-to-projects.sql',
      '0000000004-add-billing-to-projects.ts',
    ])
    expect(readdirSync(migDir)).toEqual([])
  })

  it('compiles buildJobsMigrationTs() cleanly into all 7 queue tables in SQLite', async () => {
    const { buildJobsMigrationTs } = await import('../src/custom/jobs')
    const dir = makeTempDir('stacks-jobs-ts-mig-')
    const file = join(dir, '0000000001-create-jobs-table.ts')
    writeFileSync(file, buildJobsMigrationTs().replace("'@stacksjs/database'", `'${databaseEntryUrl}'`))

    const sqlite = new Database(':memory:')
    try {
      await executeTypeScriptMigration(file, {
        dialect: 'sqlite',
        executor: sqliteExecutor(sqlite),
        recordInLedger: true,
        batch: 1,
      })

      const tables = (sqlite.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map(t => t.name)
      expect(tables).toEqual([
        'dead_letter_jobs',
        'failed_jobs',
        'job_batches',
        'job_idempotency',
        'job_quarantine',
        'jobs',
        'migrations',
        'queue_circuit_state',
      ])
    }
    finally {
      sqlite.close()
    }
  })

  it('dumps a SQLite database to readable TypeScript Schema.createIfNotExists and round-trips via loadSchemaDump', async () => {
    const { dumpDatabaseSchema, loadSchemaDump } = await import('../src/schema-dump')
    const dir = makeTempDir('stacks-schema-dump-ts-')
    const sourceDb = join(dir, 'source.sqlite')
    const targetDb = join(dir, 'target.sqlite')
    const dumpPath = join(dir, 'sqlite-schema.ts')

    const sqlite = new Database(sourceDb)
    try {
      sqlite.exec(`
        CREATE TABLE migrations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          migration TEXT NOT NULL UNIQUE,
          batch INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE accounts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email VARCHAR(255) NOT NULL UNIQUE,
          active BOOLEAN NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE invoices (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          total INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_invoices_account_id ON invoices (account_id);
        INSERT INTO migrations (migration, batch) VALUES ('0000000001-create-accounts-table.ts', 1);
      `)
    }
    finally {
      sqlite.close()
    }

    const dumped = await dumpDatabaseSchema({
      dialect: 'sqlite',
      format: 'ts',
      databasePath: sourceDb,
      outputPath: dumpPath,
    })

    expect(dumped.format).toBe('ts')
    expect(dumped.tableCount).toBe(3)
    expect(dumped.migrationCount).toBe(1)
    expect(dumped.sql).toContain("import { Schema } from '@stacksjs/database'")
    expect(dumped.sql).toContain("await Schema.createIfNotExists('accounts', (table) => {")
    expect(dumped.sql).toContain("await Schema.createIfNotExists('invoices', (table) => {")
    expect(dumped.sql).toContain("table.foreign('account_id').references('id').on('accounts').onDelete('cascade')")
    expect(dumped.sql).toContain("migration: '0000000001-create-accounts-table.ts', batch: 1")

    // Re-point `@stacksjs/database` import to the local source entrypoint for isolated test loading
    writeFileSync(dumpPath, dumped.sql.replace("'@stacksjs/database'", `'${databaseEntryUrl}'`))

    const loaded = await loadSchemaDump(dumpPath, { dialect: 'sqlite', databasePath: targetDb })
    expect(loaded.statementsExecuted).toBeGreaterThanOrEqual(4)

    const verify = new Database(targetDb)
    try {
      const tables = (verify.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map(t => t.name)
      expect(tables).toEqual(['accounts', 'invoices', 'migrations'])
      const ledger = verify.query('SELECT migration, batch FROM migrations').all() as Array<{ migration: string, batch: number }>
      expect(ledger).toEqual([{ migration: '0000000001-create-accounts-table.ts', batch: 1 }])
    }
    finally {
      verify.close()
    }
  })

  it('lists SQLite columns via parameterized pragma_table_info without SQL interpolation', async () => {
    const sqlite = new Database(':memory:')
    const observed: Array<{ sql: string, params?: unknown[] }> = []
    const base = sqliteExecutor(sqlite)
    const trackingExecutor: SchemaSqlExecutor = {
      unsafe(sql: string, params?: unknown[]) {
        observed.push({ sql, params })
        return base.unsafe(sql, params)
      },
    }
    try {
      sqlite.exec('CREATE TABLE widgets (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, title TEXT)')
      const { result: columns } = await runWithSchemaContext(
        { mode: 'execute', dialect: 'sqlite', executor: trackingExecutor },
        () => Schema.getColumnListing('widgets'),
      )
      expect(columns).toEqual(['id', 'slug', 'title'])
      expect(observed.at(-1)?.sql).toBe('SELECT name FROM pragma_table_info(?) ORDER BY cid')
      expect(observed.at(-1)?.params).toEqual(['widgets'])

      const { result: injected } = await runWithSchemaContext(
        { mode: 'execute', dialect: 'sqlite', executor: trackingExecutor },
        () => Schema.getColumnListing(`widgets'); DROP TABLE widgets; --`),
      )
      expect(injected).toEqual([])
      const stillThere = sqlite.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'widgets'`).all()
      expect(stillThere).toHaveLength(1)
    }
    finally {
      sqlite.close()
    }
  })

  it('re-evaluates top-level migrations with relative imports and loads newly created sibling migrations', async () => {
    const dir = makeTempDir('stacks-ts-reimport-')
    writeFileSync(join(dir, 'table-name.ts'), `export const TABLE_NAME = 'audit_entries'\n`)

    const topLevel = join(dir, '0000000001-create-audit-entries.ts')
    writeFileSync(topLevel, `
import { Schema } from '${databaseEntryUrl}'
import { TABLE_NAME } from './table-name'

await Schema.create(TABLE_NAME, (table) => {
  table.id()
  table.string('event')
})
`)

    // Compile the same top-level migration twice across dialects in one process.
    const sqliteSql = await compileTypeScriptMigrationSql(topLevel, 'sqlite')
    const postgresSql = await compileTypeScriptMigrationSql(topLevel, 'postgres')
    expect(sqliteSql[0]).toContain('CREATE TABLE "audit_entries"')
    expect(sqliteSql[0]).toContain('AUTOINCREMENT')
    expect(postgresSql[0]).toContain('CREATE TABLE "audit_entries"')
    expect(postgresSql[0]).toContain('BIGSERIAL')

    // Write a new sibling migration AFTER Bun has already cached `dir`.
    const sibling = join(dir, '0000000002-create-late-sibling.ts')
    writeFileSync(sibling, `
import { Schema } from '${databaseEntryUrl}'

export default async () => {
  await Schema.create('late_siblings', (table) => {
    table.id()
  })
}
`)
    const loaded = await loadTypeScriptMigration(sibling)
    expect(typeof loaded.up).toBe('function')

    // A broken import INSIDE a migration must still fail rather than being swallowed.
    const broken = join(dir, '0000000003-broken-import.ts')
    writeFileSync(broken, `import { missing } from './does-not-exist'\nexport default async () => void missing\n`)
    await expect(loadTypeScriptMigration(broken)).rejects.toThrow('does-not-exist')
  })
})
