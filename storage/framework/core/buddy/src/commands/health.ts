import type { CLI } from '@stacksjs/types'
import type { HealthReport } from '@stacksjs/health'
import process from 'node:process'
import { bold, cyan, dim, formatTable, green, log, red, yellow } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export interface HealthCommandOptions {
  json?: boolean
  only?: string
  timeout?: string
}

function formatStatusBadge(status: string): string {
  if (status === 'ok') return green('OK')
  if (status === 'warning') return yellow('WARNING')
  if (status === 'failed') return red('FAILED')
  return dim(status.toUpperCase())
}

/**
 * Execute health checks via `@stacksjs/health`, registering sensible default
 * checks if none have been registered yet.
 */
export async function runHealthChecks(options: { only?: string[], timeoutMs?: number } = {}): Promise<HealthReport> {
  const {
    CacheCheck,
    DatabaseCheck,
    DebugModeCheck,
    DiskSpaceCheck,
    EnvironmentCheck,
    Health,
    MemoryCheck,
  } = await import('@stacksjs/health')

  if (Health.list().length === 0) {
    Health.checks([
      DatabaseCheck.new(),
      CacheCheck.new(),
      MemoryCheck.new(),
      DiskSpaceCheck.new(),
      EnvironmentCheck.new(),
      DebugModeCheck.new(),
    ])
  }

  return Health.run({
    ...(options.only && options.only.length > 0 ? { only: options.only } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
}

export function formatHealthReport(report: HealthReport): string {
  const rows = report.checks.map(check => [
    cyan(check.label || check.name),
    formatStatusBadge(check.status),
    check.shortSummary || check.notificationMessage || '-',
    `${check.durationMs}ms`,
  ])

  const header = `${bold('Application Health')}  ${formatStatusBadge(report.status)} ${dim(`(${report.durationMs}ms)`)}`
  if (rows.length === 0)
    return `${header}\nNo health checks matched.`

  return `${header}\n\n${formatTable(['Check', 'Status', 'Message', 'Duration'], rows)}`
}

export function health(buddy: CLI): void {
  buddy
    .command('health', 'Run application health checks')
    .option('--json', 'Output health check report as JSON', { default: false })
    .option('--only [checks]', 'Comma-separated list of check names to run')
    .option('--timeout [ms]', 'Per-check timeout in milliseconds')
    .example('buddy health')
    .example('buddy health --json')
    .example('buddy health --only database,cache,memory')
    .action(async (options: HealthCommandOptions) => {
      try {
        const only = options.only
          ? options.only.split(',').map(s => s.trim()).filter(Boolean)
          : undefined

        let timeoutMs: number | undefined
        if (options.timeout !== undefined && options.timeout !== '') {
          const parsed = Number.parseInt(String(options.timeout), 10)
          if (!Number.isFinite(parsed) || parsed <= 0) {
            await log.error(`Invalid --timeout value "${options.timeout}": expected a positive integer in milliseconds.`)
            process.exit(ExitCode.InvalidArgument)
          }
          timeoutMs = parsed
        }

        const report = await runHealthChecks({ only, timeoutMs })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
        }
        else {
          process.stdout.write(`${formatHealthReport(report)}\n`)
        }

        process.exit(report.status === 'failed' ? ExitCode.FatalError : ExitCode.Success)
      }
      catch (error) {
        await log.error('Health check execution failed:', error)
        process.exit(ExitCode.FatalError)
      }
    })
}
