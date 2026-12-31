import { existsSync } from 'node:fs'
import { awaitConfig, config } from '@stacksjs/config'
import { path as p } from '@stacksjs/path'

/** The config that decides which default jobs run, `config/<name>.ts` each. */
const SECTIONS = ['analytics', 'cms', 'commerce', 'database'] as const

/**
 * The framework's default jobs the deployed app will need a scheduler for.
 *
 * Which ones apply is the scheduler's own decision (`neededFrameworkJobs`).
 * What it reads is not: config loaded before the deploy chose its environment,
 * so a feature that is on only in production, by `env: ['production']` or a
 * value in `.env.production`, still reads as it does on the machine deploying.
 * The files are read again first, as `loadDeploymentMailConfig` does.
 */
export async function deployedDefaultJobs(environment: string, warn: (message: string) => void): Promise<string[]> {
  try {
    await awaitConfig()
    config.app = { ...config.app, env: environment as typeof config.app.env }

    for (const name of SECTIONS) {
      const file = p.projectPath(`config/${name}.ts`)
      if (!existsSync(file))
        continue
      // A query on the path: Bun ignores one on a file: URL.
      const { default: section } = await import(`${file}?deploy-env=${encodeURIComponent(environment)}`)
      if (name === 'database')
        config.database = { ...config.database, outbox: section?.outbox }
      else if (section)
        config[name] = section
    }

    const { neededFrameworkJobs } = await import('@stacksjs/scheduler/maintenance')
    return await neededFrameworkJobs()
  }
  catch (error) {
    warn(`Scheduler: could not tell whether the framework's default jobs need one, so none is started for them: ${error instanceof Error ? error.message : String(error)}. Set \`scheduler: true\` on a site in config/cloud.ts if they do.`)
    return []
  }
}

/** The jobs that need a scheduler where the app is deployed, though `app/Scheduler.ts` names none of them. */
export interface DeployedScheduledJobs {
  /** In `app/Jobs`, with a `rate`. */
  app: { name: string, loaded: boolean }[]
  /** The framework's default jobs. */
  framework: string[]
}

/**
 * Every job the scheduler would find by itself in the deployed app.
 *
 * `app/Jobs` is read by the scheduler's own `ratedAppJobs`. A job that cannot
 * be imported on the machine deploying may still load on the server, so it
 * counts: an idle scheduler costs memory, a missing one costs the work.
 */
export async function deployedScheduledJobs(environment: string, warn: (message: string) => void): Promise<DeployedScheduledJobs> {
  // First, because it moves the config to the deployed environment, and a job may read that for its `rate`.
  const framework = await deployedDefaultJobs(environment, warn)
  const { ratedAppJobs } = await import('@stacksjs/scheduler/app-jobs')
  const app = (await ratedAppJobs()).map(({ name, rate }) => ({ name, loaded: rate !== undefined }))
  // An app's copy of a default job is the app's.
  return { app, framework: framework.filter(name => !app.some(job => job.name === name)) }
}

/** Which jobs a scheduler was started for, as the deploy prints it. */
export function describeScheduledJobs({ app, framework }: DeployedScheduledJobs): string {
  const rated = app.filter(job => job.loaded).map(job => job.name)
  const unread = app.filter(job => !job.loaded).map(job => job.name)
  return [
    rated.length > 0 && `the jobs in app/Jobs with a \`rate\` (${rated.join(', ')})`,
    unread.length > 0 && `jobs in app/Jobs that could not be loaded here, so may have a \`rate\` (${unread.join(', ')})`,
    framework.length > 0 && `the framework's default jobs (${framework.join(', ')})`,
  ].filter(Boolean).join(' and ')
}
