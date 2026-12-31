import { networkInterfaces } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { bold, cyan, dim, green } from '@stacksjs/cli'
import { openDevWindow } from '@stacksjs/desktop-build'
import { defaultsPath, isTransientCheckout, listProjects, projectPath, registerProject } from '@stacksjs/path'
import { findStacksProjects } from '@stacksjs/utils'
import { openProjectDashboard } from '../daemon/client'
import { seedCsrfPageResponse, validateDevCsrfRequest } from './csrf'
import { isAllowedDashboardHost } from './dashboard-request-routing'
import { findAvailablePort, waitForServer } from './dashboard-utils'
import { isTrustedTrayRequest, trayOrigins } from './tray-origin'

interface TrayActionRequest {
  action?: string
  project?: string
  confirmed?: boolean
}

const preferredPort = Number(process.env.PORT_SYSTEM_TRAY) || 3009
const port = await findAvailablePort(preferredPort)
const trayViews = defaultsPath('views/system-tray')
// An app's own copy (`buddy publish:view system-tray`) is served first.
const userTrayViews = projectPath('resources/views/system-tray')
const appUrl = process.env.APP_URL || 'stacks.test'
const domain = appUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')
const hasPrettyDomain = !domain.includes('localhost:') && domain !== 'localhost'
const trayDomain = hasPrettyDomain ? `tray.${domain}` : null
const localUrl = `http://localhost:${port}`
const allowedOrigins = trayOrigins(port, trayDomain)

/** Refuses a request from any page but the tray's own; see `tray-origin.ts`. */
async function forbidden(request: Request): Promise<Response | null> {
  const noStore = { 'cache-control': 'no-store' }
  if (!isAllowedDashboardHost(request, allowedOrigins))
    return Response.json({ ok: false, error: 'Host is not allowed' }, { status: 403, headers: noStore })

  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')
    return Response.json({ ok: false, error: 'Cross-site tray requests are not allowed' }, { status: 403, headers: noStore })
  if (!isTrustedTrayRequest(request, allowedOrigins))
    return Response.json({ ok: false, error: 'This request did not come from the system tray' }, { status: 403, headers: noStore })

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    try {
      await validateDevCsrfRequest(request)
    }
    catch {
      return Response.json({ ok: false, error: 'Invalid or missing CSRF token', code: 'CSRF_MISMATCH' }, { status: 403, headers: noStore })
    }
  }

  return null
}

/**
 * The projects the tray offers: the machine's project list, which every
 * project joins the first time `buddy` runs in it. This used to walk `~/Code`
 * when the tray opened and hold on to the result, so a project kept anywhere
 * else was never offered and one created since was missing until a refresh.
 *
 * A refresh looks on disk as well, for projects that have never run `buddy`,
 * and lists what it finds.
 */
async function discoverProjects(refresh = false): Promise<string[]> {
  if (refresh) {
    const neverUsed = new Date(0)

    for (const found of await findStacksProjects(undefined, { quiet: true }).catch(() => [])) {
      if (!isTransientCheckout(found))
        registerProject(found, neverUsed)
    }
  }

  const candidates = [...new Set([projectPath(), ...listProjects().map(project => project.path)])]
  const checks = await Promise.all(candidates.map(async project => ({
    project,
    valid: await Bun.file(join(project, 'buddy')).exists(),
  })))

  return checks
    .filter(check => check.valid)
    .map(check => check.project)
    .sort((a, b) => basename(a).localeCompare(basename(b)))
}

async function runBuddy(project: string, args: string[]): Promise<{ output: string, exitCode: number }> {
  const child = Bun.spawn([join(project, 'buddy'), ...args, '--no-interaction'], {
    cwd: project,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { output: [stdout, stderr].filter(Boolean).join('\n').trim(), exitCode }
}

function openPath(path: string): void {
  const command = process.platform === 'darwin'
    ? ['open', path]
    : process.platform === 'win32'
      ? ['cmd', '/c', 'start', '', path]
      : ['xdg-open', path]
  Bun.spawn(command, { stdout: 'ignore', stderr: 'ignore' }).unref()
}

function openTerminal(project: string): void {
  const command = process.platform === 'darwin'
    ? ['open', '-a', 'Terminal', project]
    : process.platform === 'win32'
      ? ['cmd', '/c', 'start', '', 'cmd']
      : ['x-terminal-emulator', '--working-directory', project]
  Bun.spawn(command, { cwd: project, stdout: 'ignore', stderr: 'ignore' }).unref()
}

function localIpAddress(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal)
        return address.address
    }
  }

  return '127.0.0.1'
}

async function handleAction(input: TrayActionRequest): Promise<Response> {
  const projects = await discoverProjects()
  const project = input.project || projectPath()
  if (!projects.includes(project))
    return Response.json({ ok: false, error: 'Unknown Stacks project' }, { status: 400 })

  switch (input.action) {
    case 'refresh':
      return Response.json({ ok: true, projects: await discoverProjects(true) })
    case 'open-terminal':
      openTerminal(project)
      return Response.json({ ok: true, message: `Opened Terminal in ${basename(project)}` })
    case 'env-check': {
      const result = await runBuddy(project, ['doctor'])
      return Response.json({ ok: result.exitCode === 0, ...result })
    }
    case 'check-updates': {
      const result = await runBuddy(project, ['outdated'])
      return Response.json({ ok: result.exitCode === 0, ...result })
    }
    case 'copy-ip':
      return Response.json({ ok: true, value: localIpAddress(), message: 'IP address ready to copy' })
    case 'open-dashboard':
    case 'settings':
    case 'ask-buddy': {
      try {
        const { url } = await openProjectDashboard(project)
        const path = input.action === 'settings' ? '/settings' : input.action === 'ask-buddy' ? '/buddy' : '/'
        openPath(new URL(path, url).href)
        return Response.json({ ok: true, message: 'Opened dashboard' })
      }
      catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 503 })
      }
    }
    case 'buddy-commands': {
      const result = await runBuddy(project, ['list'])
      return Response.json({ ok: result.exitCode === 0, ...result })
    }
    case 'deploy': {
      if (!input.confirmed)
        return Response.json({ ok: false, confirmationRequired: true, error: 'Deployment confirmation required' }, { status: 409 })
      const child = Bun.spawn([join(project, 'buddy'), 'deploy', '--no-interaction'], {
        cwd: project,
        stdout: 'inherit',
        stderr: 'inherit',
      })
      child.unref()
      return Response.json({ ok: true, message: `Deployment started for ${basename(project)}` })
    }
    case 'deploy-logs':
      openPath(join(project, 'storage/logs'))
      return Response.json({ ok: true, message: 'Opened deployment logs' })
    case 'site-logs':
      openPath(join(project, 'storage/logs'))
      return Response.json({ ok: true, message: 'Opened site logs' })
    case 'error-logs':
      openPath(join(project, 'storage/logs'))
      return Response.json({ ok: true, message: 'Opened error logs' })
    case 'edit-env':
      openPath(join(project, '.env'))
      return Response.json({ ok: true, message: 'Opened .env' })
    case 'edit-dns':
      openPath(join(project, 'config/dns.ts'))
      return Response.json({ ok: true, message: 'Opened DNS configuration' })
    case 'edit-email':
      openPath(join(project, 'config/email.ts'))
      return Response.json({ ok: true, message: 'Opened email configuration' })
    default:
      return Response.json({ ok: false, error: 'Unknown tray action' }, { status: 400 })
  }
}

const { serve } = await import('bun-plugin-stx/serve')
const serverPromise = serve({
  patterns: [userTrayViews, trayViews],
  port,
  // The app's components first, then the framework's, as on the site
  // (stacksjs/stacks#3032).
  componentsDir: projectPath('resources/components'),
  additionalComponentsDirs: [defaultsPath('resources/components')],
  quiet: true,
  auth: false,
  routes: {
    '/api/tray/projects': async (request: Request) => (await forbidden(request)) ?? Response.json({ ok: true, projects: await discoverProjects() }),
    '/api/tray/action': async (request: Request) => {
      if (request.method !== 'POST')
        return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405 })

      const denied = await forbidden(request)
      if (denied)
        return denied

      const payload = await request.json().catch(() => null)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        return Response.json({ ok: false, error: 'Invalid JSON request body' }, { status: 400 })

      return handleAction(payload as TrayActionRequest)
    },
  },
  onResponse: async (req: Request, res: Response) => await seedCsrfPageResponse(req, res) ?? res,
})
serverPromise.catch((error: Error) => {
  console.error(`System tray server failed: ${error.message}`)
  process.exit(1)
})

let proxyStarted = false

if (trayDomain && !process.env.STACKS_PROXY_MANAGED) {
  try {
    const { startProxies } = await import('@stacksjs/rpx')
    await startProxies({
      proxies: [{ from: `localhost:${port}`, to: trayDomain, cleanUrls: false }],
      https: { basePath: `${process.env.HOME}/.stacks/ssl`, validityDays: 825 },
      regenerateUntrustedCerts: false,
    })
    proxyStarted = true
  }
  catch {
    proxyStarted = false
  }
}

const serverReady = await waitForServer(port, 2_000)

if (!serverReady) {
  console.error(`System tray server failed to listen on port ${port}`)
  process.exit(1)
}

const url = trayDomain && proxyStarted ? `https://${trayDomain}` : localUrl
console.log()
console.log(`  ${bold(cyan('stacks tray'))}`)
console.log()
console.log(`  ${green('➜')}  ${bold('Local')}:   ${cyan(url)}`)
if (trayDomain) console.log(`  ${dim('➜')}  ${dim('Origin')}:  ${dim(localUrl)}`)
console.log()

await openDevWindow(port, {
  url,
  title: 'Stacks',
  width: 440,
  height: 680,
  systemTray: true,
  hideDockIcon: true,
  hotReload: true,
})

const stop = () => {
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
await new Promise(() => {})
