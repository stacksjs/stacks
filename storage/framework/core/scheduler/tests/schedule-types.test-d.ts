import type { EmailMessage } from '@stacksjs/types'
import { Schedule, schedule } from '../src/index'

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
}
