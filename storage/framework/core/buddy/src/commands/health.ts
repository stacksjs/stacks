import type { CLI } from '@stacksjs/types'
import type { HealthReport } from '@stacksjs/health'
import process from 'node:process'
import { bold, cyan, dim, formatTable, green, log, red, yellow } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export interface HealthCommandOptions {
  json?: boolean
  only?: string
  timeout?: string
  production?: boolean
  expectedEnv?: string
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
export async function runHealthChecks(options: { only?: string[], timeoutMs?: number, expectedEnv?: string } = {}): Promise<HealthReport> {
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
    const expected = options.expectedEnv || process.env.APP_ENV || process.env.NODE_ENV || 'development'
    Health.checks([
      DatabaseCheck.new(),
      CacheCheck.new(),
      MemoryCheck.new(),
      DiskSpaceCheck.new(),
      EnvironmentCheck.new({ expected }),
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

  const border = process.stdout.isTTY ? 'unicode' : 'compact'
  return `${header}\n\n${formatTable(['Check', 'Status', 'Message', 'Duration'], rows, { border })}`
}

export function health(buddy: CLI): void {
  buddy
    .command('health', 'Run application health checks')
    .option('--json', 'Output health check report as JSON', { default: false })
    .option('--only [checks]', 'Comma-separated list of check names to run')
    .option('--timeout [ms]', 'Per-check timeout in milliseconds')
    .option('--production', 'Require APP_ENV=production and strict production checks', { default: false })
    .option('--expected-env [env]', 'Expected APP_ENV value for the environment check')
    .example('buddy health')
    .example('buddy health --production')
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

        const expectedEnv = options.production
          ? 'production'
          : (options.expectedEnv?.trim() || undefined)
        const report = await runHealthChecks({ only, timeoutMs, expectedEnv })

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
