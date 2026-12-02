/**
 * `log.x(...)` followed immediately by `process.exit()` (stacksjs/stacks#3585).
 *
 * Most buddy commands end that way, and the line before the exit used to be
 * lost: every method awaited the logger before writing, so the console write
 * was always at least a microtask behind, and `process.exit` runs before any
 * microtask. A command that failed exited 1 with no message at all.
 *
 * Each case runs in its own process, because the thing under test is what
 * reaches the pipe before that process ends.
 */

import { describe, expect, it } from 'bun:test'
import { join, resolve } from 'node:path'
import process from 'node:process'

const repositoryRoot = resolve(import.meta.dir, '../../../../..')
// An empty bunfig, so the app's own preloads stay out of the measurement.
const config = join(repositoryRoot, 'bench/startup/bunfig.toml')
const fixture = join(import.meta.dir, 'fixtures/exit-probe.ts')

async function run(mode: string, extraEnv: Record<string, string> = {}): Promise<{ exitCode: number, output: string }> {
  const env: Record<string, string | undefined> = { ...process.env, LOG_WRITE_TO_FILE: 'false', LOG_FORMAT: 'text', ...extraEnv }
  delete env.LOG_LEVEL

  const child = Bun.spawn([process.execPath, '--no-env-file', `--config=${config}`, fixture, mode], {
    cwd: repositoryRoot,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { exitCode, output: stdout + stderr }
}

function expectInOrder(output: string, lines: string[]): void {
  let from = 0
  for (const line of lines) {
    const at = output.indexOf(line, from)
    expect(at, `"${line}" missing or out of order in:\n${output}`).toBeGreaterThanOrEqual(0)
    from = at + line.length
  }
}

describe('log output before process.exit', () => {
  it('is printed when the logger has not been built yet', async () => {
    const { exitCode, output } = await run('cold')

    expect(exitCode).toBe(1)
    expectInOrder(output, ['info line', 'warn line', 'error line'])
  }, 20_000)

  it('is printed when the logger is already built', async () => {
    const { exitCode, output } = await run('warm')

    expect(exitCode).toBe(1)
    expectInOrder(output, ['warm-up line', 'info line', 'warn line', 'error line'])
  }, 20_000)

  it('is printed once, not again by the exit listener', async () => {
    for (const mode of ['cold', 'warm']) {
      const { output } = await run(mode)
      expect(output.split('error line').length - 1).toBe(1)
    }
  }, 30_000)

  it('keeps JSON output as JSON while the logger is still being built', async () => {
    const { output } = await run('cold', { LOG_FORMAT: 'json' })
    const records = output.trim().split('\n').map(line => JSON.parse(line) as { level: string, message: string })

    expect(records.map(r => [r.level, r.message])).toEqual([
      ['info', 'info line'],
      ['warning', 'warn line'],
      ['error', 'error line'],
    ])
  }, 20_000)

  it('is not cut at the pipe buffer when stderr is nonblocking', async () => {
    const { output } = await run('large')

    // 200 KB is three times a pipe buffer; a raw `writeSync` stops at 64 KiB.
    expect(output).toContain(`large:${'x'.repeat(200_000)}:end`)
  }, 20_000)
})
