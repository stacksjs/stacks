import type {
  HealthCheckName,
  HealthReport,
  HealthResponseFormat,
  HealthRunOptions,
  KnownAppEnvironment,
} from '../src'
import { CustomCheck, EnvironmentCheck, HealthResult, PingCheck } from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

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
const fmt: HealthResponseFormat = 'auto'
const env: KnownAppEnvironment = 'production'

void EnvironmentCheck.new({ name: 'database', expected: env })
void PingCheck.new({ url: 'https://example.com', headers: { accept: 'application/json' } as const })
void CustomCheck.new('cache', () => true)

export function checkHealthReportDiscrimination(report: HealthReport): void {
  if (report.ok) {
    type _OkStatus = Expect<Equal<typeof report.status, 'ok' | 'warning'>>
    const _ok: _OkStatus = true
    void _ok
  }
  else {
    type _FailStatus = Expect<Equal<typeof report.status, 'failed'>>
    const _fail: _FailStatus = true
    void _fail
  }

  if (report.status === 'failed') {
    type _NotOk = Expect<Equal<typeof report.ok, false>>
    const _f: _NotOk = true
    void _f
  }
  else {
    type _IsOk = Expect<Equal<typeof report.ok, true>>
    const _t: _IsOk = true
    void _t
  }
}

void [okStatus, warnStatus, failStatus, knownName, runOpts, fmt]

export function narrowRejections(): void {
  // @ts-expect-error HealthResult.ok always has status 'ok'
  const wrong: 'failed' = okOutcome.status
  // @ts-expect-error misspelled health check name on strict HealthCheckName
  const badCheck: HealthCheckName = 'databse'
  void [wrong, badCheck]
}
