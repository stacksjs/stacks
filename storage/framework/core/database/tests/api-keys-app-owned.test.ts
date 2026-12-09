/**
 * An app that owns `api_keys`.
 *
 * The framework's first-party API keys (stacksjs/stacks#3555) live in an
 * `api_keys` table that `migrateAuthTables` creates. An app that already had a
 * model of its own over `api_keys`, with other columns, upgraded into a migrate
 * that failed on "no such column: key_hash", and a fresh install where the
 * framework's table was created before the app's own migration could create
 * its one. A table an app model owns is the app's: the framework neither
 * creates nor repairs it, and the migration generator keeps the app's DDL.
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { assertIsolatedOk, runIsolated, withDisposableDatabase } from '@stacksjs/testing'
import { disposablePostgresUrl } from '@stacksjs/testing/disposable-database'
import { APP_CLAIMABLE_AUTH_TABLES, appOwnedAuthTables, AUTH_TABLES } from '../src/auth-tables'
import { RUNTIME_OWNED_TABLES, runtimeOwnedTables, withoutRuntimeOwnedTableSql } from '../src/migration-sql-transforms'

function withModels(files: Record<string, string>, fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'stacks-api-keys-models-'))
  try {
    for (const [name, source] of Object.entries(files)) {
      mkdirSync(join(root, name, '..'), { recursive: true })
      writeFileSync(join(root, name), source)
    }
    fn(root)
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const APP_API_KEY = `import { defineModel } from '@stacksjs/orm'
export default defineModel({
  name: 'ApiKey',
  table: 'api_keys',
  attributes: {
    organization_id: { order: 1 },
    token_hash: { order: 2, hidden: true },
    key_hint: { order: 3 },
  },
})
`

describe('appOwnedAuthTables', () => {
  test('only api_keys can be claimed, and it is an auth table', () => {
    expect(Object.keys(APP_CLAIMABLE_AUTH_TABLES)).toEqual(['api_keys'])
    expect(AUTH_TABLES).toContain('api_keys')
  })

  test('no models, or none over api_keys: the framework owns it', () => {
    withModels({}, root => expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual([]))
    withModels({ 'User.ts': `export default { name: 'User', table: 'users' }\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual([]))
  })

  test('an app model over api_keys without key_hash owns it, wherever it sits and whatever it is called', () => {
    withModels({ 'ApiKey.ts': APP_API_KEY }, (root) => {
      const owned = appOwnedAuthTables({ userRoot: root })
      expect([...owned.keys()]).toEqual(['api_keys'])
      expect(owned.get('api_keys')).toBe(join(root, 'ApiKey.ts'))
    })
    withModels({ 'integrations/Credential.ts': APP_API_KEY.replace(`name: 'ApiKey'`, `name: 'Credential'`) }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual(['api_keys']))
  })

  test('the framework\'s shape, published or extended, leaves the table to the framework', () => {
    withModels({ 'ApiKey.ts': `export default { name: 'ApiKey', table: 'api_keys', attributes: { uuid: {}, ownerType: {}, ownerId: {}, prefix: {}, keyHash: {} } }\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual([]))
    withModels({ 'ApiKey.ts': `export default { name: 'ApiKey', table: 'api_keys', attributes: { uuid: {}, owner_type: {}, owner_id: {}, prefix: {}, key_hash: {} } }\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual([]))
    withModels({ 'ApiKey.ts': `import { extendModel } from '@stacksjs/orm'\nimport Base from '@stacksjs/defaults/app/Models/ApiKey.ts'\nexport default extendModel(Base, { attributes: { note: {} } })\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual([]))
    // The re-export the generator suggests for bringing a framework model in.
    withModels({ 'ApiKey.ts': `export { default } from '@stacksjs/defaults/app/Models/ApiKey'\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual([]))
    withModels({ 'ApiKey.ts': `export { default } from '../../storage/framework/defaults/app/Models/ApiKey.ts'\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual([]))
  })

  test('a model that imports a framework model but declares columns of its own is judged by them', () => {
    withModels({ 'ApiKey.ts': `import Base from '@stacksjs/defaults/app/Models/ApiKey'\nexport default { ...Base, table: 'api_keys', attributes: { token_hash: {} } }\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual(['api_keys']))
  })

  test('an app model with a key_hash of its own, but no polymorphic owner, prefix or uuid, owns it', () => {
    withModels({ 'ApiKey.ts': `export default { name: 'ApiKey', table: 'api_keys', attributes: { user_id: {}, name: {}, key_hash: {}, scopes: {} } }\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual(['api_keys']))
    withModels({ 'ApiKey.ts': `export default { name: 'ApiKey', table: 'api_keys', attributes: { keyHash: {}, prefix: {}, uuid: {} } }\n` }, root =>
      expect([...appOwnedAuthTables({ userRoot: root }).keys()]).toEqual(['api_keys']))
  })

  test('the framework\'s own default model is the framework\'s shape', () => {
    const defaults = join(import.meta.dir, '../../../defaults/app/Models')
    expect([...appOwnedAuthTables({ userRoot: defaults }).keys()]).toEqual([])
  })
})

describe('the migration generator keeps an app-owned api_keys', () => {
  test('runtimeOwnedTables leaves out what the app owns, and nothing else', () => {
    expect(runtimeOwnedTables()).toEqual([...RUNTIME_OWNED_TABLES])
    expect(runtimeOwnedTables(['api_keys'])).toEqual(RUNTIME_OWNED_TABLES.filter(table => table !== 'api_keys'))
  })

  test('the app\'s api_keys DDL survives; other auth tables are still left out', () => {
    const statements = [
      'CREATE TABLE IF NOT EXISTS "api_keys" ("id" BIGSERIAL PRIMARY KEY, "token_hash" varchar(64) not null)',
      'CREATE UNIQUE INDEX IF NOT EXISTS "api_keys_token_hash_unique" ON "api_keys" ("token_hash")',
      'CREATE TABLE IF NOT EXISTS "oauth_access_tokens" ("id" INTEGER PRIMARY KEY)',
    ]
    expect(withoutRuntimeOwnedTableSql(statements).statements).toEqual([])
    expect(withoutRuntimeOwnedTableSql(statements, runtimeOwnedTables(['api_keys'])).statements).toEqual(statements.slice(0, 2))
  })
})

/**
 * Runs the generator fixture in a disposable app of its own, the working
 * directory being that app, so `appOwnedAuthTables()` with no options (what the
 * generator's call sites ask) reads that app's `app/Models`.
 */
async function generateInApp(kind: 'app' | 'framework'): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `stacks-api-keys-generate-${kind}-`))
  try {
    const config = join(root, 'bunfig.toml')
    writeFileSync(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', join(import.meta.dir, 'fixtures/api-keys-app-owned-generate.ts')], {
      cwd: root,
      env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(root, 'app.sqlite'), STACKS_API_KEYS_ROOT: root, STACKS_API_KEYS_CASE: kind },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 80_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain(`api_keys generator OK (${kind})`)
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('the real generator, in an app', () => {
  test('keeps the DDL of an app\'s own api_keys model, pending and written, SQLite and Postgres', () => generateInApp('app'), 90_000)
  test('leaves out the framework\'s api_keys, re-exported into an app with its own models', () => generateInApp('framework'), 90_000)
})

for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`${dialect}: migrateAuthTables leaves an app-owned api_keys alone and still succeeds`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      assertIsolatedOk(await runIsolated(join(import.meta.dir, 'fixtures/api-keys-app-owned.ts'), {
        env: { ...database.env, APP_ENV: 'test' }, envFile: false, preload: [], timeoutMs: 45_000,
      }), 'api_keys ownership OK')
    })
  }, 50_000)
}

// SQLite has neither repair (its timestamps are text, its CURRENT_TIMESTAMP is
// UTC); MySQL's type repair walks the same table list as Postgres' report.
test.skipIf(!disposablePostgresUrl())('postgres: the datetime type and UTC default repairs leave an app-owned api_keys alone', async () => {
  await withDisposableDatabase('postgres', async (database) => {
    assertIsolatedOk(await runIsolated(join(import.meta.dir, 'fixtures/api-keys-app-owned-datetime.ts'), {
      env: { ...database.env, APP_ENV: 'test' }, envFile: false, preload: [], timeoutMs: 45_000,
    }), 'api_keys datetime repairs OK')
  })
}, 50_000)
