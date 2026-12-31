import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Whether `buddy dev` runs the scheduler beside its servers (stacksjs/stacks#3366).
 *
 * It used to start the frontend, API and docs and never the scheduler, so
 * scheduled work did not happen during local use at all: a post scheduled a
 * minute ahead never went out, with nothing to say a second command was
 * needed. It is on by default; `--no-schedule` or `STACKS_DEV_SCHEDULE=0`
 * turns it off, for an app whose tasks send or post for real.
 *
 * An app with nothing to schedule starts nothing. The framework's default jobs
 * count, as they do for `buddy deploy`.
 */
export function devSchedulerEnabled(input: { flag?: boolean, env?: string, hasScheduledWork: boolean }): boolean {
  if (input.flag === false)
    return false
  if (input.env !== undefined && ['0', 'false', 'off', 'no'].includes(input.env.trim().toLowerCase()))
    return false

  return input.hasScheduledWork
}

/**
 * Whether the scheduler would run anything: an `app/Scheduler.ts`, a job in
 * `app/Jobs/` (a job's `rate` schedules it), or a default job of the
 * framework's whose feature is in use.
 */
export async function hasScheduledWork(root: string, defaultJobs: () => Promise<string[]> = neededDefaultJobs): Promise<boolean> {
  if (existsSync(join(root, 'app', 'Scheduler.ts')))
    return true

  const jobs = join(root, 'app', 'Jobs')
  if (existsSync(jobs) && readdirSync(jobs).some(file => file.endsWith('.ts')))
    return true

  return (await defaultJobs()).length > 0
}

/** Loaded only for an app that schedules nothing itself. */
async function neededDefaultJobs(): Promise<string[]> {
  const { neededFrameworkJobs } = await import('@stacksjs/scheduler/maintenance')
  return neededFrameworkJobs()
}
