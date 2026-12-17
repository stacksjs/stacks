import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Security events (stacksjs/stacks#3608). Each fixture runs in its own
 * process against a fresh SQLite file, because the recorder registers once
 * per process and the config it reads is the process's own. It runs from the
 * package, so the ORM finds the project's models: signing in looks up a User.
 */
async function runFixture(name: string): Promise<{ code: number, output: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-security-events-'))
  try {
    const config = join(directory, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/${name}.ts`], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, APP_ENV: 'test', MAIL_MAILER: 'log', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(directory, 'auth.sqlite') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 80_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      return { code, output: `${stdout}\n${stderr}` }
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('the recorder writes each event with its context, as a hash chain, and only when it is on', async () => {
  const { code, output } = await runFixture('security-events')
  expect(code, output).toBe(0)
  expect(output).toContain('security events OK')
  // Before `buddy migrate` has created the table: one warning, nothing thrown.
  expect(output.match(/security_events is missing/g)?.length).toBe(1)
}, 90_000)

test('each auth path announces its event once, and every one is recorded', async () => {
  const { code, output } = await runFixture('security-event-paths')
  expect(code, output).toBe(0)
  expect(output).toMatch(/security event paths OK \(\d+ events\)/)
}, 90_000)

test('unscoped role changes preserve team assignments and other users', async () => {
  const { code, output } = await runFixture('unscoped-role-changes')
  expect(code, output).toBe(0)
}, 90_000)
