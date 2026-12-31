import { queueActionOptions } from './options'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { unlockUniqueJob } from '@stacksjs/queue'

// `buddy queue:unlock <job> [key]` (stacksjs/stacks#3571): clear a unique
// job's lock by hand, so the next dispatch queues. Without a key, every lock
// the job holds is cleared.
const options = queueActionOptions()
const jobName = options.name

if (!jobName) {
  await log.error('Usage: buddy queue:unlock <JobName> [key]')
  process.exit(1)
}

try {
  const released = await unlockUniqueJob(jobName, options.key)
  if (released === 0)
    log.info(options.key === undefined ? `${jobName} holds no unique locks` : `${jobName} holds no unique lock for "${options.key}"`)
  else
    log.success(`Released ${released} unique lock${released === 1 ? '' : 's'} for ${jobName}`)
  await log.flush()
  process.exit(0)
}
catch (error) {
  await log.error('Failed to release the unique lock', error)
  process.exit(1)
}
