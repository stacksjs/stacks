import type { MakeOptions } from '@stacksjs/types'
import { log } from '@stacksjs/logging'
import * as p from '@stacksjs/path'
import { parseScaffoldName, renderStubTemplate, resolveScaffoldPath, stubPlaceholders } from './scaffold-utils'
import { isDryRunActive, writeScaffold } from './scaffold-write'

interface MakeJobOptions extends MakeOptions {
  class?: boolean
  queue?: string
  tries?: number
  backoff?: number
}

/**
 * Create a new job file in app/Jobs
 */
export async function makeJob(options: MakeOptions): Promise<boolean> {
  const jobOptions = options as MakeJobOptions
  const name = options.name

  if (!name) {
    log.error('Job name is required')
    return false
  }

  // Validate and ensure name ends with Job
  const parsed = parseScaffoldName(name, { suffix: 'Job' })
  const jobName = parsed.className

  // Determine job type
  const isClassBased = jobOptions.class ?? false

  const values = {
    queue: String(jobOptions.queue ?? 'default'),
    tries: String(jobOptions.tries ?? 3),
    backoff: String(jobOptions.backoff ?? 3),
  }

  // A published stub (`stubs/job.stub`) replaces the function-based job. It has
  // no class variant, so `--class` still gets one.
  const customStub = isClassBased ? null : renderStubTemplate('job', { Name: jobName, name: jobName, ...values })

  if (customStub) {
    for (const [option, standard] of Object.entries({ queue: 'default', tries: '3', backoff: '3' })) {
      const value = values[option as keyof typeof values]
      if (value !== standard && !stubPlaceholders('job').has(option))
        log.warn(`--${option} ${value} has no effect: stubs/job.stub has no {{${option}}} placeholder.`)
    }
  }

  // Generate job content
  const content = customStub
    ? customStub.content
    : isClassBased
      ? generateClassBasedJob(jobName, jobOptions)
      : generateFunctionBasedJob(jobName, jobOptions)

  // Write the file within app/Jobs
  const filePath = resolveScaffoldPath(p.userJobsPath(), `${parsed.relativeStem}.ts`)

  try {
    await writeScaffold(filePath, content, { force: options.force })
    if (isDryRunActive())
      return true

    log.success(`Created job: ${filePath}`)
    return true
  }
  catch (error) {
    await log.error(`Failed to create job: ${(error as Error).message}`)
    return false
  }
}

/**
 * Generate function-based job content
 */
function generateFunctionBasedJob(name: string, options: MakeJobOptions): string {
  const queue = options.queue ?? 'default'
  const tries = options.tries ?? 3
  const backoff = options.backoff ?? 3

  return `import { Job } from '@stacksjs/queue'

export default new Job({
  /**
   * The job name (optional, defaults to filename)
   */
  name: '${name}',

  /**
   * A description of what this job does (optional)
   */
  description: '${name} job',

  /**
   * The queue this job should be dispatched to
   */
  queue: '${queue}',

  /**
   * Number of times to retry if the job fails
   */
  tries: ${tries},

  /**
   * Seconds to wait between retry attempts
   */
  backoff: ${backoff},

  /**
   * Cron expression for scheduled jobs (optional)
   * Examples:
   *   - '* * * * *' - Every minute
   *   - '0 * * * *' - Every hour
   *   - '0 0 * * *' - Every day at midnight
   */
  // rate: '* * * * *',

  /**
   * A retry strategy to use instead of \`backoff\`, in milliseconds (optional)
   */
  // backoffConfig: {
  //   strategy: 'exponential', // 'fixed' | 'linear' | 'exponential' | 'random'
  //   initialDelay: 1000,
  //   factor: 2,
  //   maxDelay: 60000,
  // },

  /**
   * Handle the job
   * @param payload - The job payload data
   * @returns The result of the job processing
   */
  async handle(payload: Record<string, unknown>) {
    // Add your job logic here.
    console.log('Processing job with payload:', payload)

    return { success: true }
  },
})
`
}

/**
 * Generate class-based job content
 */
function generateClassBasedJob(name: string, options: MakeJobOptions): string {
  const queue = options.queue ?? 'default'
  const tries = options.tries ?? 3

  return `import { log } from '@stacksjs/logging'

/**
 * ${name}
 *
 * Generated job class.
 */
export default class ${name} {
  /**
   * Job configuration
   */
  public static config = {
    /**
     * The queue this job should be dispatched to
     */
    queue: '${queue}',

    /**
     * Cron expression for scheduled jobs (optional)
     * Examples:
     *   - '* * * * *' - Every minute
     *   - '0 * * * *' - Every hour
     *   - '0 0 * * *' - Every day at midnight
     */
    // schedule: '0 0 * * *',

    /**
     * Prevent overlapping job executions
     */
    withoutOverlapping: false,

    /**
     * Timeout in seconds
     */
    timeout: 60,

    /**
     * Number of retry attempts
     */
    retries: ${tries},

    /**
     * Delay between retries in seconds
     */
    retryAfter: [60, 120, 300],
  }

  /**
   * Execute the job
   * @param payload - The job payload data
   */
  public static async handle(payload?: Record<string, unknown>): Promise<{ success: boolean }> {
    try {
      log.info('${name}: Starting job execution')

      // Add your job logic here.
      console.log('Processing with payload:', payload)

      log.info('${name}: Job completed successfully')

      return { success: true }
    }
    catch (error) {
      log.error('${name}: Job failed:', error)
      throw error
    }
  }
}
`
}
