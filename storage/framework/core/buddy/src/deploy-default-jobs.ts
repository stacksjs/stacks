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
