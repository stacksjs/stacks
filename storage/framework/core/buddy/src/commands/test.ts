import type { CLI, TestingOptions } from '@stacksjs/types'
import process from 'node:process'
import { runAction } from '@stacksjs/actions/run-action'
import { resolveNamedTestFiles, withinSuite } from '@stacksjs/actions/test/runner'
import { bold, CommandExitError, cyan, dim, formatTable, green, intro, log, onSignal, onUnknownSubcommand, outro, red } from '@stacksjs/cli'
import { spawnOwnedProcess } from '@stacksjs/cli/owned-process'
import { Action } from '@stacksjs/enums'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { discoverTestFiles, parseBunTestCounts, partitionTestFiles, runParallelTests } from '../parallel-test'
import { resultFailed } from '../result'

export { discoverTestFiles, parseBunTestCounts, partitionTestFiles, runParallelTests }
export type { ParallelTestOptions, ParallelTestSummary, ParallelWorkerResult } from '../parallel-test'

/**
 * The environment the test actions read their named paths from.
 *
 * `buddy test <path>` used to accept the path, discard it and run the whole
 * suite, so a named failing file printed `0 fail` and exited 0
 * (stacksjs/stacks#2973). JSON in the environment rather than a flag because
 * `buddyOptionArgs` comma-joins an array into a single argv value.
 */
function testPathEnv(paths: string[] | undefined): { STACKS_TEST_PATHS: string } | undefined {
  return paths?.length ? { STACKS_TEST_PATHS: JSON.stringify(paths) } : undefined
}

/**
 * The test files under the paths a caller named, the way every other test
 * command finds them, or null when none were named. A path that names no test
 * ends the command: carrying on would report a pass for a test nobody ran.
 */
async function namedTestFiles(paths: string[] | undefined, suite?: 'unit' | 'feature'): Promise<string[] | null> {
  if (!paths?.length)
    return null

  try {
    const files = resolveNamedTestFiles(projectPath(), paths)
    return suite ? withinSuite(files, suite, paths) : files
  }
  catch (error) {
    await log.error(error instanceof Error ? error.message : String(error))
    process.exit(ExitCode.FatalError)
  }
}

/** What the command covered, so a caller who named paths is told. */
function scopedTests(label: string, paths: string[] | undefined): string {
  if (!paths?.length)
    return label

  return `${label} for ${paths.length === 1 ? paths[0] : `${paths.length} paths`}`
}

/**
 * Close a run that failed. The runner or compiler has printed what is wrong,
 * so only a failure it could not have explained is added: it never started, or
 * something killed it.
 */
async function reportFailure(label: string, result: { error?: unknown }, startTime: number | undefined): Promise<void> {
  if (result.error && !(result.error instanceof CommandExitError))
    await log.error(result.error instanceof Error ? result.error.message : String(result.error))
  await outro(label, { startTime, useSeconds: true, type: 'error' })
}

export function test(buddy: CLI): void {
  const descriptions = {
    command: 'Run your test suite',
    types: 'Typecheck your codebase',
    coverage: 'Generate a test coverage report',
    ui: 'Run your test suite in the browser',
    unit: 'Run your unit tests',
    feature: 'Run your feature tests',
    showReport: 'Show the test report',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('test [...paths]', descriptions.command)
    .option('-f, --feature', descriptions.feature, { default: false })
    .option('-u, --unit', descriptions.unit, { default: false })
    .option('--coverage', descriptions.coverage, { default: false })
    .option('--parallel', 'Run test files in parallel across worker processes with isolated databases', { default: false })
    .option('--processes [count]', 'Number of parallel worker processes (with --parallel)')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: true })
    .example('buddy test')
    .example('buddy test tests/unit/auth.test.ts')
    .example('buddy test --coverage')
    .example('buddy test --parallel --processes 4')
    .example('buddy test storage/framework/core/scheduler/tests')
    .action(async (paths: string[] | undefined, options: TestingOptions & { coverage?: boolean, parallel?: boolean, processes?: string | number }) => {
      const perf = await intro('buddy test')
      const env = {
        ...testPathEnv(paths),
        ...(options.coverage ? { STACKS_TEST_COVERAGE: '1' } : {}),
      }

      if (options.parallel) {
        let processes: number | undefined

        if (options.processes !== undefined && options.processes !== '') {
          const parsed = Number.parseInt(String(options.processes), 10)

          if (!Number.isFinite(parsed) || parsed <= 0) {
            await log.error(`Invalid --processes value "${options.processes}": expected a positive integer.`)
            process.exit(ExitCode.InvalidArgument)
          }

          processes = parsed
        }

        const suite = options.unit === options.feature ? undefined : options.unit ? 'unit' : 'feature'
        const files = await namedTestFiles(paths, suite)
        const summary = await runParallelTests({
          ...(files ? { files } : {}),
          cwd: projectPath(),
          processes,
          unit: Boolean(options.unit),
          feature: Boolean(options.feature),
          coverage: Boolean(options.coverage),
        })

        if (summary.totalFiles === 0) {
          await outro('No test files matched.', { startTime: perf, useSeconds: true })
          process.exit(ExitCode.Success)
        }

        for (const worker of summary.workerResults) {
          if (worker.exitCode !== 0 || options.verbose) {
            const label = worker.exitCode === 0 ? green(`Worker #${worker.workerId}`) : red(`Worker #${worker.workerId} (exit ${worker.exitCode})`)
            process.stdout.write(`\n${bold(label)} ${dim(`(${worker.files.length} file${worker.files.length === 1 ? '' : 's'}, ${worker.durationMs}ms)`)}\n`)
            if (worker.stdout.trim())
              process.stdout.write(`${worker.stdout.trimEnd()}\n`)
            if (worker.stderr.trim())
              process.stderr.write(`${worker.stderr.trimEnd()}\n`)
          }
        }

        process.stdout.write(`\n${formatTable(
          ['Worker', 'Files', 'Passed', 'Failed', 'Skipped', 'Duration', 'Status'],
          summary.workerResults.map(w => [
            cyan(`#${w.workerId}`),
            String(w.files.length),
            green(String(w.passed)),
            w.failed > 0 ? red(String(w.failed)) : '0',
            String(w.skipped),
            `${w.durationMs}ms`,
            w.exitCode === 0 ? green('PASS') : red('FAIL'),
          ]),
        )}\n`)

        const headline = `${summary.passed} pass, ${summary.failed} fail, ${summary.skipped} skip across ${summary.totalFiles} file(s) using ${summary.workers} worker(s)`

        if (!summary.ok) {
          await outro(`Parallel tests failed (${headline})`, { startTime: perf, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }

        await outro(`Parallel tests passed (${headline})`, { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      if (options.coverage && !options.feature && !options.unit) {
        const files = await namedTestFiles(paths)
        const proc = spawnOwnedProcess([process.execPath, 'test', '--coverage', ...(files ?? [])], {
          cwd: projectPath(),
          stdout: 'inherit',
          stderr: 'inherit',
          stopGraceMs: 500,
        })
        const dispose = onSignal('buddy-test-coverage', async () => {
          await proc.stop()
        })
        let exitCode = 1

        try {
          exitCode = (await proc.exited).code
        }
        finally {
          dispose()
          await proc.stop().catch(() => {})
        }

        if (exitCode !== 0) {
          await outro('Tests with coverage failed', { startTime: perf, useSeconds: true, type: 'error' })
          process.exit(ExitCode.FatalError)
        }

        await outro(scopedTests('Finished running tests with coverage', paths), {
          startTime: perf,
          useSeconds: true,
        })
        process.exit(ExitCode.Success)
      }

      if (options.feature && options.unit) {
        const result = await runAction(Action.Test, {
          ...options,
          childReportsFailure: true,
          cwd: projectPath(),
          env,
        })

        if (resultFailed(result)) {
          await reportFailure('Tests failed', result, perf)
          process.exit(ExitCode.FatalError)
        }
      }

      if (options.feature && !options.unit) {
        log.info('Running Feature tests...')

        const result = await runAction(Action.TestFeature, {
          ...options,
          childReportsFailure: true,
          cwd: projectPath(),
          env,
        })

        if (resultFailed(result)) {
          await reportFailure('Tests failed', result, perf)
          process.exit(ExitCode.FatalError)
        }
      }

      if (!options.feature && options.unit) {
        log.info('Running Unit tests...')

        const result = await runAction(Action.TestUnit, {
          ...options,
          childReportsFailure: true,
          cwd: projectPath(),
          env,
        })

        if (resultFailed(result)) {
          await reportFailure('Tests failed', result, perf)
          process.exit(ExitCode.FatalError)
        }
      }

      if (!options.feature && !options.unit) {
        const result = await runAction(Action.Test, {
          ...options,
          childReportsFailure: true,
          cwd: projectPath(),
          env,
        })

        if (resultFailed(result)) {
          await reportFailure('Tests failed', result, perf)
          process.exit(ExitCode.FatalError)
        }
      }

      await outro(scopedTests('Finished running tests', paths), {
        startTime: perf,
        useSeconds: true,
      })
      // Explicit success exit so CI pipelines see a deterministic 0
      // instead of relying on the implicit "no thrown error" exit code.
      process.exit(ExitCode.Success)
    })

  buddy
    .command('test:unit [...paths]', descriptions.unit)
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy test:unit')
    .example('buddy test:unit tests/unit/auth.test.ts')
    .action(async (paths: string[] | undefined, options: TestingOptions) => {
      const perf = await intro('buddy test:unit')
      const result = await runAction(Action.TestUnit, {
        ...options,
        childReportsFailure: true,
        verbose: true,
        cwd: projectPath(),
        env: testPathEnv(paths),
      })

      if (resultFailed(result)) {
        await reportFailure('Unit tests failed', result, perf)
        process.exit(ExitCode.FatalError)
      }

      await outro(scopedTests('Finished running unit tests', paths), {
        startTime: perf,
        useSeconds: true,
      })
    })

  buddy
    .command('test:feature [...paths]', descriptions.feature)
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy test:feature')
    .example('buddy test:feature tests/feature/login.test.ts')
    .action(async (paths: string[] | undefined, options: TestingOptions) => {
      const perf = await intro('buddy test:feature')
      const result = await runAction(Action.TestFeature, {
        ...options,
        childReportsFailure: true,
        verbose: true,
        cwd: projectPath(),
        env: testPathEnv(paths),
      })

      if (resultFailed(result)) {
        await reportFailure('Feature tests failed', result, perf)
        process.exit(ExitCode.FatalError)
      }

      await outro(scopedTests('Finished running feature tests', paths), {
        startTime: perf,
        useSeconds: true,
      })
    })

  buddy
    .command('test:ui', descriptions.ui)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: TestingOptions) => {
      const perf = await intro('buddy test:ui')
      const result = await runAction(Action.TestUi, {
        ...options,
        childReportsFailure: true,
        verbose: true,
        cwd: projectPath(),
      })

      if (resultFailed(result)) {
        await reportFailure('Browser tests failed', result, perf)
        process.exit(ExitCode.FatalError)
      }

      await outro('Finished running tests in the browser', {
        startTime: perf,
        useSeconds: true,
      })
    })

  buddy
    .command('test:types', descriptions.types)
    .alias('typecheck')
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: TestingOptions) => {
      const perf = await intro('buddy test:types')
      const result = await runAction(Action.Typecheck, {
        ...options,
        childReportsFailure: true,
        verbose: true,
        cwd: projectPath(),
      })

      if (resultFailed(result)) {
        await reportFailure('Typecheck failed', result, perf)
        process.exit(ExitCode.FatalError)
      }

      await outro('Finished running typecheck', {
        startTime: perf,
        useSeconds: true,
      })
    })

  buddy
    .command('test:page-audit', 'Audit pages in headless Chrome for duplicate API requests, failed requests, and console errors')
    .option('--url <urls>', 'Page URLs to audit, comma-separated (paths resolve against --base)')
    .option('--base [base]', 'Origin that paths in --url resolve against', { default: 'http://localhost:3000' })
    .option('--quiet-ms [ms]', 'How long the network must stay quiet before a page counts as loaded', { default: 1000 })
    .option('--timeout [ms]', 'Give up waiting for a page to settle after this long', { default: 15000 })
    .option('--mobile', 'Audit at a 390px phone viewport instead of 1440px', { default: false })
    .option('--json', 'Print the reports as JSON', { default: false })
    .option('--lighthouse', 'Also measure Performance, Accessibility, Best Practices and SEO with Lighthouse', { default: false })
    .option('--sitemap <file>', 'Audit every page in a local sitemap on --base')
    .option('--device <device>', 'Lighthouse profile: mobile, desktop or both', { default: 'both' })
    .option('--basic-auth', 'Authenticate on --base using STACKS_AUDIT_USERNAME and STACKS_AUDIT_PASSWORD', { default: false })
    .option('--min-score <score>', 'Required Lighthouse score in every category, from 0 to 100', { default: 100 })
    .option('--output <directory>', 'Directory for Lighthouse JSON, HTML and summary reports', { default: 'storage/framework/testing/lighthouse' })
    .example('buddy test:page-audit --url /,/dashboard --base http://localhost:3000')
    .example('buddy test:page-audit --url http://localhost:3000/pricing --json')
    .example('buddy test:page-audit --lighthouse --sitemap public/sitemap.xml --base http://localhost:3000 --min-score 100')
    .action(async (options: { url?: string, base?: string, quietMs?: number | string, timeout?: number | string, mobile?: boolean, json?: boolean, lighthouse?: boolean, sitemap?: string, device?: string, minScore?: number | string, output?: string, basicAuth?: boolean }) => {
      const { auditLighthouse, basicAuditOrigin, formatLighthouseResult, lighthouseTargets } = await import('@stacksjs/testing/lighthouse')
      const base = options.base || 'http://localhost:3000'
      const username = process.env.STACKS_AUDIT_USERNAME
      const password = process.env.STACKS_AUDIT_PASSWORD
      let targets: string[]
      let authOrigin: string | undefined

      try {
        targets = await lighthouseTargets(options)

        if (options.basicAuth) {
          authOrigin = basicAuditOrigin(base, targets)
          if (!username || !password) throw new TypeError('Set STACKS_AUDIT_USERNAME and STACKS_AUDIT_PASSWORD for --basic-auth')
          // Chrome and Lighthouse only need Chrome's auth cache.
          delete process.env.STACKS_AUDIT_USERNAME
          delete process.env.STACKS_AUDIT_PASSWORD
        }

        if (options.lighthouse) {
          if (!['mobile', 'desktop', 'both'].includes(options.device || 'both')) throw new TypeError('Choose mobile, desktop or both')

          const minimum = Number(options.minScore ?? 100)
          if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100) throw new TypeError('Minimum score must be between 0 and 100')
        }
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.InvalidArgument)
      }

      const { auditPage, formatPageAudit, installBasicAuth, launch, pageAuditClean } = await import('@stacksjs/testing/browser')
      const viewport = options.mobile ? { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 } : { width: 1440, height: 900 }
      // This one-shot command exits immediately. Await disposal of its Chrome
      // profile instead of leaving the shared browser's reuse timer pending.
      const { cdp, close, port } = await launch({ viewport, shared: false })
      const reports = []
      let lighthouse: Awaited<ReturnType<typeof auditLighthouse>> = []

      try {
        if (authOrigin) await installBasicAuth(cdp, authOrigin, username!, password!)

        for (const target of targets) {
          const url = new URL(target, base).href
          const report = await auditPage(url, { cdp, quietMs: Number(options.quietMs) || 1000, timeoutMs: Number(options.timeout) || 15000 })
          reports.push(report)
          if (!options.json) await log.info(formatPageAudit(report))
        }

        if (!authOrigin) await close()

        if (options.lighthouse) {
          // Keep the HTTP auth cache, but stop the audited page's timers and network activity.
          if (authOrigin) await cdp.send('Page.navigate', { url: 'about:blank' })
          lighthouse = await auditLighthouse({
            urls: targets,
            outputDir: options.output || projectPath('storage/framework/testing/lighthouse'),
            device: options.device as 'mobile' | 'desktop' | 'both', minimum: Number(options.minScore ?? 100),
            chromePort: authOrigin ? port : undefined,
            onResult: result => { if (!options.json) process.stdout.write(`${formatLighthouseResult(result)}\n`) },
          })
        }
      }
      finally {
        await close()
      }

      if (options.json) process.stdout.write(`${JSON.stringify(options.lighthouse ? { pages: reports, lighthouse } : reports, null, 2)}\n`)
      process.exit(reports.every(pageAuditClean) && lighthouse.every(result => result.passed) ? ExitCode.Success : ExitCode.FatalError)
    })

  onUnknownSubcommand(buddy, "test")
}
