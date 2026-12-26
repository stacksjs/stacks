import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDevMCPServer } from '@stacksjs/ai'
import { cli } from '@stacksjs/cli'
import { CustomCheck, Health } from '@stacksjs/health'
import { clearRouteCache, createStacksRouter, hasRouteCache, readRouteCache, writeRouteCache } from '@stacksjs/router'
import { listScheduledTasks, runScheduledTaskByName, Schedule } from '@stacksjs/scheduler'
import { filterAboutSections, formatAboutInfo, gatherAboutInfo } from '../src/commands/about'
import { formatHealthReport, runHealthChecks } from '../src/commands/health'
import { commandInventoryEntry } from '../src/commands/list'
import { listDevMCPTools } from '../src/commands/mcp'
import {
  discoverModelFiles,
  findModelFile,
  formatModelInspection,
  inspectModelDefinition,
} from '../src/commands/model'
import {
  discoverTestFiles,
  parseBunTestCounts,
  partitionTestFiles,
  runParallelTests,
} from '../src/commands/test'
import { inspectDatabase, inspectDatabaseTable, monitorDatabases } from '../src/database-inspect'
import { getCommandNames, getCommandsToLoad, loadCommand } from '../src/lazy-commands'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  Health.clear()
  await Schedule.gracefulShutdown()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('lazy command registry wiring', () => {
  const expectedCommands = [
    'mcp',
    'model:show',
    'model:prune',
    'db:show',
    'db:table',
    'db:monitor',
    'about',
    'route:cache',
    'route:clear',
    'schedule:test',
    'queue:forget',
    'queue:prune-failed',
    'health',
    'test',
  ]

  it('registers all new and upgraded commands in lazy-commands', () => {
    const names = new Set(getCommandNames())
    for (const cmd of expectedCommands) {
      expect(names.has(cmd), `missing command "${cmd}" in lazy-commands`).toBe(true)
      expect(getCommandsToLoad([cmd])).toEqual([cmd])
    }
  })

  it('loads every new command registrar into a CLI instance cleanly', async () => {
    const buddy = cli('buddy')
    for (const cmd of expectedCommands) {
      const loaded = await loadCommand(cmd, buddy, true)
      expect(loaded, `failed to load ${cmd}`).toBe(true)
    }
    const registered = new Set(buddy.commands.map(c => commandInventoryEntry(c).name))
    for (const cmd of expectedCommands) {
      expect(registered.has(cmd), `command "${cmd}" was not registered on CLI`).toBe(true)
    }
  })
})

describe('buddy mcp', () => {
  it('lists all registered Dev MCP introspection tools via JSON-RPC tools/list', async () => {
    const server = createDevMCPServer({ projectRoot: process.cwd() })
    const tools = await listDevMCPTools(server)
    const names = tools.map(t => t.name)

    expect(tools.length).toBeGreaterThanOrEqual(11)
    expect(names).toContain('application_info')
    expect(names).toContain('list_routes')
    expect(names).toContain('list_models')
    expect(names).toContain('database_schema')
    expect(names).toContain('search_docs')
  })

  it('supports `buddy mcp --list-tools --json` over CLI without blocking on stdin', async () => {
    const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
    const repoRoot = resolve(import.meta.dir, '../../../../..')
    const child = Bun.spawn([process.execPath, cliEntry, 'mcp', '--list-tools', '--json'], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr).toBe(0)
    const parsed = JSON.parse(stdout) as Array<{ name: string }>
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed.some(t => t.name === 'application_info')).toBe(true)
  }, 15_000)
})

describe('buddy model:show', () => {
  it('prefers app/Models over defaults and resolves case-insensitively / singularized', () => {
    const root = makeTempDir('stacks-model-show-')
    mkdirSync(join(root, 'app/Models'), { recursive: true })
    mkdirSync(join(root, 'storage/framework/defaults/app/Models/commerce'), { recursive: true })

    writeFileSync(join(root, 'app/Models/User.ts'), 'export default { name: "User" }\n')
    writeFileSync(join(root, 'storage/framework/defaults/app/Models/User.ts'), 'export default { name: "DefaultUser" }\n')
    writeFileSync(join(root, 'storage/framework/defaults/app/Models/commerce/Product.ts'), 'export default { name: "Product" }\n')

    const all = discoverModelFiles(root)
    expect(all.map(m => m.name)).toEqual(['Product', 'User'])

    const user = findModelFile('users', root)
    expect(user?.source).toBe('app')
    expect(user?.name).toBe('User')

    const product = findModelFile('product', root)
    expect(product?.source).toBe('default')
    expect(product?.name).toBe('Product')

    expect(findModelFile('NonExistent', root)).toBeNull()
  })

  it('extracts attributes, casts, relationships, traits, scopes, and hooks and formats tables', () => {
    const inspection = inspectModelDefinition(
      {
        name: 'Order',
        table: 'orders',
        primaryKey: 'id',
        autoIncrement: true,
        casts: { metadata: 'json' },
        belongsTo: ['User'],
        hasMany: [{ model: 'OrderItem', foreignKey: 'order_id' }],
        morphMany: { notes: { model: 'Note', morphName: 'noteable' } },
        hasOneOfMany: { latestPayment: { model: 'Payment', orderBy: 'created_at' } },
        traits: { useTimestamps: true, useUuid: true, billable: false },
        scopes: { paid: () => {}, recent: () => {} },
        hooks: { beforeCreate: () => {}, afterUpdate: () => {} },
        attributes: {
          email: { type: 'string', unique: true, fillable: true, nullable: false },
          secretToken: { type: 'string', hidden: true, encrypted: true, guarded: true },
          status: { type: 'string', default: 'pending', fillable: true },
        },
      },
      { name: 'Order', file: 'app/Models/Order.ts', source: 'app' },
    )

    expect(inspection.table).toBe('orders')
    expect(inspection.attributes).toHaveLength(3)
    expect(inspection.attributes.find(a => a.name === 'secretToken')).toMatchObject({
      hidden: true,
      encrypted: true,
      guarded: true,
    })
    expect(inspection.casts).toEqual({ metadata: 'json' })
    expect(inspection.relationships.map(r => r.kind)).toEqual(['belongsTo', 'hasMany', 'morphMany', 'hasOneOfMany'])
    expect(inspection.traits.map(t => t.name)).toEqual(['useTimestamps', 'useUuid'])
    expect(inspection.scopes).toEqual(['paid', 'recent'])
    expect(inspection.hooks).toEqual(['beforeCreate', 'afterUpdate'])

    const rendered = formatModelInspection(inspection)
    expect(rendered).toContain('Model: Order')
    expect(rendered).toContain('orders')
    expect(rendered).toContain('secretToken')
    expect(rendered).toContain('hasOneOfMany')
    expect(rendered).toContain('beforeCreate')
  })
})

describe('buddy db:show, db:table, and db:monitor (SQLite)', () => {
  function createSampleSqliteDb(): string {
    const dir = makeTempDir('stacks-db-inspect-')
    const dbPath = join(dir, 'sample.sqlite')
    const db = new Database(dbPath)
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        name TEXT DEFAULT 'Guest'
      );
      CREATE TABLE posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL
      );
      CREATE INDEX idx_posts_user_id ON posts(user_id);
      INSERT INTO users (email, name) VALUES ('alice@example.com', 'Alice'), ('bob@example.com', 'Bob');
      INSERT INTO posts (user_id, title) VALUES (1, 'Hello World');
    `)
    db.close()
    return dbPath
  }

  it('db:show inspects SQLite tables, version, size, and row counts', async () => {
    const dbPath = createSampleSqliteDb()
    const info = await inspectDatabase({
      counts: true,
      databaseConfig: { default: 'sqlite', connections: { sqlite: { driver: 'sqlite', database: dbPath } } },
      env: {},
    })

    expect(info.driver).toBe('sqlite')
    expect(info.database).toBe(dbPath)
    expect(info.version).toMatch(/^\d+\.\d+/)
    expect(info.sizeBytes).toBeGreaterThan(0)
    expect(info.tables).toEqual([
      expect.objectContaining({ name: 'posts', rows: 1 }),
      expect.objectContaining({ name: 'users', rows: 2 }),
    ])
  })

  it('db:table inspects columns, indexes, foreign keys, and row count', async () => {
    const dbPath = createSampleSqliteDb()
    const tableInfo = await inspectDatabaseTable('posts', {
      databaseConfig: { default: 'sqlite', connections: { sqlite: { driver: 'sqlite', database: dbPath } } },
      env: {},
    })

    expect(tableInfo.table).toBe('posts')
    expect(tableInfo.rowCount).toBe(1)
    expect(tableInfo.columns.map(c => c.name)).toEqual(['id', 'user_id', 'title'])
    expect(tableInfo.columns[0]?.primaryKey).toBe(true)
    expect(tableInfo.indexes.some(i => i.name === 'idx_posts_user_id' && i.columns.includes('user_id'))).toBe(true)
    expect(tableInfo.foreignKeys).toEqual([
      expect.objectContaining({
        column: 'user_id',
        referencesTable: 'users',
        referencesColumn: 'id',
        onDelete: 'CASCADE',
      }),
    ])

    await expect(
      inspectDatabaseTable('missing_table', {
        databaseConfig: { default: 'sqlite', connections: { sqlite: { driver: 'sqlite', database: dbPath } } },
        env: {},
      }),
    ).rejects.toThrow('does not exist')
  })

  it('db:monitor reports healthy, warning when over --max, and error when unreachable', async () => {
    const dbPath = createSampleSqliteDb()
    const cfg = { default: 'sqlite', connections: { sqlite: { driver: 'sqlite', database: dbPath } } }

    const okReport = await monitorDatabases({ databases: ['sqlite'], max: 10, databaseConfig: cfg, env: {} })
    expect(okReport.healthy).toBe(true)
    expect(okReport.databases[0]?.status).toBe('ok')

    const warnReport = await monitorDatabases({ databases: ['sqlite'], max: 0, databaseConfig: cfg, env: {} })
    expect(warnReport.healthy).toBe(false)
    expect(warnReport.databases[0]?.status).toBe('warning')

    const errReport = await monitorDatabases({
      databases: ['sqlite'],
      max: 10,
      databaseConfig: { default: 'sqlite', connections: { sqlite: { driver: 'sqlite', database: join(tmpdir(), 'nonexistent-stacks-db-99999.sqlite') } } },
      env: {},
    })
    expect(errReport.healthy).toBe(false)
    expect(errReport.databases[0]?.status).toBe('error')
  })
})

describe('buddy about', () => {
  it('inspects live config/env drivers and route cache status and supports --only filtering', async () => {
    const dir = makeTempDir('stacks-about-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.2.3' }))
    const cachePath = join(dir, 'routes.json')

    const router = createStacksRouter()
    router.get('/ping', 'Actions/PingAction')
    await writeRouteCache(router, cachePath)

    const info = await gatherAboutInfo({
      cwd: dir,
      routeCachePath: cachePath,
      config: {
        app: { name: 'AcmeApp', env: 'staging', debug: true, url: 'https://staging.acme.test' },
        database: { default: 'postgres' },
        cache: { driver: 'redis' },
        queue: { default: 'redis' },
        email: { default: 'ses' },
        storage: { driver: 's3' },
        searchEngine: { driver: 'meilisearch' },
        realtime: { driver: 'pusher' },
        session: { driver: 'database' },
      },
      env: {},
    })

    expect(info.environment.appName).toBe('AcmeApp')
    // The fixture package.json is the app's; Stacks Version is the framework's own.
    expect(info.environment.appVersion).toBe('1.2.3')
    expect(info.environment.stacksVersion).not.toBe('unknown')
    expect(info.environment.debugMode).toBe(true)
    expect(info.drivers).toEqual({
      database: 'postgres',
      cache: 'redis',
      queue: 'redis',
      mail: 'ses',
      storage: 's3',
      searchEngine: 'meilisearch',
      realtime: 'pusher',
      session: 'database',
    })
    expect(info.cache.routes).toBe(true)

    const onlyDrivers = filterAboutSections(info, 'drivers,cache')
    expect(onlyDrivers.environment).toBeUndefined()
    expect(onlyDrivers.drivers?.cache).toBe('redis')
    expect(onlyDrivers.cache?.routes).toBe(true)

    const formatted = formatAboutInfo(onlyDrivers)
    expect(formatted).toContain('Drivers')
    expect(formatted).toContain('redis')
    expect(formatted).toContain('CACHED')
    expect(formatted).not.toContain('AcmeApp')
  })

  it('shows deployed release metadata from .stacks-release or env, and omits it locally', async () => {
    const dir = makeTempDir('stacks-about-release-')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.2.3' }))
    const cachePath = join(dir, 'routes.json')

    const localInfo = await gatherAboutInfo({ cwd: dir, routeCachePath: cachePath, config: {}, env: {} })
    expect(localInfo.environment.release).toBeUndefined()
    expect(localInfo.environment.releaseId).toBeUndefined()
    expect(formatAboutInfo(localInfo)).not.toContain('Release')

    const sha = 'a'.repeat(40)
    writeFileSync(join(dir, '.stacks-release'), `${sha}\n20261211-01\n`)

    const fileInfo = await gatherAboutInfo({ cwd: dir, routeCachePath: cachePath, config: {}, env: {} })
    expect(fileInfo.environment.release).toBe(sha)
    expect(fileInfo.environment.releaseId).toBe('20261211-01')
    const formatted = formatAboutInfo(fileInfo)
    expect(formatted).toContain('Release')
    expect(formatted).toContain(sha)
    expect(formatted).toContain('Release ID')
    expect(formatted).toContain('20261211-01')

    const overrideEnv: NodeJS.ProcessEnv = { APP_RELEASE: 'manual-tag' }
    const envInfo = await gatherAboutInfo({ cwd: dir, routeCachePath: cachePath, config: {}, env: overrideEnv })
    expect(envInfo.environment.release).toBe('manual-tag')
    expect(envInfo.environment.releaseId).toBe('20261211-01')
    // Must not mutate the caller-supplied env object.
    expect(overrideEnv.APP_RELEASE_ID).toBeUndefined()
  })
})

describe('buddy route:cache and route:clear', () => {
  it('writes, reads, detects, enforces --strict on closures, and clears route cache', async () => {
    const dir = makeTempDir('stacks-route-cache-')
    const cacheFile = join(dir, 'routes.json')

    const router = createStacksRouter()
    router.get('/users', 'Actions/UserIndexAction')
    router.post('/users', 'Actions/UserStoreAction')

    expect(hasRouteCache(cacheFile)).toBe(false)
    const { manifest } = await writeRouteCache(router, cacheFile, { strict: true })
    expect(manifest.routeCount).toBe(2)
    expect(hasRouteCache(cacheFile)).toBe(true)

    const readBack = await readRouteCache(cacheFile)
    expect(readBack?.routeCount).toBe(2)

    const closureRouter = createStacksRouter()
    closureRouter.get('/inline', () => new Response('ok'))
    await expect(writeRouteCache(closureRouter, cacheFile, { strict: true })).rejects.toThrow('closure')

    expect(await clearRouteCache(cacheFile)).toBe(true)
    expect(hasRouteCache(cacheFile)).toBe(false)
    expect(await clearRouteCache(cacheFile)).toBe(false)
  })
})

describe('buddy schedule:test', () => {
  it('lists and executes a registered scheduled task by name and reports duration and output', async () => {
    let ran = false
    new Schedule(() => {
      ran = true
      return 'pruned 5 items'
    }).withName('demo:cleanup').everyMinute()
    await Promise.resolve()

    const tasks = listScheduledTasks()
    expect(tasks.some(t => t.name === 'demo:cleanup')).toBe(true)

    const result = await runScheduledTaskByName('demo:cleanup', { inProcess: true })
    expect(ran).toBe(true)
    expect(result.name).toBe('demo:cleanup')
    expect(result.status).toBe('success')
    expect(result.output).toBe('pruned 5 items')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })
})

describe('buddy queue:forget and queue:prune-failed', () => {
  it('deletes a single failed job and prunes old failed jobs via @stacksjs/queue', async () => {
    const prevDriver = process.env.QUEUE_DRIVER
    process.env.QUEUE_DRIVER = 'memory'
    try {
      const { forgetFailedJob, getMemoryQueue, pruneFailedJobs } = await import('@stacksjs/queue')
      const mq = getMemoryQueue()
      mq.clear()

      const j1 = mq.push({ name: 'JobA' }, 'default')
      const j2 = mq.push({ name: 'JobB' }, 'default')
      const f1 = mq.fail(j1.id, new Error('boom 1'))!
      const f2 = mq.fail(j2.id, new Error('boom 2'))!

      expect(await forgetFailedJob(f1.id)).toBe(true)
      expect(await forgetFailedJob(f1.id)).toBe(false)
      expect(await forgetFailedJob('non-existent-id')).toBe(false)

      // Prune all remaining failed jobs with hours=0
      const pruned = await pruneFailedJobs(0)
      expect(pruned).toBeGreaterThanOrEqual(1)
      expect(await forgetFailedJob(f2.id)).toBe(false)
    }
    finally {
      if (prevDriver === undefined)
        delete process.env.QUEUE_DRIVER
      else
        process.env.QUEUE_DRIVER = prevDriver
    }
  })
})

describe('buddy health', () => {
  it('runs registered checks, filters with --only, and detects failing status', async () => {
    const passing = CustomCheck.new('synthetic_ok', () => ({ status: 'ok', shortSummary: 'All systems nominal' }), { label: 'Synthetic OK' })
    const failing = CustomCheck.new('synthetic_fail', () => ({ status: 'failed', shortSummary: 'Connection refused' }), { label: 'Synthetic Fail' })

    Health.checks([passing, failing])

    const onlyOk = await runHealthChecks({ only: ['synthetic_ok'] })
    expect(onlyOk.status).toBe('ok')
    expect(onlyOk.checks).toHaveLength(1)

    const full = await runHealthChecks()
    expect(full.status).toBe('failed')
    expect(full.ok).toBe(false)

    const rendered = formatHealthReport(full)
    expect(rendered).toContain('Synthetic OK')
    expect(rendered).toContain('Synthetic Fail')
    expect(rendered).toContain('Connection refused')
  })
})

describe('buddy test --parallel', () => {
  it('discovers, partitions, and parses Bun test counts cleanly', () => {
    const dir = makeTempDir('stacks-discover-tests-')
    mkdirSync(join(dir, 'nested'), { recursive: true })
    mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true })
    writeFileSync(join(dir, 'a.test.ts'), '')
    writeFileSync(join(dir, 'nested/b.spec.ts'), '')
    writeFileSync(join(dir, 'helper.ts'), '')
    writeFileSync(join(dir, 'node_modules/pkg/ignored.test.ts'), '')

    const discovered = discoverTestFiles([dir])
    expect(discovered).toHaveLength(2)
    expect(discovered[0]).toEndWith('a.test.ts')
    expect(discovered[1]).toEndWith('b.spec.ts')

    const buckets = partitionTestFiles(['f1', 'f2', 'f3', 'f4', 'f5'], 2)
    expect(buckets).toEqual([['f1', 'f3', 'f5'], ['f2', 'f4']])
    expect(partitionTestFiles(['f1'], 4)).toEqual([['f1']])
    expect(partitionTestFiles([], 4)).toEqual([])

    expect(parseBunTestCounts(' 12 pass\n 1 fail\n 2 skip\n')).toEqual({ passed: 12, failed: 1, skipped: 2 })
  })

  it('refuses a named path that holds no test, instead of reporting a clean run', () => {
    const dir = makeTempDir('stacks-discover-missing-')
    mkdirSync(join(dir, 'empty'))
    writeFileSync(join(dir, 'helper.ts'), '')
    writeFileSync(join(dir, 'a.test.ts'), '')

    expect(() => discoverTestFiles(['a.test.ts', 'typo.test.ts'], { cwd: dir })).toThrow('Cannot run typo.test.ts: no such file')
    expect(() => discoverTestFiles(['empty'], { cwd: dir })).toThrow('it holds no test files')
    expect(() => discoverTestFiles(['helper.ts'], { cwd: dir })).toThrow('a test file is named')
    // The default directories are optional: not every project has both suites.
    expect(discoverTestFiles(undefined, { cwd: dir })).toEqual([])
  })

  it('runs workers concurrently with isolated DB paths and cleans up temp DBs', async () => {
    const dir = makeTempDir('stacks-parallel-run-')
    const f1 = join(dir, 'one.test.ts')
    const f2 = join(dir, 'two.test.ts')
    writeFileSync(f1, `
      import { expect, test } from 'bun:test'
      import { Database } from 'bun:sqlite'
      test('worker 1 gets isolated sqlite db and worker id', () => {
        expect(Number(process.env.STACKS_TEST_WORKER_ID)).toBeGreaterThan(0)
        expect(process.env.DB_DATABASE_PATH).toContain('test-worker-')
        const db = new Database(process.env.DB_DATABASE_PATH!)
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);')
        db.close()
      })
    `)
    writeFileSync(f2, `
      import { expect, test } from 'bun:test'
      import { Database } from 'bun:sqlite'
      test('worker 2 gets isolated sqlite db and worker id', () => {
        expect(Number(process.env.STACKS_TEST_WORKER_ID)).toBeGreaterThan(0)
        expect(process.env.DB_DATABASE_PATH).toContain('test-worker-')
        const db = new Database(process.env.DB_DATABASE_PATH!)
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (2);')
        db.close()
      })
    `)

    const summary = await runParallelTests({ files: [f1, f2], processes: 2, cwd: dir })
    expect(summary.ok).toBe(true)
    expect(summary.workers).toBe(2)
    expect(summary.totalFiles).toBe(2)
    expect(summary.passed).toBe(2)
    expect(summary.failed).toBe(0)

    const dbPaths = summary.workerResults.map(w => w.dbPath)
    expect(new Set(dbPaths).size).toBe(2)
    for (const dbPath of dbPaths)
      expect(existsSync(dbPath)).toBe(false)
  }, 15_000)

  it('reports failure when any parallel worker fails', async () => {
    const dir = makeTempDir('stacks-parallel-fail-')
    const okFile = join(dir, 'pass.test.ts')
    const badFile = join(dir, 'fail.test.ts')
    writeFileSync(okFile, `import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1))`)
    writeFileSync(badFile, `import { expect, test } from 'bun:test'; test('bad', () => expect(1).toBe(2))`)

    const summary = await runParallelTests({ files: [okFile, badFile], processes: 2, cwd: dir })
    expect(summary.ok).toBe(false)
    expect(summary.passed).toBe(1)
    expect(summary.failed).toBe(1)
  }, 15_000)
})
