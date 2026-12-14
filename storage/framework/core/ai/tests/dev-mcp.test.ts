import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordCommandExecution, recordJobExecution } from '@stacksjs/debugbar'
import {
  CONFIG_REDACTED,
  createDevMCPServer,
  isSecretConfigKey,
  redactConfigSecrets,
  validateReadOnlySql,
} from '../src/dev-mcp'
import { serveMCPStdio } from '../src/mcp-stdio'

const tempDirs: string[] = []

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-dev-mcp-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

async function callTool(
  server: ReturnType<typeof createDevMCPServer>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ content: Array<{ type: string, text: string }>, structuredContent?: Record<string, any>, isError?: boolean }> {
  const res = await server.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  }))
  const body = await res.json() as { result?: any, error?: any }
  if (body.error)
    throw new Error(`RPC error ${body.error.code}: ${body.error.message}`)
  return body.result
}

function createFixtureSqlite() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      role TEXT DEFAULT 'member'
    );
    CREATE INDEX idx_users_role ON users(role);
    INSERT INTO users (name, email, role) VALUES
      ('Alice', 'alice@example.com', 'admin'),
      ('Bob', 'bob@example.com', 'member'),
      ('Carol', 'carol@example.com', 'member');

    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      status TEXT DEFAULT 'published'
    );
    INSERT INTO posts (user_id, title, status) VALUES
      (1, 'Hello Stacks', 'published'),
      (2, 'Draft Note; keep', 'deleted');
  `)
  return {
    db,
    runner: {
      driver: 'sqlite',
      async query(sql: string) {
        return db.query(sql).all() as Record<string, unknown>[]
      },
    },
  }
}

describe('validateReadOnlySql security guard', () => {
  it('accepts safe SELECT, WITH ... SELECT, EXPLAIN, SHOW, and read-only PRAGMA statements', () => {
    const valid = [
      'SELECT * FROM users',
      'SELECT * FROM users;',
      `SELECT * FROM posts WHERE status = 'deleted' AND title = 'a; DROP TABLE users'`,
      'WITH admins AS (SELECT * FROM users WHERE role = \'admin\') SELECT * FROM admins',
      'EXPLAIN QUERY PLAN SELECT * FROM users WHERE id = 1',
      'PRAGMA table_info(\'users\')',
      'PRAGMA index_list(users)',
      'SHOW TABLES',
      '/* leading comment */ SELECT 1 AS ok',
      '-- line comment\nSELECT 1',
    ]
    for (const sql of valid)
      expect(validateReadOnlySql(sql).ok).toBe(true)
  })

  it('rejects writes, DDL, mutating PRAGMAs, multi-statement injections, and write CTEs', () => {
    const forbidden = [
      '',
      'INSERT INTO users (name, email) VALUES (\'x\', \'x@y.com\')',
      'UPDATE users SET role = \'admin\'',
      'DELETE FROM users',
      'DROP TABLE users',
      'ALTER TABLE users ADD COLUMN hack TEXT',
      'CREATE TABLE evil (id INT)',
      'ATTACH DATABASE \'/tmp/x.sqlite\' AS evil',
      'VACUUM',
      'PRAGMA journal_mode = DELETE',
      'PRAGMA writable_schema = ON',
      'PRAGMA foreign_keys = OFF',
      'SELECT * FROM users; DROP TABLE users',
      'SELECT 1; SELECT 2',
      'WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone',
      'EXPLAIN DELETE FROM users',
      'SELECT * INTO backup_users FROM users',
      'BEGIN TRANSACTION',
    ]
    for (const sql of forbidden)
      expect(validateReadOnlySql(sql).ok).toBe(false)
  })
})

describe('secret redaction for get_config', () => {
  it('detects sensitive keys across naming styles and redacts nested objects & inline DSN credentials', () => {
    expect(isSecretConfigKey('apiKey')).toBe(true)
    expect(isSecretConfigKey('db_password')).toBe(true)
    expect(isSecretConfigKey('STRIPE_SECRET')).toBe(true)
    expect(isSecretConfigKey('authToken')).toBe(true)
    expect(isSecretConfigKey('sentryDsn')).toBe(true)
    expect(isSecretConfigKey('awsCredentials')).toBe(true)
    expect(isSecretConfigKey('privateKey')).toBe(true)
    expect(isSecretConfigKey('auth')).toBe(true)
    expect(isSecretConfigKey('default')).toBe(false)
    expect(isSecretConfigKey('host')).toBe(false)

    const redacted = redactConfigSecrets({
      database: {
        default: 'postgres',
        url: 'postgres://admin:supersecret@db.internal:5432/app',
        password: 'plain-password',
      },
      services: {
        stripe: {
          secretKey: 'sk_live_abc123',
          webhookToken: 'whsec_1234567890abcdef',
          mode: 'live',
        },
        sentry: {
          dsn: 'https://abc@o123.ingest.sentry.io/1',
        },
      },
      privateConfig: 'should-hide',
      auth: { provider: 'jwt', jwtSecret: 'xyz' },
    }) as Record<string, any>

    expect(redacted.database.default).toBe('postgres')
    expect(redacted.database.url).toBe(`postgres://admin:${CONFIG_REDACTED}@db.internal:5432/app`)
    expect(redacted.database.password).toBe(CONFIG_REDACTED)
    expect(redacted.services.stripe.secretKey).toBe(CONFIG_REDACTED)
    expect(redacted.services.stripe.webhookToken).toBe(CONFIG_REDACTED)
    expect(redacted.services.stripe.mode).toBe('live')
    expect(redacted.services.sentry.dsn).toBe(CONFIG_REDACTED)
    expect(redacted.privateConfig).toBe(CONFIG_REDACTED)
    expect(redacted.auth).toBe(CONFIG_REDACTED)
  })
})

describe('createDevMCPServer all 11 tools', () => {
  it('exposes all 11 tools via tools/list and works over stdio transport', async () => {
    const server = createDevMCPServer({
      getConfig: () => ({ app: { env: 'local' } }),
      getRoutes: () => [],
      listModels: () => [],
    })

    const responses: string[] = []
    async function* input() {
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude', version: '1.0' } } })}\n`
      yield `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`
    }

    await serveMCPStdio(server, {
      input: input(),
      output: { write: chunk => responses.push(chunk) },
    })

    expect(responses).toHaveLength(2)
    const listResp = JSON.parse(responses[1]!)
    const names = listResp.result.tools.map((t: any) => t.name)
    expect(names).toEqual([
      'application_info',
      'list_routes',
      'list_models',
      'model_schema',
      'database_schema',
      'database_query',
      'tinker_eval',
      'get_config',
      'read_logs',
      'debugbar_entries',
      'search_docs',
    ])
  })

  it('application_info and list_routes inspect runtime metadata and filter routes', async () => {
    const root = makeTempProject()
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '0.99.1' }))
    mkdirSync(join(root, 'storage/framework/core/ai'), { recursive: true })
    mkdirSync(join(root, 'storage/framework/core/debugbar'), { recursive: true })

    const server = createDevMCPServer({
      projectRoot: root,
      env: { APP_ENV: 'local', DB_CONNECTION: 'sqlite', CACHE_DRIVER: 'redis' },
      getConfig: () => ({
        app: { env: 'local' },
        database: { default: 'sqlite' },
        cache: { driver: 'redis' },
        queue: { default: 'redis' },
        email: { default: 'ses' },
        storage: { driver: 's3' },
        searchEngine: { driver: 'meilisearch' },
        realtime: { driver: 'socket' },
      }),
      getRoutes: () => [
        { method: 'GET', path: '/api/users', handler: 'Actions/UserIndexAction', middleware: ['auth', 'throttle'] },
        { method: 'POST', path: '/api/users', handler: 'Actions/UserStoreAction', middleware: ['auth'] },
        { method: 'GET', path: '/health', handler: 'health', middleware: [] },
      ],
      listModels: () => [
        { name: 'User', file: 'app/Models/User.ts', source: 'app' },
        { name: 'Post', file: 'storage/framework/defaults/app/Models/Post.ts', source: 'default' },
      ],
    })

    const appInfo = (await callTool(server, 'application_info')).structuredContent!
    expect(appInfo.stacksVersion).toBe('0.99.1')
    expect(appInfo.appEnv).toBe('local')
    expect(appInfo.bunVersion).toBeTruthy()
    expect(appInfo.modelCount).toBe(2)
    expect(appInfo.routeCount).toBe(3)
    expect(appInfo.drivers).toEqual({
      database: 'sqlite',
      cache: 'redis',
      queue: 'redis',
      mail: 'ses',
      storage: 's3',
      search: 'meilisearch',
      realtime: 'socket',
    })
    expect(appInfo.corePackages).toEqual(['@stacksjs/ai', '@stacksjs/debugbar'])

    const allRoutes = (await callTool(server, 'list_routes')).structuredContent!
    expect(allRoutes.count).toBe(3)

    const postAuth = (await callTool(server, 'list_routes', { method: 'post', pathContains: 'users', middleware: 'auth' })).structuredContent!
    expect(postAuth.count).toBe(1)
    expect(postAuth.routes[0].handler).toBe('Actions/UserStoreAction')
  })

  it('list_models and model_schema discover app + default models with override precedence', async () => {
    const root = makeTempProject()
    const appModels = join(root, 'app/Models')
    const defaultModels = join(root, 'storage/framework/defaults/app/Models')
    mkdirSync(appModels, { recursive: true })
    mkdirSync(defaultModels, { recursive: true })

    writeFileSync(join(defaultModels, 'User.ts'), `
export default {
  name: 'User',
  table: 'users',
  attributes: { email: { type: 'string', fillable: true } }
}
`)
    writeFileSync(join(defaultModels, 'Post.ts'), `
export default {
  name: 'Post',
  table: 'posts',
  belongsTo: ['User'],
  attributes: { title: { type: 'string', fillable: true } }
}
`)
    // App override of User
    writeFileSync(join(appModels, 'User.ts'), `
export default {
  name: 'User',
  table: 'app_users',
  primaryKey: 'uuid',
  autoIncrement: false,
  hasMany: ['Post', 'Order'],
  traits: { useAuth: true, useTimestamps: true, billable: false },
  scopes: { active: () => {} },
  attributes: {
    email: { type: 'string', fillable: true, unique: true },
    password: { type: 'string', hidden: true, guarded: true },
    meta: { type: 'json', cast: 'json', fillable: true },
  },
}
`)

    const server = createDevMCPServer({ projectRoot: root })

    const all = (await callTool(server, 'list_models')).structuredContent!
    expect(all.count).toBe(2)
    const userEntry = all.models.find((m: any) => m.name === 'User')
    expect(userEntry.source).toBe('app')
    expect(userEntry.overridesDefault).toBe(true)

    const defaultsOnly = (await callTool(server, 'list_models', { source: 'default' })).structuredContent!
    expect(defaultsOnly.count).toBe(1)
    expect(defaultsOnly.models[0].name).toBe('Post')

    const userSchema = (await callTool(server, 'model_schema', { name: 'User' })).structuredContent!
    expect(userSchema.table).toBe('app_users')
    expect(userSchema.primaryKey).toBe('uuid')
    expect(userSchema.autoIncrement).toBe(false)
    expect(userSchema.fillable).toEqual(['email', 'meta'])
    expect(userSchema.guarded).toEqual(['password'])
    expect(userSchema.hidden).toEqual(['password'])
    expect(userSchema.casts).toEqual({ meta: 'json' })
    expect(userSchema.relationships.hasMany).toEqual(['Post', 'Order'])
    expect(userSchema.traits).toEqual(['useAuth', 'useTimestamps'])
    expect(userSchema.scopes).toEqual(['active'])

    const missing = await callTool(server, 'model_schema', { name: 'DoesNotExist' })
    expect(missing.isError).toBe(true)
  })

  it('database_schema and database_query introspect live SQLite and strictly enforce read-only SQL', async () => {
    const { db, runner } = createFixtureSqlite()
    try {
      const server = createDevMCPServer({ queryRunner: runner })

      const schema = (await callTool(server, 'database_schema')).structuredContent!
      expect(schema.driver).toBe('sqlite')
      expect(schema.tableCount).toBe(2)
      const usersTable = schema.tables.find((t: any) => t.name === 'users')
      expect(usersTable.primaryKeys).toEqual(['id'])
      expect(usersTable.rowCount).toBe(3)
      expect(usersTable.indexes.some((i: any) => i.name === 'idx_users_role')).toBe(true)

      const filteredSchema = (await callTool(server, 'database_schema', { table: 'posts', includeRowCounts: false })).structuredContent!
      expect(filteredSchema.tableCount).toBe(1)
      expect(filteredSchema.tables[0].rowCount).toBeUndefined()

      // Read-only SELECT with row limit capping
      const queryRes = (await callTool(server, 'database_query', { sql: 'SELECT id, name FROM users ORDER BY id', limit: 2 })).structuredContent!
      expect(queryRes.rowCount).toBe(2)
      expect(queryRes.totalRowsReturned).toBe(3)
      expect(queryRes.truncated).toBe(true)
      expect(queryRes.rows.map((r: any) => r.name)).toEqual(['Alice', 'Bob'])

      // Read-only query containing '; DROP' inside a string literal must succeed safely
      const literalRes = (await callTool(server, 'database_query', { sql: `SELECT title FROM posts WHERE status = 'deleted'` })).structuredContent!
      expect(literalRes.rowCount).toBe(1)
      expect(literalRes.rows[0].title).toBe('Draft Note; keep')

      // Forbidden write queries must return isError and leave DB untouched
      const deleteAttempt = await callTool(server, 'database_query', { sql: 'DELETE FROM users' })
      expect(deleteAttempt.isError).toBe(true)

      const injectAttempt = await callTool(server, 'database_query', { sql: 'SELECT 1; DROP TABLE users' })
      expect(injectAttempt.isError).toBe(true)

      const stillThree = (await callTool(server, 'database_query', { sql: 'SELECT COUNT(*) AS c FROM users' })).structuredContent!
      expect(stillThree.rows[0].c).toBe(3)
    }
    finally {
      db.close()
    }
  })

  it('tinker_eval evaluates expressions & blocks, captures console logs, injects context, and enforces timeouts', async () => {
    const server = createDevMCPServer({
      tinkerContext: { appName: 'StacksDemo', multiplier: 6 },
    })

    const expr = (await callTool(server, 'tinker_eval', { code: '7 * multiplier' })).structuredContent!
    expect(expr.result).toBe(42)
    expect(expr.logs).toEqual([])

    const multi = (await callTool(server, 'tinker_eval', {
      code: 'console.log("hello", appName); console.warn("careful"); return { ok: true, len: appName.length }',
    })).structuredContent!
    expect(multi.result).toEqual({ ok: true, len: 10 })
    expect(multi.logs).toEqual(['hello StacksDemo', '[warn] careful'])

    const timedOut = await callTool(server, 'tinker_eval', {
      code: 'await new Promise(resolve => setTimeout(resolve, 500))',
      timeoutMs: 60,
    })
    expect(timedOut.isError).toBe(true)
    expect(timedOut.structuredContent?.error).toContain('timed out')
  })

  it('get_config resolves dot-paths safely and redacts secrets', async () => {
    const server = createDevMCPServer({
      getConfig: () => ({
        database: {
          default: 'postgres',
          connections: {
            postgres: {
              host: 'localhost',
              port: 5432,
              password: 'ultra-secret-password',
            },
          },
        },
        app: {
          name: 'Stacks',
          key: 'base64:super-secret-app-key',
        },
      }),
    })

    const dbDefault = (await callTool(server, 'get_config', { path: 'config.database.default' })).structuredContent!
    expect(dbDefault.found).toBe(true)
    expect(dbDefault.value).toBe('postgres')

    const pg = (await callTool(server, 'get_config', { path: 'database.connections.postgres' })).structuredContent!
    expect(pg.value.host).toBe('localhost')
    expect(pg.value.password).toBe(CONFIG_REDACTED)

    // Direct lookup of a secret leaf key must ALSO be redacted!
    const appKey = (await callTool(server, 'get_config', { path: 'app.key' })).structuredContent!
    expect(appKey.found).toBe(true)
    expect(appKey.value).toBe(CONFIG_REDACTED)

    const proto = (await callTool(server, 'get_config', { path: '__proto__.polluted' })).structuredContent!
    expect(proto.found).toBe(false)
  })

  it('read_logs tails log files with level & search filters and blocks path traversal', async () => {
    const root = makeTempProject()
    const logsDir = join(root, 'storage/logs')
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(join(logsDir, 'stacks.log'), [
      '2026-06-01T10:00:00Z [INFO] Server booted on port 3000',
      '2026-06-01T10:01:00Z [ERROR] Payment failed for order #101',
      '2026-06-01T10:02:00Z [WARN] Cache miss storm detected',
      '2026-06-01T10:03:00Z [ERROR] Payment gateway timeout for order #102',
      '2026-06-01T10:04:00Z [INFO] Healthcheck OK',
    ].join('\n'))

    const server = createDevMCPServer({ projectRoot: root, logsDir })

    const errors = (await callTool(server, 'read_logs', { level: 'error', search: 'order', lines: 10 })).structuredContent!
    expect(errors.file).toBe('stacks.log')
    expect(errors.matchedLines).toBe(2)
    expect(errors.lines).toHaveLength(2)
    expect(errors.lines[1]).toContain('#102')

    const tail1 = (await callTool(server, 'read_logs', { lines: 1 })).structuredContent!
    expect(tail1.lines).toEqual(['2026-06-01T10:04:00Z [INFO] Healthcheck OK'])

    const traversal = await callTool(server, 'read_logs', { file: '../../etc/passwd' })
    expect(traversal.isError).toBe(true)
  })

  it('debugbar_entries queries real Telescope/Debugbar records on disk', async () => {
    const root = makeTempProject()
    const debugbarDir = join(root, 'storage/framework/debugbar')

    await recordJobExecution({
      name: 'GenerateReportJob',
      queue: 'reports',
      connection: 'redis',
      status: 'error',
      durationMs: 320,
      error: 'Out of memory',
      tags: ['reporting'],
      storageDir: debugbarDir,
    })
    await recordCommandExecution({
      name: 'migrate',
      exitCode: 0,
      durationMs: 40,
      tags: ['db'],
      storageDir: debugbarDir,
    })

    const server = createDevMCPServer({ projectRoot: root, debugbarDir })

    const jobs = (await callTool(server, 'debugbar_entries', { type: 'job', status: 'error', tag: 'reporting' })).structuredContent!
    expect(jobs.total).toBe(1)
    expect(jobs.entries[0].name).toBe('GenerateReportJob')
    expect(jobs.entries[0].error).toBe('Out of memory')
  })

  it('search_docs ranks keyword matches across docs/ and bundled skills/', async () => {
    const root = makeTempProject()
    const docsDir = join(root, 'docs/guide')
    const skillsDir = join(root, 'storage/framework/defaults/ai/skills/stacks-queue')
    mkdirSync(docsDir, { recursive: true })
    mkdirSync(skillsDir, { recursive: true })

    writeFileSync(join(docsDir, 'routing.md'), '# HTTP Routing\n\nDefine API routes using route.get() and middleware groups in routes/api.ts.\n')
    writeFileSync(join(docsDir, 'queues.md'), '# Background Queues\n\nDispatch jobs asynchronously with retry backoff and dead-letter queues.\n')
    writeFileSync(join(skillsDir, 'SKILL.md'), '# Stacks Queue Skill\n\nBackground queue workers process jobs with configurable retry policies and exponential backoff.\n')

    const server = createDevMCPServer({ projectRoot: root })

    const all = (await callTool(server, 'search_docs', { query: 'queue retry backoff', limit: 5 })).structuredContent!
    expect(all.totalMatches).toBe(2)
    expect(all.results.map((r: any) => r.source).sort()).toEqual(['docs', 'skills'])
    expect(all.results[0].snippet.length).toBeGreaterThan(10)

    const skillsOnly = (await callTool(server, 'search_docs', { query: 'queue', scope: 'skills' })).structuredContent!
    expect(skillsOnly.totalMatches).toBe(1)
    expect(skillsOnly.results[0].source).toBe('skills')
  })

  it('search_docs discovers skills in node_modules/@stacksjs/*/skills and deduplicates against defaults', async () => {
    const root = makeTempProject()
    const defaultsSkill = join(root, 'storage/framework/defaults/ai/skills/stacks-orm')
    const pkgSkill = join(root, 'node_modules/@stacksjs/orm/skills/stacks-orm')
    const standalonePkgSkill = join(root, 'node_modules/@stacksjs/waf/skills/stacks-waf')
    mkdirSync(defaultsSkill, { recursive: true })
    mkdirSync(pkgSkill, { recursive: true })
    mkdirSync(standalonePkgSkill, { recursive: true })

    writeFileSync(join(defaultsSkill, 'SKILL.md'), '# Stacks ORM Fallback\n\nStale ormquerymarker fallback text.\n')
    writeFileSync(join(pkgSkill, 'SKILL.md'), '# Stacks ORM Package\n\nFresh ormquerymarker from installed package.\n')
    writeFileSync(join(standalonePkgSkill, 'SKILL.md'), '# Stacks WAF Package\n\nSecLang owaspwafmarker rules.\n')

    const server = createDevMCPServer({ projectRoot: root })

    const orm = (await callTool(server, 'search_docs', { query: 'ormquerymarker', scope: 'skills', limit: 5 })).structuredContent!
    expect(orm.totalMatches).toBe(1)
    expect(orm.results[0].path).toContain('node_modules/@stacksjs/orm/skills/stacks-orm/SKILL.md')

    const waf = (await callTool(server, 'search_docs', { query: 'owaspwafmarker', scope: 'skills', limit: 5 })).structuredContent!
    expect(waf.totalMatches).toBe(1)
    expect(waf.results[0].path).toContain('node_modules/@stacksjs/waf/skills/stacks-waf/SKILL.md')
  })
})
