import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The discoverable passkey sign-in route had no test that ran its action:
 * passkey-ceremonies covers the library, not the response or the session it
 * issues. It runs in its own process because it pins config and the database.
 */
test('POST /auth/passkeys/authentication signs in once, checks the origin and records the sign-in', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-passkey-action-'))
  try {
    const config = join(directory, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/passkey-authentication-action.ts`], {
      env: { ...process.env, APP_ENV: 'test', APP_URL: 'https://example.com', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(directory, 'auth.sqlite') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 50_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('passkey authentication action OK')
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
