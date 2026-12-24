import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Required password change. The fixture runs in its own process against a
 * fresh SQLite file, with no .env, and changes `config.auth` as it goes.
 */
test('an account told to choose a new password reaches only the change, until it has one of its own', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-password-change-'))
  try {
    const config = join(directory, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/password-change.ts`], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, APP_ENV: 'test', MAIL_MAILER: 'log', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(directory, 'auth.sqlite') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 80_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('PASS held at the change')
      expect(stdout).toContain('PASS changing lifts it')
      expect(stdout).toContain('PASS a reset lifts it')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 90_000)
