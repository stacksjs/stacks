import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Disabled accounts (stacksjs/stacks#3605). The fixture runs in its own
 * process against a fresh SQLite file: the security event recorder registers
 * once per process, and the config it reads is the process's own. It runs
 * from the package, so the ORM finds the project's models.
 */
async function runFixture(name: string): Promise<{ code: number, output: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-disabled-accounts-'))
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

test('a disabled account loses everything it held, cannot sign in by any path, and can be enabled again', async () => {
  const { code, output } = await runFixture('disabled-accounts')
  expect(code, output).toBe(0)
  expect(output).toContain('disabled accounts OK')
}, 90_000)
