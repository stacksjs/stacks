/**
 * The database driver reads a table's columns from the server when a search
 * names none. MySQL 8 labels an unaliased information_schema column in upper
 * case, so every name read as "undefined" there and each search failed on an
 * unknown column.
 *
 * The server cases need STACKS_TEST_POSTGRES_URL / STACKS_TEST_MYSQL_URL to
 * name a local server, and skip without them.
 */
import { SQL } from 'bun'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
  const connection = dialect === 'postgres' ? process.env.STACKS_TEST_POSTGRES_URL : process.env.STACKS_TEST_MYSQL_URL
  test.skipIf(dialect !== 'sqlite' && !connection)(`${dialect}: a search finds the table's own text columns`, async () => {
    const url = dialect === 'sqlite' ? undefined : new URL(connection!)
    if (url) expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname)
    const directory = mkdtempSync(join(tmpdir(), 'stacks-search-introspection-'))
    const name = `stacks_search_introspection_${crypto.randomUUID().replaceAll('-', '')}`
    const admin = url ? new SQL(url.href) : undefined
    try {
      await admin?.unsafe(`CREATE DATABASE ${name}`)
      assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/database-introspection.ts`, {
        cwd: directory,
        env: {
          APP_ENV: 'test',
          DB_CONNECTION: dialect,
          DB_QUERY_LOGGING_ENABLED: 'false',
          DB_DATABASE_PATH: dialect === 'sqlite' ? join(directory, 'search.sqlite') : ':memory:',
          ...(url
            ? {
                DB_DATABASE: name,
                DB_HOST: url.hostname,
                DB_PORT: url.port || (dialect === 'mysql' ? '3306' : '5432'),
                DB_USERNAME: decodeURIComponent(url.username),
                DB_PASSWORD: decodeURIComponent(url.password),
                DB_SSL: url.searchParams.get('ssl') === 'true' ? 'true' : 'false',
              }
            : {}),
        },
        envFile: false,
        preload: [],
        timeoutMs: 25_000,
      }), 'database introspection OK')
    }
    finally {
      await admin?.unsafe(`DROP DATABASE IF EXISTS ${name}`)
      await admin?.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)
}
