import type { HqServicesConfig } from '@stacksjs/types'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

/**
 * Shared read-only profile registry bridging `buddy hq:connect` / `buddy hq:open`
 * with the native Craft desktop apps (StatusHQ, BugHQ, AnalyticsHQ, LogHQ, CommsHQ).
 *
 * Only read keys and public project/site identifiers are written here — never
 * ingest or send keys — with strict 0600 permissions so any HQ desktop app
 * launched from Finder automatically sees every connected Stacks workspace.
 */

export type HqDesktopService = 'statushq' | 'bughq' | 'analyticshq' | 'loghq' | 'commshq'

export const HQ_DESKTOP_SERVICES: readonly HqDesktopService[] = [
  'statushq',
  'bughq',
  'analyticshq',
  'loghq',
  'commshq',
] as const

export interface HqDesktopProfile {
  id: string
  service: HqDesktopService
  name: string
  url: string
  readKey: string
  project?: string
  updatedAt: string
}

export interface HqDesktopRegistry {
  version: 1
  profiles: HqDesktopProfile[]
}

export interface HqDesktopAppInfo {
  service: HqDesktopService
  appName: string
  scheme: string
  defaultUrl: string
  dashboardPath: string
}

export const HQ_DESKTOP_APPS: Record<HqDesktopService, HqDesktopAppInfo> = {
  statushq: {
    service: 'statushq',
    appName: 'StatusHQ',
    scheme: 'statushq',
    defaultUrl: 'https://statushq.org',
    dashboardPath: '/dashboard',
  },
  bughq: {
    service: 'bughq',
    appName: 'BugHQ',
    scheme: 'bughq',
    defaultUrl: 'https://bughq.org',
    dashboardPath: '/dashboard',
  },
  analyticshq: {
    service: 'analyticshq',
    appName: 'AnalyticsHQ',
    scheme: 'analyticshq',
    defaultUrl: 'https://analyticshq.org',
    dashboardPath: '/dashboard',
  },
  loghq: {
    service: 'loghq',
    appName: 'LogHQ',
    scheme: 'loghq',
    defaultUrl: 'https://loghq.org',
    dashboardPath: '/dashboard',
  },
  commshq: {
    service: 'commshq',
    appName: 'CommsHQ',
    scheme: 'commshq',
    defaultUrl: 'https://commshq.org',
    dashboardPath: '/dashboard',
  },
}

export function isHqDesktopService(value: string): value is HqDesktopService {
  return (HQ_DESKTOP_SERVICES as readonly string[]).includes(value)
}

export function hqDesktopRegistryPath(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(base, 'stacks', 'hq-desktop.json')
}

export function normalizeServiceUrl(raw: string | undefined, fallback: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!trimmed)
    return fallback

  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

export function profileIdFor(service: HqDesktopService, url: string, project?: string, name?: string): string {
  const host = url.replace(/^https?:\/\//i, '').replace(/[^\w.-]+/g, '-')
  const key = (project || name || 'default').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'default'
  return `${service}:${host}:${key}`
}

export function readHqDesktopRegistry(registryFile: string = hqDesktopRegistryPath()): HqDesktopRegistry {
  if (!existsSync(registryFile))
    return { version: 1, profiles: [] }

  try {
    const parsed = JSON.parse(readFileSync(registryFile, 'utf8')) as Partial<HqDesktopRegistry>
    const profiles = Array.isArray(parsed.profiles) ? parsed.profiles.filter(p => p && typeof p.readKey === 'string' && typeof p.service === 'string') : []
    return { version: 1, profiles }
  }
  catch {
    return { version: 1, profiles: [] }
  }
}

export function writeHqDesktopRegistry(registry: HqDesktopRegistry, registryFile: string = hqDesktopRegistryPath()): void {
  mkdirSync(dirname(registryFile), { recursive: true })
  writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 })

  try {
    chmodSync(registryFile, 0o600)
  }
  catch { /* ignore on non-posix */ }
}

export function recordHqDesktopProfile(
  input: {
    service: HqDesktopService
    name: string
    url: string
    readKey: string
    project?: string
  },
  registryFile: string = hqDesktopRegistryPath(),
): HqDesktopProfile {
  const app = HQ_DESKTOP_APPS[input.service]
  const url = normalizeServiceUrl(input.url, app.defaultUrl)
  const id = profileIdFor(input.service, url, input.project, input.name)
  const profile: HqDesktopProfile = {
    id,
    service: input.service,
    name: input.name.trim() || app.appName,
    url,
    readKey: input.readKey.trim(),
    ...(input.project?.trim() ? { project: input.project.trim() } : {}),
    updatedAt: new Date().toISOString(),
  }

  const registry = readHqDesktopRegistry(registryFile)
  const idx = registry.profiles.findIndex(p => p.id === id)
  if (idx >= 0)
    registry.profiles[idx] = profile
  else
    registry.profiles.push(profile)

  writeHqDesktopRegistry(registry, registryFile)
  return profile
}

export function syncProjectHqProfiles(
  config: HqServicesConfig,
  appName: string,
  env: Record<string, string | undefined> = process.env,
  registryFile: string = hqDesktopRegistryPath(env),
): HqDesktopProfile[] {
  const synced: HqDesktopProfile[] = []

  const candidates: Array<{ service: HqDesktopService, url?: string, readKey?: string, project?: string }> = [
    {
      service: 'statushq',
      url: env.STATUSHQ_URL || config.statushq?.url,
      readKey: env.STATUSHQ_READ_KEY || config.statushq?.readKey,
      project: appName,
    },
    {
      service: 'bughq',
      url: env.BUGHQ_URL || config.bughq?.url,
      readKey: env.BUGHQ_READ_KEY || config.bughq?.readKey,
      project: env.BUGHQ_PROJECT_ID || config.bughq?.project,
    },
    {
      service: 'analyticshq',
      url: env.ANALYTICSHQ_URL || config.analyticshq?.url,
      readKey: env.ANALYTICSHQ_READ_KEY || config.analyticshq?.readKey,
      project: env.ANALYTICSHQ_SITE_ID || config.analyticshq?.project,
    },
    {
      service: 'loghq',
      url: env.LOGHQ_URL || config.loghq?.url,
      readKey: env.LOGHQ_READ_KEY || config.loghq?.readKey,
      project: env.LOGHQ_PROJECT_ID || config.loghq?.project,
    },
    {
      service: 'commshq',
      url: env.COMMSHQ_URL || config.commshq?.url,
      readKey: env.COMMSHQ_READ_KEY || config.commshq?.readKey,
      project: appName,
    },
  ]

  for (const item of candidates) {
    const readKey = item.readKey?.trim()
    if (!readKey)
      continue
    if ((item.service === 'bughq' || item.service === 'analyticshq' || item.service === 'loghq') && !item.project?.trim())
      continue

    const app = HQ_DESKTOP_APPS[item.service]
    synced.push(recordHqDesktopProfile({
      service: item.service,
      name: appName,
      url: normalizeServiceUrl(item.url, app.defaultUrl),
      readKey,
      project: item.project,
    }, registryFile))
  }

  return synced
}

export function buildHqDeepLink(service: HqDesktopService, profile?: HqDesktopProfile): string {
  const info = HQ_DESKTOP_APPS[service]
  const params = new URLSearchParams()
  if (profile?.id)
    params.set('profile', profile.id)
  if (profile?.project)
    params.set('project', profile.project)
  const qs = params.toString()
  return qs ? `${info.scheme}://open?${qs}` : `${info.scheme}://open`
}

export function findInstalledDesktopApp(service: HqDesktopService, extraRoots: string[] = []): string | null {
  if (process.platform !== 'darwin')
    return null

  const appBundle = `${HQ_DESKTOP_APPS[service].appName}.app`
  const home = homedir()
  const candidates = [
    `/Applications/${appBundle}`,
    join(home, 'Applications', appBundle),
    ...extraRoots.map(root => join(root, 'storage/framework/desktop/webview/darwin-arm64', appBundle)),
    ...extraRoots.map(root => join(root, 'storage/framework/desktop/webview/darwin-x64', appBundle)),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate))
      return candidate
  }

  return null
}
