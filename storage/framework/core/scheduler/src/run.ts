import type { Result } from '@stacksjs/error-handling'
import type { JobOptions } from '@stacksjs/types'
import type { ScheduleInterruptOptions } from './interrupt'
import type { SchedulableJobName } from './schedule'
import { join } from 'node:path'
import process from 'node:process'
import { ok } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { path } from '@stacksjs/path'
import { schedule } from '@stacksjs/scheduler'
import { globSync } from '@stacksjs/storage'
import { frameworkJobUses, isDeployedEnvironment, scheduleFrameworkJobs, scheduleFrameworkMaintenance } from './maintenance'
import { emitScheduleHeartbeat } from './observability'

export interface RunSchedulerOptions {
  /** Override interrupt signal storage/file path. */
  interrupt?: ScheduleInterruptOptions
  /** Poll interval in ms for detecting `schedule:interrupt` (default: 1000). */
  pollIntervalMs?: number
  /** Exit with code 0 after graceful shutdown on interrupt (defaults to true outside tests). */
  exitOnInterrupt?: boolean
  /** Optional callback invoked after graceful shutdown completes on interrupt. */
  onInterrupt?: () => void | Promise<void>
}

export async function runScheduler(options: RunSchedulerOptions = {}): Promise<Result<string, string>> {
  // A deploy's SIGTERM lets running jobs finish rather than killing them (#3364).
  schedule.stopOnSignals()
  // Cross-process `buddy schedule:interrupt` gracefully stops the running daemon.
  schedule.watchForInterrupt({
    interruptOptions: options.interrupt,
    pollIntervalMs: options.pollIntervalMs,
    exitOnInterrupt: options.exitOnInterrupt ?? (process.env.NODE_ENV !== 'test'),
    onInterrupt: options.onInterrupt,
  })
  await emitScheduleHeartbeat()

  const jobFiles = globSync([path.appPath('Jobs/*.ts')], { absolute: true })

  // `app/Scheduler.ts` runs FIRST, before the `rate` fields are read.
  //
  // Both are sources of schedules, and a job that declared `rate: Every.Hour`
  // and also appeared in Scheduler.ts used to be registered twice - two cron
  // tasks, two runs, every hour, with nothing in the logs to say why the digest
  // went out in duplicate. Loading the explicit file first lets it win: only an
  // entry there can carry a timezone, an overlap policy or an `at()` time,
  // which is exactly the case where the two disagree.
  await runSchedulerInstance()

  // Process job files and initialize schedules if missing
  for (const jobFile of jobFiles) {
    try {
      const jobModule = await import(jobFile)
      const job = jobModule.default as JobOptions
      // The name has to survive intact: it is what `runJob` resolves back to a
      // FILE, `app/Jobs/<name>.ts`. Snake-casing it turned `Inspire` into
      // `inspire`, which resolves on a developer's case-insensitive macOS disk
      // and on nothing else — so every rate-scheduled job in every app worked
      // locally and failed on the server, once an hour, forever, in a log line
      // nobody was watching. Found in a dispensary's production journal:
      // `Job inspire not found. Looked in app/Jobs/inspire.ts`, beside
      // `app/Jobs/Inspire.ts`.
      //
      // And it is the FILE name. A job may declare a `name` of its own - the
      // scaffold's ExampleJob says 'Example Job' - and scheduling under that
      // left an app/Scheduler.ts entry for `schedule.job('ExampleJob')`
      // unrecognised, so the job ran twice. The file name is what
      // `schedule.job()` is typed against; the declared one is checked too.
      const jobName = getJobName(jobFile)

      if (job.enabled === false || !job.rate)
        continue

      const scheduledAs = [jobName, job.name].find(name => typeof name === 'string' && schedule.isScheduled(name))
      if (scheduledAs) {
        log.debug(`[scheduler] ${scheduledAs} is declared in app/Scheduler.ts; ignoring its \`rate\` so it is not scheduled twice`)
        continue
      }

      /*
       * `jobName` comes from reading the jobs directory, so it is a string
       * here - every name it can hold IS a schedulable one, since the union is
       * derived from that same directory.
       */
      executeJobRate(jobName as SchedulableJobName, job.rate)
    }
    catch (error) {
      log.error(`[scheduler] could not schedule ${jobFile}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // The framework's own housekeeping, last, so an app that scheduled any of
  // it in app/Scheduler.ts keeps its own timing (#3360).
  try {
    const { complianceDefault, config } = await import('@stacksjs/config')
    const { resolveAuditRetentionDays } = await import('@stacksjs/logging/retention')
    const backups = (config.database as { backups?: { schedule?: unknown, restoreTest?: unknown } } | undefined)?.backups
    const flag = (value: unknown): boolean | undefined => typeof value === 'boolean' ? value : undefined
    // A profile schedules backups where the app is deployed; an explicit
    // setting applies everywhere, a developer's machine included. A public
    // APP_URL counts, as for the profile's other production rules.
    const profile = isDeployedEnvironment(process.env.APP_ENV, process.env.APP_URL) ? undefined : false
    scheduleFrameworkMaintenance({
      auth: config.auth as { pruneTokens?: boolean, tokenRotation?: number } | undefined,
      webhooks: (config.notification as { webhooks?: { retentionDays?: number | false } } | undefined)?.webhooks,
      audit: { retentionDays: await resolveAuditRetentionDays({ env: process.env.AUDIT_RETENTION_DAYS, cfg: (config.logging as { auditRetentionDays?: unknown } | undefined)?.auditRetentionDays }) },
      backups: {
        daily: complianceDefault('scheduledBackups', flag(backups?.schedule), false, profile),
        restoreTest: complianceDefault('restoreTests', flag(backups?.restoreTest), false, profile),
        // The same buddy the scheduler runs its background tasks with.
        buddy: join(process.cwd(), 'buddy'),
      },
    })
  }
  catch (error) {
    log.error(`[scheduler] could not schedule the framework's maintenance: ${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    const { awaitConfig, feature } = await import('@stacksjs/config')
    const { cmsSubsystem } = await import('@stacksjs/config/cms')
    // Every feature reads as off until the app's config has loaded.
    const config = await awaitConfig()
    await scheduleFrameworkJobs({
      uses: frameworkJobUses(config, {
        commerce: feature('commerce'),
        cms: cmsSubsystem('pages') || cmsSubsystem('posts'),
      }),
    })
  }
  catch (error) {
    log.error(`[scheduler] could not schedule the framework's jobs: ${error instanceof Error ? error.message : String(error)}`)
  }

  return ok('Schedules ran successfully')
}

async function runSchedulerInstance(): Promise<void> {
  const schedulerFile = path.appPath('Scheduler.ts')

  try {
    const scheduleInstance = await import(schedulerFile)

    if (typeof scheduleInstance.default === 'function') {
      await scheduleInstance.default()
    }
    else {
      console.warn(`Scheduler file ${schedulerFile} does not export a default function`)
    }
  }
  catch (error) {
    console.warn(`Could not load scheduler file ${schedulerFile}:`, error)
  }
}

/**
 * Schedule a job on its declared `rate`.
 *
 * This used to be a switch over eleven of the eighteen `Every` values, which
 * threw for the rest: `Every.FifteenMinutes`, `Weekday`, `Weekend`, the four
 * seconds rates, and any cron string written out by hand - `rate` is typed as
 * a string. The throw was caught per job and printed, so the job simply never
 * ran. `cron()` takes all of them, and refuses only what cannot be scheduled.
 */
function executeJobRate(jobName: SchedulableJobName, rate: string): void {
  schedule.job(jobName).cron(rate)
}

function getJobName(jobPath: string): string {
  const baseName = path.basename(jobPath)

  return baseName.replace(/\.ts$/, '')
}
