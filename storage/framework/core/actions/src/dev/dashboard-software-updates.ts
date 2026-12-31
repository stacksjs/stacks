import type { RegisteredProject } from '@stacksjs/path'
import type { SoftwareUpdateReport } from './dashboard-software-update-job'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { installedDefaultsVersion, isProjectRoot, listProjects, registerProject, stacksHome } from '@stacksjs/path'
import { frameworkRegistryFetch, NPM_REGISTRY } from '../framework-registry'
import { readVersion, resolveLatestStableTag } from '../upgrade/framework-utils'
import { hasStacksDependency, installedStacksVersion } from '../upgrade/packages'
import { readSoftwareUpdate, startSoftwareRestart, startSoftwareUpdate } from './dashboard-software-update-job'
import { displayPath } from './dashboard-projects'
import { isAllowedDashboardHost } from './dashboard-request-routing'
import { isTrustedTrayRequest, trayOrigins } from './tray-origin'

type Source = 'vendored' | 'package'
interface ProjectInstall {
  id: string
  name: string
  root: string
  current: boolean
  source: Source | null
  installed: string | null
}

type Latest = Record<Source, string | null>

interface UpdateRoutesOptions {
  root: string
  port: number
  url: () => string
  allowedOrigins?: () => readonly string[]
  validateWrite: (request: Request) => Promise<void>
  resolveRelease?: (source: Source) => Promise<string | null>
}

function projectInstall(project: RegisteredProject, current: boolean): ProjectInstall {
  const root = project.path
  const result = { id: project.id, name: project.name, current, root }

  if (existsSync(join(root, 'storage/framework/core'))) {
    return { ...result, source: 'vendored', installed: readVersion(join(root, 'storage/framework/core/buddy/package.json')) }
  }

  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (hasStacksDependency(pkg))
      return { ...result, source: 'package', installed: installedStacksVersion(root) ?? installedDefaultsVersion(root) }
  }
  catch {}
  return { ...result, source: null, installed: null }
}

function registeredInstalls(root: string): ProjectInstall[] {
  const current = registerProject(root)
  const others = listProjects().filter(project => project.id !== current?.id && isProjectRoot(project.path))
  return [...(current ? [projectInstall(current, true)] : []), ...others.map(project => projectInstall(project, false))]
}

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value)
}

async function latestRelease(source: Source): Promise<string | null> {
  if (source === 'vendored')
    return (await resolveLatestStableTag(AbortSignal.timeout(10_000)))?.slice(1) ?? null

  try {
    const response = await frameworkRegistryFetch()(`${NPM_REGISTRY}/stacks/latest`, { signal: AbortSignal.timeout(10_000) })

    if (response.ok) {
      const { version } = await response.json() as { version?: unknown }
      if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version))
        return version
    }
  }
  catch {}
  return null
}

function publicReport(report: SoftwareUpdateReport | null): SoftwareUpdateReport | null {
  if (!report)
    return null

  return {
    ...report,
    logFile: displayPath(report.logFile),
  }
}

function response(data: object, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      'cache-control': 'private, no-store',
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
    },
  })
}

export interface DashboardSoftwareUpdateRoutes {
  '/__buddy/software-update': (request: Request) => Promise<Response>
  '/__buddy/software-update/install': (request: Request) => Promise<Response>
  '/__buddy/software-update/restart': (request: Request) => Promise<Response>
}

export function dashboardSoftwareUpdateRoutes(options: UpdateRoutesOptions): DashboardSoftwareUpdateRoutes {
  const resolveRelease = options.resolveRelease ?? latestRelease
  const stateFile = stacksHome('buddy/software-update/status.sqlite')
  const checkedBySource: Partial<Record<Source, { at: number, version: string | null }>> = {}
  const checkingBySource: Partial<Record<Source, Promise<string | null>>> = {}

  function resolveSourceRelease(source: Source): Promise<string | null> {
    const cached = checkedBySource[source]
    if (cached && Date.now() - cached.at < 30_000 && cached.version)
      return Promise.resolve(cached.version)

    const existing = checkingBySource[source]
    if (existing)
      return existing

    const pending = resolveRelease(source).then((version) => {
      checkedBySource[source] = { at: Date.now(), version }
      return version
    }).finally(() => {
      delete checkingBySource[source]
    })

    checkingBySource[source] = pending
    return pending
  }

  async function checkReleases(projects: ProjectInstall[]): Promise<Latest> {
    const needsVendored = projects.some(project => project.source === 'vendored')
    const needsPackage = projects.some(project => project.source === 'package')
    const [vendored, packaged] = await Promise.all([
      needsVendored ? resolveSourceRelease('vendored') : Promise.resolve(checkedBySource.vendored?.version ?? null),
      needsPackage ? resolveSourceRelease('package') : Promise.resolve(checkedBySource.package?.version ?? null),
    ])
    return { vendored, package: packaged }
  }

  function trusted(request: Request): boolean {
    const origins = options.allowedOrigins
      ? [...options.allowedOrigins()]
      : [...trayOrigins(options.port, null), new URL(options.url()).origin]
    const site = request.headers.get('sec-fetch-site')
    if (site && site !== 'same-origin')
      return false
    // The pretty HTTPS proxy can forward over plain HTTP with its public host.
    return isAllowedDashboardHost(request, origins) && isTrustedTrayRequest(request, origins)
  }

  function targetFor(project: ProjectInstall, latest: Latest, previous: SoftwareUpdateReport | null): string | null {
    const target = project.source && latest[project.source]
    if (!target || !isVersion(project.installed))
      return null

    const order = Bun.semver.order(project.installed, target)
    const incomplete = previous?.projects.some(step =>
      step.id === project.id && step.version === target && (step.status === 'failed' || step.status === 'interrupted'),
    )
    return order < 0 || (order === 0 && incomplete) ? target : null
  }

  async function inspect(request: Request): Promise<Response> {
    if (!trusted(request))
      return response({ error: 'Open the local Buddy dashboard to check for software updates.' }, 403)
    if (request.method !== 'GET')
      return response({ error: 'Method not allowed.' }, 405)

    const projects = registeredInstalls(options.root)
    const check = new URL(request.url).searchParams.get('check') === '1'
    const hasCachedLatest = Boolean(checkedBySource.vendored || checkedBySource.package)
    const cachedLatest: Latest | undefined = hasCachedLatest
      ? {
          vendored: checkedBySource.vendored?.version ?? null,
          package: checkedBySource.package?.version ?? null,
        }
      : undefined
    const latest = check ? await checkReleases(projects) : cachedLatest
    const update = readSoftwareUpdate(stateFile)
    return response({
      checked: Boolean(latest),
      projects: projects.map(project => ({
        id: project.id,
        name: project.name,
        current: project.current,
        installed: project.installed,
        latest: project.source && latest ? latest[project.source] : null,
        available: latest ? Boolean(targetFor(project, latest, update)) : false,
        supported: Boolean(project.source && isVersion(project.installed)),
      })),
      update: publicReport(update),
    })
  }

  async function guardWrite(request: Request): Promise<Response | null> {
    if (request.method !== 'POST')
      return response({ error: 'Method not allowed.' }, 405)
    if (!trusted(request))
      return response({ error: 'Open the local Buddy dashboard to manage software updates.' }, 403)

    try {
      await options.validateWrite(request)
    }
    catch {
      return response({ error: 'This request did not come from the dashboard.', code: 'CSRF_MISMATCH' }, 403)
    }

    return null
  }

  async function install(request: Request): Promise<Response> {
    const refused = await guardWrite(request)
    if (refused)
      return refused

    const body = await request.json().catch(() => null) as { projects?: unknown } | null
    if (!Array.isArray(body?.projects) || !body.projects.length || !body.projects.every(id => typeof id === 'string'))
      return response({ error: 'Select at least one registered project.' }, 400)

    const selected = new Set(body.projects as string[])
    const projects = registeredInstalls(options.root)
    if (projects.filter(project => selected.has(project.id)).length !== selected.size)
      return response({ error: 'A selected project is no longer registered.' }, 404)

    const latest = await checkReleases(projects)
    const previous = readSoftwareUpdate(stateFile)
    const targets = projects.filter(project => selected.has(project.id)).flatMap((project) => {
      const version = targetFor(project, latest, previous)
      return version ? [{ id: project.id, name: project.name, root: project.root, version }] : []
    })
    if (targets.length !== selected.size)
      return response({ error: 'The selected updates changed. Check for updates again.' }, 409)

    try {
      const update = startSoftwareUpdate(stateFile, targets)
      return update ? response({ update: publicReport(update) }, 202) : response({ error: 'A Buddy software update is already running.' }, 409)
    }
    catch {
      return response({ error: 'Buddy could not start the software update. Check that its local state directory is writable.' }, 500)
    }
  }

  async function restart(request: Request): Promise<Response> {
    const refused = await guardWrite(request)
    if (refused)
      return refused

    const body = await request.json().catch(() => null) as { updateId?: unknown } | null
    if (typeof body?.updateId !== 'string' || !body.updateId)
      return response({ error: 'An installed update is required.' }, 400)

    try {
      const update = startSoftwareRestart(stateFile, body.updateId)
      return update
        ? response({ update: publicReport(update) }, 202)
        : response({ error: 'There are no updated projects ready to restart.' }, 409)
    }
    catch {
      return response({ error: 'Buddy could not start the restart.' }, 500)
    }
  }

  return {
    '/__buddy/software-update': inspect,
    '/__buddy/software-update/install': install,
    '/__buddy/software-update/restart': restart,
  }
}
