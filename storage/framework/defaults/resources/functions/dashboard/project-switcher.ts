import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import process from 'node:process'
import { parseEnvironmentEntries } from './environment-value'

interface CachedFileValue {
  mtimeMs: number
  size: number
  value: string | null
}

const fileReadCache = new Map<string, CachedFileValue>()

function readCachedFileValue(filePath: string, parse: (source: string) => string | null): string | null {
  if (!existsSync(filePath)) {
    fileReadCache.delete(filePath)
    return null
  }

  try {
    const stats = statSync(filePath)
    const cached = fileReadCache.get(filePath)
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size)
      return cached.value

    const value = parse(readFileSync(filePath, 'utf8'))
    fileReadCache.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size, value })
    return value
  }
  catch {
    return null
  }
}

export function parseEnvAppName(source: string): string | null {
  const rawValue = parseEnvironmentEntries(source).find(entry => entry.key === 'APP_NAME')?.rawValue
  if (!rawValue || rawValue.startsWith('#') || rawValue.includes('\n'))
    return null

  let parsed: string

  if (rawValue.startsWith('"')) {
    const quoted = rawValue.match(/^"((?:[^"\\]|\\.)*)"/)
    parsed = quoted?.[1]?.replace(/\\(["\\])/g, '$1').trim() ?? ''
  }
  else if (rawValue.startsWith('\'')) {
    parsed = rawValue.match(/^'([^']*)'/)?.[1]?.trim() ?? ''
  }
  else {
    parsed = rawValue.replace(/\s+#.*$/, '').trim()
  }
  // Ignore encrypted or template placeholder values.
  if (!parsed || parsed.startsWith('enc:') || parsed.startsWith('${'))
    return null

  return parsed
}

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
  return readCachedFileValue(join(root, '.env'), parseEnvAppName)
}

function readConfigAppName(root: string): string | null {
  return readCachedFileValue(join(root, 'config/app.ts'), (source) => {
    const match = source.match(/\bname\s*:\s*(?:env\.APP_NAME\s*(?:\?\?|\|\|)\s*)?(['"])([^'"]+)\1/)
    const raw = match?.[2]?.trim()
    return raw || null
  })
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
