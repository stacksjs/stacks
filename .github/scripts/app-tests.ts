/**
 * Split the application test suite (`tests/**`) across CI shards so browser E2E
 * suites and unit/integration suites finish in ~3.5-4.5 minutes instead of
 * running sequentially for 11.6 minutes inside `test (buddy)`.
 *
 * Discovery delegates to `resolveTestSuiteFilters(root, [''])` — the exact
 * collector `buddy test` uses — so any new test file under `tests/` is
 * automatically included in either `app-1` (non-E2E) or `app-2` (E2E).
 *
 * Inside `app-2`, dashboard E2E tests each spin up their own disposable
 * Postgres database, free port, scratch project, and headless Chrome, so
 * splitting `pages.test.ts` (the heaviest file) in parallel with the remaining
 * E2E files cuts wall time roughly in half on a 4-vCPU runner.
 *
 * Usage: bun .github/scripts/app-tests.ts <app-1|app-2>
 */
import process from 'node:process'
import { intoTestBatches, resolveTestSuiteFilters, testBatchFiles } from '../../storage/framework/core/actions/src/test/runner'

export const APP_SHARDS = ['app-1', 'app-2'] as const
export type AppShard = (typeof APP_SHARDS)[number]

export function assignAppShards(root: string): Record<AppShard, string[]> {
  const all = resolveTestSuiteFilters(root, ['']).sort()
  return {
    'app-1': all.filter(file => !file.startsWith('./tests/e2e/')),
    'app-2': all.filter(file => file.startsWith('./tests/e2e/')),
  }
}

/** Partition E2E files into three balanced concurrent groups on a 4-vCPU runner. */
export function splitE2EGroups(files: readonly string[]): string[][] {
  const pages = files.filter(file => file.endsWith('/pages.test.ts'))
  const appearance = files.filter(file => file.endsWith('/appearance-settings.test.ts'))
  const rest = files.filter(file => !file.endsWith('/pages.test.ts') && !file.endsWith('/appearance-settings.test.ts'))
  return [pages, appearance, rest].filter(group => group.length > 0)
}

async function runBatch(root: string, files: readonly string[], label: string, capture = false): Promise<number> {
  const child = Bun.spawn([process.execPath, 'test', '--isolate', ...files], {
    cwd: root,
    stdout: capture ? 'pipe' : 'inherit',
    stderr: capture ? 'pipe' : 'inherit',
    env: process.env,
  })
  if (!capture) return await child.exited
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  console.log(`::group::${label} (${code === 0 ? 'ok' : `exit ${code}`})`)
  process.stdout.write(stdout)
  if (stderr) process.stderr.write(stderr)
  console.log('::endgroup::')
  return code
}

async function run(root: string, shard: string): Promise<void> {
  if (!APP_SHARDS.includes(shard as AppShard))
    throw new Error(`Unknown app shard ${shard}: expected one of ${APP_SHARDS.join(', ')}`)
  const files = assignAppShards(root)[shard as AppShard]
  if (!files.length) return

  if (shard === 'app-2') {
    // Each dashboard E2E test uses its own disposable Postgres database,
    // scratch project, free port, Chrome instance, and per-run migrations.lock
    // (via STACKS_MIGRATIONS_LOCK_PATH in harness.ts), so the 3 balanced groups
    // run safely in parallel on a 4-vCPU runner (~140s vs ~355s serially).
    const groups = splitE2EGroups(files)
    const codes = await Promise.all(
      groups.map((group, index) => runBatch(root, group, `app-2 e2e worker ${index + 1}/${groups.length} (${group.length} files)`, groups.length > 1)),
    )
    const firstFailure = codes.find(code => code !== 0)
    if (firstFailure !== undefined) process.exit(firstFailure)
    return
  }

  const size = testBatchFiles()
  const batches = size ? intoTestBatches(files, size) : [files]
  let failed = 0
  for (const [index, batch] of batches.entries()) {
    console.log(`::group::app-1 batch ${index + 1}/${batches.length} (${batch.length} files)`)
    const code = await runBatch(root, batch, `app-1 batch ${index + 1}`)
    console.log('::endgroup::')
    if (code !== 0 && failed === 0) failed = code
  }
  if (failed !== 0) process.exit(failed)
}

if (import.meta.main) {
  const root = new URL('../../', import.meta.url).pathname.replace(/\/$/, '')
  const shard = process.argv[2]
  if (!shard || shard === '--list') {
    const shards = assignAppShards(root)
    for (const [name, files] of Object.entries(shards))
      console.log(`${name} (${files.length} files)`)
  }
  else {
    await run(root, shard)
  }
}
