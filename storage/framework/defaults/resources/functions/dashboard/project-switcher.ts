import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import process from 'node:process'

/**
 * What the dashboard layout needs to draw the project switcher on the first
 * paint: the name of the project being served, and whether there is a
 * switcher at all.
 *
 * There is one only on the developer's machine, where `buddy` knows the other
 * projects and can start their dashboards; the dev dashboard server says so
 * by setting `STACKS_DASHBOARD_PROJECTS`. A deployed dashboard serves the one
 * project it was deployed with, and draws nothing here.
 *
 * Node built-ins only: this runs in the layout's server script.
 */
export interface DashboardProjectIdentity {
  enabled: boolean
  name: string
}

function readEnvAppName(root: string): string | null {
  const envFile = join(root, '.env')
  if (!existsSync(envFile))
    return null
  try {
    const source = readFileSync(envFile, 'utf8')
    const match = source.match(/^\s*APP_NAME\s*=\s*(.+)$/m)
    if (!match?.[1])
      return null
    const raw = match[1].trim().replace(/^(['"])(.*)\1$/, '$2').trim()
    // Ignore encrypted or template placeholder values.
    if (!raw || raw.startsWith('enc:') || raw.startsWith('${'))
      return null
    return raw
  }
  catch {
    return null
  }
}

function readConfigAppName(root: string): string | null {
  const configFile = join(root, 'config/app.ts')
  if (!existsSync(configFile))
    return null
  try {
    const source = readFileSync(configFile, 'utf8')
    const match = source.match(/\bname\s*:\s*(?:env\.APP_NAME\s*(?:\?\?|\|\|)\s*)?(['"])([^'"]+)\1/)
    const raw = match?.[2]?.trim()
    return raw || null
  }
  catch {
    return null
  }
}

/**
 * Resolve the human-facing display name for a Stacks project root.
 *
 * Prefers the app's configured name (`.env` `APP_NAME` or `config/app.ts`
 * `name`) over the checkout directory name, falling back to `basename(root)`
 * when neither declares one.
 */
export function resolveDashboardProjectName(root: string, env?: Record<string, string | undefined>): string {
  const fromEnvFile = readEnvAppName(root)
  if (fromEnvFile)
    return fromEnvFile

  const fromProcessEnv = root === process.cwd() ? env?.APP_NAME?.trim() : ''
  if (fromProcessEnv && !fromProcessEnv.startsWith('enc:'))
    return fromProcessEnv

  const fromConfig = readConfigAppName(root)
  if (fromConfig)
    return fromConfig

  return basename(root)
}

export function dashboardProjectIdentity(root: string = process.cwd(), env: Record<string, string | undefined> = process.env): DashboardProjectIdentity {
  return {
    enabled: env.STACKS_DASHBOARD_PROJECTS === '1',
    name: resolveDashboardProjectName(root, env),
  }
}
