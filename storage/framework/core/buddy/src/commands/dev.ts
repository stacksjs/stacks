import type { CLI, DevOptions } from '@stacksjs/types'
import { execSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import readline from 'node:readline'
import process from 'node:process'
import { bold, cyan, dim, green, intro, log, onUnknownSubcommand, outro, prompts, runCommand, yellow } from "@stacksjs/cli"
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Action } from '@stacksjs/enums'
import { inspectDefaultsProvenance, libsPath, projectPath, stxPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { version } from '../../package.json'
import { DESKTOP_ROOT_ENV, resolveDesktopCommandRoot } from '../launcher'
import { resultFailed } from '../result'
import { devSchedulerEnabled, hasScheduledWork } from './dev-scheduler'
import { runAndroidDev, runIosDev, runMobileDev, runTvosDev, type MobileDevOptions } from './dev-mobile'

/** Lines printed before the ready banner (`blank`, `stacks … starting…`, `blank`). */
const DEV_BOOT_STARTING_LINE_COUNT = 3

function eraseDevBootStartingLines(progressLines = 0): void {
  if (!process.stdout.isTTY)
    return

  for (let i = 0; i < DEV_BOOT_STARTING_LINE_COUNT + progressLines; i++) {
    readline.moveCursor(process.stdout, 0, -1)
    readline.clearLine(process.stdout, 0)
  }
}

/** Seconds between the lines a slow boot prints, and before the first one. */
export const DEV_BOOT_PROGRESS_EVERY_SECONDS = 10

/** From here on a progress line says how to see a server's own output. */
const DEV_BOOT_VERBOSE_HINT_SECONDS = 30

/**
 * The line a boot prints while it waits, or null when it should say nothing.
 *
 * A warm boot is ready in a few seconds and prints nothing between the header
 * and the banner, which is right. A slow one used to print nothing either, for
 * as long as it took, so "still building" looked exactly like "dead" (#3077).
 * Every ten seconds it now says how long and what it is waiting for. A server
 * that crashed under `bun --watch` does not exit, so the count climbing is the
 * only sign of it, and its own output is hidden unless `--verbose` is on.
 */
export function devBootProgressLine(elapsedSeconds: number, waitingOn: Array<{ name: string, port: number }>, verbose = false): string | null {
  if (!waitingOn.length || elapsedSeconds < DEV_BOOT_PROGRESS_EVERY_SECONDS)
    return null

  const servers = waitingOn.map(server => `the ${server.name} on :${server.port}`).join(', ')
  const line = `still starting, ${Math.floor(elapsedSeconds)}s so far, waiting for ${servers}`
  return !verbose && elapsedSeconds >= DEV_BOOT_VERBOSE_HINT_SECONDS
    ? `${line} (\`./buddy dev --verbose\` shows its output)`
    : line
}

type DevelopmentRpx = typeof import('@stacksjs/rpx')

let developmentRpx: DevelopmentRpx | undefined

/**
 * Resolve the on-disk entry for `@stacksjs/rpx`.
 *
 * A *bare* `import('@stacksjs/rpx')` resolves from the importing file's
 * directory (storage/framework/core/buddy/src/commands, and the spawned daemon
 * bootstrap in buddy/scripts) — where rpx isn't on the resolution path — so it
 * throws "Cannot find module" even though the app root has it. That breaks BOTH
 * the in-process proxy helpers AND the spawned daemon (which then never binds
 * :443, so the pretty URL refuses to connect). Returning an explicit path lets
 * us load it reliably and hand the daemon the same path. Prefer the project's
 * installed copy (a local Tools worktree's dist can lag behind), then Tools,
 * then pantry.
 */
function resolveRpxEntryPath(): string | null {
  const candidates = [
    process.env.RPX_MODULE,
    projectPath('node_modules/@stacksjs/rpx/dist/index.js'),
    projectPath('pantry/@stacksjs/rpx/dist/index.js'),
    projectPath('pantry/@stacksjs/rpx/dist/src/index.js'),
  ].filter((entry): entry is string => Boolean(entry))
  return candidates.find(entry => existsSync(entry)) ?? null
}

async function importDevelopmentRpx(): Promise<DevelopmentRpx> {
  if (developmentRpx)
    return developmentRpx

  const entry = resolveRpxEntryPath()
  developmentRpx = (entry ? await import(entry) : await import('@stacksjs/rpx')) as DevelopmentRpx
  return developmentRpx
}

// rpx registry ids written by this `./buddy dev` session — cleared on shutdown.
const activeRpxRegistryIds: string[] = []

// Lazy-load @stacksjs/actions to avoid triggering bun-router config warnings at CLI startup
let _actions: typeof import('@stacksjs/actions') | undefined

async function actions(): Promise<typeof import('@stacksjs/actions')> {
  if (!_actions) _actions = await import('@stacksjs/actions')
  return _actions
}

/**
 * Refuse to start a mixed release of vendored and installed framework defaults.
 *
 * Only `buddy upgrade` writes `storage/framework/defaults`, so moving `stacks`
 * forward the ordinary way (edit package.json, `bun install`) advances
 * `node_modules/@stacksjs/defaults` and leaves the vendored tree where it was.
 *
 * Auto-imports can select the installed package while routes and other boot
 * paths still read the vendored tree. A stamped mismatch must stop before any
 * watcher starts; selecting the package in one resolver cannot make it safe.
 * An unstamped tree has no reliable version, so retain its drift warning.
 *
 * Cheap on the common path: two manifest reads and a marker read. The file
 * comparison only runs for a tree written before stamping existed, and it
 * compares sizes rather than contents to stay off the boot budget.
 */
async function checkFrameworkDefaults(): Promise<void> {
  let skew: ReturnType<typeof inspectDefaultsProvenance>

  try {
    skew = inspectDefaultsProvenance(projectPath())
  }
  catch {
    // An unreadable provenance probe is not evidence of incompatible versions.
    return
  }

  if (skew.status === 'not-applicable' || skew.status === 'current')
    return

  if (skew.status === 'stale') {
    throw new Error(`Framework defaults version mismatch: storage/framework/defaults is from ${skew.vendored}, but @stacksjs/defaults ${skew.installed} is installed. Run \`buddy upgrade\` to synchronize them before starting development servers.`)
  }

  try {
    // Unstamped, so the tree carries no version to compare and resolution stays
    // on it. Only a file comparison can say whether it is actually behind, and
    // most are not, so stay silent unless one really differs.
    const { measureDefaultsDrift } = await actions()
    const drift = measureDefaultsDrift(projectPath(), { shallow: true })
    if (!drift || drift.length === 0)
      return

    log.warn(`storage/framework/defaults does not match the installed @stacksjs/defaults ${skew.installed}.`)
    log.warn('The app runs the vendored copy. Run `buddy upgrade` to sync it, or `buddy doctor` for the file counts.')
  }
  catch {
    // The unstamped-tree comparison is advisory; probe failures stay non-fatal.
  }
}

export const interactiveDevChoices = [
  { value: 'all', title: 'All' },
  { value: 'frontend', title: 'Frontend' },
  { value: 'api', title: 'Backend' },
  { value: 'admin', title: 'Admin Panel' },
  { value: 'desktop', title: 'Desktop' },
  { value: 'tray', title: 'System Tray' },
  { value: 'ios', title: 'iOS' },
  { value: 'android', title: 'Android' },
  { value: 'mobile', title: 'Mobile (iOS + Android)' },
  { value: 'native', title: 'Native App' },
  { value: 'components', title: 'Components' },
  { value: 'docs', title: 'Documentation' },
] as const

type InteractiveDevSelection = typeof interactiveDevChoices[number]['value']
type InteractiveDevRunners = Record<InteractiveDevSelection, () => Promise<unknown>>

export async function dispatchInteractiveDevSelection(
  selection: string,
  runners: InteractiveDevRunners,
): Promise<boolean> {
  if (!Object.hasOwn(runners, selection))
    return false

  await runners[selection as InteractiveDevSelection]()
  return true
}

export function resolvePrettyDevDomain(appUrl: string | undefined, nativeMode = false): string | null {
  if (!appUrl || nativeMode)
    return null

  try {
    const url = new URL(/^https?:\/\//i.test(appUrl) ? appUrl : `https://${appUrl}`)
    const hostname = url.hostname.toLowerCase()
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0')
      return null

    return hostname
  }
  catch {
    return null
  }
}

async function developmentDashboardDomain(appDomain: string): Promise<string> {
  const { resolveDashboardDomain } = await import('@stacksjs/actions/dev/dashboard-proxy')
  const configured = resolveDashboardDomain(appDomain, false, process.env.DASHBOARD_URL)
  return configured && configured !== appDomain ? configured : `dashboard.${appDomain}`
}

export function shouldUsePrettyDevUrls(input: {
  domain: string | null
  localhostOnly: boolean
  proxyManagedExternally: boolean
  systemAuthorized: boolean
}): boolean {

  return input.domain !== null
    && !input.localhostOnly
    && (input.proxyManagedExternally || input.systemAuthorized)
}

const APPLICATION_VIEW_CANDIDATES = [
  'app/index',
  'app',
  'dashboard/index',
  'dashboard',
  'home/index',
  'home',
  'composer',
  'workspace/index',
  'workspace',
  'feed',
  'portal',
  'admin',
  'account/index',
  'account',
  'profile/index',
  'profile',
] as const

const SITE_LAYOUT_NAMES = new Set(['default', 'guest', 'marketing', 'site'])

export function normalizeDevelopmentEntryPath(path: string | undefined): string {
  const value = path?.trim()
  if (!value || value === '/')
    return '/'

  try {
    const parsed = new URL(value, 'http://stacks.localhost')
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  }
  catch {
    return '/'
  }
}

function configuredApplicationPath(root: string): string | undefined {
  if (process.env.APP_PATH)
    return process.env.APP_PATH

  try {
    const source = readFileSync(join(root, 'config/app.ts'), 'utf8')
    return source.match(/^[ \t]*appPath\s*:\s*(['"`])([^'"`]+)\1/m)?.[2]
  }
  catch {
    return undefined
  }
}

function configuredDevelopmentLaunch(root: string): 'browser' | 'native' | undefined {
  const environmentValue = process.env.STACKS_DEV_LAUNCH?.trim().toLowerCase()
  if (environmentValue === 'browser' || environmentValue === 'native')
    return environmentValue

  try {
    const source = readFileSync(join(root, 'config/app.ts'), 'utf8')
    const value = source.match(/\bdevLaunch\s*:\s*(['"`])(browser|native)\1/)?.[2]
    return value === 'browser' || value === 'native' ? value : undefined
  }
  catch {
    return undefined
  }
}

export function resolveDevelopmentLaunch(input: {
  root?: string
  browser?: boolean
  native?: boolean
  site?: boolean
  configuredLaunch?: 'browser' | 'native'
} = {}): 'browser' | 'native' {
  if (input.browser || input.site)
    return 'browser'
  if (input.native)
    return 'native'

  const root = input.root ?? projectPath()
  return input.configuredLaunch ?? configuredDevelopmentLaunch(root) ?? 'browser'
}

function viewSource(root: string, route: string): string | undefined {
  const base = join(root, 'resources/views', route)

  for (const extension of ['stx', 'vue', 'html']) {
    const path = `${base}.${extension}`

    if (existsSync(path)) {
      try {
        return readFileSync(path, 'utf8')
      }
      catch {
        return ''
      }
    }
  }

  return undefined
}

function usesApplicationLayout(source: string): boolean {
  const layout = source.match(/@extends\(\s*['"]layouts\/([^'"]+)['"]\s*\)/)?.[1]
    ?? source.match(/@layout\(\s*['"]layouts\/([^'"]+)['"]\s*\)/)?.[1]

  if (!layout)
    return false

  return !SITE_LAYOUT_NAMES.has(layout.split('/').at(-1) ?? layout)
}

export function resolveDevelopmentEntryPath(input: {
  root?: string
  site?: boolean
  configuredPath?: string
} = {}): string {
  if (input.site)
    return '/'

  const root = input.root ?? projectPath()
  const configuredPath = input.configuredPath ?? configuredApplicationPath(root)
  if (configuredPath)
    return normalizeDevelopmentEntryPath(configuredPath)

  const loginExists = viewSource(root, 'login') !== undefined
    || viewSource(root, 'auth/login') !== undefined
  const candidates = APPLICATION_VIEW_CANDIDATES
    .map(route => ({ route, source: viewSource(root, route) }))
    .filter((candidate): candidate is { route: typeof APPLICATION_VIEW_CANDIDATES[number], source: string } => candidate.source !== undefined)

  const appCandidate = candidates.find(candidate => usesApplicationLayout(candidate.source))
    ?? (loginExists ? candidates[0] : undefined)

  if (appCandidate)
    return normalizeDevelopmentEntryPath(`/${appCandidate.route.replace(/\/index$/, '')}`)

  return loginExists ? '/login' : '/'
}

export function developmentUrl(baseUrl: string, entryPath: string): string {
  const normalized = normalizeDevelopmentEntryPath(entryPath)
  if (normalized === '/')
    return baseUrl.replace(/\/$/, '')

  return new URL(normalized, `${baseUrl.replace(/\/$/, '')}/`).toString()
}

export function developmentBrowserCommand(url: string, platform: NodeJS.Platform = process.platform): string[] {
  let parsed: URL

  try {
    parsed = new URL(url)
  }
  catch {
    throw new Error(`[dev] Refusing to open invalid browser URL: ${JSON.stringify(url)}`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`[dev] Refusing to open non-HTTP(S) browser URL: ${parsed.protocol}`)

  const safeUrl = parsed.toString()
  if (platform === 'darwin')
    return ['open', safeUrl]
  if (platform === 'win32')
    // Use rundll32 directly instead of `cmd /c start` so Windows cmd.exe never
    // interprets &, |, %, ^, <, > metacharacters in query strings or URLs.
    return ['rundll32', 'url.dll,FileProtocolHandler', safeUrl]

  return ['xdg-open', safeUrl]
}

function openDevelopmentBrowser(url: string): void {
  if (!process.stdout.isTTY || process.env.CI || process.env.STACKS_DEV_NO_OPEN === '1')
    return

  try {
    const subprocess = Bun.spawn(developmentBrowserCommand(url), {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    subprocess.unref()
  }
  catch {
    // Browser opening is a convenience and must never fail the dev server.
  }
}

async function canStartPrettyDevProxy(): Promise<boolean> {
  if (await waitForHttpsProxy(443, 150))
    return true

  try {
    const { authorizeSystemAccess } = await importDevelopmentRpx()
    return authorizeSystemAccess({ interactive: false })
  }
  catch {
    return false
  }
}

/**
 * Give each dev server a port of its own.
 *
 * Each server used to be stepped past a busy port independently, so nothing
 * stopped one from landing on a port another was about to bind. With :3006 and
 * :3007 held by a second project, Docs walked forward to :3008, which probed
 * free only because this project's API had not bound it yet. The banner then
 * printed the API and the docs on the same port and whichever bound second
 * failed.
 *
 * A server keeps its preferred port whenever that port is free. One that has
 * to move skips every port another server here prefers or was already given,
 * so a move never takes a neighbour's port, and two servers configured onto
 * the same port come out apart.
 *
 * When the whole window is taken the preferred port is handed back, so the
 * caller fails on the real bind with the real error rather than here.
 */
export async function claimDevPorts(
  servers: Array<{ label: string, preferred: number }>,
  isFree: (port: number) => Promise<boolean>,
  attempts = 20,
): Promise<{ ports: number[], shifts: string[] }> {
  const preferred = new Set(servers.map(server => server.preferred))
  const taken = new Set<number>()
  const ports: number[] = []
  const shifts: string[] = []

  for (const server of servers) {
    let port = server.preferred

    if (taken.has(port) || !(await isFree(port))) {
      for (let candidate = server.preferred + 1; candidate < server.preferred + attempts; candidate++) {
        if (taken.has(candidate) || preferred.has(candidate) || !(await isFree(candidate)))
          continue

        port = candidate
        break
      }
    }

    if (port !== server.preferred)
      shifts.push(`${server.label} :${server.preferred} → :${port}`)
    taken.add(port)
    ports.push(port)
  }

  return { ports, shifts }
}

async function runDesktopDev(options: DevOptions & { native?: boolean, config?: string, root?: string }, perf: number): Promise<void> {
  let desktopSelection: { root: string, explicit: boolean }

  try {
    desktopSelection = resolveDesktopCommandRoot(options, projectPath())
  }
  catch (error) {
    await outro(error instanceof Error ? error.message : String(error), { startTime: perf, useSeconds: true, type: 'error' })
    process.exit(ExitCode.InvalidArgument)
  }

  const { root: desktopRoot, explicit } = desktopSelection
  if (explicit)
    process.env[DESKTOP_ROOT_ENV] = desktopRoot

  const { hasMacosDesktop, hasWebviewDesktop } = await import('@stacksjs/desktop-build')
  // A web view app (`webview` in config/desktop.ts) runs from source: its
  // agent serves the stx views live and opens a Craft window on itself.
  if (!options.native && await hasWebviewDesktop(desktopRoot)) {
    process.env.STACKS_DESKTOP_LAUNCH = '1'
    const { runAction } = await import('@stacksjs/actions')
    const { Action } = await import('@stacksjs/enums')
    const result = await runAction(Action.BuildDesktopWebview, options)

    if (resultFailed(result)) {
      await outro('While running the desktop app, there was an issue', { startTime: perf, useSeconds: true }, result.error)
      process.exit(ExitCode.FatalError)
    }

    await outro('The desktop app was closed', { startTime: perf, useSeconds: true })
    process.exit(ExitCode.Success)
  }
  // A native macOS app (config/desktop.ts) is built and opened; the server it
  // talks to is the app's `url`, which the project runs with `buddy dev:api`.
  if (await hasMacosDesktop(desktopRoot)) {
    process.env.STACKS_DESKTOP_LAUNCH = '1'
    const { runAction } = await import('@stacksjs/actions')
    const { Action } = await import('@stacksjs/enums')
    const result = await runAction(Action.BuildDesktopMacos, options)

    if (resultFailed(result)) {
      await outro('While building the native macOS app, there was an issue', { startTime: perf, useSeconds: true }, result.error)
      process.exit(ExitCode.FatalError)
    }

    await outro('Opened the native macOS app', { startTime: perf, useSeconds: true })
    process.exit(ExitCode.Success)
  }

  if (explicit) {
    await outro(
      options.native
        ? `config/desktop.ts in ${desktopRoot} has no macos section.`
        : `config/desktop.ts in ${desktopRoot} has neither a macos nor a webview section.`,
      { startTime: perf, useSeconds: true, type: 'error' },
    )
    process.exit(ExitCode.FatalError)
  }

  await startDevelopmentServer({ ...options, native: true }, perf)
}

export function applyDashboardDevOptions(options: DevOptions, env: Record<string, string | undefined> = process.env): void {
  if (options.detach)
    env.STACKS_DEV_DETACH = '1'
  if (options.browser || options.native === false)
    env.STACKS_NO_NATIVE = '1'
  if (options.withLocalhost || options['with-localhost'] || options.proxy === false)
    env.STACKS_DEV_LOCALHOST = '1'

  if (options.port !== undefined && options.port !== '') {
    const raw = String(options.port).trim()
    const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535)
      throw new Error(`Invalid --port value "${options.port}". Expected an integer between 0 and 65535.`)

    env.PORT_DASHBOARD = String(parsed)
    env.PORT_ADMIN = String(parsed)
  }
}

export function dev(buddy: CLI): void {
  const descriptions = {
    dev: 'Start development server',
    frontend: 'Start the frontend development server',
    components: 'Start the Components development server',
    desktop: 'Start the desktop app development server',
    native: 'Start the app in a native Craft window',
    admin: 'Start the Admin Panel development server',
    dashboard: 'Alias for --admin (start the Admin Panel development server)',
    api: 'Start the local API development server',
    docs: 'Start the Documentation development server',
    systemTray: 'Start the system tray development server',
    ios: 'Start the iOS app in the Simulator with live reload',
    android: 'Start the Android app on an emulator or device with live reload',
    mobile: 'Start the iOS and Android development sessions with live reload',
    interactive: 'Get asked which development server to start',
    select: 'Which development server are you trying to start?',
    withLocalhost: 'Include the localhost URL in the output',
    browser: 'Open the application in a browser instead of its configured native window',
    site: 'Open the marketing site instead of the application',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
    port: 'Port for the standalone development server',
    noProxy: 'Serve over localhost HTTP without registering an rpx HTTPS proxy',
    noNative: 'Do not launch the native Craft desktop window',
    detach: 'Keep the dev servers running after this process or its shell exits (for `nohup ./buddy dev --detach &`)',
    noSchedule: 'Do not run scheduled tasks (app/Scheduler.ts, job rates) beside the dev servers; also STACKS_DEV_SCHEDULE=0',
  }

  buddy
    .command('dev [server]', descriptions.dev) // server is optional because options can be used
    .option('-f, --frontend', descriptions.frontend)
    .option('-a, --api', descriptions.api)
    .option('-c, --components', descriptions.components)
    .option('--admin', descriptions.admin)
    .option('-d, --dashboard', descriptions.dashboard)
    .option('-k, --desktop', descriptions.desktop)
    .option('-n, --native', descriptions.native)
    .option('-o, --docs', descriptions.docs)
    .option('-s, --system-tray', descriptions.systemTray)
    .option('-t, --tray', descriptions.systemTray)
    .option('--ios', descriptions.ios)
    .option('--android', descriptions.android)
    .option('-m, --mobile', descriptions.mobile)
    .option('-i, --interactive', descriptions.interactive, { default: false })
    .option('-l, --with-localhost', descriptions.withLocalhost, { default: false })
    .option('--browser', descriptions.browser, { default: false })
    .option('--site', descriptions.site, { default: false })
    .option('--port <port>', descriptions.port)
    .option('--no-native', descriptions.noNative)
    .option('--no-proxy', descriptions.noProxy)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .option('--detach', descriptions.detach, { default: false })
    .option('--no-schedule', descriptions.noSchedule)
    .action(async (server: string | undefined, options: DevOptions) => {

      // Read by every dev server's `exitWithParent` (inherited through the
      // environment), so they stop watching for their parent to go away.
      if (options.detach)
        process.env.STACKS_DEV_DETACH = '1'

      const perf = performance.now()
      process.env.STACKS_DEV_ENTRY_PATH = resolveDevelopmentEntryPath({ site: options.site })

      await checkFrameworkDefaults()

      // Determine the target server from positional arg or flags
      const target = server
        || (options.frontend ? 'frontend' : undefined)
        || (options.api ? 'api' : undefined)
        || (options.components ? 'components' : undefined)
        || ((options).admin || (options).dashboard ? 'admin' : undefined)
        || (options.desktop ? 'desktop' : undefined)
        || (options.native ? 'native' : undefined)
        || (options.tray || (options).systemTray || (options)['system-tray'] ? 'tray' : undefined)
        || (options.ios ? 'ios' : undefined)
        || (options.android ? 'android' : undefined)
        || (options.mobile ? 'mobile' : undefined)
        || (options.docs ? 'docs' : undefined)

      if (target) {
        const serverOptions = { ...options }
        const a = await actions()

        switch (target) {
          case 'native':
            await startDevelopmentServer({ ...serverOptions, native: true }, perf)
            break
          case 'frontend':
            await startStandaloneDevelopmentServer('frontend', serverOptions)
            break
          case 'api':
            await startStandaloneDevelopmentServer('api', serverOptions)
            break
          case 'components':
            await a.runComponentsDevServer(serverOptions)
            break
          case 'admin':
          case 'dashboard':
            applyDashboardDevOptions(serverOptions)
            await a.becomeDashboardDevServer(serverOptions)
            break
          case 'desktop':
            await runDesktopDev(serverOptions, perf)
            break
          case 'tray':
          case 'system-tray':
            await a.runSystemTrayDevServer(serverOptions)
            break
          case 'ios':
            await runIosDev(serverOptions)
            break
          case 'tvos':
            await runTvosDev(serverOptions)
            break
          case 'android':
            await runAndroidDev(serverOptions)
            break
          case 'mobile':
            await runMobileDev(serverOptions)
            break
          case 'docs':
            await a.runDocsDevServer(serverOptions)
            break
          default:
            await log.error(`Unknown server: ${target}`)
            process.exit(ExitCode.InvalidArgument)
        }
      }
      else if (wantsInteractive(options)) {
        // `prompts.select` returns the chosen value directly; `prompts` itself
        // is an object, not the callable the npm package of that name exports,
        // so calling it threw "prompts is not a function" here.
        const selectedValue: string = await prompts.select({
          message: descriptions.select,
          // `select` renders `choice.label`; these choices carry `title`, so
          // every entry in the interactive menu would have printed
          // "undefined". Mapped to the shape the prompt actually reads.
          choices: interactiveDevChoices.map(choice => ({ value: choice.value, label: choice.title })),
        })
        const a = await actions()
        const handled = await dispatchInteractiveDevSelection(selectedValue, {
          all: () => startDevelopmentServer(options, perf),
          frontend: () => startStandaloneDevelopmentServer('frontend', options),
          api: () => startStandaloneDevelopmentServer('api', options),
          admin: () => {
            applyDashboardDevOptions(options)
            return a.becomeDashboardDevServer(options)
          },
          desktop: () => runDesktopDev(options, perf),
          tray: () => a.runSystemTrayDevServer(options),
          ios: () => runIosDev(options),
          android: () => runAndroidDev(options),
          mobile: () => runMobileDev(options),
          native: () => startDevelopmentServer({ ...options, native: true }, perf),
          components: () => a.runComponentsDevServer(options),
          docs: () => a.runDocsDevServer(options),
        })

        if (!handled) {
          await log.error('Invalid option during interactive mode')
          process.exit(ExitCode.InvalidArgument)
        }
      }
      else {
        // No specific server requested - start everything
        await startDevelopmentServer(options, perf)
      }

      await outro('Exited', { startTime: perf, useSeconds: true })
      process.exit(process.exitCode ?? ExitCode.Success)
    })

  buddy
    .command('dev:components', descriptions.components)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DevOptions) => {

      await checkFrameworkDefaults()
      const perf = await intro('buddy dev:components')
      const result = await runCommand('bun run dev', {
        cwd: libsPath('components/stx'),
        // silent: !options.verbose,
      })

      if (options.verbose)
        log.info('buddy dev:components result', result)

      if (resultFailed(result)) {
        await outro(
          'While running the dev:components command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      console.log('')
      await outro('Exited', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('dev:docs', descriptions.docs)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DevOptions) => {

      await checkFrameworkDefaults()
      const perf = await intro('buddy dev:docs')

      // Run alone, nothing has stepped the docs server past a port another
      // project holds, the way `buddy dev` does for it: the server crashed on
      // EADDRINUSE under `bun --watch`, which then sat there holding nothing.
      const preferredDocsPort = Number(process.env.PORT_DOCS) || 3006
      const { ports: [docsPort = preferredDocsPort], shifts } = process.env.STACKS_PROXY_MANAGED === '1'
        ? { ports: [preferredDocsPort], shifts: [] }
        : await claimDevPorts([{ label: 'Docs', preferred: preferredDocsPort }], portIsFree)
      process.env.PORT_DOCS = String(docsPort)
      if (shifts.length > 0)
        console.log(`  ${yellow('⚠')}  ${yellow('Port in use by another process')} ${dim(`- ${shifts.join(', ')}`)}`)
      console.log(`  ${green('➜')}  ${bold('Docs')}:  ${cyan(`http://localhost:${docsPort}`)}\n`)

      const result = await (await actions()).runAction(Action.DevDocs, options)

      if (resultFailed(result)) {
        await outro(
          'While running the dev:docs command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      console.log('')
      await outro('Exited', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('dev:native', descriptions.native)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DevOptions) => {
      await checkFrameworkDefaults()
      const perf = await intro('buddy dev:native')
      await startDevelopmentServer({ ...options, native: true }, perf)
    })

  buddy
    .command('dev:desktop', descriptions.desktop)
    .option('--native', 'Run the AppKit app (`macos`) when the config also declares a web view app', { default: false })
    .option('--config <path>', 'Path to a desktop config directory or config/desktop.ts file')
    .option('--root <dir>', 'Directory holding config/desktop.ts and its native screens')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DevOptions & { native?: boolean, config?: string, root?: string }) => {
      await checkFrameworkDefaults()
      const perf = await intro('buddy dev:desktop')
      await runDesktopDev(options, perf)
    })

  buddy
    .command('dev:api', descriptions.api)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--no-watch-types', 'Skip the model/config type-regeneration watcher')
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DevOptions & { watchTypes?: boolean }) => {
      await checkFrameworkDefaults()
      await startStandaloneDevelopmentServer('api', options, options.watchTypes !== false)
    })

  // buddy
  //   .command('dev:functions', descriptions.api)
  //   .option('-p, --project [project]', descriptions.project, { default: false })//
  //   .option('--verbose', descriptions.verbose, { default: false })
  //   .action(async (options: DevOptions) => {
  //     await runFunctionsDevServer(options)
  //   })

  buddy
    .command('dev:frontend', descriptions.frontend)
    .alias('dev:pages')
    .alias('dev:views')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--site', descriptions.site, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DevOptions) => {
      await checkFrameworkDefaults()
      await startStandaloneDevelopmentServer('frontend', options)
    })

  buddy
    .command('dev:admin', descriptions.admin)
    .alias('dev:dashboard')
    .option('--port <port>', descriptions.port)
    .option('--browser', descriptions.browser, { default: false })
    .option('-l, --with-localhost', descriptions.withLocalhost, { default: false })
    .option('--no-native', descriptions.noNative)
    .option('--no-proxy', descriptions.noProxy)
    .option('--detach', descriptions.detach, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: DevOptions) => {
      await checkFrameworkDefaults()
      applyDashboardDevOptions(options)
      await (await actions()).becomeDashboardDevServer(options)
    })

  buddy
    .command('dev:tray', descriptions.systemTray)
    .alias('dev:system-tray')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy dev:tray')
    .action(async (options: DevOptions) => {
      await checkFrameworkDefaults()
      await (await actions()).runSystemTrayDevServer(options)
    })

  buddy
    .command('dev:ios', descriptions.ios)
    .option('--device <name>', 'iOS Simulator device name (defaults to the booted or newest iPhone)')
    .option('--url <url>', 'Dev server URL the iOS app loads (defaults to MOBILE_URL or http://localhost:<port>)')
    .option('--xcode', 'Open the generated Xcode project instead of booting the Simulator', { default: false })
    .option('--skip-build', 'Skip regenerating the Xcode project and only boot/launch the Simulator', { default: false })
    .option('--no-server', 'Do not start the local Stacks dev server alongside the iOS build')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy dev:ios')
    .example('buddy dev:ios --device "iPhone 16 Pro"')
    .example('buddy dev:ios --xcode')
    .action(async (options: MobileDevOptions) => {
      await checkFrameworkDefaults()
      await runIosDev(options)
    })

  buddy
    .command('dev:android', descriptions.android)
    .option('--device <serial>', 'Target Android emulator or device serial from `adb devices`')
    .option('--url <url>', 'Dev server URL the Android app loads (defaults to MOBILE_URL or http://10.0.2.2:<port>)')
    .option('--skip-build', 'Skip rebuilding the Gradle project and only install/launch the debug APK', { default: false })
    .option('--no-server', 'Do not start the local Stacks dev server alongside the Android build')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy dev:android')
    .example('buddy dev:android --device emulator-5554')
    .action(async (options: MobileDevOptions) => {
      await checkFrameworkDefaults()
      await runAndroidDev(options)
    })

  buddy
    .command('dev:mobile', descriptions.mobile)
    .option('--ios', 'Run only the iOS development session', { default: false })
    .option('--android', 'Run only the Android development session', { default: false })
    .option('--device <name>', 'Target simulator name or Android device serial')
    .option('--url <url>', 'Override the dev server URL the mobile app loads')
    .option('--skip-build', 'Skip rebuilding native projects before launching', { default: false })
    .option('--no-server', 'Do not start the local Stacks dev server alongside the mobile build')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy dev:mobile')
    .example('buddy dev:mobile --ios')
    .example('buddy dev:mobile --android')
    .action(async (options: MobileDevOptions) => {
      await checkFrameworkDefaults()
      await runMobileDev(options)
    })

  onUnknownSubcommand(buddy, "dev")
}

async function startStandaloneDevelopmentServer(target: 'frontend' | 'api', options: DevOptions, watchTypes = false): Promise<void> {
  const { startAppDevSession } = await import('@stacksjs/actions/dev/app-session')
  let frontendPort: number | undefined

  if (target === 'frontend') {
    process.env.STACKS_DEV_ENTRY_PATH = resolveDevelopmentEntryPath({ site: options.site })
    const preferred = Number(process.env.PORT) || 3000
    const { ports, shifts } = await claimDevPorts([{ label: 'Frontend', preferred }], portIsFree)
    frontendPort = ports[0]
    if (shifts.length)
      console.log(`  ${yellow('⚠')}  ${yellow('Port in use by another process')} ${dim(`- ${shifts[0]}`)}`)
  }

  const shutdown = new AbortController()
  const session = startAppDevSession({
    root: projectPath(),
    target,
    frontendPort,
    verbose: true,
    waitForPort,
    reportError: message => { void log.error(message) },
  })
  const stop = () => {
    shutdown.abort()
    void session.stop()
  }
  const signals: NodeJS.Signals[] = process.env.STACKS_DEV_DETACH === '1'
    ? ['SIGINT', 'SIGTERM']
    : ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals)
    process.on(signal, stop)

  try {
    if (watchTypes) {
      // The dev:api sidecar stays attached across worker restarts.
      void actions().then(a => a.watchTypes(options, shutdown.signal)).catch((error: unknown) => {
        void log.warn('[dev:api] type watcher exited:', error)
      })
    }

    await session.finished
  }
  catch (error) {
    await log.error(error instanceof Error ? error.message : String(error))
    process.exitCode = ExitCode.FatalError
  }
  finally {
    shutdown.abort()
    await session.stop()
    for (const signal of signals)
      process.off(signal, stop)
  }
}

export async function startDevelopmentServer(_options: DevOptions, _startTime?: number): Promise<void> {
  const options = _options
  const startedAt = _startTime
  const root = projectPath()
  const { runningAppDevSessions } = await import('@stacksjs/actions/dev/app-session-control')
  const appUrl = process.env.APP_URL ?? 'stacks.localhost'
  const nativeMode = resolveDevelopmentLaunch({
    browser: options.browser,
    native: options.native,
    site: options.site,
  }) === 'native'
  const entryPath = resolveDevelopmentEntryPath({ site: options.site })
  process.env.STACKS_DEV_ENTRY_PATH = entryPath
  // When rpx's on-demand sites launch `./buddy dev`, rpx already owns the reverse
  // proxy, TLS and the shared :443 daemon — and injects PORT/PORT_API/PORT_DOCS
  // for us to bind. Detect that at entry (before we set the same flag for our own
  // children below) so we boot the backends but skip every proxy/TLS/daemon step,
  // which would otherwise fight rpx and could even restart the daemon that's
  // serving the request that booted us.
  const proxyManagedExternally = process.env.STACKS_PROXY_MANAGED === '1'
  const preferredFrontendPort = Number(process.env.PORT) || 3000
  const preferredApiPort = Number(process.env.PORT_API) || 3008
  const preferredDocsPort = Number(process.env.PORT_DOCS) || 3006
  const preferredDashboardPort = Number(process.env.PORT_DASHBOARD ?? process.env.PORT_ADMIN) || 3002

  // Free up the ports THIS project left behind before deciding what to bind:
  // an orphan from a previous `./buddy dev` in this same project is ours to
  // reclaim, and reclaiming it keeps the port numbers stable across restarts.
  // Anything still listening afterwards belongs to someone else.
  if (process.env.STACKS_DEV_NO_KILL !== '1' && !runningAppDevSessions(root).length) {
    await cleanupStaleDevProcesses([
      preferredFrontendPort,
      preferredApiPort,
      preferredDocsPort,
      preferredDashboardPort,
    ])
  }

  // A port held by ANOTHER project (a second app's `./buddy dev`, or any
  // unrelated server) is not ours to kill. Binding is what actually fails
  // there, and the frontend server does not gate the readiness banner — so
  // before this, `./buddy dev` printed a cheerful `➜ Frontend: :3000` while
  // that URL served the *other* project's site and this one's frontend was
  // never up. Step to the next free port instead, and say so.
  //
  // Under rpx (`STACKS_PROXY_MANAGED`) the ports are assigned to us by the
  // daemon that is already proxying to them, so they are taken as given.
  const claimed = await claimDevPorts([
    { label: 'Frontend', preferred: preferredFrontendPort },
    { label: 'API', preferred: preferredApiPort },
    { label: 'Docs', preferred: preferredDocsPort },
    { label: 'Dashboard', preferred: preferredDashboardPort },
  ], proxyManagedExternally ? async () => true : portIsFree)
  const portShifts = claimed.shifts
  const [frontendPort, apiPort, docsPort, dashboardPort] = claimed.ports as [number, number, number, number]

  // Child dev actions (`dev/views.ts`, `dev/api.ts`, `dev/docs.ts`) each read
  // their port from the environment, so the resolved values have to be
  // published here or they would go back to the occupied defaults.
  process.env.PORT = String(frontendPort)
  process.env.PORT_API = String(apiPort)
  process.env.PORT_DOCS = String(docsPort)
  process.env.PORT_DASHBOARD = String(dashboardPort)
  process.env.PORT_ADMIN = String(dashboardPort)

  // Dashboard is opt-in. It boots a separate stx-serve process + a craft
  // window when ts-craft is installed, both of which are heavyweight and
  // unnecessary for most app development sessions. Use
  // `STACKS_DEV_DASHBOARD=1 ./buddy dev` (or `./buddy dev:dashboard` to
  // run it standalone) when you actually want the dashboard up.
  const includeDashboard = process.env.STACKS_DEV_DASHBOARD === '1'
  // On by default, unlike the dashboard: scheduled work that never runs locally
  // is a bug nobody notices until production (#3366).
  const includeSchedule = devSchedulerEnabled({ flag: options.schedule, env: process.env.STACKS_DEV_SCHEDULE, hasScheduledWork: await hasScheduledWork(projectPath()) })
  // New apps have no docs/ folder, which left BunPress answering 500 (#3678).
  const includeDocs = existsSync(projectPath('docs'))
  const domain = resolvePrettyDevDomain(appUrl, nativeMode)
  const appLooksCustom = domain !== null
  // Pretty https URLs from APP_URL are the default dev experience, even when
  // the domain is public: rpx maps it to 127.0.0.1 (/etc/hosts plus a
  // domain-scoped resolver) and serves it with a locally trusted cert,
  // Valet-style. `STACKS_DEV_LOCALHOST=1` opts out (CI, or when the live
  // domain must keep resolving to production from this machine) and the
  // banner falls back to plain localhost URLs.
  const localhostOnly = process.env.STACKS_DEV_LOCALHOST === '1'
  const prettyUrlsRequested = appLooksCustom && !localhostOnly
  const systemAuthorized = !prettyUrlsRequested || proxyManagedExternally
    ? true
    : await canStartPrettyDevProxy()
  const usePrettyUrls = shouldUsePrettyDevUrls({
    domain,
    localhostOnly,
    proxyManagedExternally,
    systemAuthorized,
  })
  const prettySetupRequired = prettyUrlsRequested && !usePrettyUrls
  // Only manage the proxy/TLS/daemon ourselves when rpx isn't already doing it.
  const hasCustomDomain = usePrettyUrls && !proxyManagedExternally
  const displayedDomain = usePrettyUrls ? domain : null
  const configuredDashboardDomain = includeDashboard && domain ? await developmentDashboardDomain(domain) : null
  const dashboardDomain = displayedDomain ? configuredDashboardDomain : null
  const frontendBaseUrl = displayedDomain ? `https://${displayedDomain}` : `http://localhost:${frontendPort}`
  const frontendUrl = developmentUrl(frontendBaseUrl, entryPath)
  const apiUrl = displayedDomain ? `https://${displayedDomain}/api` : `http://localhost:${apiPort}`
  const docsUrl = displayedDomain ? `https://${displayedDomain}/docs` : `http://localhost:${docsPort}`
  const dashboardUrl = dashboardDomain ? `https://${dashboardDomain}` : `http://127.0.0.1:${dashboardPort}`
  // Signal subprocesses that the main dev server manages the reverse proxy,
  // so they don't start their own (which would conflict on port 443).
  // Suppress early ts-css/STX/auth config noise — `printDevEngineNotes()` prints after "ready in".
  process.env.STACKS_PROXY_MANAGED = '1'
  process.env.STACKS_MANAGED_DASHBOARD_DOMAIN = dashboardDomain ?? ''
  process.env.STACKS_DEV_QUIET = '1'

  // Minimal header while backends boot — URLs print once everything is ready.
  console.log()

  if (prettySetupRequired) {
    console.log(`  ${yellow('⚠')}  ${yellow('Pretty URL setup required')} ${dim('- using localhost for this session')}`)
    console.log(`  ${dim('    ')}${dim('Run `./buddy setup:ssl` once, then restart `./buddy dev`.')}`)
    console.log()
  }

  if (portShifts.length > 0) {
    console.log(`  ${yellow('⚠')}  ${yellow('Ports in use by another process')} ${dim(`- ${portShifts.join(', ')}`)}`)
    console.log()
  }

  console.log(`  ${bold(cyan('stacks'))} ${dim(`v${version}`)}  ${dim('starting…')}`)
  console.log()

  // Mint TLS + start the rpx daemon in parallel with backend boot. Awaiting here
  // would delay every dev server; readiness waits on this promise before writing
  // registry entries.
  const rpxTlsPreflight = hasCustomDomain && domain
    ? prepareRpxTlsForDev({ domain, dashboardDomain, options })
    : Promise.resolve()
  // Opted out of pretty URLs: make sure no loopback override from a previous
  // pretty-URL session keeps the domain pointed at this machine.
  if (localhostOnly && domain && !proxyManagedExternally)
    void removeStalePublicDomainOverrides(domain, configuredDashboardDomain, options.verbose ?? false).catch(() => { /* best-effort */ })
  // The HTTPS proxy is optional. This preflight is only awaited later (inside the
  // readiness handler, behind the frontend port probe), so without a handler
  // attached now an early failure — e.g. falling back to an @stacksjs/rpx build
  // that predates the TLS helpers `ensureRpxDevelopmentHttps` calls — would
  // surface as an unhandled rejection and kill the dev server before the frontend
  // even binds. The no-op catch keeps it "handled"; the await below still warns
  // and the dev server degrades to http://localhost.
  void rpxTlsPreflight.catch(() => {})

  // Clean up child processes on exit to prevent orphaned processes.
  //
  // Two-phase shutdown: SIGTERM first to give STX serve / rpx / queue
  // workers a chance to flush in-flight writes (sessions table, queue
  // ack, log buffers). If anything is still alive after the grace
  // window we follow up with SIGKILL on the whole process group. The
  // previous "SIGKILL immediately" path corrupted dev sqlite files
  // every now and then because writes were mid-flight.
  let isExiting = false
  let closeNativeApp: (() => void) | undefined
  let appSession: ReturnType<typeof import('@stacksjs/actions/dev/app-session').startAppDevSession> | undefined
  const companionPromises: Array<Promise<unknown>> = []
  const SHUTDOWN_GRACE_MS = 1500
  const cleanup = (signal: NodeJS.Signals) => {
    if (isExiting) return

    isExiting = true
    // Say why we are going away. Without this the shutdown path writes nothing
    // at all, so a deliberate exit and a crash leave byte-identical logs: the
    // last line is whatever the startup printed, the port simply stops
    // answering, and the exit status is 0 either way (stacksjs/stacks#3063).
    //
    // Printed, not logged, for the same reason the queue worker's
    // forced-shutdown notice is: `log.info` reaches the console only after it
    // awaits its logger, and nothing here keeps the loop alive for that
    // continuation - the group SIGTERM below closes the server handles and the
    // process exits with the write still pending, printing nothing.
    //
    // SIGHUP gets the second line because it is the one that misleads: it means
    // the launching shell went away, and the usual `nohup` reflex does not
    // prevent it, because nohup works by setting SIGHUP's disposition to
    // SIG_IGN and registering a handler replaces that disposition.
    console.log()
    console.log(`  ${bold(cyan('stacks'))} ${dim(`received ${signal} - shutting down the dev server`)}`)
    if (signal === 'SIGHUP')
      console.log(`  ${dim('    ')}${dim('The launching shell went away (a closed terminal, or a CI step that ended). nohup does not prevent this.')}`)
    closeNativeApp?.()
    // Teardown order matters: an unawaited deregistration loses the race
    // against the group SIGTERM, leaving this session's rpx registry entry
    // behind - the root daemon then re-applies the /etc/hosts + resolver
    // overrides on every restart and a public APP_URL stays pointed at this
    // machine (and its dead proxy) after the dev session ended. Give the
    // deregistration and the public-domain override removal a bounded head
    // start, then proceed with the group kill.
    const rpxTeardown = (async () => {
      try {
        await unregisterRpxProxies(activeRpxRegistryIds)
        activeRpxRegistryIds.length = 0
        if (hasCustomDomain && domain)
          await removeStalePublicDomainOverrides(domain, configuredDashboardDomain, options.verbose ?? false)
      }
      catch { /* best-effort teardown */ }
    })()
    const teardownDeadline = new Promise<void>(resolve => setTimeout(resolve, SHUTDOWN_GRACE_MS))
    void Promise.race([Promise.allSettled([rpxTeardown, appSession?.stop(), ...companionPromises]), teardownDeadline]).finally(() => {
      process.off('SIGINT', onDevSignal)
      process.off('SIGTERM', onDevSignal)
      process.off('SIGHUP', onDevSignal)
      process.exit(0)
    })
  }
  const devShutdownController = new AbortController()
  const onDevSignal = (signal: NodeJS.Signals) => {
    devShutdownController.abort()
    cleanup(signal)
  }
  process.on('SIGINT', onDevSignal)
  process.on('SIGTERM', onDevSignal)
  process.on('SIGHUP', onDevSignal)

  // Start all servers silently — unified banner above handles output
  const quietOpts = { ...options, quiet: true }
  const a = await actions()
  const { startAppDevSession } = await import('@stacksjs/actions/dev/app-session')
  if (isExiting)
    return

  appSession = startAppDevSession({
    root,
    frontendPort,
    apiPort,
    verbose: options.verbose,
    waitForPort,
    reportError: message => { void log.error(message) },
  })

  // Background readiness probes. Each resolves when the backend port accepts
  // a TCP connection so the "ready in N ms" line below reflects the time at
  // which the URLs above actually serve traffic — not just when the spawn
  // calls returned. Probes run in parallel with the servers themselves.
  // Only the core app servers gate "ready" — the Docs (and Dashboard) servers
  // still start by default, but they boot in the background and shouldn't hold
  // up the readiness banner. This keeps `ready in` reporting when the app is
  // actually usable; the auxiliary URLs come up moments later.
  // Gate the "ready" banner on the API server — the core every Stacks app runs
  // and the one requests actually need. Like the docs and dashboard servers
  // above, the frontend server boots in the background and its URL comes up
  // moments later, so it must not hold the banner: an app whose whole site is
  // served by the API never binds a separate frontend port, and gating on that
  // port forced a fixed ~30s wait (readinessTimeoutMs) every boot. See stacksjs/stacks#2036.
  const ports = [
    { name: 'API', port: apiPort },
  ]
  // The native window still gives up: it has nothing to show without the
  // frontend. The banner does not (#3077). It used to announce "ready" after
  // 30s whether or not the API had bound, so a slow boot reported a time that
  // was wrong and URLs that did not answer yet.
  const readinessTimeoutMs = 30000
  let readyAnnounced = false
  const nativeUrl = developmentUrl(`http://localhost:${frontendPort}`, entryPath)
  const nativeWindowReady = nativeMode
    ? waitForPort(frontendPort, readinessTimeoutMs, devShutdownController.signal).then(async (ready) => {
      if (!ready) {
        log.warn(`Native window skipped because the frontend did not answer within ${readinessTimeoutMs / 1000}s`)
        return
      }

      closeNativeApp = await launchNativeAppWindow(nativeUrl, options)
    })
    : Promise.resolve()

  const waitingOn = new Set(ports)
  const bootStartedMs = Date.now()
  let progressLines = 0
  let nextProgressAt = DEV_BOOT_PROGRESS_EVERY_SECONDS
  const progress = setInterval(() => {
    const elapsed = (Date.now() - bootStartedMs) / 1000
    if (elapsed < nextProgressAt)
      return

    nextProgressAt += DEV_BOOT_PROGRESS_EVERY_SECONDS
    const line = devBootProgressLine(elapsed, [...waitingOn], options.verbose)
    if (!line)
      return

    console.log(`  ${dim(line)}`)
    progressLines++
  }, 1000)
  progress.unref?.()

  Promise.all(ports.map(p => waitForPort(p.port, Number.POSITIVE_INFINITY, devShutdownController.signal).then(() => waitingOn.delete(p))))
    .then(async () => {
      clearInterval(progress)
      if (readyAnnounced) return

      readyAnnounced = true

      // Bring up the HTTPS reverse proxy (rpx + tlsx) for the pretty domain.
      // `proxyReachable` decides whether the banner advertises the pretty URLs
      // or falls back to the working http://localhost ones — a pretty URL that
      // refuses to connect is worse than an honest localhost link.
      let proxyReachable = false

      if (hasCustomDomain && domain) {
        // Kick off the proxy/TLS/daemon setup; don't await it directly — instead
        // wait on the real signal: :443 actually accepting connections. The
        // first run mints certs and re-execs the daemon through sudo to bind the
        // privileged port (rpx allows up to ~15s for that), but the root daemon
        // persists across sessions, so later runs detect :443 almost instantly.
        // The cap also keeps a failed elevation (wrong sudo) from hanging the
        // banner; the setup keeps running in the background regardless.
        void (async () => {
          try {
            await rpxTlsPreflight
            await registerRpxProxiesForDomain({
              domain,
              frontendPort,
              apiPort,
              docsPort,
              dashboardPort,
              dashboardDomain,
              includeDocs,
              options,
            })
          }
          catch { /* surfaced below via the :443 reachability probe */ }
        })()

        proxyReachable = await waitForHttpsProxy(443, 16_000)

        if (!proxyReachable) {
          console.log(`  ${yellow('⚠')}  ${yellow('HTTPS proxy not reachable on :443')} - serving ${cyan(`http://localhost:${frontendPort}`)} instead`)
          console.log(`  ${dim('    ')}${dim('rpx needs a valid SUDO_PASSWORD in .env to bind :443; trust the local CA, then restart `./buddy dev`.')}`)
          if (options.verbose)
            console.log(`  ${dim('    ')}${dim(`Trust CA: sh ${join(RPX_SSL_DIR, 'trust-rpx-cert.sh')}`)}`)
        }
      }

      eraseDevBootStartingLines(progressLines)

      printDevReadyBanner({
        options,
        nativeMode,
        // Under rpx management we don't probe :443 ourselves, but rpx *is* serving
        // the pretty https URLs — advertise them rather than the localhost fallback.
        hasCustomDomain: !!appLooksCustom && !localhostOnly,
        proxyReachable: proxyManagedExternally ? true : proxyReachable,
        frontendUrl,
        frontendBaseUrl,
        entryPath,
        apiUrl,
        docsUrl,
        dashboardUrl,
        frontendPort,
        apiPort,
        docsPort,
        includeDashboard,
        includeDocs,
        includeSchedule,
        domain,
        dashboardPort,
        dashboardDomain,
      })

      if (!nativeMode) {
        const browserUrl = hasCustomDomain && (proxyManagedExternally || proxyReachable)
          ? frontendUrl
          : developmentUrl(`http://localhost:${frontendPort}`, entryPath)
        openDevelopmentBrowser(browserUrl)
      }

      if (startedAt) {
        const elapsedMs = Math.max(0, performance.now() - startedAt)
        console.log(`  ${dim(`ready in ${(elapsedMs / 1000).toFixed(1)}s`)}`)
        console.log()
        printDevEngineNotes()
        console.log()
      }

      if (process.env.STACKS_PRINT_ROUTES === '1') {
        await printRegisteredRoutes(apiPort).catch(() => { /* best effort */ })
      }
    })
    .catch(() => { /* swallow — verbose-mode error handlers below already log */ })

  const docsPromise = includeDocs
    ? a.runDocsDevServer({ ...quietOpts, forwardSignals: true }).catch((error) => {
        if (options.verbose)
          log.error(`Docs: ${error}`)
      })
    : Promise.resolve()
  const dashboardPromise = includeDashboard
    ? a.runDashboardDevServer({ ...quietOpts, forwardSignals: true }).catch((error) => {
        if (options.verbose)
          log.error(`Dashboard: ${error}`)
      })
    : Promise.resolve()
  const schedulePromise = includeSchedule
    ? a.runScheduleDevServer({ verbose: options.verbose, forwardSignals: true }).catch((error) => {
        log.error(`Scheduler: ${error instanceof Error ? error.message : error}`)
      })
    : Promise.resolve()
  companionPromises.push(docsPromise, dashboardPromise, schedulePromise)

  await Promise.all([
    appSession.finished,
    docsPromise,
    dashboardPromise,
    schedulePromise,
    nativeWindowReady.catch((error) => {
      if (options.verbose)
        log.warn(`Native window: ${error}`)
    }),
  ])
}

// `input` IS used (`} = input` below); pickier misparses multi-line object-type params
// eslint-disable-next-line pickier/no-unused-vars
/**
 * True when the app is in "coming soon" mode — either the `./buddy coming-soon`
 * gate (state file) is active, or the holding page is baked into the homepage
 * view (`siteMode = 'coming-soon'` in resources/views/index.stx).
 */
function isComingSoonMode(): boolean {
  if (existsSync(projectPath('storage/framework/coming-soon')))
    return true

  try {
    const idx = projectPath('resources/views/index.stx')
    return existsSync(idx) && /siteMode\s*=\s*['"]coming-soon['"]/.test(readFileSync(idx, 'utf8'))
  }
  catch {
    return false
  }
}

/** True when a markdown blog exists at content/blog/ (served at /blog by BunPress). */
function blogIsConfigured(): boolean {
  try {
    const dir = projectPath('content/blog')
    return existsSync(dir) && readdirSync(dir).some(f => f.endsWith('.md'))
  }
  catch {
    return false
  }
}

// `input` IS used (destructured below); pickier misparses the multi-line object param.
// eslint-disable-next-line pickier/no-unused-vars
function printDevReadyBanner(input: {
  options: DevOptions
  nativeMode: boolean
  hasCustomDomain: boolean
  proxyReachable: boolean
  frontendUrl: string
  frontendBaseUrl: string
  entryPath: string
  apiUrl: string
  docsUrl: string
  dashboardUrl: string
  frontendPort: number
  apiPort: number
  docsPort: number
  includeDashboard: boolean
  includeDocs: boolean
  includeSchedule: boolean
  domain: string | null
  dashboardPort: number
  dashboardDomain: string | null
}): void {

  const {
    options,
    nativeMode,
    hasCustomDomain,
    proxyReachable,
    frontendUrl,
    frontendBaseUrl,
    entryPath,
    apiUrl,
    docsUrl,
    dashboardUrl,
    frontendPort,
    apiPort,
    docsPort,
    includeDashboard,
    includeDocs,
    includeSchedule,
    domain,
    dashboardPort,
    dashboardDomain,
  } = input

  const verbose = options.verbose ?? false

  // The pretty https://<domain> URLs are the headline whenever the proxy is
  // actually serving them; the raw localhost ports drop to a dim fallback line
  // for bypassing the proxy. Without a reachable proxy the localhost dev
  // servers stay the primary, honest URLs.
  const useProxy = hasCustomDomain && proxyReachable
  const feUrl = useProxy ? frontendUrl : developmentUrl(`http://localhost:${frontendPort}`, entryPath)
  const feBaseUrl = useProxy ? frontendBaseUrl : `http://localhost:${frontendPort}`
  const apUrl = useProxy ? apiUrl : `http://localhost:${apiPort}`
  const dcUrl = useProxy ? docsUrl : `http://localhost:${docsPort}`
  const dbUrl = useProxy ? dashboardUrl : `http://127.0.0.1:${dashboardPort}`
  const blogUrl = `${feBaseUrl}/blog`

  console.log()
  const frontendLabel = entryPath === '/' ? 'Site' : 'App'
  console.log(`  ${green('➜')}  ${bold(frontendLabel.padEnd(8))}:    ${cyan(feUrl)}`)
  if (entryPath !== '/')
    console.log(`  ${dim('➜')}  ${dim('Site')}:        ${dim(feBaseUrl)}`)
  if (nativeMode)
    console.log(`  ${green('➜')}  ${bold('Native')}:      ${cyan(`Craft → ${feUrl}`)}`)
  console.log(`  ${green('➜')}  ${bold('API')}:         ${cyan(apUrl)}`)
  if (includeDocs)
    console.log(`  ${green('➜')}  ${bold('Docs')}:        ${cyan(dcUrl)}`)
  if (blogIsConfigured())
    console.log(`  ${green('➜')}  ${bold('Blog')}:        ${cyan(blogUrl)}`)
  if (includeDashboard)
    console.log(`  ${green('➜')}  ${bold('Dashboard')}:   ${cyan(dbUrl)}`)
  if (includeSchedule)
    console.log(`  ${green('➜')}  ${bold('Scheduler')}:   ${cyan('running')} ${dim('(--no-schedule to turn off)')}`)

  if (useProxy) {
    console.log(`  ${dim('➜')}  ${dim('Direct')}:      ${dim(`${developmentUrl(`http://localhost:${frontendPort}`, entryPath)} (bypasses the proxy)`)}`)
    if (includeDashboard && dashboardDomain)
      console.log(`  ${dim('➜')}  ${dim('Direct')}:      ${dim(`http://127.0.0.1:${dashboardPort} (admin panel, bypasses the proxy)`)}`)
  }

  if (isComingSoonMode()) {
    console.log()
    console.log(`  ${yellow('●')}  ${bold(yellow('Coming soon mode'))} ${dim('- visitors see the holding page; bypass with the coming-soon secret.')}`)
  }

  if (verbose && domain) {
    console.log(`  ${dim('➜')}  ${dim('Proxy')}:       ${dim(`localhost:${frontendPort} → ${domain}`)}`)
    console.log(`  ${dim('➜')}  ${dim('Proxy')}:       ${dim(`${frontendBaseUrl}/api → localhost:${apiPort}`)}`)
    if (includeDocs)
      console.log(`  ${dim('➜')}  ${dim('Proxy')}:       ${dim(`${frontendBaseUrl}/docs → localhost:${docsPort}`)}`)
    if (includeDashboard)
      console.log(`  ${dim('➜')}  ${dim('Proxy')}:       ${dim(`127.0.0.1:${dashboardPort} → ${dashboardDomain}`)}`)
  }

  console.log()
}

/** Post-ready notes from frontend tooling (ts-css, STX routes) in a consistent style. */
function printDevEngineNotes(): void {
  const routesFile = stxPath('routes.ts')
  const routesLabel = relative(projectPath(), routesFile)
  const hasCssEngine = ['config/css.ts', 'css.config.ts', 'config/crosswind.ts', 'crosswind.config.ts']
    .some(config => existsSync(join(projectPath(), config)))

  if (hasCssEngine)
    console.log(`  ${green('[ts-css]')} ${dim('CSS engine loaded')}`)

  if (existsSync(routesFile)) {
    try {
      const source = readFileSync(routesFile, 'utf8')
      const routeCount = (source.match(/pattern:/g) ?? []).length
      if (routeCount > 0)
        console.log(`  ${green('[stx]')} ${dim(`Generated ${routeCount} routes → ${routesLabel}`)}`)
    }
    catch {
      console.log(`  ${green('[stx]')} ${dim(`Routes manifest → ${routesLabel}`)}`)
    }
  }
}

async function launchNativeAppWindow(url: string, options: DevOptions): Promise<(() => void) | undefined> {
  let createApp: CraftSdk['createApp']

  try {
    const craft = await importCraftSdk()
    createApp = craft.createApp
  }
  catch (error) {
    if (options.verbose)
      log.warn(`Native window unavailable: ${error}`)

    console.log(`  ${dim('Native window unavailable. Install craft-native or set CRAFT_BIN to a Craft binary.')}\n`)
    return undefined
  }

  if (!createApp) {
    console.log(`  ${dim('Native window unavailable. The Craft SDK did not export createApp.')}\n`)
    return undefined
  }

  const craftBinaryPath = resolveCraftBinaryPath()

  if (!craftBinaryPath) {
    console.log(`  ${dim('Native window unavailable. Install Craft via Pantry (`pantry install craft`) or set CRAFT_BIN to a Craft binary.')}\n`)
    return undefined
  }

  const appIconPath = resolveNativeAppIconPath()
  const app = createApp({
    url,
    quiet: !options.verbose,
    craftPath: craftBinaryPath,
    window: {
      title: await resolveNativeAppTitle(),
      width: 1280,
      height: 860,
      titlebarHidden: true,
      webSidebarMaterial: true,
      webSidebarWidth: 286,
      webSidebarMaterialOpacity: 0.78,
      ...(appIconPath && { icon: appIconPath }),
    },
  })

  app.show().catch((error) => {
    if (options.verbose)
      log.warn(`Native window exited: ${error}`)
  })

  return () => app.close()
}

interface CraftApplication {
  show: () => Promise<void>
  close: () => void
}

interface CraftSdk {
  createApp?: (options: Record<string, unknown>) => CraftApplication
}

async function importCraftSdk(): Promise<CraftSdk> {
  const explicitSdk = process.env.CRAFT_SDK_PATH
  if (explicitSdk && existsSync(explicitSdk))
    return await import(explicitSdk) as CraftSdk

  const packageNames = ['craft-native', '@craft-native/craft', '@stacksjs/ts-craft'] as const
  let primaryError: unknown

  for (const packageName of packageNames) {
    try {
      return await import(packageName) as CraftSdk
    }
    catch (error) {
      primaryError ??= error
    }
  }

  throw primaryError
}

export function matchesProjectCommand(command: string, projectRoot: string): boolean {
  const normalizedRoot = projectRoot.replace(/\/+$/, '')
  let idx = command.indexOf(normalizedRoot)

  while (idx !== -1) {
    const before = idx === 0 ? '' : command[idx - 1]!
    const after = command[idx + normalizedRoot.length] ?? ''
    const validBefore = before === '' || /[\s="'(:]/.test(before)
    const validAfter = after === '' || /[\s/"'):]/.test(after)
    if (validBefore && validAfter)
      return true

    idx = command.indexOf(normalizedRoot, idx + 1)
  }

  return false
}

async function cleanupStaleDevProcesses(ports: number[]): Promise<void> {
  const projectRoot = projectPath()
  const actionDevPath = projectPath('storage/framework/core/actions/src/dev/')
  const pids = new Set<number>()

  const portPidLists = await Promise.all(ports.map(port => listenerPids(port)))
  const uniquePids = [...new Set(portPidLists.flat())].filter(pid => pid !== process.pid)
  const pidCommands = await Promise.all(uniquePids.map(async pid => ({ pid, command: await commandForPid(pid) })))

  for (const { pid, command } of pidCommands) {
    if (!matchesProjectCommand(command, projectRoot))
      continue

    const isStacksDevProcess = command.includes('storage/framework/core/buddy/src/cli.ts dev')
      || command.includes('storage/framework/core/actions/src/dev/')
      || command.includes('node_modules/@stacksjs/buddy/')
      || command.includes('node_modules/@stacksjs/actions/dist/dev/')
      || command.includes(actionDevPath)

    if (isStacksDevProcess)
      pids.add(pid)
  }

  if (pids.size === 0)
    return

  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM') }
    catch { /* stale process already exited */ }
  }

  await new Promise(r => setTimeout(r, 250))

  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL') }
    catch { /* stale process already exited */ }
  }

  await new Promise(r => setTimeout(r, 150))
}

async function spawnTextBounded(cmd: string[], timeoutMs = 3000): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'ignore' })
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    const outPromise = new Response(proc.stdout).text()
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch {}
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${cmd[0]}`))
      }, timeoutMs)
      timer.unref?.()
    })
    const output = await Promise.race([outPromise, timeoutPromise])
    await Promise.race([proc.exited, timeoutPromise])
    return output
  }
  finally {
    if (timer) clearTimeout(timer)
  }
}

async function listenerPids(port: number): Promise<number[]> {
  try {
    const output = await spawnTextBounded(['lsof', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], 3000)

    return output
      .split(/\s+/)
      .map(value => Number(value))
      .filter(pid => Number.isInteger(pid) && pid > 0)
  }
  catch {
    return []
  }
}

async function commandForPid(pid: number): Promise<string> {
  try {
    const output = await spawnTextBounded(['ps', '-p', String(pid), '-o', 'command='], 3000)
    return output.trim()
  }
  catch {
    return ''
  }
}

function resolveCraftBinaryPath(): string | undefined {
  const home = homedir()
  const candidates = [
    process.env.CRAFT_BIN,
    projectPath('pantry/.bin/craft'),
    join(home, '.local', 'share', 'pantry', 'global', 'bin', 'craft'),
    join(home, '.local', 'bin', 'craft'),
    Bun.which('craft') ?? undefined,
  ].filter((candidate): candidate is string => Boolean(candidate))

  return candidates.find(candidate => existsSync(candidate))
}

function resolveNativeAppIconPath(): string | undefined {
  const candidates = [
    projectPath('resources/assets/images/app-icon.png'),
    projectPath('resources/assets/images/icon.png'),
    projectPath('public/icon.png'),
  ]

  return candidates.find(candidate => existsSync(candidate))
}

async function resolveNativeAppTitle(): Promise<string> {
  try {
    const pkg = await Bun.file(projectPath('package.json')).json()
    const name = typeof pkg.productName === 'string' ? pkg.productName : pkg.name

    if (typeof name === 'string' && name.length > 0) {
      return name
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ')
    }
  }
  catch {
    // package.json is optional for framework internals.
  }

  return 'Stacks App'
}

const METHOD_COLORS: Record<string, (s: string) => string> = {
  GET: cyan,
  POST: green,
  PUT: cyan,
  PATCH: cyan,
  DELETE: cyan,
  OPTIONS: dim,
}

/**
 * Hit the API server's `/__routes` introspection endpoint and print a
 * compact table of registered routes. Skips silently if the endpoint
 * isn't available (e.g. a custom server that doesn't expose it) — the
 * dev server stays usable either way.
 */
async function printRegisteredRoutes(apiPort: number): Promise<void> {
  try {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 1500)
    const res = await fetch(`http://127.0.0.1:${apiPort}/__routes`, { signal: ac.signal }).catch(() => null)
    clearTimeout(t)
    if (!res || !res.ok) return

    const routes = (await res.json()) as Array<{ method: string, path: string, name?: string }>
    if (!Array.isArray(routes) || routes.length === 0) return

    const sorted = [...routes].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
    const longestPath = Math.max(...sorted.map(r => r.path.length))
    console.log(`  ${dim('Registered routes')}\n`)

    for (const r of sorted) {
      const color = METHOD_COLORS[r.method.toUpperCase()] ?? dim
      const method = color(r.method.toUpperCase().padEnd(6))
      const path = r.path.padEnd(longestPath)
      const named = r.name ? `  ${dim(`(${r.name})`)}` : ''
      console.log(`  ${method}  ${path}${named}`)
    }

    console.log()
  }
  catch {
    /* probe failed — never block the dev server on this */
  }
}

/**
 * Compatibility probe for custom and older dev servers. An absent health
 * route falls back to the root, where an API's normal 404 still counts.
 */
async function probeDevServerHttp(port: number, signal?: AbortSignal): Promise<boolean> {
  async function probe(path: string, timeout: number): Promise<number | undefined> {
    const timeoutSignal = AbortSignal.timeout(timeout)
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { connection: 'close' },
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
      redirect: 'manual',
    }).catch(() => null)
    void response?.body?.cancel().catch(() => {})
    return response?.status
  }

  const health = await probe('/__health', 800)
  if (health !== undefined && health !== 404 && health !== 405)
    return health < 500
  if (signal?.aborted)
    return false

  // The first STX page can block on CSS compilation.
  const root = await probe('/', 8000)
  return root !== undefined && root < 500
}

/**
 * Whether nothing holds `port`.
 *
 * A port counts as taken if EITHER check says so, because neither alone is
 * sufficient:
 *
 *   - Binding catches the case where nothing accepts connections yet but the
 *     address is reserved, and it is the operation that actually has to
 *     succeed. `reusePort: false` matters here: with SO_REUSEPORT a second
 *     bind succeeds against a live listener and the kernel then load-balances
 *     between two different apps on one port.
 *   - Connecting catches a listener bound to a different address family than
 *     the probe. A server on `[::]:3000` does not necessarily block a bind on
 *     `0.0.0.0:3000`, so the bind alone reports a busy port as free and the
 *     dev server goes on to fail its real bind.
 */
async function portIsFree(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '::1']) {
    if (await someoneIsListening(port, host))
      return false
  }

  let server: { stop: (force?: boolean) => void } | undefined

  try {
    server = Bun.serve({ port, hostname: '0.0.0.0', reusePort: false, fetch: () => new Response() })
  }
  catch {
    return false
  }

  server.stop(true)
  return true
}

async function someoneIsListening(port: number, host: string): Promise<boolean> {
  const { connect } = await import('node:net')

  return new Promise<boolean>((resolve) => {
    const socket = connect({ port, host })
    const finish = (listening: boolean) => {
      socket.destroy()
      resolve(listening)
    }

    socket.setTimeout(300, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitForPort(port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs

  while (!signal?.aborted && Date.now() < deadline) {
    if (await probeDevServerHttp(port, signal))
      return true

    // Tight poll: a refused connection rejects instantly, so this is cheap and
    // detects "just bound" within ~50ms instead of up to a quarter second.
    await new Promise(r => setTimeout(r, 50))
  }

  return false
}

/**
 * Wait for the rpx HTTPS proxy to be listening on `port`. Uses a raw TCP
 * connect (not the HTTP probe `waitForPort` uses) — :443 speaks TLS, so an
 * HTTP probe would always fail there even when the proxy is up.
 */
async function waitForHttpsProxy(port: number, timeoutMs: number): Promise<boolean> {
  const { connect } = await import('node:net')
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect({ port, host: '127.0.0.1' })
      const finish = (v: boolean) => {
        try { socket.destroy() }
        catch { /* ignore */ }
        resolve(v)
      }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
      setTimeout(() => finish(false), 800).unref?.()
    })
    if (ok)
      return true

    await new Promise(r => setTimeout(r, 200))
  }

  return false
}

/**
 * Resolve how to start the rpx daemon. Buddy is invoked as `bun …/buddy`, so
 * rpx's default spawn (`process.argv[1] + 'daemon:start'`) would incorrectly
 * run `buddy daemon:start`. The published `dist/bin/cli.js` also ships a
 * duplicate shebang that Bun 1.3.x rejects — prefer a compiled `rpx` binary
 * or our bootstrap script.
 */
const RPX_SSL_DIR = join(homedir(), '.stacks', 'ssl')
const RPX_ROOT_CA_PATH = join(RPX_SSL_DIR, 'rpx-root-ca.crt')
const RPX_HOST_CERT_PATH = join(RPX_SSL_DIR, 'rpx.localhost.crt')

function buildDevelopmentTlsHostnames(domain: string, dashboardDomain: string | null): string[] {
  // App domain must be first — it becomes the cert CN. Safari/Chrome surface CN in
  // “cert is for …” errors even when SANs are present.
  return [
    domain,
    ...(dashboardDomain ? [dashboardDomain] : []),
    'rpx.localhost',
  ]
}

/**
 * Mint (if needed), trust, and align the rpx daemon TLS material with APP_URL.
 * Chrome requires each `<app>.localhost` hostname in the cert SAN — `*.localhost`
 * alone triggers ERR_CERT_COMMON_NAME_INVALID.
 */
async function ensureRpxDevelopmentHttps(
  domain: string,
  options: DevOptions,
  dashboardDomain: string | null,
  trustCertificate = true,
): Promise<void> {
  const verbose = options.verbose ?? false
  const {
    buildRegistryTlsProxyOptions,
    certIncludesSanHostnames,
    checkExistingCertificates,
    clearSslConfigCache,
    forceTrustCertificate,
    generateCertificate,
    getRegistryDir,
    isDaemonRunning,
    isRootCaTrustedForSsl,
    readAll,
    readCertCommonName,
    stopDaemon,
    trustRootCaForBrowsers,
    verifyHttpsChain,
  } = await importDevelopmentRpx()

  const hostnames = buildDevelopmentTlsHostnames(domain, dashboardDomain)
  const entries = await readAll(getRegistryDir(), false).catch(() => [])

  for (const entry of entries) {
    const host = entry.to?.trim()
    if (host && !hostnames.includes(host))
      hostnames.push(host)
  }

  const tlsOptions = buildRegistryTlsProxyOptions(hostnames, domain, verbose)

  const hostnameInCert = certIncludesSanHostnames(RPX_HOST_CERT_PATH, hostnames)
  const cnMatchesApp = readCertCommonName(RPX_HOST_CERT_PATH) === domain

  let certRegenerated = false
  const existing = await checkExistingCertificates(tlsOptions)

  if (!existing || !hostnameInCert || !cnMatchesApp) {
    clearSslConfigCache()
    await generateCertificate({ ...tlsOptions, forceRegenerate: true } as unknown as Parameters<typeof generateCertificate>[0])
    certRegenerated = true
  }

  let trusted = isRootCaTrustedForSsl(RPX_ROOT_CA_PATH, domain, { verbose })

  if (!trusted && trustCertificate) {
    trusted = trustRootCaForBrowsers(RPX_ROOT_CA_PATH, { serverName: domain, verbose })
      || await forceTrustCertificate(RPX_ROOT_CA_PATH, { serverName: domain, verbose })
      || isRootCaTrustedForSsl(RPX_ROOT_CA_PATH, domain, { verbose })
    if (trusted)
      console.log(`  ${green('✓')}  ${dim('HTTPS')}:         ${dim('Local CA trusted - reload the browser if you still see a warning')}`)
    else
      console.log(`  ${yellow('⚠')}  ${yellow('HTTPS')}:         ${yellow(`Local CA not trusted — run: sh ${join(RPX_SSL_DIR, 'trust-rpx-cert.sh')}`)}`)
  }
  else if (verbose) {
    console.log(`  ${green('✓')}  ${dim('HTTPS')}:         ${dim('Local certificate trusted for SSL')}`)
  }

  const chainOk = existsSync(RPX_ROOT_CA_PATH)
    ? await verifyHttpsChain(domain, RPX_ROOT_CA_PATH)
    : false

  // Stop a running daemon only when TLS material changed — registerRpxProxiesForDomain
  // starts the daemon afterward. Do not stop merely because chainOk is false while
  // :443 is still coming up; that race caused ensureDaemonRunning to time out.
  if ((certRegenerated || !hostnameInCert || !cnMatchesApp) && await isDaemonRunning()) {
    await stopDaemon({ timeoutMs: 8000 }).catch(() => { /* stale pid */ })
    if (verbose)
      log.info('Restarting rpx daemon to load TLS certificates for this app')
  }
  else if (!chainOk && verbose) {
    console.log(`  ${dim('    ')}${dim('HTTPS chain not yet valid on :443 - daemon will (re)start after backends are ready')}`)
  }
}

/**
 * Working directory for the rpx daemon child. Must NOT be the Stacks app root —
 * Bun would load the app's `bunfig.toml` / preloader and the daemon never binds :443.
 */
function resolveRpxDaemonSpawnCwd(): string {
  const fromEnv = process.env.RPX_BIN || process.env.STACKS_RPX_BIN
  if (fromEnv && existsSync(fromEnv))
    return dirname(fromEnv)

  const bootstrap = join(dirname(fileURLToPath(import.meta.url)), '../../scripts/rpx-daemon-bootstrap.ts')
  if (existsSync(bootstrap))
    return dirname(bootstrap)

  return homedir()
}

async function resolveRpxDaemonSpawnCommand(): Promise<string[]> {
  // Bootstrap first — never loads the app's Bun preloader.
  const bootstrap = join(dirname(fileURLToPath(import.meta.url)), '../../scripts/rpx-daemon-bootstrap.ts')
  if (existsSync(bootstrap))
    return [process.execPath, bootstrap]

  const fromEnv = process.env.RPX_BIN || process.env.STACKS_RPX_BIN
  if (fromEnv && existsSync(fromEnv))
    return [fromEnv, 'daemon:start']

  const pkgUrl = import.meta.resolve('@stacksjs/rpx/package.json')
  const cli = join(dirname(fileURLToPath(pkgUrl)), 'dist/bin/cli.js')
  return [process.execPath, cli, 'daemon:start']
}

type RpxProxySpec = {
  id: string
  from: string
  to: string
  pathRewrites?: Array<{ from: string, to: string, stripPrefix?: boolean }>
}

export function buildRpxProxySpecs(input: {
  domain: string
  frontendPort: number
  apiPort: number
  docsPort: number
  dashboardPort: number
  dashboardDomain: string | null
  includeDocs: boolean
}): RpxProxySpec[] {

  const { domain, frontendPort, apiPort, docsPort, dashboardPort, dashboardDomain, includeDocs } = input

  return [
    // Path-based routing on the app host (https://app.localhost/api, /docs).
    // /api: preserve prefix — routes are registered under /api (stacksjs/stacks#1835).
    // /docs: strip prefix — BunPress serves from / on the docs port.
    {
      id: `${domain}-frontend`,
      from: `localhost:${frontendPort}`,
      to: domain,
      pathRewrites: [
        { from: '/api', to: `localhost:${apiPort}`, stripPrefix: false },
        ...(includeDocs ? [{ from: '/docs', to: `localhost:${docsPort}`, stripPrefix: true }] : []),
      ],
    },
    ...(dashboardDomain
      ? [{ id: `${domain}-dashboard`, from: `127.0.0.1:${dashboardPort}`, to: dashboardDomain }]
      : []),
  ]
}

async function unregisterRpxProxies(ids: string[]): Promise<void> {
  if (ids.length === 0)
    return

  try {
    const { removeEntry } = await importDevelopmentRpx()
    for (const id of ids)
      await removeEntry(id).catch(() => { /* already gone */ })
  }
  catch { /* rpx not installed */ }
}

/**
 * Undo rpx overrides a previous dev session left behind for a PUBLIC domain:
 * the `127.0.0.1 <domain>` lines in /etc/hosts and the root-owned
 * /etc/resolver/<domain> file pointing at rpx's local DNS. The public-domain
 * guard only prevents NEW overrides; without this cleanup one stale install
 * keeps the live domain hijacked on this Mac (every browser and curl hits a
 * dead local proxy instead of production). Best-effort throughout: removal
 * needs sudo (SUDO_PASSWORD or cached credentials), never throws, and logs the
 * exact manual command when it cannot finish.
 */
async function removeStalePublicDomainOverrides(domain: string, dashboardDomain: string | null, verbose: boolean): Promise<void> {
  const { checkHosts, removeHosts, resolverFilePath, contentLooksLikeRpxResolver } = await importDevelopmentRpx()

  const hosts = [domain, ...(dashboardDomain ? [dashboardDomain] : [])]

  // /etc/hosts is world-readable, so checking first keeps a deliberately
  // hand-written (non-rpx) entry from being rewritten for no reason.
  const present = await checkHosts(hosts, verbose).catch(() => hosts.map(() => false))
  const staleHosts = hosts.filter((_, i) => present[i] === true)

  if (staleHosts.length > 0) {
    await removeHosts(staleHosts, verbose).catch(() => { /* best-effort */ })
    const remaining = await checkHosts(staleHosts, verbose).catch(() => staleHosts.map(() => true))
    if (remaining.some(Boolean))
      log.warn(`Stale /etc/hosts entries still point ${staleHosts.join(', ')} at loopback. Remove them with: sudo nano /etc/hosts`)
    else
      log.info(`Removed stale /etc/hosts entries for ${staleHosts.join(', ')} (left by a previous dev session)`)
  }

  // /etc/resolver/<domain> is root-owned. rpx exposes the path and the
  // ownership probe but no per-domain remover, so unlink it here, and only
  // when the content proves rpx manages the file. rpx scopes resolver files
  // to the last two domain labels (dashboard.<apex> shares the apex file).
  if (process.platform !== 'darwin')
    return

  const resolverDomains = new Set(hosts.map(host => host.split('.').slice(-2).join('.')))
  for (const resolverDomain of resolverDomains)
    removeStaleRpxResolver(resolverFilePath(resolverDomain), resolverDomain, contentLooksLikeRpxResolver)
}

function removeStaleRpxResolver(resolverPath: string, domain: string, contentLooksLikeRpxResolver: (content: string) => boolean): void {
  let isRpxManaged = false

  try {
    isRpxManaged = contentLooksLikeRpxResolver(readFileSync(resolverPath, 'utf8'))
  }
  catch { /* no stale resolver file */ }
  if (!isRpxManaged)
    return

  const quotedPath = `'${resolverPath.replace(/'/g, `'\\''`)}'`
  const rm = process.env.SUDO_PASSWORD
    ? `printf '%s\n' "$SUDO_PASSWORD" | sudo -S rm -f ${quotedPath}`
    : `sudo -n rm -f ${quotedPath}`

  try {
    execSync(rm, { stdio: ['pipe', 'ignore', 'ignore'] })
    log.info(`Removed stale rpx DNS resolver ${resolverPath} (left by a previous dev session)`)
    // Make the live domain resolve again immediately instead of waiting out
    // the system DNS cache. Best-effort on the cached sudo timestamp.
    execSync('sudo -n dscacheutil -flushcache; sudo -n killall -HUP mDNSResponder; true', { stdio: ['pipe', 'ignore', 'ignore'] })
  }
  catch {
    log.warn(`A stale rpx DNS resolver still hijacks ${domain}. Remove it with: sudo rm ${resolverPath}`)
  }
}

/**
 * Update /etc/hosts and align TLS material while backends boot. The daemon is
 * started in `registerRpxProxiesForDomain` once HTTP ports are ready.
 */
async function prepareRpxTlsForDev(input: {
  domain: string
  dashboardDomain: string | null
  options: DevOptions
  skipHosts?: boolean
  trustCertificate?: boolean
}): Promise<void> {

  const { domain, dashboardDomain, options, skipHosts = false, trustCertificate = true } = input
  const verbose = options.verbose ?? false

  const hosts = [
    domain,
    ...(dashboardDomain ? [dashboardDomain] : []),
  ]

  // `.localhost` resolves to 127.0.0.1 without /etc/hosts (RFC 6761). Only
  // custom TLDs need hosts entries — and only when we can do so non-interactively.
  const hostsNeedingFile = hosts.filter((host) => {
    const h = host.trim().toLowerCase()
    return h !== 'localhost' && !h.endsWith('.localhost') && !h.endsWith('.localhost.')
  })

  const { addHosts, setupDevelopmentDns } = await importDevelopmentRpx()

  // `.test` / custom dev TLDs: prefer domain-scoped macOS resolver files + the
  // rpx DNS server on :15353 (RFC 6761 `.localhost` skips this path).
  const dnsDomains = !skipHosts && hostsNeedingFile.length > 0
    ? hosts
    : []

  if (dnsDomains.length > 0) {
    const dnsReady = await setupDevelopmentDns({ domains: dnsDomains, verbose }).catch(() => false)
    if (!dnsReady && verbose)
      log.warn(`Dev DNS not configured for ${dnsDomains.join(', ')} - falling back to /etc/hosts`)
  }

  if (!skipHosts && hostsNeedingFile.length > 0) {
    await addHosts(hostsNeedingFile, verbose).catch((err) => {
      log.warn(`Could not update /etc/hosts for ${hostsNeedingFile.join(', ')}: ${(err as Error).message}`)
      log.warn('Add 127.0.0.1 entries manually or set SUDO_PASSWORD in .env')
    })
  }

  await ensureRpxDevelopmentHttps(domain, options, dashboardDomain, trustCertificate)
}

// `input` is read throughout this function (input.domain, input.verbose).
// pickier's no-unused-vars misreads it here and `--fix` would rename it to
// `_input`, leaving every use referencing an identifier that no longer exists.
// eslint-disable-next-line pickier/no-unused-vars
export async function setupPrettyDevEnvironment(input: {
  domain?: string
  skipHosts?: boolean
  skipTrust?: boolean
  verbose?: boolean
}): Promise<boolean> {

  const domain = resolvePrettyDevDomain(input.domain ?? process.env.APP_URL ?? 'stacks.localhost')

  if (!domain) {
    log.info('APP_URL already uses localhost; no pretty URL setup is needed')
    return true
  }

  const rpx = await importDevelopmentRpx()

  if (!rpx.authorizeSystemAccess({ interactive: process.stdin.isTTY === true && process.stdout.isTTY === true })) {
    log.error('Pretty URL setup needs administrator authorization to bind ports 80 and 443 and trust the local CA')
    return false
  }

  await prepareRpxTlsForDev({
    domain,
    dashboardDomain: await developmentDashboardDomain(domain),
    options: { verbose: input.verbose } as DevOptions,
    skipHosts: input.skipHosts,
    trustCertificate: !input.skipTrust,
  })

  const spawnEnv: Record<string, string> = {}
  if (process.env.SUDO_PASSWORD)
    spawnEnv.SUDO_PASSWORD = process.env.SUDO_PASSWORD
  if (input.verbose)
    spawnEnv.RPX_VERBOSE = '1'
  const rpxEntry = resolveRpxEntryPath()
  if (rpxEntry)
    spawnEnv.RPX_MODULE = rpxEntry

  await startRpxDaemonIfNeeded({
    spawnCommand: await resolveRpxDaemonSpawnCommand(),
    spawnEnv,
    verbose: input.verbose ?? false,
    stopRpx: rpx.stopDaemon,
  })

  const ready = await waitForHttpsProxy(443, 5000)
  if (ready)
    log.success(`Pretty URLs are ready at https://${domain}`)
  else
    log.error('rpx did not become reachable on port 443')
  return ready
}

async function startRpxDaemonIfNeeded(input: {
  spawnCommand: string[]
  spawnEnv?: Record<string, string>
  verbose: boolean
  stopRpx: (opts: { timeoutMs: number }) => Promise<unknown>
}): Promise<void> {

  const { ensureDaemonRunning, isDaemonRunning: isRpxUp } = await importDevelopmentRpx()

  if (await isRpxUp()) {
    // A live pid file is not proof the daemon serves :443 — a previous run can
    // leave a bootstrap process that never elevated (bad sudo, port busy), and
    // reusing it means the proxy simply never comes up. Only reuse the daemon
    // when the port actually answers; otherwise stop it and respawn below.
    if (await waitForHttpsProxy(443, 1500))
      return

    await input.stopRpx({ timeoutMs: 5000 }).catch(() => { /* stale */ })
  }

  const spawnOpts = {
    spawnCommand: input.spawnCommand,
    spawnCwd: resolveRpxDaemonSpawnCwd(),
    startupTimeoutMs: 45_000,
    spawnEnv: input.spawnEnv,
    verbose: input.verbose,
  }

  try {
    await ensureDaemonRunning(spawnOpts)
  }
  catch (firstError) {
    await input.stopRpx({ timeoutMs: 5000 }).catch(() => { /* stale */ })
    await ensureDaemonRunning(spawnOpts).catch(() => { throw firstError })
  }
}

/**
 * Register proxy routes with the rpx daemon. Entries are written **without**
 * a pid so the daemon's PID-GC does not delete them when a short-lived parent
 * exits — we unregister explicitly on `./buddy dev` shutdown instead.
 */
// `input` IS used (`= input` below); pickier misparses multi-line object-type params
// eslint-disable-next-line pickier/no-unused-vars
async function registerRpxProxiesForDomain(input: {
  domain: string
  frontendPort: number
  apiPort: number
  docsPort: number
  dashboardPort: number
  dashboardDomain: string | null
  includeDocs: boolean
  options: DevOptions
}): Promise<void> {

  const { domain, frontendPort, apiPort, docsPort, dashboardPort, dashboardDomain, includeDocs, options } = input
  const verbose = options.verbose ?? false
  const proxies = buildRpxProxySpecs({ domain, frontendPort, apiPort, docsPort, dashboardPort, dashboardDomain, includeDocs })

  // Drop legacy subdomain proxies from older dev sessions (api./docs. hosts).
  await unregisterRpxProxies([`${domain}-api`, `${domain}-docs`])

  const {
    getRegistryDir,
    readAll,
    stopDaemon: stopRpx,
    syncDevelopmentDnsFromRegistry,
    writeEntry,
  } = await importDevelopmentRpx()
  const spawnCommand = await resolveRpxDaemonSpawnCommand()
  const spawnEnv: Record<string, string> = {}
  if (process.env.SUDO_PASSWORD)
    spawnEnv.SUDO_PASSWORD = process.env.SUDO_PASSWORD
  if (verbose)
    spawnEnv.RPX_VERBOSE = '1'
  // The daemon bootstrap runs from buddy/scripts where a bare `@stacksjs/rpx`
  // import fails the same way — hand it the resolved entry so it can start.
  const rpxEntry = resolveRpxEntryPath()
  if (rpxEntry)
    spawnEnv.RPX_MODULE = rpxEntry

  try {
    await startRpxDaemonIfNeeded({ spawnCommand, spawnEnv, verbose, stopRpx })
  }
  catch (error) {
    const { isDaemonRunning } = await importDevelopmentRpx()
    if (!(await isDaemonRunning()))
      throw error

    if (verbose) {
      const message = error instanceof Error ? error.message : String(error)
      console.log(`  ${dim('    ')}${dim(`rpx daemon spawn skipped (${message}); reusing existing daemon`)}`)
    }
  }

  const createdAt = new Date().toISOString()

  for (const proxy of proxies) {
    await writeEntry({
      id: proxy.id,
      from: proxy.from,
      to: proxy.to,
      cwd: process.cwd(),
      createdAt,
      pid: process.pid,
      pathRewrites: proxy.pathRewrites,
    }, undefined, verbose)
    if (!activeRpxRegistryIds.includes(proxy.id))
      activeRpxRegistryIds.push(proxy.id)
    if (verbose)
      console.log(`  ${dim('➜')}  ${dim('Proxy')}:       ${dim(`https://${proxy.to} → ${proxy.from}`)}`)
  }

  const registryDir = getRegistryDir()
  const entries = await readAll(registryDir, verbose).catch(() => [])
  await syncDevelopmentDnsFromRegistry(entries, { verbose, ownerPid: process.pid }).catch((err) => {
    if (verbose) {
      const message = err instanceof Error ? err.message : String(err)
      console.log(`  ${dim('    ')}${dim(`Dev DNS sync: ${message}`)}`)
    }
  })
}

function wantsInteractive(options: DevOptions) {
  return options.interactive
}
