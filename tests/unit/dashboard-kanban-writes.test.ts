import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'

// Keep the framework's process-wide database connection isolated from other suites.
test('Kanban actions preserve board state across stale and valid edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-writes-'))
  try {
    const config = join(dir, 'bunfig.toml')
    writeFileSync(config, '# no preload\n')
    const child = Bun.spawnSync([process.execPath, `--config=${config}`, '--no-env-file', join(import.meta.dir, 'fixtures/dashboard-kanban-writes.ts')], {
      env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(dir, 'kanban.sqlite') },
      timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(child.stdout.toString()).toContain('Kanban writes OK')
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)
