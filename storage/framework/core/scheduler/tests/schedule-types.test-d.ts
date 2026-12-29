import type { CronExpression } from '@stacksjs/cron'
import type { EmailMessage } from '@stacksjs/types'
import type {
  RunMissedOptions,
  ScheduledJob,
  ScheduledJobLastRun,
  ScheduledJobRunStatus,
  ScheduledJobSnapshot,
  ScheduledTaskObservabilityStatus,
  ScheduleEnvironment,
  ScheduleTime,
  StatusHqPingOptions,
} from '../src/index'
import { Schedule, schedule } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

declare const message: EmailMessage

export const scheduledJobsCarryPayloadTypes = (): void => {
  schedule.job('SendEmail').withContext({ message }).daily()
  schedule.job('SendEmailJob').daily().withContext({ message })

  // @ts-expect-error - wrong payload field for SendEmail
  schedule.job('SendEmail').withContext({ mesage: message }).daily()

  // @ts-expect-error - unknown job name rejected
  schedule.job('SendEmial').daily()

  // @ts-expect-error - unknown action name rejected
  schedule.action('Actions/NonExistentAction').hourly()
}

export const callbackScheduleInfersContext = (): void => {
  new Schedule((ctx?: { tenantId: number }) => {
    void ctx?.tenantId
  }).withContext({ tenantId: 42 }).hourly()

  // @ts-expect-error - context shape checked against callback parameter
  new Schedule((ctx?: { tenantId: number }) => void ctx).withContext({ tenantId: 'bad' }).hourly()

  // onDays() narrows to valid weekday integers 0-6
  schedule.job('SendEmail').onDays([1, 3, 5]).environments('production', ['staging'])

  // @ts-expect-error - 7 is not a valid DayOfWeek (0-6)
  schedule.job('SendEmail').onDays([7])

  // ScheduledJob and listJobs() preserve ScheduleEnvironment[] and ScheduledJobLastRun
  type _JobEnvs = Expect<Equal<ScheduledJob['environments'], ScheduleEnvironment[] | undefined>>
  type _SnapshotEnvs = Expect<Equal<ScheduledJobSnapshot['environments'], ScheduleEnvironment[] | undefined>>
  type _SnapshotLastRun = Expect<Equal<ScheduledJobSnapshot['lastRun'], ScheduledJobLastRun | undefined>>
  type _RunStatus = Expect<Equal<ScheduledJobRunStatus, 'running' | 'success' | 'failed'>>
  type _ObsStatus = Expect<Equal<ScheduledTaskObservabilityStatus, 'ok' | 'failed'>>
  type _ListJobsRet = Expect<Equal<ReturnType<typeof Schedule.listJobs>, ScheduledJobSnapshot[]>>

  // cron() accepts CronExpression (nicknames and 5/6-field expressions)
  const expr: CronExpression = '@hourly'
  const pingOpts: StatusHqPingOptions = { reportStart: true }
  const missedOpts: RunMissedOptions = { since: new Date(), max: 10 }
  const _timed = schedule.job('SendEmail').cron(expr).pingStatusHq('tok', pingOpts)
  void [_timed.runMissed(missedOpts)]

  // Readonly arrays accepted by emailOutputTo, emailOutputOnFailure, and notification
  const recipients = ['ops@example.com', 'oncall@example.com'] as const
  const channels = ['email', 'sms'] as const
  const atTime: ScheduleTime = '08:30'
  schedule
    .notification({ email: 'ops@example.com' }, { body: 'Digest' }, channels)
    .dailyAt(atTime)
    .emailOutputTo(recipients)
    .emailOutputOnFailure(recipients)

  type _All = [_JobEnvs, _SnapshotEnvs, _SnapshotLastRun, _RunStatus, _ObsStatus, _ListJobsRet]
  void (undefined as unknown as _All)
}
