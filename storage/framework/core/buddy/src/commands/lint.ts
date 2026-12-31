import type { CLI, LintOptions } from '@stacksjs/types'
import process from 'node:process'
import { intro, log, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { ExitCode } from '@stacksjs/types'

/**
 * Run a code-style action from `@stacksjs/actions`. The package's export
 * conditions resolve to its TS source in a vendored monorepo and to its built
 * output from node_modules, so a single clean import works in both layouts —
 * no reaching into `dist/`, and the action drives pickier through its SDK
 * rather than spawning `bunx pickier`. Exits non-zero on failure so the
 * commands drop straight into CI.
 */
async function runStyleAction(
  entry: 'lintProject' | 'lintFix' | 'formatProject',
  label: string,
  options?: { write?: boolean, check?: boolean, maxWarnings?: number, noIgnore?: boolean, verbose?: boolean, paths?: readonly string[] },
): Promise<void> {
  const actions = await import('@stacksjs/actions')
  const { ok } = await actions[entry](options as never)

  if (!ok) {
    await log.error(`${label} reported failure`)
    process.exit(ExitCode.FatalError)
  }
}

function wantsNoIgnore(options: { noIgnore?: boolean, ignore?: boolean, 'no-ignore'?: boolean }): boolean {
  return options.noIgnore === true || options['no-ignore'] === true || options.ignore === false
}

/**
 * Render the stx conformance report and own the exit code.
 *
 * Baselines come from `config/code-style.ts` (`stx.baselines`). Dropping BELOW one is a failure too:
 * the count is stale, and a ratchet that only ever loosens is theatre. When
 * that happens the new numbers are printed ready to paste back, rather than
 * having the linter rewrite a config file underneath the author.
 */
async function runStxChecks(startTime: number): Promise<void> {
  const { runStxLint } = await import('@stacksjs/actions')
  const report = await runStxLint()

  // One buffer, one write: `log.*` is async and `console.log` is not, so
  // interleaving them detaches every heading from the list it introduces.
  const out: string[] = ['']

  for (const r of report.results) {
    if (r.status === 'fail') {
      out.push(`  FAIL  ${r.label}`)
      out.push(`        ${r.count} found, baseline ${r.baseline}${r.why ? ` (${r.why})` : ''}`)
      for (const line of r.detail.slice(0, 8)) out.push(`          ${line}`)
    }
    else if (r.status === 'loosened') {
      out.push(`  DROP  ${r.label}: ${r.count} < baseline ${r.baseline} - lower it in config/code-style.ts`)
    }
    else {
      out.push(`  ok    ${r.label}${r.baseline > 0 ? `  (${r.count}, held)` : ''}`)
    }
  }

  if (report.distMissing)
    out.push('', '  note: no build output found - the dist checks did not run. Run `./buddy build` first.')

  if (report.loosened > 0) {
    out.push('', '  Current counts, for config/code-style.ts:')
    for (const [id, count] of Object.entries(report.counts).sort(([a], [b]) => a.localeCompare(b)))
      out.push(`      '${id}': ${count},`)
  }

  // eslint-disable-next-line no-console
  console.log(out.join('\n'))

  if (report.failed > 0) {
    await log.error(`${report.failed} stx check(s) failed.`)
    await outro('stx checks failed', { startTime, useSeconds: true, type: 'error' })
    process.exit(ExitCode.FatalError)
  }

  if (report.loosened > 0) {
    log.warn(`No regressions, but ${report.loosened} baseline(s) are now stale.`)
    await outro('stx baselines stale', { startTime, useSeconds: true, type: 'error' })
    process.exit(ExitCode.FatalError)
  }

  await outro('All stx checks pass', { startTime, useSeconds: true })
}

/**
 * Say what was covered. A caller who named paths has just been told the
 * command ran; which files it ran over is the part they came for.
 */
function scopedOutro(label: string, paths: readonly string[] | undefined): string {
  if (!paths?.length)
    return `${label} your project`

  return `${label} ${paths.length === 1 ? paths[0] : `${paths.length} paths`}`
}

/** Refuse paths a subcommand cannot scope to, rather than discarding them. */
async function refusePaths(command: string, paths: readonly string[], why: string, startTime: number): Promise<never> {
  await log.error(`${command} does not take paths: ${why}.`)
  log.info(`Drop ${paths.join(' ')}, or run \`buddy lint ${paths.join(' ')}\` for the code-style checks on those paths.`)
  await outro(`${command} takes no paths`, { startTime, useSeconds: true, type: 'error' })
  process.exit(ExitCode.FatalError)
}

export function lint(buddy: CLI): void {
  const descriptions = {
    lint: 'Lint your project codebase',
    lintFix: 'Fix lint errors in your project codebase',
    format: 'Format your project codebase',
    formatCheck: 'Check formatting without making changes',
    project: 'Target a specific project',
    stx: 'Run the stx conformance checks instead of code style',
    verbose: 'Show every finding with its source, also when piped',
  }

  buddy
    .command('lint [...paths]', descriptions.lint)
    .option('-f, --fix', descriptions.lintFix, { default: false })
    .option('--stx', descriptions.stx, { default: false })
    .option('--max-warnings <count>', 'Fail when warnings exceed this count')
    .option('--no-ignore', 'Bypass default and configured ignore patterns (e.g. *.test.ts)')
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy lint')
    .example('buddy lint app/Jobs database/seeders')
    .action(async (paths: string[] | undefined, options: LintOptions & { stx?: boolean, noIgnore?: boolean, ignore?: boolean }) => {
      log.debug('Running `buddy lint` ...', options)

      const startTime = await intro('buddy lint')

      if (options.stx) {
        // The stx checks grade the project against the baselines in
        // config/code-style.ts, so there is no honest way to scope them to a path.
        // Saying so beats accepting the paths and ignoring them.
        if (paths?.length)
          await refusePaths('lint --stx', paths, 'the stx checks grade the whole project against the baselines in config/code-style.ts', startTime)
        await runStxChecks(startTime)
        return
      }

      const budget = options.maxWarnings ?? options['max-warnings']
      const noIgnore = wantsNoIgnore(options)
      await runStyleAction(options.fix ? 'lintFix' : 'lintProject', 'lint', {
        maxWarnings: budget === undefined ? undefined : Number(budget),
        ...(noIgnore ? { noIgnore: true } : {}),
        ...(options.verbose ? { verbose: true } : {}),
        paths,
      })

      await outro(scopedOutro('Linted', paths), { startTime, useSeconds: true })
    })

  buddy
    .command('lint:fix [...paths]', descriptions.lintFix)
    .option('--max-warnings <count>', 'Fail when warnings exceed this count')
    .option('--no-ignore', 'Bypass default and configured ignore patterns (e.g. *.test.ts)')
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy lint:fix')
    .example('buddy lint:fix app/Jobs/Foo.ts')
    .action(async (paths: string[] | undefined, options: LintOptions & { noIgnore?: boolean, ignore?: boolean }) => {
      log.debug('Running `buddy lint:fix` ...', options)

      const startTime = await intro('buddy lint:fix')

      log.info('Fixing lint errors...')
      const budget = options.maxWarnings ?? options['max-warnings']
      const noIgnore = wantsNoIgnore(options)
      await runStyleAction('lintFix', 'lint:fix', {
        maxWarnings: budget === undefined ? undefined : Number(budget),
        ...(noIgnore ? { noIgnore: true } : {}),
        ...(options.verbose ? { verbose: true } : {}),
        paths,
      })

      await outro(scopedOutro('Fixed lint errors', paths), { startTime, useSeconds: true })
    })

  buddy
    .command('format [...paths]', descriptions.format)
    .option('-w, --write', 'Write changes to files', { default: false })
    .option('-c, --check', descriptions.formatCheck, { default: false })
    .option('--no-ignore', 'Bypass default and configured ignore patterns')
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy format')
    .example('buddy format resources/components')
    .action(async (paths: string[] | undefined, options: LintOptions & { write?: boolean, check?: boolean, noIgnore?: boolean, ignore?: boolean }) => {
      log.debug('Running `buddy format` ...', options)

      const startTime = await intro('buddy format')

      const noIgnore = wantsNoIgnore(options)
      await runStyleAction('formatProject', 'format', {
        ...(options.check ? { check: true } : { write: true }),
        ...(noIgnore ? { noIgnore: true } : {}),
        paths,
      })

      await outro(scopedOutro('Formatted', paths), { startTime, useSeconds: true })
    })

  buddy
    .command('format:check [...paths]', descriptions.formatCheck)
    .option('--no-ignore', 'Bypass default and configured ignore patterns')
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy format:check')
    .example('buddy format:check docs')
    .action(async (paths: string[] | undefined, options: LintOptions & { noIgnore?: boolean, ignore?: boolean }) => {
      log.debug('Running `buddy format:check` ...', options)

      const startTime = await intro('buddy format:check')

      const noIgnore = wantsNoIgnore(options)
      await runStyleAction('formatProject', 'format:check', {
        check: true,
        ...(noIgnore ? { noIgnore: true } : {}),
        paths,
      })

      await outro('Format check complete', { startTime, useSeconds: true })
    })

  onUnknownSubcommand(buddy, "lint")
}
