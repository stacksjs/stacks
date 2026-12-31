import type { OwnedProcess } from '@stacksjs/cli/owned-process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { onSignal } from '@stacksjs/cli'
import { spawnOwnedProcess } from '@stacksjs/cli/owned-process'

export interface ParallelTestOptions {
  /** Paths (files or directories) to discover tests in. */
  paths?: string[]
  /** Explicit list of test file paths (bypasses discovery when provided). */
  files?: string[]
  /** Working directory for discovery and spawned worker processes. */
  cwd?: string
  /** Number of worker processes (defaults to min(os.cpus().length, files.length)). */
  processes?: number
  /** Scope discovery to unit tests when `paths` is omitted. */
  unit?: boolean
  /** Scope discovery to feature tests when `paths` is omitted. */
  feature?: boolean
  /** Pass `--coverage` to each Bun test worker. */
  coverage?: boolean
  /** Extra environment variables merged into every worker process. */
  env?: Record<string, string | undefined>
}

export interface ParallelWorkerResult {
  workerId: number
  files: string[]
  dbPath: string
  exitCode: number
  passed: number
  failed: number
  skipped: number
  durationMs: number
  stdout: string
  stderr: string
}

export interface ParallelTestSummary {
  ok: boolean
  totalFiles: number
  workers: number
  passed: number
  failed: number
  skipped: number
  durationMs: number
  workerResults: ParallelWorkerResult[]
}

const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.cache', '.next', '.nuxt'])
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

function walkTestDir(dir: string, out: Set<string>): void {
  if (!existsSync(dir))
    return

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name))
        walkTestDir(join(dir, entry.name), out)
      continue
    }

    if (TEST_FILE_RE.test(entry.name))
      out.add(join(dir, entry.name))
  }
}

/**
 * Discover test files from explicit paths or the project's default test directories.
 *
 * A path the caller named that holds no test file throws: skipping it reported
 * a clean run for a file that never opened. The default directories may be
 * absent, since not every project has both suites.
 */
export function discoverTestFiles(
  paths?: readonly string[],
  options: { cwd?: string, unit?: boolean, feature?: boolean } = {},
): string[] {
  const cwd = options.cwd ?? process.cwd()
  const named = paths !== undefined && paths.length > 0
  const roots = named
    ? [...paths]
    : options.unit && !options.feature
      ? ['tests/unit']
      : options.feature && !options.unit
        ? ['tests/feature']
        : ['tests']

  const found = new Set<string>()

  for (const target of roots) {
    const abs = isAbsolute(target) ? target : resolve(cwd, target)

    if (!existsSync(abs)) {
      if (named)
        throw new Error(`Cannot run ${target}: no such file or directory`)
      continue
    }

    if (!statSync(abs).isDirectory()) {
      if (!TEST_FILE_RE.test(abs))
        throw new Error(`Cannot run ${target}: a test file is named *.test.ts or *.spec.ts (or .js, .tsx, .mts, ...)`)

      found.add(abs)
      continue
    }

    const under = new Set<string>()
    walkTestDir(abs, under)
    if (named && under.size === 0)
      throw new Error(`Cannot run ${target}: it holds no test files`)

    for (const file of under)
      found.add(file)
  }

  return [...found].sort()
}

/**
 * Partition test files evenly across up to `processes` buckets via round-robin.
 */
export function partitionTestFiles(files: readonly string[], processes: number): string[][] {
  if (files.length === 0)
    return []

  const count = Math.max(1, Math.min(Math.floor(processes) || 1, files.length))
  const buckets: string[][] = Array.from({ length: count }, () => [])

  files.forEach((file, index) => {
    buckets[index % count]!.push(file)
  })

  return buckets.filter(bucket => bucket.length > 0)
}

/**
 * Extract pass / fail / skip counts from Bun test runner output.
 */
export function parseBunTestCounts(output: string): { passed: number, failed: number, skipped: number } {
  const passMatches = [...output.matchAll(/(?:^|\n)\s*(\d+)\s+pass\b/g)]
  const failMatches = [...output.matchAll(/(?:^|\n)\s*(\d+)\s+fail\b/g)]
  const skipMatches = [...output.matchAll(/(?:^|\n)\s*(\d+)\s+skip\b/g)]

  const sumLast = (matches: RegExpMatchArray[]) =>
    matches.length > 0 ? Number.parseInt(matches[matches.length - 1]![1]!, 10) : 0

  return {
    passed: sumLast(passMatches),
    failed: sumLast(failMatches),
    skipped: sumLast(skipMatches),
  }
}

/**
 * Run test files concurrently across isolated Bun worker processes, each
 * provisioned with its own SQLite database file and `STACKS_TEST_WORKER_ID`.
 */
export async function runParallelTests(options: ParallelTestOptions = {}): Promise<ParallelTestSummary> {
  const cwd = options.cwd ?? process.cwd()
  const files = options.files !== undefined
    ? [...options.files]
    : discoverTestFiles(options.paths, { cwd, unit: options.unit, feature: options.feature })

  const startedAt = performance.now()

  if (files.length === 0) {
    return {
      ok: true,
      totalFiles: 0,
      workers: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      workerResults: [],
    }
  }

  const defaultProcs = Math.max(1, cpus().length)
  const requestedProcs = options.processes !== undefined && Number.isFinite(options.processes) && options.processes > 0
    ? Math.floor(options.processes)
    : defaultProcs
  const buckets = partitionTestFiles(files, requestedProcs)

  const tempDir = mkdtempSync(join(tmpdir(), 'stacks-parallel-test-'))
  const activeWorkers = new Set<OwnedProcess>()
  const disposeSignal = onSignal('buddy-parallel-test', async () => {
    await Promise.allSettled([...activeWorkers].map(worker => worker.stop()))
    rmSync(tempDir, { recursive: true, force: true })
  })

  try {
    const workerResults = await Promise.all(
      buckets.map(async (bucket, index): Promise<ParallelWorkerResult> => {
        const workerId = index + 1
        const dbPath = join(tempDir, `test-worker-${workerId}.sqlite`)
        const workerStart = performance.now()

        const cmd = [
          process.execPath,
          'test',
          ...(options.coverage ? ['--coverage'] : []),
          ...bucket,
        ]

        const dbConnection = options.env?.DB_CONNECTION || process.env.DB_CONNECTION || 'sqlite'
        const isSqlite = dbConnection === 'sqlite' || dbConnection === 'sqlite3'
        const baseDbName = options.env?.DB_DATABASE || process.env.DB_DATABASE || 'stacks_test'
        const workerDbEnv = isSqlite
          ? {
              DB_CONNECTION: dbConnection,
              DB_DATABASE_PATH: dbPath,
              DB_DATABASE: dbPath,
            }
          : {
              // Preserve non-SQLite Postgres/MySQL DB name with per-worker suffix instead of overwriting with a .sqlite path.
              DB_CONNECTION: dbConnection,
              DB_DATABASE: `${baseDbName}_w${workerId}`,
            }

        const child = spawnOwnedProcess(cmd, {
          cwd,
          env: {
            ...process.env,
            ...(options.env ?? {}),
            STACKS_TEST_WORKER_ID: String(workerId),
            ...workerDbEnv,
          },
          stdout: 'pipe',
          stderr: 'pipe',
          stopGraceMs: 500,
        })
        activeWorkers.add(child)

        try {
          const [exit, stdout, stderr] = await Promise.all([
            child.exited,
            child.stdout ? new Response(child.stdout).text() : Promise.resolve(''),
            child.stderr ? new Response(child.stderr).text() : Promise.resolve(''),
          ])
          const exitCode = exit.code

          const counts = parseBunTestCounts(`${stdout}\n${stderr}`)
          return {
            workerId,
            files: bucket,
            dbPath,
            exitCode,
            passed: counts.passed,
            failed: counts.failed,
            skipped: counts.skipped,
            durationMs: Math.round((performance.now() - workerStart) * 100) / 100,
            stdout,
            stderr,
          }
        }
        finally {
          activeWorkers.delete(child)
          await child.stop().catch(() => {})
        }
      }),
    )

    const passed = workerResults.reduce((acc, w) => acc + w.passed, 0)
    const failed = workerResults.reduce((acc, w) => acc + w.failed, 0)
    const skipped = workerResults.reduce((acc, w) => acc + w.skipped, 0)
    const ok = workerResults.every(w => w.exitCode === 0)

    return {
      ok,
      totalFiles: files.length,
      workers: workerResults.length,
      passed,
      failed,
      skipped,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      workerResults,
    }
  }
  finally {
    disposeSignal()
    await Promise.allSettled([...activeWorkers].map(worker => worker.stop()))
    rmSync(tempDir, { recursive: true, force: true })
  }
}
