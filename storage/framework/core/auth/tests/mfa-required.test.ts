import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Required MFA (stacksjs/stacks#3601). The fixture runs in its own process
 * against a fresh SQLite file, with no .env, and changes `config.auth.mfa`
 * and the compliance profile as it goes: they are the process's own. It runs
 * from the package, so the ORM finds the project's models.
 */
async function runFixture(name: string): Promise<{ code: number, output: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-mfa-required-'))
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

test('an account that must have a second factor and has none reaches only enrollment, until it has one', async () => {
  const { code, output } = await runFixture('mfa-required')
  expect(code, output).toBe(0)
  expect(output).toContain('PASS refused everywhere but enrollment')
  expect(output).toContain('PASS the module, the library middleware and the page gate')
  expect(output).toContain('required MFA OK')
}, 90_000)

test('such an account signs in and is told to enroll; a passkey account signs in with its passkey', async () => {
  const { code, output } = await runFixture('mfa-sign-in')
  expect(code, output).toBe(0)
  expect(output).toContain('PASS signing in')
  expect(output).toContain('signing in under required MFA OK')
}, 90_000)

test('of the default auth routes, only enrollment, the account itself and signing out let such an account through', async () => {
  const { code, output } = await runFixture('mfa-enrolling-routes')
  expect(code, output).toBe(0)
  expect(output).toMatch(/PASS \d+ of \d+ signed-in routes refuse, the 12 enrollment routes do not/)
}, 90_000)
