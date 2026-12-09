import { log } from '@stacksjs/logging'
import { holdSchedulerOpen, runScheduler } from '@stacksjs/scheduler'
import { injectGlobalAutoImports } from '@stacksjs/server'

// Scheduled jobs are application code: they read the auto-imported globals
// and dispatch events (a model save dispatches `<model>:created`). Boot both
// before the first job runs, the same boot the HTTP server does. Without it
// every listener in app/Events.ts was missing from this process - StatusHQ's
// incident notifications, dispatched from the scheduler, never went out.
await injectGlobalAutoImports()

const result = await runScheduler()

if (result?.isErr) {
  console.error(result.error)
  log.error('Schedule run failed', result.error)
}
else {
  // This is the daemon: stay up until a signal or `schedule:interrupt` ends
  // it. The scheduler's timers are unref'd, so they do not hold it on their
  // own, and without this the process exited as soon as the tasks were set.
  holdSchedulerOpen()
}
