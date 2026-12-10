import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

test('keeps an incomplete SQLite snapshot pending when the corpus omits a modeled foreign key', () => {
  const root = mkdtempSync(join(tmpdir(), 'stacks-incomplete-snapshot-'))
  try {
    const config = join(root, 'bunfig.toml')
    writeFileSync(config, 'preload = []\n')
    const result = Bun.spawnSync([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/incomplete-sqlite-snapshot.ts`], {
      cwd: root,
      env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(root, 'app.sqlite') },
      timeout: 30_000,
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 35_000)
