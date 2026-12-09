import { beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The password policy on every path that sets a password (stacksjs/stacks#3604).
 * The fixture runs in its own process against a fresh SQLite file, with no
 * .env, and changes `config.auth.passwordPolicy` and the compliance profile as
 * it goes: they are the process's own. Its breach check asks a range service
 * the fixture runs, and nothing leaves the machine.
 */
async function runFixture(name: string): Promise<{ code: number, output: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-password-policy-'))
  try {
    const config = join(directory, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/${name}.ts`], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, APP_ENV: 'test', MAIL_MAILER: 'log', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: join(directory, 'auth.sqlite') },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 110_000)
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

let run: { code: number, output: string }
beforeAll(async () => {
  run = await runFixture('password-policy-paths')
}, 120_000)

test('without a profile nothing changes, except that every path now holds the 8-character floor', () => {
  expect(run.output).toContain('PASS with no profile, the rules are as they were')
  expect(run.output).toContain('PASS fewer than 8 characters is refused on every path')
})

test('under a profile, registration, a change and a reset each refuse a short, breached or recent password', () => {
  expect(run.output).toContain('PASS registration refuses a short or breached password')
  expect(run.output).toContain('PASS a change refuses a short, breached or recent password')
  expect(run.output).toContain('PASS a reset refuses a short, breached or recent password, and keeps the link')
})

test('the history is the last 5 passwords, and none is kept when it is off', () => {
  expect(run.output).toContain('PASS the history is the last 5 passwords, the current one included')
  expect(run.output).toContain('PASS with no history, none is kept')
})

test('the actions answer 422 with the policy\'s message, and a refusal is not a failed reset', () => {
  expect(run.output).toContain('PASS the register and reset actions answer 422 with the policy\'s message')
})

test('a range service that cannot answer lets the password through, and the log says so', () => {
  expect(run.output).toContain('PASS a range service that cannot answer lets the password through')
  expect(run.output).toMatch(/The breached-password check could not reach 127\.0\.0\.1:1/)
})

test('the whole fixture passes, and nothing left the machine', () => {
  expect(run.code, run.output).toBe(0)
  expect(run.output).toContain('password policy paths OK')
})
