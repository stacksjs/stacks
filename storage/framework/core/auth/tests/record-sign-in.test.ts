import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * `recordSignIn` stamps users.last_login_at for access reviews
 * (stacksjs/stacks#3606). Each sign-in path asserts the stamp in its own
 * test; this one covers an app that has not migrated since upgrading, where
 * the column is missing and sign-in has to keep working.
 */
test('recordSignIn writes nothing without the column, and signing in still works', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-record-sign-in-'))
  try {
    const config = join(directory, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/record-sign-in.ts`], {
      env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(directory, 'auth.sqlite') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 50_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('record sign-in OK')
      expect(`${stdout}${stderr}`).toContain('users.last_login_at is missing')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)
