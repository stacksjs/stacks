import type { CLI } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import process from 'node:process'
import { green, intro, outro, red, yellow } from '@stacksjs/cli'
import { auditTranslations, publishCatalogs } from '@stacksjs/i18n'
import { log } from '@stacksjs/logging'
import { path as p } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'

export interface LangCheckOptions {
  strict?: boolean
  base?: string
  dir?: string
  json?: boolean
  quiet?: boolean
  verbose?: boolean
}

export interface LangPublishOptions {
  namespace?: string
  dir?: string
  out?: string
  check?: boolean
  json?: boolean
  quiet?: boolean
  verbose?: boolean
}

export function lang(buddy: CLI): void {
  buddy
    .command('lang:check', 'Audit translation files for missing keys, extra keys, empty strings, and placeholder mismatches')
    .option('--strict', 'Exit with a non-zero status code when any translation parity issue is found', { default: false })
    .option('--base <locale>', 'Base locale to compare other locales against (default: en)', { default: 'en' })
    .option('--dir <path>', 'Directory containing translation files (default: locales/)')
    .option('--json', 'Emit the audit report as JSON', { default: false })
    .option('-q, --quiet', 'Suppress non-essential output', { default: false })
    .option('--verbose', 'Enable verbose output', { default: false })
    .action(async (options: LangCheckOptions) => {
      log.debug('Running `buddy lang:check` ...', options)

      let perf: number | undefined
      if (!options.json && !options.quiet)
        perf = await intro('buddy lang:check')

      const directory = options.dir ? resolve(process.cwd(), options.dir) : p.projectPath('locales')

      if (!existsSync(directory)) {
        const message = `Locales directory not found: ${directory}`

        if (options.json) {
          console.log(JSON.stringify({ ok: !options.strict, error: message, directory }, null, 2))
        }
        else {
          await log.warn(message)
        }

        process.exit(options.strict ? ExitCode.FatalError : ExitCode.Success)
      }

      const report = auditTranslations(directory, {
        baseLocale: options.base || 'en',
      })

      if (options.json) {
        console.log(JSON.stringify(report, null, 2))
        process.exit(options.strict && report.hasIssues ? ExitCode.FatalError : ExitCode.Success)
      }

      if (report.locales.length === 0) {
        await log.warn(`No translation files found in ${directory}`)
        if (perf !== undefined)
          await outro('No translation files found', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }

      console.log(`Base locale: ${report.baseLocale} (${report.totalBaseKeys} keys)`)
      console.log(`Checked locales: ${report.locales.join(', ')}`)

      for (const locale of report.locales) {
        const entry = report.entries[locale]!
        const issueCount = entry.missing.length + entry.extra.length + entry.empty.length + entry.placeholderMismatches.length

        if (issueCount === 0) {
          console.log(`  ${green('OK')} ${locale}`)
          continue
        }

        console.log(`  ${options.strict ? red('FAIL') : yellow('WARN')} ${locale} (${issueCount} issue(s))`)
        if (entry.missing.length > 0)
          console.log(`    missing (${entry.missing.length}): ${entry.missing.join(', ')}`)
        if (entry.extra.length > 0)
          console.log(`    extra (${entry.extra.length}): ${entry.extra.join(', ')}`)
        if (entry.empty.length > 0)
          console.log(`    empty (${entry.empty.length}): ${entry.empty.join(', ')}`)

        if (entry.placeholderMismatches.length > 0) {
          for (const mismatch of entry.placeholderMismatches)
            console.log(`    placeholder mismatch at ${mismatch.key}: expected {${mismatch.expected.join(', ')}}, got {${mismatch.actual.join(', ')}}`)
        }
      }

      if (perf !== undefined) {
        await outro(
          report.hasIssues ? 'Translation parity issues found' : 'All translations are in parity',
          { startTime: perf, useSeconds: true },
        )
      }

      process.exit(options.strict && report.hasIssues ? ExitCode.FatalError : ExitCode.Success)
    })

  buddy
    .command('lang:publish', 'Write translations as one JSON file per locale for browsers to load on demand')
    .option('--namespace <name>', 'Publish only this branch of the translations, without its prefix (default: everything)')
    .option('--dir <path>', 'Directory containing translation files (default: locales/)')
    .option('--out <path>', 'Directory to write to (default: public/locales/)')
    .option('--check', 'Write nothing, and exit with a non-zero status code when the published files are out of date', { default: false })
    .option('--json', 'Emit the result as JSON', { default: false })
    .option('-q, --quiet', 'Suppress non-essential output', { default: false })
    .option('--verbose', 'Enable verbose output', { default: false })
    .action(async (options: LangPublishOptions) => {
      log.debug('Running `buddy lang:publish` ...', options)

      const directory = options.dir ? resolve(process.cwd(), options.dir) : p.projectPath('locales')
      const outDir = options.out ? resolve(process.cwd(), options.out) : p.projectPath('public/locales')

      try {
        const catalogs = publishCatalogs({ directory, outDir, namespace: options.namespace, check: options.check })
        const stale = Boolean(options.check) && catalogs.some(catalog => catalog.changed)

        if (options.json) {
          console.log(JSON.stringify({ ok: !stale, catalogs }, null, 2))
        }
        else if (!options.quiet || stale) {
          for (const { path, changed } of catalogs) {
            const state = !changed ? green('current') : options.check ? red('stale  ') : green('written')
            console.log(`  ${state} ${relative(process.cwd(), path)}`)
          }

          if (stale)
            console.log('Run `buddy lang:publish` with the same options to update them.')
        }

        process.exit(stale ? ExitCode.FatalError : ExitCode.Success)
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (options.json)
          console.log(JSON.stringify({ ok: false, error: message }, null, 2))
        else
          console.error(red(message))
        process.exit(ExitCode.FatalError)
      }
    })
}
