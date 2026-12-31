/**
 * Local pre-flight for `buddy release`.
 *
 * `.github/workflows/release.yml` gates publishing on the pinned checks, but it
 * only gets to run after a tag has been pushed. By then the failure costs a
 * re-tag. Running the same checks here means a stale artifact stops the release
 * before the version is bumped, the commit is made, or the tag exists.
 *
 * The check list is DERIVED from package.json rather than written out again.
 * There are already copies in ci.yml and release.yml, and a third hand-kept
 * list would be the same drift problem this whole gate exists to prevent.
 * Declaration freshness and every registered `docs:*:check` run before a tag
 * is created, including runtime inventories changed by dependency upgrades.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Set to '1' or 'true' to skip the pre-flight. Mirrors the workflow's RELEASE_GATE_BYPASS variable. */
export const BYPASS_ENV = 'RELEASE_GATE_BYPASS'

export interface PreflightResult {
  ran: string[]
  failures: Array<{ script: string, output: string }>
  bypassed: boolean
}

/**
 * The pinned suite: declaration freshness and every `docs:…:check` script.
 *
 * Deliberately narrow. `types:check`, `format:check` and `deps:lockfile:check`
 * also end in `:check` but are not generated-artifact freshness checks, they
 * are slow, and two of them have no generator to fix them with.
 */
export function pinnedCheckScripts(scripts: Record<string, unknown>): string[] {
  return Object.keys(scripts)
    // The middle segment is optional so a bare `docs:check` would still be
    // picked up; requiring one silently dropped the unsegmented scripts.
    .filter(name => name === 'declarations:check' || /^docs:(?:[\w:-]+:)?check$/.test(name))
    .sort()
}

/**
 * Whether a script just runs one of buddy's `docs:*` tools. Those regenerate and
 * check the Stacks framework repository's own artifacts (its openapi.json, its
 * command reference, its docs links) and refuse to run anywhere else.
 */
function runsFrameworkDocsTool(command: unknown): boolean {
  return typeof command === 'string' && /(?:^|\s)(?:\.\/)?(?:buddy|bud|stacks)\s+docs:(?!style-guide(?::|\s|$))/.test(command)
}

/**
 * The pinned checks that can run in `cwd`.
 *
 * An application's package.json is scaffolded with the framework's `docs:*`
 * scripts, but its checks can never pass there: the tools refuse to run outside
 * the framework repository. Counting them blocked every release of every app,
 * on Stacks 0.75.522 and later, with a message about a repository the app does
 * not contain. A `docs:*:check` the app wrote itself still runs.
 */
export function readPinnedChecks(cwd: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    const scripts = pkg.scripts ?? {}
    const names = pinnedCheckScripts(scripts)
    if (existsSync(join(cwd, 'storage/framework/core/buddy')))
      return names

    return names.filter(name => !runsFrameworkDocsTool(scripts[name]))
  }
  catch {
    // A release from a tree with no readable package.json has bigger problems,
    // and failing the pre-flight open here would be worse than useless.
    return []
  }
}

function isBypassed(env: Record<string, string | undefined>): boolean {
  const value = env[BYPASS_ENV]
  return value === '1' || value === 'true'
}

/**
 * Run every pinned check, concurrently, and report all failures.
 *
 * Concurrent because each one pays roughly five seconds of buddy CLI startup;
 * sequentially the suite is about a minute, in parallel it is closer to the
 * slowest single check. They are independent read-only checks, so there is
 * nothing to serialise.
 *
 * Reports ALL failures rather than stopping at the first: a release blocked by
 * two stale artifacts should cost one round trip, not two.
 */
export async function runPinnedChecks(options: {
  cwd: string
  env?: Record<string, string | undefined>
  scripts?: string[]
  concurrency?: number
  timeoutMs?: number
} = { cwd: process.cwd() }): Promise<PreflightResult> {
  const env = options.env ?? process.env
  if (isBypassed(env))
    return { ran: [], failures: [], bypassed: true }

  const scripts = options.scripts ?? readPinnedChecks(options.cwd)
  if (scripts.length === 0)
    return { ran: [], failures: [], bypassed: false }

  const maxConcurrency = Math.max(1, Math.min(options.concurrency ?? 2, scripts.length))
  const timeoutMs = options.timeoutMs ?? 5 * 60_000
  const results: Array<{ script: string, exitCode: number, output: string }> = new Array(scripts.length)

  const runOne = async (idx: number): Promise<void> => {
    const script = scripts[idx]!
    const proc = Bun.spawn([process.execPath, 'run', script], {
      cwd: options.cwd,
      env: env as Record<string, string>,
      stdout: 'pipe',
      stderr: 'pipe',
      detached: process.platform !== 'win32',
    })
    const killTree = () => {
      if (process.platform !== 'win32') {
        try { process.kill(-proc.pid, 'SIGKILL') } catch {}
      }
      else {
        try { proc.kill('SIGKILL') } catch {}
      }
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)
    timer.unref?.()

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      results[idx] = {
        script,
        exitCode: timedOut ? 124 : exitCode,
        output: timedOut ? `Timed out after ${timeoutMs}ms\n${stdout}${stderr}`.trim() : `${stdout}${stderr}`.trim(),
      }
    }
    finally {
      clearTimeout(timer)
      killTree()
    }
  }

  // `declarations:check` snapshots, regenerates, and restores files in-place,
  // so running it concurrently with other checks races on the working tree.
  const serialIndices: number[] = []
  const parallelIndices: number[] = []
  for (let i = 0; i < scripts.length; i++) {
    if (scripts[i] === 'declarations:check')
      serialIndices.push(i)
    else
      parallelIndices.push(i)
  }

  for (const idx of serialIndices)
    await runOne(idx)

  let nextPos = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const pos = nextPos++
      if (pos >= parallelIndices.length) break

      await runOne(parallelIndices[pos]!)
    }
  }

  if (parallelIndices.length > 0)
    await Promise.all(Array.from({ length: Math.min(maxConcurrency, parallelIndices.length) }, () => worker()))

  return {
    ran: scripts,
    failures: results.filter(r => r.exitCode !== 0).map(r => ({ script: r.script, output: r.output })),
    bypassed: false,
  }
}

/** The message shown when the pre-flight blocks a release. */
export function formatPreflightFailure(failures: PreflightResult['failures']): string {
  const diagnosticLines = (output: string): string[] => output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line
      && !line.startsWith('[env]')
      && !line.startsWith('$ ')
      && !line.startsWith('error: script'))

  const lines = [
    `Release blocked: ${failures.length} pinned check${failures.length === 1 ? '' : 's'} failed.`,
    '',
  ]

  for (const failure of failures) {
    lines.push(`  ${failure.script}`)
    // The check's own output already names the stale artifact and the generator
    // that refreshes it, so quote it rather than paraphrasing. Strip the wrapper
    // noise first: the env plugin's banner, `bun run`'s `$ ./buddy …` echo, and
    // its trailing `error: script … exited` line all crowd out the one or two
    // lines that actually say what is wrong.
    // The environment loader can print a multiline array before the check's
    // own diagnostic. Remove that wrapper as one block before truncating.
    // Keep it when it is the only diagnostic, so an environment failure still
    // explains why the check failed.
    const informative = diagnosticLines(failure.output.replace(/^\[env-plugin\] Errors: \[\r?\n[\s\S]*?^\][ \t]*\r?$/gm, ''))
    const diagnostics = informative.length ? informative : diagnosticLines(failure.output)

    for (const line of diagnostics.slice(0, 4))
      lines.push(`    ${line}`)
    lines.push('')
  }

  lines.push('Nothing was bumped, committed, or tagged.')
  lines.push(`Regenerate the affected artifacts and retry, or set ${BYPASS_ENV}=1 to release anyway.`)

  return lines.join('\n')
}
