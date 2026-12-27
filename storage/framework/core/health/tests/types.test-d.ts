import type { HealthCheckName, HealthRunOptions } from '../src'
import { HealthResult } from '../src'

declare module '../src' {
  interface HealthChecks {
    database: true
    cache: true
  }
}

const okOutcome = HealthResult.ok('All good')
const warnOutcome = HealthResult.warning('High latency')
const failOutcome = HealthResult.failed('Connection refused')

const okStatus: 'ok' = okOutcome.status
const warnStatus: 'warning' = warnOutcome.status
const failStatus: 'failed' = failOutcome.status

const knownName: HealthCheckName = 'database'
const runOpts: HealthRunOptions = { only: ['database', 'cache', 'custom-check'] as const }

void [okStatus, warnStatus, failStatus, knownName, runOpts]

export function narrowRejections(): void {
  // @ts-expect-error HealthResult.ok always has status 'ok'
  const wrong: 'failed' = okOutcome.status
  // @ts-expect-error misspelled health check name on strict HealthCheckName
  const badCheck: HealthCheckName = 'databse'
  void [wrong, badCheck]
}
