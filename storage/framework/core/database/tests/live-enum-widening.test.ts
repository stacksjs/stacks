import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { SQL } from 'bun'

// A live enum (team roles from config) widens the database column when its
// values grow, on every dialect (stacksjs/stacks#3590). Real generation runs
// in a disposable app, never in the framework's corpus.
async function runFixture(env: Record<string, string>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'stacks-live-enum-'))
  try {
    const config = join(root, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/live-enum-widening.ts`], {
      cwd: root,
      env: { ...process.env, APP_ENV: 'test', ...env },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 50_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('live enum widening OK')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally { await rm(root, { recursive: true, force: true }) }
}

test('SQLite: a live enum that gains values rebuilds the CHECK constraint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-live-enum-db-'))
  try { await runFixture({ DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(root, 'app.sqlite') }) }
  finally { await rm(root, { recursive: true, force: true }) }
}, 60_000)

test.skipIf(!process.env.STACKS_TEST_POSTGRES_URL)('Postgres: a live enum that gains values adds them to its type', async () => {
  const admin = new URL(process.env.STACKS_TEST_POSTGRES_URL!)
  const name = `stacks_live_enum_${process.pid}_${Date.now()}`
  const server = new SQL(admin.toString())
  await server.unsafe(`CREATE DATABASE "${name}"`)
  try {
    const url = new URL(admin.toString())
    url.pathname = `/${name}`
    await runFixture({ DB_CONNECTION: 'postgres', DB_HOST: url.hostname, DB_PORT: url.port || '5432', DB_DATABASE: name, DB_USERNAME: decodeURIComponent(url.username), DB_PASSWORD: decodeURIComponent(url.password), LIVE_ENUM_PG: url.toString() })
  }
  finally {
    await server.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await server.close()
  }
}, 60_000)
