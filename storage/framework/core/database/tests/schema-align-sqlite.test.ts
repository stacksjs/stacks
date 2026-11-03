import { expect, test } from 'bun:test'
import { runIsolated } from '@stacksjs/testing'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The exported alignment API and actual Buddy command must inspect a real SQLite
// file. This catches public dialect admission and preservation, not SQL mocks.
for (const mode of ['api', 'cli', 'apply', 'cli-apply', 'migrate', 'provider-postgres', 'provider-turso', 'custom-apply', 'case-apply', 'enum-apply', 'constant-apply', 'table-constraints-apply', 'unsafe', 'unsafe-empty', 'primary', 'partial-unique', 'rollback', 'writer', 'replan', 'fk-apply', 'fk-default', 'fk-violation', 'integrity', 'seed'] as const) {
  const behavior = mode.startsWith('provider-') ? 'refuses a provider override and preserves the unused file' : mode === 'case-apply' ? 'matches existing identifiers without duplicate additions' : mode.includes('apply') ? 'applies missing columns losslessly' : 'checks its native safety and preservation contract'
  test(`SQLite model alignment ${mode} ${behavior}`, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'stacks-sqlite-align-')))
    try {
      const config = join(root, 'bunfig.toml')
      await writeFile(config, 'preload = []\n')
      const result = await runIsolated(`${import.meta.dir}/fixtures/schema-align-sqlite.ts`, {
        cwd: root,
        bunfig: config,
        envFile: false,
        args: [mode],
        timeoutMs: 10_000,
        env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(root, 'app.sqlite'), STACKS_SQLITE_ALIGN_ROOT: root, DATABASE_URL: undefined, DB_HOST: '127.0.0.1', DB_PORT: '1', DB_DATABASE: 'unused', DB_USERNAME: 'fixture', DB_PASSWORD: '', TURSO_DATABASE_URL: 'libsql://127.0.0.1:1', TURSO_AUTH_TOKEN: '' },
      })
      expect(result.timedOut, `${result.stdout}\n${result.stderr}`).toBe(false)
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0)
      expect(result.stdout).toContain(`SQLite alignment ${mode} preserved data`)
    }
    finally { await rm(root, { recursive: true, force: true }) }
  }, 15_000)
}
