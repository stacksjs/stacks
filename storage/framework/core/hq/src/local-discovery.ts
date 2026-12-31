import type { HqServiceName } from './registry'
import { createHash, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

// eslint-disable-next-line ts/no-empty-object-type
export type HQServiceId = HqServiceName | 'hqsupport' | (string & {})

export type DiscoveredProfileSource = 'saved' | 'stacks' | 'env'

export interface ServiceDiscoverySpec {
  service: HQServiceId
  defaultUrl: string
  defaultName: string
  urlKeys: readonly string[]
  readKeyKeys: readonly string[]
  projectKeys?: readonly string[]
  requireProject?: boolean
  /** Optional bearer token required on `Authorization: Bearer <token>` for local desktop RPC calls. */
  agentToken?: string
  /** Optional additional allowed origins besides loopback/craft webview origins. */
  allowedOrigins?: readonly string[]
  /** When true, strip raw `readKey` values from snapshot responses and expose `hasReadKey` only. */
  redactReadKeys?: boolean
}

export interface DiscoveredProfile {
  id: string
  name: string
  url: string
  readKey: string
  hasReadKey?: boolean
  project?: string
  source: DiscoveredProfileSource
  localPath?: string
  envFile?: string
  updatedAt: string
}

export interface DesktopSettingsState {
  autoScan: boolean
  scanRoots: string[]
  refreshIntervalSec: number
}

export interface DiscoverySnapshot {
  profiles: DiscoveredProfile[]
  activeProfileId: string
  scanRoots: string[]
  autoScan: boolean
  refreshIntervalSec: number
  stacksRegistryPath: string
  stacksRegistryExists: boolean
  scannedAt: string
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'storage', 'dist', '.build', '.next', '.nuxt', '.output',
  'vendor', 'Pods', 'DerivedData', '.cache', 'tmp', '.venv', 'venv', 'target', 'build', 'out',
])

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const MAX_ENV_FILE_BYTES = 64 * 1024

function constantTimeTokenMatch(actual: string, expected: string): boolean {
  const digestActual = createHash('sha256').update(actual, 'utf8').digest()
  const digestExpected = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(digestActual, digestExpected)
}

function isWithinDirectory(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function sanitizeScanRoots(roots: readonly string[], fallback: () => string[]): string[] {
  const home = resolve(homedir())
  const safe: string[] = []
  const seen = new Set<string>()

  for (const raw of roots) {
    const text = String(raw ?? '').trim()
    if (!text)
      continue

    const expanded = resolve(expandHome(text))
    if (!isWithinDirectory(expanded, home))
      continue

    const normalized = toTildePath(expanded)

    if (!seen.has(normalized)) {
      seen.add(normalized)
      safe.push(normalized)
    }
  }

  return safe.length > 0 ? safe : fallback()
}

function isAllowedDesktopRequest(request: Request, spec: ServiceDiscoverySpec): boolean {
  const url = new URL(request.url)
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase()))
    return false

  const hostHeader = (request.headers.get('host') || '').split(':')[0]?.toLowerCase()
  if (hostHeader && !LOOPBACK_HOSTS.has(hostHeader))
    return false

  const fetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase()

  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    if (fetchSite === 'cross-site' || (request.method !== 'GET' && request.method !== 'HEAD'))
      return false
  }

  if (spec.agentToken) {
    const auth = request.headers.get('authorization') || ''
    if (!constantTimeTokenMatch(auth, `Bearer ${spec.agentToken}`))
      return false
  }

  const origin = request.headers.get('origin')?.trim()

  if (origin) {
    if (origin === 'null')
      return false
    if (origin.startsWith('craft://') || origin.startsWith('tauri://') || origin.startsWith('app://'))
      return true

    try {
      const parsedOrigin = new URL(origin)
      if (LOOPBACK_HOSTS.has(parsedOrigin.hostname.toLowerCase()))
        return true
      if (spec.allowedOrigins?.includes(parsedOrigin.origin))
        return true

      return false
    }
    catch {
      return false
    }
  }

  return true
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function prettifyProjectName(dirName: string): string {
  return dirName
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase())
    .trim() || dirName
}

function expandHome(input: string): string {
  return input.startsWith('~/') ? join(homedir(), input.slice(2)) : input
}

function toTildePath(input: string): string {
  const home = homedir()
  return input.startsWith(home) ? `~${input.slice(home.length)}` : input
}

function normalizeHostUrl(raw: string | undefined, fallback: string): string {
  const value = (raw || fallback).trim()
  const parsed = new URL(value)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())))
    throw new Error('URL must use https:// (or http:// on loopback).')
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error('URL cannot contain credentials, query strings, or fragments.')

  return parsed.origin
}

function parseEnvContent(text: string): Record<string, string> {
  const result: Record<string, string> = {}

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const eq = line.indexOf('=')
    if (eq <= 0) continue

    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith('\'') && val.endsWith('\'')))
      val = val.slice(1, -1)
    result[key] = val
  }

  return result
}

async function scanDirectoriesAsync(roots: readonly string[], maxDepth = 3): Promise<string[]> {
  const found: string[] = []
  const visited = new Set<string>()
  const realHome = await realpath(homedir()).catch(() => resolve(homedir()))

  async function walk(dir: string, depth: number, realRoot: string): Promise<void> {
    if (depth > maxDepth || found.length >= 250) return

    let real: string
    try { real = await realpath(dir) }
    catch { return }
    // Prevent symlink escape outside the approved scan root or user home directory.
    if (!isWithinDirectory(real, realRoot) || !isWithinDirectory(real, realHome)) return
    if (visited.has(real)) return

    visited.add(real)

    const entries = await readdir(real, { withFileTypes: true }).catch(() => [])
    const hasEnv = entries.some(e => e.isFile() && (e.name === '.env' || e.name === '.env.local'))
    if (hasEnv) found.push(real)

    if (depth === maxDepth) return

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue

      await walk(join(real, entry.name), depth + 1, realRoot)
    }
  }

  for (const root of roots) {
    const abs = resolve(expandHome(root))
    if (!isWithinDirectory(abs, resolve(homedir())))
      continue

    const info = await stat(abs).catch(() => null)
    if (!info?.isDirectory())
      continue

    const realRoot = await realpath(abs).catch(() => null)
    if (!realRoot || !isWithinDirectory(realRoot, realHome))
      continue

    await walk(realRoot, 0, realRoot)
  }

  return found
}

/**
 * Create a hardened, asynchronous localhost HTTP handler for HQ desktop apps
 * (`/__desktop/local-projects`, `/__desktop/settings`).
 *
 * Enforces loopback Host + Origin checks (and optional bearer token auth) before
 * returning discovered profiles or mutating saved settings.
 */
export function createHqLocalDiscoveryAgent(spec: ServiceDiscoverySpec): (request: Request) => Promise<Response> {
  const configDir = join(homedir(), '.config', 'stacks-hq', spec.service)
  const profilesFile = join(configDir, 'profiles.json')
  const settingsFile = join(configDir, 'settings.json')
  const stacksRegistryPath = join(homedir(), '.config', 'stacks', 'projects.json')

  const defaultRoots = (): string[] => ['~/Code', '~/Projects', '~/Developer']

  async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
    try {
      const text = await readFile(file, 'utf8')
      return JSON.parse(text) as T
    }
    catch {
      return fallback
    }
  }

  async function writeSecureJson(file: string, data: unknown): Promise<void> {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    await chmod(file, 0o600).catch(() => {})
  }

  async function readSettings(): Promise<DesktopSettingsState> {
    const raw = await readJsonFile<Partial<DesktopSettingsState>>(settingsFile, {})
    return {
      autoScan: raw.autoScan !== false,
      scanRoots: Array.isArray(raw.scanRoots) && raw.scanRoots.length ? sanitizeScanRoots(raw.scanRoots.map(String), defaultRoots) : defaultRoots(),
      refreshIntervalSec: typeof raw.refreshIntervalSec === 'number' && raw.refreshIntervalSec >= 10 && raw.refreshIntervalSec <= 3600 ? Math.floor(raw.refreshIntervalSec) : 60,
    }
  }

  async function readSaved(): Promise<{ activeId: string | null, profiles: DiscoveredProfile[] }> {
    const raw = await readJsonFile<{ activeId?: string | null, profiles?: DiscoveredProfile[] }>(profilesFile, {})
    return {
      activeId: typeof raw.activeId === 'string' ? raw.activeId : null,
      profiles: Array.isArray(raw.profiles) ? raw.profiles.map(p => ({ ...p, source: 'saved' as const })) : [],
    }
  }

  let cachedEnvProfiles: DiscoveredProfile[] | null = null

  async function buildSnapshot(forceRescan: boolean): Promise<DiscoverySnapshot> {
    const settings = await readSettings()
    const saved = await readSaved()

    if (forceRescan || cachedEnvProfiles === null) {
      const discovered: DiscoveredProfile[] = []

      if (settings.autoScan) {
        const dirs = await scanDirectoriesAsync(settings.scanRoots)

        for (const dir of dirs) {
          for (const envName of ['.env.local', '.env']) {
            const envFilePath = join(dir, envName)
            const envStat = await stat(envFilePath).catch(() => null)
            if (!envStat?.isFile() || envStat.size > MAX_ENV_FILE_BYTES) continue

            const raw = await readFile(envFilePath, 'utf8').catch(() => null)
            if (!raw) continue

            const vars = parseEnvContent(raw)
            const readKey = spec.readKeyKeys.map(k => vars[k]).find(Boolean)
            if (!readKey || readKey.startsWith('encrypted:') || readKey.startsWith('enc:')) continue

            const urlVal = spec.urlKeys.map(k => vars[k]).find(Boolean)
            const project = spec.projectKeys?.map(k => vars[k]).find(Boolean)
            if (spec.requireProject && !project) continue

            let host: string
            try { host = normalizeHostUrl(urlVal, spec.defaultUrl) }
            catch { continue }
            const name = prettifyProjectName(basename(dir))
            discovered.push({
              id: `${spec.service}:${host}:${project || name}`,
              name,
              url: host,
              readKey,
              ...(project ? { project } : {}),
              source: 'env',
              localPath: toTildePath(dir),
              envFile: envName,
              updatedAt: new Date().toISOString(),
            })
            break
          }
        }
      }

      cachedEnvProfiles = discovered
    }

    const merged = new Map<string, DiscoveredProfile>()
    for (const p of cachedEnvProfiles) merged.set(p.id, p)
    for (const p of saved.profiles) merged.set(p.id, p)
    const profiles = [...merged.values()].map(profile => (
      spec.redactReadKeys
        ? { ...profile, hasReadKey: Boolean(profile.readKey), readKey: '' }
        : { ...profile, hasReadKey: Boolean(profile.readKey) }
    ))
    const activeProfileId = (saved.activeId && merged.has(saved.activeId)) ? saved.activeId : (profiles[0]?.id ?? '')
    const registryExists = Boolean(await stat(stacksRegistryPath).catch(() => null))

    return {
      profiles,
      activeProfileId,
      scanRoots: settings.scanRoots,
      autoScan: settings.autoScan,
      refreshIntervalSec: settings.refreshIntervalSec,
      stacksRegistryPath: toTildePath(stacksRegistryPath),
      stacksRegistryExists: registryExists,
      scannedAt: new Date().toISOString(),
    }
  }

  return async function handleNativeDesktopAgent(request: Request): Promise<Response> {
    if (!isAllowedDesktopRequest(request, spec))
      return jsonResponse({ error: 'forbidden_desktop_origin' }, 403)

    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/__desktop/local-projects')
      return jsonResponse(await buildSnapshot(false))

    if (request.method === 'POST' && url.pathname === '/__desktop/local-projects/rescan')
      return jsonResponse(await buildSnapshot(true))

    if (request.method === 'POST' && url.pathname === '/__desktop/local-projects/select') {
      const payload = await request.json().catch(() => null) as { id?: string } | null
      const id = String(payload?.id ?? '').trim()
      if (!id) return jsonResponse({ error: 'Profile id is required.' }, 400)

      const snapshot = await buildSnapshot(false)
      if (!snapshot.profiles.some(p => p.id === id))
        return jsonResponse({ error: 'Profile not found.' }, 404)

      const saved = await readSaved()
      saved.activeId = id
      await writeSecureJson(profilesFile, saved)
      return jsonResponse(await buildSnapshot(false))
    }

    if (request.method === 'POST' && url.pathname === '/__desktop/local-projects/save') {
      const payload = await request.json().catch(() => null) as { url?: string, readKey?: string, project?: string, name?: string } | null
      const readKey = String(payload?.readKey ?? '').trim()
      const project = String(payload?.project ?? '').trim() || undefined
      if (!readKey) return jsonResponse({ error: 'Read key is required.' }, 400)
      if (spec.requireProject && !project) return jsonResponse({ error: 'Project ID is required.' }, 400)

      let host: string
      try { host = normalizeHostUrl(payload?.url, spec.defaultUrl) }
      catch (err) { return jsonResponse({ error: err instanceof Error ? err.message : 'Invalid URL.' }, 400) }
      const name = String(payload?.name ?? '').trim() || project || spec.defaultName
      const id = `${spec.service}:${host}:${project || name}`
      const saved = await readSaved()
      const entry: DiscoveredProfile = {
        id,
        name,
        url: host,
        readKey,
        ...(project ? { project } : {}),
        source: 'saved',
        updatedAt: new Date().toISOString(),
      }
      const idx = saved.profiles.findIndex(p => p.id === id || (p.url === host && (p.project || '') === (project || '')))
      if (idx >= 0) saved.profiles[idx] = entry
      else saved.profiles.push(entry)
      saved.activeId = entry.id
      await writeSecureJson(profilesFile, saved)
      return jsonResponse({ ok: true, profile: entry, snapshot: await buildSnapshot(false) })
    }

    if (request.method === 'DELETE' && url.pathname === '/__desktop/local-projects') {
      const targetId = url.searchParams.get('id')?.trim() || ''
      const saved = await readSaved()

      if (targetId) {
        saved.profiles = saved.profiles.filter(p => p.id !== targetId)
        if (saved.activeId === targetId) saved.activeId = saved.profiles[0]?.id ?? null
        await writeSecureJson(profilesFile, saved)
      }

      return jsonResponse({ ok: true, snapshot: await buildSnapshot(false) })
    }

    if (request.method === 'GET' && url.pathname === '/__desktop/settings')
      return jsonResponse(await readSettings())

    if (request.method === 'POST' && url.pathname === '/__desktop/settings') {
      const payload = await request.json().catch(() => null) as Partial<DesktopSettingsState> & { resetRoots?: boolean } | null
      const current = await readSettings()

      if (Array.isArray(payload?.scanRoots)) {
        const home = resolve(homedir())
        const hasOutOfHomeRoot = payload.scanRoots.some((entry) => {
          const text = String(entry ?? '').trim()
          return text.length > 0 && !isWithinDirectory(resolve(expandHome(text)), home)
        })
        if (hasOutOfHomeRoot)
          return jsonResponse({ error: 'scan_roots_must_stay_within_home' }, 400)
      }

      const next: DesktopSettingsState = {
        autoScan: typeof payload?.autoScan === 'boolean' ? payload.autoScan : current.autoScan,
        scanRoots: payload?.resetRoots
          ? defaultRoots()
          : (Array.isArray(payload?.scanRoots) ? sanitizeScanRoots(payload.scanRoots.map(String), defaultRoots) : current.scanRoots),
        refreshIntervalSec: typeof payload?.refreshIntervalSec === 'number' && payload.refreshIntervalSec >= 10 && payload.refreshIntervalSec <= 3600
          ? Math.floor(payload.refreshIntervalSec)
          : current.refreshIntervalSec,
      }
      await writeSecureJson(settingsFile, next)
      return jsonResponse({ ok: true, settings: next, snapshot: await buildSnapshot(true) })
    }

    return jsonResponse({ error: 'not_found' }, 404)
  }
}
