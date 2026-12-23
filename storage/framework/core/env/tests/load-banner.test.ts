import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The "loaded N/M variables" line used to head the output of every buddy
// command, and coding agents spent a filter on it in 39 sessions. Piped output
// now gets it only when it reports a problem.

let dir: string
const plugin = join(import.meta.dir, '../src/plugin.ts')

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'stacks-env-banner-'))
  writeFileSync(join(dir, 'app.env'), 'BANNER_ONE=1\nBANNER_TWO=2\n')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function load(env: Record<string, string> = {}): { stdout: string, stderr: string } {
  const script = `const { loadEnv } = await import(${JSON.stringify(plugin)}); loadEnv({ path: 'app.env', cwd: ${JSON.stringify(dir)} }); console.log(process.env.BANNER_ONE)`
  const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', script], {
    cwd: dir,
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
  })
  return { stdout: child.stdout.toString().trim(), stderr: child.stderr.toString() }
}

test('a normal load says nothing into a pipe', () => {
  const { stdout, stderr } = load()
  expect(stdout).toBe('1')
  expect(stderr).not.toContain('[env] loaded')
})

test('a file that applied nothing is still reported', () => {
  const { stdout, stderr } = load({ BANNER_ONE: 'shell', BANNER_TWO: 'shell' })
  expect(stdout).toBe('shell')
  expect(stderr).toContain('[env] loaded 0/2 variables from app.env')
})
