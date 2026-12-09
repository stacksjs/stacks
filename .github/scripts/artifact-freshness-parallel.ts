/**
 * Run all read-only artifact freshness checks concurrently, reporting every
 * failure by name instead of masking later checks behind an earlier failure.
 *
 * `declarations:check` is intentionally kept as its own sequential step in
 * `ci.yml` because it temporarily regenerates and restores tracked files.
 */
import { availableParallelism } from 'node:os'
import process from 'node:process'

interface Check {
  name: string
  args: string[]
}

const CHECKS: readonly Check[] = [
  { name: 'docs:buddy:check', args: ['run', 'docs:buddy:check'] },
  { name: 'docs:artifacts:check', args: ['run', 'docs:artifacts:check'] },
  { name: 'docs:capabilities:check', args: ['run', 'docs:capabilities:check'] },
  { name: 'docs:desktop-matrix:check', args: ['run', 'docs:desktop-matrix:check'] },
  { name: 'docs:links:check', args: ['run', 'docs:links:check'] },
  { name: 'docs:snippets:check', args: ['run', 'docs:snippets:check'] },
  { name: 'docs:agent-counts:check', args: ['run', 'docs:agent-counts:check'] },
  { name: 'docs:native-skills:check', args: ['run', 'docs:native-skills:check'] },
  { name: 'Subpath imports match declared ranges', args: ['.github/scripts/check-subpath-exports.ts'] },
  { name: 'Generated barrels are current', args: ['.github/scripts/check-generated-barrels.ts'] },
]

const root = new URL('../../', import.meta.url).pathname.replace(/\/$/, '')
const concurrency = Math.max(1, Math.min(Number(process.env.FRESHNESS_CONCURRENCY) || Math.min(4, availableParallelism()), CHECKS.length))

let next = 0
const failed: string[] = []

async function worker(): Promise<void> {
  while (next < CHECKS.length) {
    const check = CHECKS[next++]!
    const started = performance.now()
    const child = Bun.spawn([process.execPath, ...check.args], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const seconds = ((performance.now() - started) / 1000).toFixed(1)
    console.log(`::group::${check.name} (${code === 0 ? 'ok' : `exit ${code}`}, ${seconds}s)`)
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
    if (code !== 0) {
      console.log(`::error title=Artifact freshness::${check.name} failed (exit ${code})`)
      failed.push(check.name)
    }
    console.log('::endgroup::')
  }
}

await Promise.all(Array.from({ length: concurrency }, worker))
if (failed.length) {
  console.error(`Failing freshness checks: ${failed.join(', ')}`)
  process.exit(1)
}
