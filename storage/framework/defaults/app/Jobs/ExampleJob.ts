// import { HttpError } from '@stacksjs/error-handling'
import { Job } from '@stacksjs/queue'
import { Every } from '@stacksjs/types'

export default new Job({
  name: 'Example Job', // optional, defaults to the file name
  description: 'A demo (cron) job that runs every minute', // optional
  tries: 3, // optional, how often the job may run before it counts as failed
  rate: Every.Minute, // optional, '* * * * *' in cron syntax
  backoffConfig: { // optional, in milliseconds. Or `backoff: 3` for 3 seconds between tries
    strategy: 'linear', // 5 seconds before the first retry, 20 before the second
    initialDelay: 5000,
    factor: 3,
  },
  handle: <T>(payload: T): T => {
    return payload
  },
  // action: 'SendWelcomeEmail', // instead of handle, you may target an action or `action: () => {`
})
