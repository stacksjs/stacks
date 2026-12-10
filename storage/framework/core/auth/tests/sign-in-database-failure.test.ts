import { Buffer } from 'node:buffer'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { expect, test } from 'bun:test'

/**
 * A database that fails for a moment must not sign anyone out. Recording a
 * token's last use or a session's activity is bookkeeping, and a write that
 * fails leaves the visitor signed in. A lookup that cannot read is not an
 * answer either: the page gate says so with a 503 instead of sending a
 * visitor who may be signed in to the sign-in page. A refusal stands when its
 * own cleanup cannot be written. The cases are in
 * fixtures/sign-in-database-failure.ts, which runs in its own process against
 * a throwaway SQLite file.
 */
test('a database failure never reads as signed out', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-sign-in-failure-'))
  try {
    const database = join(directory, 'auth.sqlite')
    const config = join(directory, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/sign-in-database-failure.ts`], {
      // Only what the fixture needs: no variable from this process's own
      // environment reaches it.
      env: {
        PATH: process.env.PATH ?? '',
        HOME: directory,
        TMPDIR: directory,
        APP_ENV: 'test',
        APP_KEY: `base64:${Buffer.from('sign-in-failure-test-key-32byte!').toString('base64')}`,
        DB_CONNECTION: 'sqlite',
        DB_DATABASE_PATH: database,
        STACKS_SIGN_IN_FAILURE_DB: database,
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
        AWS_CONFIG_FILE: '/dev/null',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    let timedOut = false
    const watchdog = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 40_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(timedOut, 'the fixture must finish without a watchdog kill').toBe(false)
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('sign-in database failure OK')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally { await rm(directory, { recursive: true, force: true }) }
}, 45_000)
