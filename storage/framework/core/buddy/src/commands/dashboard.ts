import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { bold, cyan, dim, green } from '@stacksjs/cli'
import { findProject, findProjectRoot, listProjects, registerProject } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'

/**
 * `buddy admin [project]` (alias: `buddy dashboard`) - open a project's admin panel, from anywhere.
 *
 * The admin panel is started in the background if it is not up already and
 * stops itself once nobody has used it for a while, so there is no terminal
 * to keep open and nothing to shut down afterwards. From there, the project
 * switcher at the top of its sidebar reaches every other project.
 *
 * `buddy dev:admin` (or `buddy dev --admin`) remains the foreground way: it runs
 * the admin panel in this terminal, with its native window, until it is stopped.
 */

function open(url: string): void {
  const command = process.platform === 'darwin'
    ? ['open', url]
    : process.platform === 'win32'
      ? ['cmd', '/c', 'start', '', url]
      : ['xdg-open', url]
  Bun.spawn(command, { stdout: 'ignore', stderr: 'ignore' }).unref()
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`)
  process.exit(ExitCode.FatalError)
}

/**
 * The project to open: the one named, else the one this directory is in, else
 * the one used most recently.
 */
function targetProject(name: string | undefined): string {
  if (name) {
    const match = findProject(name)
    if (match.candidates.length > 0)
      fail(`"${name}" matches more than one project: ${match.candidates.map(candidate => candidate.name).join(', ')}`)
    if (!match.project)
      fail(`No Stacks project matches "${name}". Run \`buddy projects\` to see the ones on this machine.`)
    return match.project.path
  }

  const here = findProjectRoot(process.cwd())
  if (here)
    return here

  const recent = listProjects()[0]
  if (!recent)
    fail('There is no Stacks project here, and none on this machine\'s list yet. Run this inside a project, or create one: buddy new my-app')
  return recent.path
}

type OpenAdminOptions = { project?: string | boolean, open?: boolean, stop?: boolean }

export function dashboard(buddy: CLI): void {
  const openAdmin = async (name: string | undefined, options: OpenAdminOptions): Promise<void> => {
    const root = targetProject(name ?? (typeof options.project === 'string' ? options.project : undefined))
    const project = registerProject(root)
    const label = bold(project?.name ?? root)
    const { openProjectDashboard, stopProjectDashboard } = await import('@stacksjs/actions/daemon/client')

    if (options.stop) {
      console.log(await stopProjectDashboard(root)
        ? `Stopped the admin panel for ${label}.`
        : `${label} has no admin panel running in the background.`)
      process.exit(ExitCode.Success)
    }

    try {
      const { url, started } = await openProjectDashboard(root)
      console.log(`${green('➜')}  ${label}  ${cyan(url)}  ${dim(started ? 'started in the background' : 'already running')}`)
      if (options.open !== false)
        open(url)
    }
    catch (error) {
      fail((error as Error).message)
    }

    process.exit(ExitCode.Success)
  }

  buddy
    .command('admin [project]', 'Open a project\'s admin panel, starting it in the background if needed')
    .option('-p, --project [project]', 'The project to open, by name or path')
    .option('--no-open', 'Start it and print its address without opening a browser')
    .option('--stop', 'Stop the project\'s background admin panel', { default: false })
    .action(openAdmin)

  // Its name before the admin panel was renamed. A command, not an alias of
  // `admin`: an alias that spells the `dashboard:` namespace never resolves.
  buddy
    .command('dashboard [project]', 'Same as admin')
    .option('-p, --project [project]', 'The project to open, by name or path')
    .option('--no-open', 'Start it and print its address without opening a browser')
    .option('--stop', 'Stop the project\'s background admin panel', { default: false })
    .action(openAdmin)

  buddy
    .command('admin:setup', 'Create the first administrator of a deployed admin panel')
    .alias('dashboard:setup')
    .option('--email <address>', 'Grant the role to an existing account')
    .option('--url <origin>', 'Public admin panel origin (defaults to DASHBOARD_URL, dashboard.deploy.domain or the dashboard subdomain of APP_URL)')
    .action(async (options: { email?: string, url?: string }) => {
      const { grantDashboardAdministrator, issueDashboardSetupToken } = await import('@stacksjs/auth/dashboard-setup')
      const { HttpError } = await import('@stacksjs/error-handling')

      if (options.email !== undefined) {
        try {
          await grantDashboardAdministrator(options.email)
          process.stdout.write('Granted the admin panel administrator role.\n')
          return
        }
        catch (error) {
          fail(error instanceof HttpError ? error.message : 'Could not grant the first administrator role. Check the database and run buddy migrate.')
        }
      }

      const { config, overridesReady } = await import('@stacksjs/config')
      const { resolveDashboardDomain } = await import('@stacksjs/actions/dev/dashboard-proxy')
      await overridesReady
      const domain = resolveDashboardDomain(config.app?.url ?? '')
      const deployed = config.dashboard?.deploy?.domain
      const origin = options.url || process.env.DASHBOARD_URL || (deployed ? `https://${deployed}` : '') || (domain ? `https://${domain}` : '')
      if (!origin)
        fail('Set DASHBOARD_URL or pass --url with the deployed admin panel origin.')

      let link: URL

      try {
        link = new URL('/setup', dashboardSetupOrigin(origin))
      }
      catch {
        fail('Use an HTTPS admin panel origin, or an HTTP loopback origin for local testing.')
      }

      try {
        // A fragment stays in the browser. The setup page sends it in a POST
        // body so gateways, referrers, and HTTP access logs never carry it.
        link.hash = `token=${await issueDashboardSetupToken()}`
      }
      catch (error) {
        fail(error instanceof HttpError ? error.message : 'Could not create a setup link. Check the database and run buddy migrate.')
      }

      process.stdout.write(`Open this one-time link within one hour:\n${link.href}\n`)
    })
}

function dashboardSetupOrigin(value: string): URL {
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('Use an HTTPS dashboard origin, or an HTTP loopback origin for local testing.')
  }

  return url
}
