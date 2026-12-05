import process from 'node:process'
import { schedule } from '@stacksjs/scheduler'

type JobName = Parameters<typeof schedule.job>[0]

/**
 * **Scheduler**
 *
 * Define your scheduled tasks here. Jobs, actions, and shell commands
 * can all be scheduled with a fluent, expressive API.
 *
 * @see https://docs.stacksjs.com/scheduling
 */
export default function () {
  // Run the Inspire job every hour
  schedule
    .job('Inspire')
    .hourly()
    .setTimeZone('America/Los_Angeles')

  // Framework default maintenance jobs (each safely no-ops if its backing table
  // has not been migrated in this application)
  schedule
    .job('PublishScheduledPagesJob' as JobName)
    .everyMinute()

  schedule
    .job('Database/RelayOutboxJob' as JobName)
    .everyMinute()

  schedule
    .job('Workflows/ResumeSleepingWorkflowsJob' as JobName)
    .everyMinute()

  schedule
    .job('Commerce/ReleaseExpiredHoldsJob' as JobName)
    .everyFiveMinutes()

  schedule
    .job('Commerce/DispatchAbandonedCartRecoveryJob' as JobName)
    .hourly()

  schedule
    .job('Analytics/RollupDailyAnalyticsJob' as JobName)
    .dailyAt('01:00')

  schedule
    .job('Analytics/PruneAnalyticsEventsJob' as JobName)
    .dailyAt('02:30')

  // Run a custom action every five minutes
  // schedule.action('CleanupTempFiles').everyFiveMinutes()

  // Run a shell command daily at midnight
  // schedule.command('echo "Daily maintenance complete"').daily()
}

process.on('SIGINT', () => {
  schedule.gracefulShutdown().then(() => process.exit(0))
})
