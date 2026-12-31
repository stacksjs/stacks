import type { JobOptions } from '@stacksjs/types'
import { basename } from 'node:path'
import { appPath } from '@stacksjs/path'
import { globSync } from '@stacksjs/storage'

/** A file directly in `app/Jobs` that its `rate` schedules, or that could not be read. */
export interface AppJob {
  file: string
  /**
   * The file's name, intact: it is what `runJob` resolves back to a FILE,
   * `app/Jobs/<name>.ts`. Snake-casing it turned `Inspire` into `inspire`,
   * which resolves on a developer's case-insensitive macOS disk and on nothing
   * else, so every rate-scheduled job in every app worked locally and failed
   * on the server, once an hour, forever, in a log line nobody was watching.
   */
  name: string
  /** The `name` the job gives itself, such as the scaffold's 'Example Job'. */
  declaredName?: string
  /** When it runs. Missing only when the file could not be imported. */
  rate?: string
  /** Why the file could not be imported, so whether it has a `rate` is unknown. */
  error?: unknown
}

/**
 * The jobs in `app/Jobs` that run on a `rate` of their own: files directly in
 * the folder whose default export declares one and is not `enabled: false`.
 *
 * The one reading of that folder: `runScheduler()` schedules what it returns,
 * and `buddy deploy` asks it whether the app needs a scheduler. A file that
 * cannot be imported is returned with its `error`, for the caller to decide.
 */
export async function ratedAppJobs(): Promise<AppJob[]> {
  const jobs: AppJob[] = []

  for (const file of globSync([appPath('Jobs/*.ts')], { absolute: true }).sort()) {
    const name = basename(file, '.ts')

    try {
      const { default: job } = await import(file) as { default?: JobOptions }
      if (job?.rate && job.enabled !== false)
        jobs.push({ file, name, declaredName: job.name, rate: job.rate })
    }
    catch (error) {
      jobs.push({ file, name, error })
    }
  }

  return jobs
}
