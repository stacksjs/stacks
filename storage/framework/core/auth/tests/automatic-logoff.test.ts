import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Automatic logoff (stacksjs/stacks#3602). Under a compliance profile a
 * session ends after 15 minutes unused or 12 hours after sign-in, a refresh
 * brings neither back, and remember-me cookies stop signing people in. With
 * no profile everything works as it did. The cases are in
 * fixtures/automatic-logoff.ts, which runs in its own process against a
 * throwaway SQLite file.
 */
test('automatic logoff follows the compliance profile', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-automatic-logoff-'))

  try {
    const database = join(directory, 'auth.sqlite')
    const config = join(directory, 'bunfig.toml')
    await writeFile(config, 'preload = []\n')
    const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/automatic-logoff.ts`], {
      env: { ...process.env, APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: database, STACKS_AUTOMATIC_LOGOFF_DB: database },
      stdout: 'pipe', stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill(), 40_000)

    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('automatic logoff OK')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }
  finally { await rm(directory, { recursive: true, force: true }) }
}, 45_000)

/**
 * The sign-in card shows the notice its container passes in. What the
 * container says for each `?signed_out=` runs through the page's own script
 * in tests/unit/dashboard-native-bindings.test.ts. The card is
 * userland-copied stx in defaults/, so, like social-signin-landing, this
 * reads its source.
 */
test('the sign-in card shows why automatic logoff sent the visitor there', () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, '../../../defaults/resources/components/Dashboard/Auth', file), 'utf-8')
  expect(read('LoginDashboard.stx')).toContain(':notice="notice()"')

  const card = read('Login.stx')
  expect(card).toContain("const notice = useReactiveProp<string>('notice', '')")
  expect(card).toMatch(/<div\s+:if="notice\(\) && !error\(\)"\s+role="status"[^>]*>[\s\S]*?\{\{ notice\(\) \}\}/)
})
