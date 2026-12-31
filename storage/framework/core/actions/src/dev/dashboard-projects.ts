import { existsSync, readFileSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  }
  catch {
    return resolve(path)
  }
}
import { findProjectRoot, forgetProject, isProjectRoot, listProjects, readProjectService, registerProject } from '@stacksjs/path'
import { isAllowedDashboardHost } from './dashboard-request-routing'
import { isTrustedTrayRequest, trayOrigins } from './tray-origin'

function parseEnvAppNameLine(source: string): string | null {
  const match = source.match(/^[ \t]*(?:export[ \t]+)?APP_NAME[ \t]*=[ \t]*(.+)$/m)
  if (!match?.[1])
    return null

  const rawValue = match[1].trim()
  let parsed = ''

  if ((rawValue.startsWith('"') && rawValue.includes('"', 1)) || (rawValue.startsWith('\'') && rawValue.includes('\'', 1))) {
    const quote = rawValue[0]!
    const endIdx = rawValue.indexOf(quote, 1)
    parsed = rawValue.slice(1, endIdx).trim()
  }
  else {
    parsed = rawValue.replace(/\s+#.*$/, '').trim()
  }

  if (!parsed || parsed.startsWith('enc:') || parsed.startsWith('${'))
    return null

  return parsed
}

function readProjectDisplayName(root: string, fallback: string): string {
  const envFile = join(root, '.env')

  if (existsSync(envFile)) {
    try {
      const parsed = parseEnvAppNameLine(readFileSync(envFile, 'utf8'))
      if (parsed)
        return parsed
    }
    catch {}
  }

  const configFile = join(root, 'config/app.ts')

  if (existsSync(configFile)) {
    try {
      const match = readFileSync(configFile, 'utf8').match(/\bname\s*:\s*(?:env\.APP_NAME\s*(?:\?\?|\|\|)\s*)?(['"])([^'"]+)\1/)
      const raw = match?.[2]?.trim()
      if (raw)
        return raw
    }
    catch {}
  }

  return fallback
}

/**
 * The dashboard server's side of the project switcher.
 *
 * A dashboard serves one project, so "switching" is going to another
 * project's dashboard, at its own address. These routes tell the page which
 * projects there are and which already have a dashboard up, and bring one up
 * when a project is picked.
 *
 * They are served under `/__buddy/`, a prefix of the dev dashboard's own, and
 * not under `/api/`: `/api/projects` is a route an application is quite likely
 * to have for a model of its own. They exist only here, on the developer's
 * machine. A deployed dashboard has one project and no switcher.
 */

export interface SwitcherProject {
  id: string
  name: string
  path: string
  /** The project this dashboard is serving. */
  current: boolean
  /** Whether a dashboard for it is up right now. */
  running: boolean
  /** Where that dashboard is, when it is up. */
  url: string | null
}

export interface SwitcherListing {
  ok: true
  current: SwitcherProject
  projects: SwitcherProject[]
  /**
   * How often an open page should let the server know it is still open, when
   * the server stops itself after sitting unused. Null when it does not.
   */
  keepAliveMs: number | null
}

export interface ProjectRoutesOptions {
  /** The project this dashboard serves. */
  root: string
  /** This dashboard's own address. */
  url: string
  /** Set when this server exits after that long without a request. */
  idleExitMs: number
  /** Refuses a write that did not come from the dashboard's own page. */
  validateWrite: (request: Request) => Promise<void>
  /** Bring a project's dashboard up and return where it is. */
  openDashboard: (root: string) => Promise<{ url: string }>
  /** Stop another project's daemon-managed dashboard, when available. */
  stopDashboard?: (root: string) => Promise<boolean>
  /** Optional allowed dashboard origins for Host and Origin validation. */
  allowedOrigins?: () => readonly string[]
}

type RouteHandler = (request: Request) => Response | Promise<Response>

/** `~/Code/shop` for a path under the home directory, as a person would write it. */
export function displayPath(path: string, home: string = homedir()): string {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

export function listSwitcherProjects(options: Pick<ProjectRoutesOptions, 'root' | 'url'>): { current: SwitcherProject, projects: SwitcherProject[] } {
  // Served straight from its source file (a test, a script), a dashboard may
  // be the first thing ever to run in its project.
  const self = registerProject(options.root)
  const fallbackName = self?.name ?? options.root.split('/').pop() ?? options.root
  const current: SwitcherProject = {
    id: self?.id ?? '',
    name: readProjectDisplayName(options.root, fallbackName),
    path: displayPath(options.root),
    current: true,
    running: true,
    url: options.url,
  }

  const others = listProjects()
    // A project that was deleted or moved is still on the list until someone
    // prunes it. It is not something to offer.
    .filter(project => project.id !== current.id && isProjectRoot(project.path))
    .map((project): SwitcherProject => {
      const dashboard = readProjectService(project.path, 'dashboard')
      return {
        id: project.id,
        name: readProjectDisplayName(project.path, project.name),
        path: displayPath(project.path),
        current: false,
        running: dashboard !== null,
        url: dashboard?.url ?? null,
      }
    })

  return { current, projects: [current, ...others] }
}

const NO_STORE_HEADERS = {
  'cache-control': 'private, no-store',
  'cross-origin-resource-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
} as const

function failure(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status, headers: NO_STORE_HEADERS })
}

function resolveProjectOrigins(options: ProjectRoutesOptions): readonly string[] {
  if (options.allowedOrigins)
    return options.allowedOrigins()

  try {
    const parsed = new URL(options.url)
    const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80)
    return [...new Set([...trayOrigins(port, null), parsed.origin])]
  }
  catch {
    return []
  }
}

function guardRead(request: Request, options: ProjectRoutesOptions): Response | null {
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return failure(405, 'Method not allowed')

  const origins = resolveProjectOrigins(options)
  if (!isAllowedDashboardHost(request, origins) || !isTrustedTrayRequest(request, origins))
    return failure(403, 'This request did not come from the dashboard.')

  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin')
    return failure(403, 'This request did not come from the dashboard.')

  return null
}

async function guardedWrite(request: Request, options: ProjectRoutesOptions, handle: (body: Record<string, unknown>) => Promise<Response>): Promise<Response> {
  if (request.method !== 'POST')
    return failure(405, 'Method not allowed')

  const origins = resolveProjectOrigins(options)
  const site = request.headers.get('sec-fetch-site')
  if (!isAllowedDashboardHost(request, origins)
    || (site && site !== 'same-origin')
    || !isTrustedTrayRequest(request, origins)) {
    return failure(403, 'This request did not come from the dashboard.')
  }

  try {
    await options.validateWrite(request)
  }
  catch {
    return Response.json({ error: 'This request did not come from the dashboard.', code: 'CSRF_MISMATCH' }, { status: 403, headers: NO_STORE_HEADERS })
  }

  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  if (!body || typeof body !== 'object')
    return failure(400, 'A JSON body is required.')

  try {
    return await handle(body)
  }
  catch (error) {
    const status = (error as { status?: number })?.status
    if (typeof status === 'number' && status >= 400 && status < 500)
      return failure(status, (error as Error)?.message || 'That did not work.')

    return failure(500, 'That did not work.')
  }
}

export function projectSwitcherRoutes(options: ProjectRoutesOptions): Record<string, RouteHandler> {
  return {
    '/__buddy/projects': (request) => {
      const refused = guardRead(request, options)
      if (refused)
        return refused

      const keepAliveMs = options.idleExitMs > 0 ? Math.max(5_000, Math.min(60_000, Math.floor(options.idleExitMs / 3))) : null
      return Response.json({ ok: true, ...listSwitcherProjects(options), keepAliveMs } satisfies SwitcherListing, { headers: NO_STORE_HEADERS })
    },

    // Any request counts as use; this one exists so an open page that is only
    // being read has something to send.
    '/__buddy/alive': (request) => {
      const refused = guardRead(request, options)
      if (refused)
        return refused

      return new Response(null, { status: 204, headers: NO_STORE_HEADERS })
    },

    '/__buddy/projects/open': request => guardedWrite(request, options, async (body) => {
      const project = listProjects().find(candidate => candidate.id === body.id)
      if (!project)
        return failure(404, 'That project is no longer on this machine\'s list.')

      const { url } = await options.openDashboard(project.path)
      // Used just now: it moves to the top of the list.
      registerProject(project.path)
      return Response.json({ ok: true, url }, { headers: NO_STORE_HEADERS })
    }),

    '/__buddy/projects/stop': request => guardedWrite(request, options, async (body) => {
      if (!options.stopDashboard)
        return failure(501, 'Stopping dashboards is not available in this session.')

      const project = listProjects().find(candidate => candidate.id === body.id)
      if (!project)
        return failure(404, 'That project is no longer on this machine\'s list.')
      if (canonicalPath(project.path) === canonicalPath(options.root))
        return failure(409, 'Stop the current dashboard from its terminal session.')

      const stopped = await options.stopDashboard(project.path)
      return Response.json({ ok: true, stopped }, { headers: NO_STORE_HEADERS })
    }),

    '/__buddy/projects/remove': request => guardedWrite(request, options, async (body) => {
      const project = listProjects().find(candidate => candidate.id === body.id)
      if (!project)
        return failure(404, 'That project is no longer on this machine\'s list.')
      if (canonicalPath(project.path) === canonicalPath(options.root))
        return failure(409, 'Cannot remove the active dashboard project.')

      const removed = forgetProject(project)
      return Response.json({ ok: true, removed }, { headers: NO_STORE_HEADERS })
    }),

    '/__buddy/projects/add': request => guardedWrite(request, options, async (body) => {
      const typed = typeof body.path === 'string' ? body.path.trim() : ''
      if (!typed)
        return failure(422, 'Enter the path of a Stacks project.')

      const expanded = typed === '~' || typed.startsWith('~/') ? join(homedir(), typed.slice(1)) : typed
      // Anywhere inside the project will do, the way it does for `buddy`.
      const root = findProjectRoot(resolve(expanded))
      const project = root ? registerProject(root) : null
      if (!project)
        return failure(422, `There is no Stacks project at ${typed}.`)

      return Response.json({ ok: true, project: { id: project.id, name: project.name, path: displayPath(project.path) } }, { headers: NO_STORE_HEADERS })
    }),
  }
}

export interface IdleExit {
  /** Note that the server was just used. */
  touch: () => void
  stop: () => void
}

/**
 * Call `onIdle` once the server has gone `idleMs` without a `touch`.
 *
 * A dashboard the background daemon started is nobody's terminal session:
 * left alone it would hold its memory until the machine restarts, and so
 * would the next project's, and the one after. This is what lets it go.
 *
 * A laptop that slept did not sit idle. The clock jumps while the page that
 * was open had no chance to say so, so a gap between two checks much longer
 * than the interval between them counts as a touch.
 */
export function createIdleExit(idleMs: number, onIdle: () => void, now: () => number = Date.now): IdleExit {
  if (!(idleMs > 0))
    return { touch: () => {}, stop: () => {} }

  const checkEveryMs = Math.max(250, Math.min(60_000, Math.floor(idleMs / 4)))
  let lastUsed = now()
  let lastCheck = lastUsed

  const timer = setInterval(() => {
    const time = now()
    if (time - lastCheck > checkEveryMs * 3)
      lastUsed = time
    lastCheck = time

    if (time - lastUsed >= idleMs) {
      clearInterval(timer)
      onIdle()
    }
  }, checkEveryMs)
  ;(timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.()

  return {
    touch: () => {
      lastUsed = now()
    },
    stop: () => clearInterval(timer),
  }
}
