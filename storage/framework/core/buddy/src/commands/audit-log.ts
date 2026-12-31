import type { AuditChainExportReport, AuditChainReport } from '@stacksjs/database'
import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, outro } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

/**
 * `buddy audit-log:verify`, `audit-log:export` and `audit-log:prune`
 * (stacksjs/stacks#3611): check the audit tables' hash chains, write them out
 * for an auditor, and delete rows past the retention window. Not `audit:`,
 * because `buddy audit` is the dependency audit, an alias of `security:scan`,
 * and an alias cannot share its name with a namespace.
 */

function rows(count: number): string {
  return `${count} row${count === 1 ? '' : 's'}`
}

/** A chain that is broken, or cannot be checked, fails `audit-log:verify`. */
export function auditVerifyFailed(reports: AuditChainReport[]): boolean {
  return reports.some(report => report.status === 'broken' || report.status === 'unchained' || report.status === 'starting')
}

export function formatAuditVerify(reports: AuditChainReport[]): string {
  const lines: string[] = []

  for (const report of reports) {
    switch (report.status) {
      case 'absent':
        lines.push(`${report.chain}: not in this database.`)
        break
      case 'unchained':
        lines.push(`${report.chain}: not a hash chain yet. Run \`buddy migrate\` to add its rows to one.`)
        break
      case 'starting':
        lines.push(`${report.chain}: rows written before the chain are still being added to it. Run \`buddy migrate\` to finish.`)
        break
      case 'ok':
        lines.push(report.checked === 0
          ? `${report.chain}: ok, no rows yet.`
          : `${report.chain}: ok, ${rows(report.checked)} checked from ${report.anchor!.seq + 1} to ${report.head!.seq}. Head ${report.head!.seq} ${report.head!.hash}`)
        break
      case 'broken':
        if (report.break) lines.push(report.break.message)
        if (report.outside > 0)
          lines.push(`${report.chain}: ${rows(report.outside)} ${report.outside === 1 ? 'is' : 'are'} outside the chain: written around it, or put back after a prune.`)
        break
    }
  }

  if (reports.some(report => report.status === 'ok' && report.checked > 0))
    lines.push('', 'A chain proves its rows link up. Keep each head hash somewhere outside this database, so a rewrite of a whole chain shows too.')
  return `${lines.join('\n')}\n`
}

export function auditExportVerifyFailed(reports: AuditChainExportReport[]): boolean {
  return reports.length === 0 || reports.some(report => report.break !== null)
}

export function formatAuditExportVerify(reports: AuditChainExportReport[]): string {
  if (reports.length === 0)
    return 'The file has no audit rows.\n'

  const lines = reports.map(report => report.break
    ? report.break.message
    : `${report.chain}: ${rows(report.checked)} from ${report.first} to ${report.last!.seq} link up. Last ${report.last!.seq} ${report.last!.hash}`)
  if (reports.some(report => !report.break))
    lines.push('', 'The file is one unbroken piece of each chain. Compare its last hash with the head you recorded, or with `buddy audit-log:verify` on the database.')
  return `${lines.join('\n')}\n`
}

/** `--from` / `--to`: a date or a date and time. Undefined when not given, null when unreadable. */
export function parseAuditDate(value: unknown): Date | null | undefined {
  if (value === undefined || value === null || value === '') return undefined

  const date = new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

export function auditLog(buddy: CLI): void {
  buddy
    .command('audit-log:verify', 'Check that no audit row was edited, deleted or inserted around its hash chain')
    .option('--file [path]', 'Check an `audit-log:export` file instead of the database')
    .option('--json', 'Print the reports as JSON', { default: false })
    .example('buddy audit-log:verify')
    .example('buddy audit-log:verify --file audit-2030-04.jsonl')
    .action(async (options: { file?: string | boolean, json?: boolean }) => {
      if (options.file === true || options.file === '') {
        await log.error('--file takes the path of an `audit-log:export` file.')
        process.exit(ExitCode.InvalidArgument)
      }

      if (typeof options.file === 'string') {
        const file = Bun.file(options.file)

        if (!await file.exists()) {
          await log.error(`No file at ${options.file}.`)
          process.exit(ExitCode.InvalidArgument)
        }

        const { verifyAuditChainExport } = await import('@stacksjs/database')
        const reports = verifyAuditChainExport((await file.text()).split('\n'))
        process.stdout.write(options.json ? `${JSON.stringify(reports, null, 2)}\n` : formatAuditExportVerify(reports))
        await log.flush()
        process.exit(auditExportVerifyFailed(reports) ? ExitCode.FatalError : ExitCode.Success)
      }

      const { verifyAuditChains } = await import('@stacksjs/database')
      let reports: AuditChainReport[]

      try {
        reports = await verifyAuditChains()
      }
      catch (error) {
        await log.error(`Could not read the audit tables: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(ExitCode.FatalError)
      }

      process.stdout.write(options.json ? `${JSON.stringify(reports, null, 2)}\n` : formatAuditVerify(reports))
      await log.flush()
      process.exit(auditVerifyFailed(reports) ? ExitCode.FatalError : ExitCode.Success)
    })

  buddy
    .command('audit-log:export', 'Write audit rows with their hashes as JSON lines, for an auditor to check without the database')
    .option('--chain [table]', 'Export only this table: model_audits, auth_privileged_audits or security_events')
    .option('--from [date]', 'Rows written at or after this date, e.g. 2030-04-01')
    .option('--to [date]', 'Rows written before this date')
    .option('--out [path]', 'Write to this file instead of standard output')
    .example('buddy audit-log:export --from 2030-04-01 --to 2030-05-01 --out audit-2030-04.jsonl')
    .action(async (options: { chain?: string, from?: string, to?: string, out?: string }) => {
      const { AUDIT_CHAIN_SPECS, exportAuditChain } = await import('@stacksjs/database')
      const known = AUDIT_CHAIN_SPECS.map(spec => spec.table)

      if (options.chain !== undefined && !known.includes(String(options.chain))) {
        await log.error(`--chain takes one of ${known.join(', ')}; got ${String(options.chain)}.`)
        process.exit(ExitCode.InvalidArgument)
      }

      const from = parseAuditDate(options.from)
      const to = parseAuditDate(options.to)

      if (from === null || to === null) {
        await log.error(`--${from === null ? 'from' : 'to'} takes a date such as 2030-04-01; got ${String(from === null ? options.from : options.to)}.`)
        process.exit(ExitCode.InvalidArgument)
      }

      if (typeof options.out === 'boolean' || options.out === '') {
        await log.error('--out takes a file path.')
        process.exit(ExitCode.InvalidArgument)
      }

      const writer = options.out ? Bun.file(options.out).writer() : undefined
      const counts: Array<{ chain: string, count: number }> = []

      try {
        for (const chain of options.chain ? [String(options.chain)] : known) {
          let count = 0

          for await (const line of exportAuditChain(chain, { from, to })) {
            const text = `${JSON.stringify(line)}\n`
            if (writer) writer.write(text)
            else process.stdout.write(text)
            count++
          }

          counts.push({ chain, count })
        }

        await writer?.end()
      }
      catch (error) {
        await log.error(`Could not export the audit rows: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(ExitCode.FatalError)
      }

      if (writer) {
        // Standard output carries the rows when there is no file, so only a file gets a summary.
        for (const { chain, count } of counts) log.info(`${chain}: ${rows(count)}`)
        log.success(`Wrote ${options.out}. Check it with \`buddy audit-log:verify --file ${options.out}\`.`)
      }

      await log.flush()
      process.exit(ExitCode.Success)
    })

  // The scheduler runs it daily while a retention is set; this is for running it now.
  buddy
    .command('audit-log:prune', 'Delete audit rows older than the retention window, oldest first, never past a row that does not verify')
    .option('--days [days]', 'Keep rows written within this many days (default: logging.auditRetentionDays, which the compliance profile fills in)')
    .option('--verbose', 'Enable verbose output', { default: false })
    .action(async (options) => {
      const perf = await intro('buddy audit-log:prune')
      const result = await runAction(Action.AuditPrune, options)

      if (resultFailed(result)) {
        await outro('While pruning audit rows, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('Audit rows pruned.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })
}
