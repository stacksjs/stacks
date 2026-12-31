import type { LogsmithConfig, LogsmithOptions } from '@stacksjs/logsmith'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadLogsmithConfig } from '@stacksjs/logsmith'
import { originRepository } from './github-release'

export async function loadChangelogConfig(dir: string, overrides: LogsmithOptions): Promise<LogsmithConfig> {
  const file = resolve(dir, 'config/changelog.ts')
  const project: LogsmithOptions = existsSync(file) ? (await import(file)).default : {}

  // Infer the GitHub repository URL from `origin` when the project omits
  // `config/changelog.ts` or leaves `repo` unset, and keep author emails
  // hidden by default so public release notes stay clean.
  const inferredOrigin = !project.repo && !overrides.repo ? originRepository(dir) : null
  const inferredDefaults: LogsmithOptions = {
    hideAuthorEmail: true,
    ...(inferredOrigin ? { repo: `https://github.com/${inferredOrigin.owner}/${inferredOrigin.repo}` } : {}),
  }

  // Keep Logsmith's config discovery for existing apps. Stacks project settings
  // take precedence over those defaults, and command options take precedence over both.
  const definedOverrides = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
  return loadLogsmithConfig({ ...inferredDefaults, ...project, ...definedOverrides, dir })
}
