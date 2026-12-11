/**
 * Run the framework's independent TypeScript typecheck targets concurrently.
 *
 * `package.json`'s `typecheck` script runs 12 separate `tsc --noEmit` commands
 * sequentially (~66s on a 4-vCPU runner), and `orm`/`auth`/`router` rebuild
 * their `dist/` outputs right before running `tsc`.
 *
 * Phase 1 builds those 7 packages once in parallel topological order (and with
 * `--all`, installs `bench/routing` peers concurrently) so no concurrent `tsc`
 * process ever reads a half-written `dist/`. Phase 2 runs all pure read-only
 * `tsc --noEmit` / `stx typecheck` / `test:bench` checks in a bounded pool.
 */
import { mkdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { buildWorkspacePackages } from '../../storage/framework/core/build/src/workspace'

interface CheckTarget {
  label: string
  args: string[]
  cwd?: string
  /** Optional incremental buildinfo filename under storage/framework/.cache/typescript. */
  buildInfo?: string
}

const PREBUILD_PACKAGES = [
  'storage/framework/core/validation',
  'storage/framework/core/orm',
  'storage/framework/core/pagination',
  'storage/framework/core/faker',
  'storage/framework/core/query-builder',
  'storage/framework/core/types',
  'storage/framework/core/auth',
  'storage/framework/core/router',
] as const

// Ordered heaviest-first so long-running checks start immediately and don't
// create a tail straggler at the end of the worker pool.
const FRAMEWORK_TARGETS: readonly CheckTarget[] = [
  { label: 'tsconfig.framework.json', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'storage/framework/tsconfig.framework.json', '--pretty', 'false'] },
  { label: 'tsconfig.defaults.json', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'storage/framework/tsconfig.defaults.json', '--pretty', 'false'] },
  { label: 'actions typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/actions', buildInfo: 'actions-types.tsbuildinfo' },
  { label: 'env typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/env', buildInfo: 'env-types.tsbuildinfo' },
  { label: 'router typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/router', buildInfo: 'router-types.tsbuildinfo' },
  { label: 'cli typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/cli', buildInfo: 'cli-types.tsbuildinfo' },
  { label: 'config typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/config', buildInfo: 'config-types.tsbuildinfo' },
  { label: 'email typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/email', buildInfo: 'email-types.tsbuildinfo' },
  { label: 'auth typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/auth', buildInfo: 'auth-types.tsbuildinfo' },
  { label: 'queue typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/queue', buildInfo: 'queue-types.tsbuildinfo' },
  { label: 'events typecheck:types', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/events', buildInfo: 'events-types.tsbuildinfo' },
  { label: 'orm typecheck:inference', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'tsconfig.type-tests.json', '--pretty', 'false'], cwd: 'storage/framework/core/orm', buildInfo: 'orm-inference.tsbuildinfo' },
]

const ALL_SURFACES_TARGETS: readonly CheckTarget[] = [
  ...FRAMEWORK_TARGETS,
  { label: 'typecheck:views', args: ['run', 'typecheck:views'] },
  { label: 'typecheck:app', args: ['run', 'typecheck:app'] },
  { label: 'typecheck:type-tests', args: ['run', 'typecheck:type-tests'] },
  { label: 'typecheck:bench', args: ['x', '--bun', 'tsc', '--noEmit', '-p', 'bench/tsconfig.json', '--pretty', 'false'], buildInfo: 'bench.tsbuildinfo' },
]

const includeAll = process.argv.includes('--all')
const TARGETS = includeAll ? ALL_SURFACES_TARGETS : FRAMEWORK_TARGETS

const root = new URL('../../', import.meta.url).pathname.replace(/\/$/, '')
const tsCacheDir = join(root, 'storage/framework/.cache/typescript')
mkdirSync(tsCacheDir, { recursive: true })
const concurrency = Math.max(1, Math.min(Number(process.env.TYPECHECK_CONCURRENCY) || Math.min(4, availableParallelism()), TARGETS.length))

const prebuildTask = buildWorkspacePackages(PREBUILD_PACKAGES.map(dir => join(root, dir)))
const benchInstallTask = includeAll
  ? (async () => {
      const child = Bun.spawn([process.execPath, 'install', '--cwd', 'bench/routing', '--frozen-lockfile'], {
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
      if (code !== 0) {
        process.stderr.write(stdout + stderr)
        throw new Error(`bench/routing install failed with exit code ${code}`)
      }
    })()
  : Promise.resolve()

const [prebuilt] = await Promise.all([prebuildTask, benchInstallTask])
const buildFailed = prebuilt.filter(result => result.exitCode !== 0)
if (buildFailed.length) {
  console.error(`Typecheck prebuild failed for: ${buildFailed.map(result => result.name).join(', ')}`)
  process.exit(1)
}

let next = 0
const failed: string[] = []

async function worker(): Promise<void> {
  while (next < TARGETS.length) {
    const target = TARGETS[next++]!
    const started = performance.now()
    const extraArgs = target.buildInfo ? ['--incremental', '--tsBuildInfoFile', join(tsCacheDir, target.buildInfo)] : []
    const child = Bun.spawn([process.execPath, ...target.args, ...extraArgs], {
      cwd: target.cwd ? join(root, target.cwd) : root,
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
    if (code !== 0) failed.push(target.label)
    console.log(`::group::typecheck ${target.label} (${code === 0 ? 'ok' : `exit ${code}`}, ${seconds}s)`)
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
    console.log('::endgroup::')
  }
}

await Promise.all(Array.from({ length: concurrency }, worker))
if (failed.length) {
  console.error(`Typecheck failed for: ${failed.join(', ')}`)
  process.exit(1)
}
