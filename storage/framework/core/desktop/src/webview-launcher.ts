import type { BundledConfig } from '@stacksjs/config/sources'
import type { AgentBundleFiles, StacksAgentHandlerOptions } from './agent-launcher'
import type { BeforeDesktopInstall, BeforeDesktopUpdate, DesktopUpdater } from './update-install'
import type { SecondInstanceLaunch, WebviewAgent, WebviewAgentContext, WebviewHandler, WebviewViews, WebviewWebSocketHandler } from './webview-agent'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { newAgentToken } from './agent'
import { agentBundleSource, logToFileWhenDetached, stacksAgentHandler } from './agent-launcher'
import { createDesktopUpdater, updateRequestHandler } from './update-install'
import { applyWidenedPath, desktopAppPaths, INSTANCE_HEADER, INSTANCE_PATH, startWebviewAgent, validWebviewDatabaseFilename } from './webview-agent'

/**
 * The executable of a web view desktop app (`desktop.webview`), on macOS,
 * Windows and Linux. It takes the instance lock, starts the agent, and opens
 * a Craft web view window on it; when Craft exits, the app ends. A
 * second launch hands its arguments to the first and exits.
 *
 * `buddy dev:desktop` runs this from source in the project, with the views
 * rendered live by stx. `buddy build:desktop` compiles it, with the built
 * views and this manifest inside the executable.
 */

export interface WebviewAppManifest {
  appName: string
  appId: string
  version: string
  /**
   * The Craft web view binary: an absolute path (development), `beside` (next
   * to this executable as `craft-runtime`), or `embedded` (compiled into this
   * executable and unpacked to the data directory on first launch).
   */
  runtime: string
  window: {
    title: string
    width: number
    height: number
    darkMode?: boolean
    devtools?: boolean
    titlebarHidden?: boolean
    /** Persist window frame geometry across launches on supported platforms (e.g. macOS `--frame-autosave`). */
    frameAutosave?: string
    arguments?: string[]
  }
  port?: number
  startPath?: string
  publicPaths?: string[]
  urlSchemes?: string[]
  updates?: {
    feedUrl: string
    publicKeys: Record<string, string>
    channel?: string
    checkEveryHours?: number
  }
  /**
   * The optional Craft flags this app's runtime understands, found by the build
   * (`probeCraftFlags`). An older Craft given a flag it does not know opens the
   * wrong window, so only these are passed.
   */
  runtimeFlags?: string[]
  /** The commit the app was built from. */
  sourceRevision?: string
}

/** Craft flags the build detects before generating the launcher. */
export const OPTIONAL_CRAFT_FLAGS = ['--single-instance', '--deep-link', '--app-name', '--keep-running', '--quit-on-close', '--frame-autosave'] as const

export const WEBVIEW_RUNTIME_NAME = 'craft-runtime'
/** Passed to a relaunched app: wait for this process (the one being replaced) to end before taking the lock. */
export const WAIT_PID_FLAG = '--wait-pid='

/** What an app's agent module (`app/Desktop/Agent.ts`) may export as its default. */
export interface WebviewAgentModule<T = unknown> {
  /** Answers the window's requests; returning nothing lets the views answer. */
  fetch?: WebviewHandler
  /** Optional gate-protected loopback WebSocket handler for real-time streams to the desktop window. */
  websocket?: WebviewWebSocketHandler<T>
  /** Once, when the agent is serving and before the window opens. */
  start?: (context: WebviewAgentContext & { launch: SecondInstanceLaunch, updater?: DesktopUpdater }) => void | Promise<void>
  /** Another launch of the app: its arguments and, when a link started it, the URL. */
  secondInstance?: (launch: SecondInstanceLaunch) => void | Promise<void>
  /** When an update check finds a verified manifest: refuse it or require confirmation. */
  beforeUpdate?: BeforeDesktopUpdate
  /** Immediately before an app-managed install, for preparation such as a workspace backup. */
  beforeInstall?: BeforeDesktopInstall
  /** When the app is shutting down. */
  stop?: () => void | Promise<void>
}

/** A module's default export, as a `WebviewAgentModule`: a bare function is its `fetch`. */
export function agentModuleOf(loaded: unknown): WebviewAgentModule {
  const value = loaded && typeof loaded === 'object' && 'default' in loaded ? (loaded as { default: unknown }).default : loaded
  if (typeof value === 'function') return { fetch: value as WebviewHandler }

  return value && typeof value === 'object' ? value as WebviewAgentModule : {}
}

/** What the lock file holds: enough for a second launch to reach the first. */
export interface InstanceRecord {
  pid: number
  /** 0 until the agent is serving. */
  port: number
  secret: string
}

function readInstance(lockFile: string): InstanceRecord | null {
  try {
    const record = JSON.parse(readFileSync(lockFile, 'utf8')) as Partial<InstanceRecord>
    return Number.isInteger(record.pid) && typeof record.secret === 'string' ? { pid: record.pid!, port: Number(record.port) || 0, secret: record.secret } : null
  }
  catch {
    return null
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    // EPERM: alive, but someone else's process.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function writeInstance(lockFile: string, record: InstanceRecord): void {
  mkdirSync(dirname(lockFile), { recursive: true })
  // Written whole and renamed in, so a second launch never reads half a record. The secret is the owner's only.
  const temporary = `${lockFile}.${record.pid}`
  writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 })
  renameSync(temporary, lockFile)
}

/**
 * Atomically take the instance lock via `O_CREAT | O_EXCL` (`wx`), or learn
 * who holds it. Eliminates the check-then-rename TOCTOU race between two
 * simultaneous launches. Stale locks whose owner PID is dead are reclaimed.
 */
export function acquireWebviewInstance(lockFile: string, pid: number = process.pid): { acquired: true, record: InstanceRecord } | { acquired: false, holder: InstanceRecord } {
  mkdirSync(dirname(lockFile), { recursive: true })
  const record: InstanceRecord = { pid, port: 0, secret: newAgentToken() }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600)

      try {
        writeSync(fd, JSON.stringify(record))
      }
      finally {
        closeSync(fd)
      }

      return { acquired: true, record }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw error

      const holder = readInstance(lockFile)
      if (holder && holder.pid !== pid && isAlive(holder.pid))
        return { acquired: false, holder }
      // Dead or unreadable lock: remove and retry atomic creation
      rmSync(lockFile, { force: true })
    }
  }

  const holder = readInstance(lockFile)
  if (holder && holder.pid !== pid && isAlive(holder.pid))
    return { acquired: false, holder }

  writeInstance(lockFile, record)
  return { acquired: true, record }
}

/** Record the port once the agent is serving, so a second launch can reach it. */
export function publishInstancePort(lockFile: string, record: InstanceRecord, port: number): void {
  record.port = port
  writeInstance(lockFile, record)
}

export function releaseWebviewInstance(lockFile: string, pid: number = process.pid): void {
  if (readInstance(lockFile)?.pid === pid) rmSync(lockFile, { force: true })
}

/**
 * A launch's arguments, sorted: the link that started it (an argument in one
 * of the app's URL schemes), the process to wait for after a relaunch, and
 * the rest, which are the app's own.
 */
export function parseLaunchArguments(argv: readonly string[], urlSchemes: readonly string[] = []): { args: string[], url?: string, waitPid?: number } {
  const args: string[] = []
  let url: string | undefined
  let waitPid: number | undefined

  for (const arg of argv) {
    if (arg.startsWith(WAIT_PID_FLAG)) {
      const pid = Number(arg.slice(WAIT_PID_FLAG.length))
      if (Number.isInteger(pid) && pid > 0) waitPid = pid
      continue
    }
    // macOS passes a process serial number to an app opened from Finder.
    if (arg.startsWith('-psn_')) continue

    if (!url && urlSchemes.some(scheme => arg.toLowerCase().startsWith(`${scheme.toLowerCase()}:`))) {
      url = arg
      continue
    }

    args.push(arg)
  }

  return { args, ...(url ? { url } : {}), ...(waitPid ? { waitPid } : {}) }
}

/**
 * Hand a launch to the instance that holds the lock. The holder may still be
 * starting (its port is 0 until it serves), so the lock is re-read for a few
 * seconds. Resolves false when it could not be reached.
 */
export async function forwardToInstance(lockFile: string, launch: SecondInstanceLaunch, options: { fetcher?: typeof fetch, attempts?: number, delayMs?: number } = {}): Promise<boolean> {
  const fetcher = options.fetcher ?? fetch

  for (let attempt = 0; attempt < (options.attempts ?? 40); attempt++) {
    const holder = readInstance(lockFile)
    if (!holder || !isAlive(holder.pid)) return false

    if (holder.port) {
      try {
        const response = await fetcher(`http://127.0.0.1:${holder.port}${INSTANCE_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [INSTANCE_HEADER]: holder.secret },
          body: JSON.stringify(launch),
        })
        if (response.status === 204) return true
      }
      catch {}
    }

    await Bun.sleep(options.delayMs ?? 125)
  }

  return false
}

/**
 * Craft's command line for the app's window. `--single-instance` (where the
 * runtime has it) makes a second Craft with the same id forward to this one
 * and bring its window forward, which is how a second launch raises the app.
 */
export function craftWindowCommand(manifest: Pick<WebviewAppManifest, 'appName' | 'appId' | 'window' | 'runtimeFlags'>, runtime: string, url: string, launch: { args?: string[], url?: string } = {}): string[] {
  const { window } = manifest
  const has = (flag: string): boolean => manifest.runtimeFlags?.includes(flag) === true
  return [
    runtime,
    '--url',
    url,
    '--title',
    window.title,
    '--width',
    String(window.width),
    '--height',
    String(window.height),
    ...(has('--app-name') ? ['--app-name', manifest.appName] : []),
    ...(has('--single-instance')
      ? ['--single-instance', manifest.appId, ...(launch.args ?? []).flatMap(arg => ['--instance-arg', arg])]
      : []),
    ...(launch.url && has('--deep-link') ? ['--deep-link', launch.url] : []),
    ...(window.devtools ? [] : ['--no-devtools']),
    ...(window.darkMode === true ? ['--dark'] : window.darkMode === false ? ['--light'] : []),
    ...(window.titlebarHidden ? ['--titlebar-hidden'] : []),
    ...(window.frameAutosave && has('--frame-autosave') ? ['--frame-autosave', window.frameAutosave] : []),
    ...(window.arguments ?? []),
  ]
}

/**
 * Where the Craft binary is. An embedded one is unpacked to the data
 * directory, under its own digest, so an update that ships a new runtime
 * unpacks beside the old one and a tampered copy is replaced.
 */
export function resolveWebviewRuntime(manifest: Pick<WebviewAppManifest, 'runtime'>, options: { execPath?: string, embedded?: string, dataDir: string, platform?: string }): string {
  const platform = options.platform ?? process.platform
  const name = platform === 'win32' ? `${WEBVIEW_RUNTIME_NAME}.exe` : WEBVIEW_RUNTIME_NAME

  if (manifest.runtime === 'beside') {
    const baseExec = options.execPath ?? process.env.STACKS_DESKTOP_EXECUTABLE ?? process.execPath
    return join(dirname(baseExec), name)
  }

  if (manifest.runtime !== 'embedded') return manifest.runtime
  if (!options.embedded) throw new Error('This app was built with an embedded Craft runtime, but none was compiled in.')

  const bytes = readFileSync(options.embedded)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const target = join(options.dataDir, 'runtime', digest.slice(0, 16), name)
  const current = existsSync(target) ? createHash('sha256').update(readFileSync(target)).digest('hex') : ''

  if (current !== digest) {
    mkdirSync(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}`
    writeFileSync(temporary, bytes, { mode: 0o755 })
    renameSync(temporary, target)
  }

  if (platform !== 'win32') chmodSync(target, 0o755)
  return target
}

async function waitForExit(pid: number, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (isAlive(pid) && Date.now() < until) await Bun.sleep(100)
}

export interface SpawnedWindow {
  exited: Promise<number>
  kill: () => void
}

export interface RunWebviewAppOptions {
  manifest: WebviewAppManifest
  views: WebviewViews
  /** The app's agent module, loaded after the lock is held so a second launch never boots the app. */
  module?: () => Promise<unknown>
  /** Prepare app-owned workspace credentials or settings before native database and config initialization. */
  prepare?: WebviewAgentPreparation
  /** The Craft binary compiled into this executable (`runtime: 'embedded'`). */
  embeddedRuntime?: string
  /** This launch's arguments. Default: the process's, less the executable. */
  argv?: string[]
  paths?: ReturnType<typeof desktopAppPaths>
  /** Send console output to the log file when there is no terminal. Default `true`. */
  logWhenDetached?: boolean
  /** For tests: stand in for the Craft process. */
  spawn?: (command: string[], env: Record<string, string>) => SpawnedWindow
  /** For tests: the platform whose second-launch behavior to use. Default: this one. */
  platform?: string
  /** For tests: called with the agent once it serves. */
  onAgent?: (agent: WebviewAgent) => void
  /**
   * The app's own routes, the actions they name and its middleware, compiled
   * in by the build (`agent.appRoutes`). Served after the agent module's
   * `fetch`; a path no route matches goes on to the views
   * (stacksjs/stacks#3368).
   */
  app?: Pick<StacksAgentHandlerOptions, 'routes' | 'actions' | 'middleware' | 'middlewareAliases' | 'validators' | 'validatorAliases'>
  /**
   * The app's own SQLite database in its data directory, brought up
   * to date before the agent module loads (`agent.database`). `migrate` is
   * `migrateCompiledDatabase` from `@stacksjs/database/compiled-migrations`,
   * passed in by the generated entry so this launcher depends on no database
   * package. If it fails, the app does not start, and the reason is logged
   * (stacksjs/stacks#3368).
   */
  database?: WebviewDatabase
  /**
   * The project's `config/*.ts`, compiled in by the build (`agent.config`),
   * each as a static `import()`. They are registered with `@stacksjs/config`
   * and loaded before the agent module, so the app runs on its own config
   * rather than the framework defaults. A file that throws stops the start,
   * with the reason in the log (stacksjs/stacks#3368).
   */
  config?: BundledConfig
}

/** What `runWebviewApp` needs to bring the app's database up to date. */
export interface WebviewDatabase {
  /** A filename within the app's data directory. Default `database.sqlite`. */
  filename?: string
  /** Every migration the build applied, by file name, as SQL. */
  migrations: Record<string, string>
  /** The app's schema dump, as SQL, which a database with no migrations recorded loads first. */
  schema?: string
  migrate: (options: { databasePath: string, migrations: Record<string, string>, schema?: string }) => { applied: string[] }
  /** Apply the optional framework-managed auth schema to the same database. */
  migrateAuth?: (databasePath: string) => Promise<{ success: boolean, error?: string }>
}

export type WebviewAgentPreparation = (context: WebviewAgentContext & { databasePath?: string }) => void | Promise<void>

function defaultArgv(): string[] {
  // A compiled executable's argv is [exe, virtual entry, ...]; from source it is [bun, script, ...].
  return process.argv.slice(2)
}

function spawnCraft(command: string[], env: Record<string, string>): SpawnedWindow {
  const child = Bun.spawn(command, { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'pipe'] })
  void new Response(child.stderr).text().then((stderr) => {
    const lines = stderr.split('\n').filter(line => line.trim())
    if (lines.length) console.error(`[craft] ${lines.join('\n')}`)
  })
  return { exited: child.exited, kill: () => child.kill() }
}

/**
 * Lock, agent, window; resolves with the exit code once the window closes. A
 * second launch forwards its arguments to the first, raises its window, and
 * resolves 0 without booting anything.
 */
export async function runWebviewApp(options: RunWebviewAppOptions): Promise<number> {
  const { manifest } = options
  const paths = options.paths ?? desktopAppPaths(manifest.appName)
  const tag = `[${manifest.appName}]`
  const loggingToFile = options.logWhenDetached !== false && logToFileWhenDetached(paths.logFile)
  // A packaged app has no project folder for the logger's own file: it tried
  // `/storage/logs` on every line. Its output goes to `paths.logFile` already.
  if (manifest.runtime === 'beside' || manifest.runtime === 'embedded') process.env.LOG_TO_FILE ??= 'false'
  const launch = parseLaunchArguments(options.argv ?? defaultArgv(), manifest.urlSchemes)
  const incoming: SecondInstanceLaunch = { args: launch.args, cwd: process.cwd(), ...(launch.url ? { url: launch.url } : {}) }
  const spawn = options.spawn ?? spawnCraft

  // Relaunched after an update or `craft.app.relaunch()`: the process being replaced still holds the lock.
  if (launch.waitPid) await waitForExit(launch.waitPid)

  let runtime: string

  try {
    runtime = resolveWebviewRuntime(manifest, { embedded: options.embeddedRuntime, dataDir: paths.dataDir })
    if (!existsSync(runtime)) throw new Error(`the Craft runtime is missing: ${runtime}`)
  }
  catch (error) {
    console.error(`${tag} could not start: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }

  const lock = acquireWebviewInstance(paths.lockFile)

  if (!lock.acquired) {
    const reached = await forwardToInstance(paths.lockFile, incoming)
    // On Windows and Linux a second Craft with the same id forwards to the running window, brings it
    // forward, and exits. Craft on macOS has no such hand-over (LaunchServices already keeps an app
    // opened from Finder or the Dock to one instance) and an older runtime does not know the flag:
    // either would open a second window, so Craft is not started there.
    if ((options.platform ?? process.platform) !== 'darwin' && manifest.runtimeFlags?.includes('--single-instance'))
      await spawn(craftWindowCommand(manifest, runtime, 'about:blank', incoming), {}).exited.catch(() => 0)
    console.log(reached ? `${tag} already running; handed over` : `${tag} already running`)
    return 0
  }

  // Tools the app spawns are found the way a terminal finds them.
  applyWidenedPath()

  let module: WebviewAgentModule = {}
  let agent: WebviewAgent
  // Set once the agent serves, for the failure path to stop it.
  let serving: WebviewAgent | undefined
  let updater: DesktopUpdater | undefined
  let answerUpdate: ReturnType<typeof updateRequestHandler> | undefined
  let answerApp: ReturnType<typeof appRouteHandler> | undefined

  try {
    const filename = options.database?.filename ?? 'database.sqlite'
    if (!validWebviewDatabaseFilename(filename))
      throw new Error('The desktop database must use a filename within the app data directory.')

    const databasePath = options.database ? join(paths.dataDir, filename) : undefined

    const initialize = async (context?: WebviewAgentContext): Promise<void> => {
      if (context) await options.prepare?.({ ...context, databasePath })
      // Before the module loads: config reads DB_DATABASE_PATH when it is first
      // evaluated, and the module's code may open the database at once.
      if (options.database && databasePath) {
        const { applied } = options.database.migrate({ databasePath, migrations: options.database.migrations, schema: options.database.schema })
        if (applied.length) console.log(`${tag} applied ${applied.length} migration(s) to ${databasePath}`)
        process.env.DB_CONNECTION = 'sqlite'
        process.env.DB_DATABASE_PATH = databasePath
      }
      // After the database: config reads DB_DATABASE_PATH as it loads.
      if (options.config) await loadBundledConfig(options.config)

      if (databasePath && options.database?.migrateAuth) {
        const result = await options.database.migrateAuth(databasePath)
        if (!result.success)
          throw new Error(result.error ?? 'Failed to initialize the managed auth schema.')
      }

      module = options.module ? agentModuleOf(await options.module()) : {}

      if (manifest.updates) {
        updater = createDesktopUpdater({
          appName: manifest.appName,
          currentVersion: manifest.version,
          feedUrl: manifest.updates.feedUrl,
          trustedKeys: manifest.updates.publicKeys,
          channel: manifest.updates.channel,
          updatesDir: paths.updatesDir,
          beforeUpdate: module.beforeUpdate,
          beforeInstall: module.beforeInstall,
        })
      }

      answerUpdate = updater ? updateRequestHandler(updater) : undefined
      answerApp = options.app
        ? appRouteHandler(await stacksAgentHandler({ appRoutes: false, ...options.app }), (await import('@stacksjs/router')).isUnmatchedRouteResponse)
        : undefined
      // Whatever config the app ended up loading, say which: a compiled app
      // without its config used to run on the framework defaults in silence.
      const { describeConfigSource, settledConfigSource } = await import('@stacksjs/config/sources')

      if (typeof settledConfigSource === 'function' && typeof describeConfigSource === 'function') {
        const source = await settledConfigSource()
        const desc = source ? describeConfigSource(source) : undefined
        if (typeof desc === 'string' && desc) console.log(`${tag} ${desc}`)
      }
    }
    if (!options.prepare) await initialize()
    const delegatingWebsocket: WebviewWebSocketHandler<unknown> | undefined = options.prepare
      ? {
          upgrade: (request, context) => module.websocket ? (module.websocket.upgrade ? module.websocket.upgrade(request, context) : true) : false,
          open: (ws, context) => module.websocket?.open?.(ws, context),
          message: (ws, message, context) => module.websocket?.message?.(ws, message, context),
          close: (ws, code, reason, context) => module.websocket?.close?.(ws, code, reason, context),
          drain: (ws, context) => module.websocket?.drain?.(ws, context),
        }
      : module.websocket
    agent = await startWebviewAgent({
      appName: manifest.appName,
      version: manifest.version,
      views: options.views,
      port: manifest.port,
      portFile: paths.portFile,
      dataDir: paths.dataDir,
      publicPaths: manifest.publicPaths,
      instanceSecret: lock.record.secret,
      initialize: options.prepare ? initialize : undefined,
      handler: async (request, context) => (await answerUpdate?.(request)) ?? (await module.fetch?.(request, context)) ?? answerApp?.(request),
      ...(delegatingWebsocket ? { websocket: delegatingWebsocket } : {}),
      onSecondInstance: next => module.secondInstance?.(next),
    })
    serving = agent
    publishInstancePort(paths.lockFile, lock.record, agent.port)
    await module.start?.({ appName: manifest.appName, version: manifest.version, origin: agent.origin, port: agent.port, dataDir: paths.dataDir, launch: incoming, ...(updater ? { updater } : {}) })
  }
  catch (error) {
    console.error(`${tag} could not start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    // A start can fail after the agent is serving (in the module's `start`):
    // nothing should answer for an app that is not running.
    serving?.stop()
    // Launched from Finder or a desktop entry, nobody reads the log: say why
    // in a window, the one thing a person who opened the app is looking at.
    await showFailureWindow({
      manifest,
      runtime,
      reason: error instanceof Error ? error.message : String(error),
      ...(loggingToFile ? { logFile: paths.logFile } : {}),
      spawn,
      launch: incoming,
    }).catch((shown: unknown) => console.error(`${tag} could not show why: ${shown instanceof Error ? shown.message : String(shown)}`))
    releaseWebviewInstance(paths.lockFile)
    return 1
  }

  options.onAgent?.(agent)
  console.log(`${tag} ${manifest.version} serving on ${agent.origin}`)

  const window = spawn(craftWindowCommand(manifest, runtime, agent.launchUrl(manifest.startPath), incoming), {
    // `craft.app.relaunch()` starts this executable again, not a bare window with a dead token.
    CRAFT_RELAUNCH_EXECUTABLE: process.execPath,
    CRAFT_RELAUNCH_ARGS: JSON.stringify([...(process.execPath.endsWith('bun') || process.execPath.endsWith('bun.exe') ? [process.argv[1] ?? ''] : []), `${WAIT_PID_FLAG}${process.pid}`]),
  })

  const hours = manifest.updates?.checkEveryHours ?? 24
  let timer: ReturnType<typeof setInterval> | undefined

  if (updater && hours > 0) {
    const check = (): void => { void updater!.check().catch(() => {}) }
    void agent.windowReady.then(check)
    timer = setInterval(check, hours * 3_600_000)
    timer.unref?.()
  }

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return

    stopped = true
    if (timer) clearInterval(timer)
    window.kill()
    try { await module.stop?.() }
    catch (error) { console.error(`${tag} stop: ${error instanceof Error ? error.message : String(error)}`) }
    agent.stop()
    releaseWebviewInstance(paths.lockFile)
  }
  const signals = (process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGTERM', 'SIGINT', 'SIGHUP']) as NodeJS.Signals[]
  const onSignal = (): void => { void stop().then(() => process.exit(0)) }
  for (const signal of signals) process.on(signal, onSignal)

  const code = await window.exited
  console.log(`${tag} window closed (${code})`)
  for (const signal of signals) process.off(signal, onSignal)
  await stop()
  // An installed update asked for the new version to start once this one is gone.
  await updater?.relaunchIfInstalled()
  return 0
}

/**
 * The page a failed start shows: the app's name, the reason, and where the
 * log is. Static, with no script, and every value escaped.
 */
export function renderFailurePage(options: { appName: string, reason: string, logFile?: string }): string {
  const escape = (text: string): string => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
  const name = escape(options.appName)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${name} could not start</title>
<style>
  :root { color-scheme: light dark; --fg: #1d1d1f; --muted: #6e6e73; --bg: #ffffff; --panel: #f5f5f7; }
  @media (prefers-color-scheme: dark) { :root { --fg: #f5f5f7; --muted: #a1a1a6; --bg: #1d1d1f; --panel: #2c2c2e; } }
  body { margin: 0; padding: 28px 32px; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; color: var(--fg); background: var(--bg); }
  h1 { margin: 0 0 12px; font-size: 18px; font-weight: 600; }
  pre { margin: 0 0 16px; padding: 12px 14px; border-radius: 8px; background: var(--panel); white-space: pre-wrap; word-break: break-word; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  p { margin: 0; color: var(--muted); }
  code { font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }
</style>
</head>
<body>
<h1>${name} could not start</h1>
<pre>${escape(options.reason)}</pre>
<p>${options.logFile ? `Closing this window quits the app. The details are also in <code>${escape(options.logFile)}</code>.` : 'Closing this window quits the app.'}</p>
</body>
</html>
`
}

/**
 * Show why the app could not start, in a small window of its own, and resolve
 * once it is closed. The page is served from loopback for as long as the
 * window is open. The window keeps its titlebar whatever the app's own
 * window does, so it can always be moved and closed.
 */
export async function showFailureWindow(options: {
  manifest: Pick<WebviewAppManifest, 'appName' | 'appId' | 'window' | 'runtimeFlags'>
  runtime: string
  reason: string
  logFile?: string
  spawn: (command: string[], env: Record<string, string>) => SpawnedWindow
  launch?: { args?: string[], url?: string }
}): Promise<void> {

  const page = renderFailurePage({ appName: options.manifest.appName, reason: options.reason, ...(options.logFile ? { logFile: options.logFile } : {}) })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(page, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
        'cache-control': 'no-store',
      },
    }),
  })

  try {
    const { window } = options.manifest
    const manifest = {
      ...options.manifest,
      window: {
        title: `${options.manifest.appName} could not start`,
        width: 560,
        height: 340,
        ...(window.darkMode !== undefined ? { darkMode: window.darkMode } : {}),
      },
    }
    // The launch's link is not passed on: there is no app to open it.
    await options.spawn(craftWindowCommand(manifest, options.runtime, `http://127.0.0.1:${server.port}/`, { args: options.launch?.args ?? [] }), {}).exited
  }
  finally {
    server.stop(true)
  }
}

/**
 * Register the compiled-in config and load it. Throws when a file threw, so
 * the app does not start on the framework defaults for that section.
 */
export async function loadBundledConfig(config: BundledConfig): Promise<void> {
  const { configSource, registerBundledConfig } = await import('@stacksjs/config/sources')
  registerBundledConfig(config)
  await (await import('@stacksjs/config')).overridesReady
  const failed = configSource()?.failed ?? []
  if (failed.length) throw new Error(`config failed to load: ${failed.map(file => `config/${file.name}.ts: ${file.error}`).join('; ')}`)
}

/**
 * The app's routes as a webview handler: their answer, or nothing when no
 * route matches, so the views answer the window's pages. A route's own 404
 * (a record that is not there) is still the app's answer.
 */
export function appRouteHandler(
  handler: (request: Request) => Response | undefined | Promise<Response | undefined>,
  unmatched: (response: Response, request: Request) => boolean | Promise<boolean>,
): (request: Request) => Promise<Response | undefined> {
  return async (request) => {
    const response = await handler(request)
    if (!response) return undefined

    return await unmatched(response, request) ? undefined : response
  }
}

/**
 * The executable's entrypoint, written by the build and compiled (or, in
 * development, run) from there. The agent module, the manifest and every
 * built view are named statically, so the compiled executable carries them:
 * nothing is read from beside it but the Craft runtime.
 */
export function renderWebviewEntry(options: {
  manifest: WebviewAppManifest
  agentEntry?: string
  prepareEntry?: string
  /** Built views: request path (`/index.html`) to file on the build machine. */
  viewFiles?: Record<string, string>
  /** Relative path from the executable directory to static built views (used by Home builds). */
  staticViewsDirRelative?: string
  /** Serve the project's stx views live instead (development). */
  stxViews?: { dir: string, components?: string[], root: string }
  embeddedRuntime?: string
  launcherModule?: string
  /** Migrations to apply at launch: file name to its file on the build machine (`agent.database`). */
  migrations?: Record<string, string>
  /** The schema dump a new database loads before them: its file on the build machine. */
  schemaDump?: string
  databaseFilename?: string
  /** Initialize managed auth tables as part of startup (`agent.database.auth`). */
  databaseAuth?: boolean
  /** Where `migrateCompiledDatabase` comes from. Default `@stacksjs/database/compiled-migrations`. */
  migrationRunner?: string
  /** The project's config files to compile in: name (`app`) to its file on the build machine (`agent.config`). */
  configFiles?: Record<string, string>
  /** Modules the app can run in a process of their own: name to file on the build machine (`agent.processes`). */
  processes?: Record<string, string>
} & AgentBundleFiles): string {
  const launcher = options.launcherModule ?? fileURLToPath(import.meta.url)
  const processes = Object.entries(options.processes ?? {})
  const hasBundle = Boolean(
    options.routes?.length
    || (options.middleware && Object.keys(options.middleware).length)
    || options.middlewareAliases?.length
    || (options.validators && Object.keys(options.validators).length)
    || options.validatorAliases?.length,
  )
  const bundled = hasBundle ? agentBundleSource(options) : undefined
  const files = options.staticViewsDirRelative ? [] : Object.entries(options.viewFiles ?? {})
  const imports = files.map(([, file], index) => `import view${index} from ${JSON.stringify(file)} with { type: 'file' }`)
  if (options.staticViewsDirRelative) {
    imports.push(`import { dirname as _viewsDirname, join as _viewsJoin } from 'node:path'`)
  }
  const migrations = options.migrations ? Object.entries(options.migrations) : undefined
  const loads = [`{ runWebviewApp } = await import(${JSON.stringify(launcher)})`]
  if (migrations) {
    const runner = JSON.stringify(options.migrationRunner ?? '@stacksjs/database/compiled-migrations')
    if (processes.length) loads.push(`{ migrateCompiledDatabase } = await import(${runner})`)
    else imports.push(`import { migrateCompiledDatabase } from ${runner}`)
    migrations.forEach(([, file], index) => imports.push(`import migration${index} from ${JSON.stringify(file)} with { type: 'text' }`))
    if (options.schemaDump) imports.push(`import schemaDump from ${JSON.stringify(options.schemaDump)} with { type: 'text' }`)
  }
  const migrateAuth = options.databaseAuth === true
    ? `
    migrateAuth: async (databasePath) => {
      const { ensureDatabaseConfigLoaded, migrateAuthTables, resolvedDatabaseConfig } = await import('@stacksjs/database')
      await ensureDatabaseConfigLoaded()
      const { driver, connections } = resolvedDatabaseConfig()
      if (driver !== 'sqlite' || connections.sqlite.database !== databasePath)
        throw new Error('The managed auth schema requires the webview SQLite database.')
      return migrateAuthTables()
    },`
    : ''
  const database = migrations
    ? `\n  database: {${options.databaseFilename ? `\n    filename: ${JSON.stringify(options.databaseFilename)},` : ''}\n    migrations: {\n${migrations.map(([name], index) => `      ${JSON.stringify(name)}: migration${index},`).join('\n')}\n    },${options.schemaDump ? '\n    schema: schemaDump,' : ''}\n    migrate: migrateCompiledDatabase,${migrateAuth}\n  },`
    : ''
  const prepare = options.prepareEntry
    ? `\n  prepare: async context => (await import(${JSON.stringify(options.prepareEntry)})).default(context),`
    : ''
  const configFiles = Object.entries(options.configFiles ?? {})
  const config = configFiles.length
    ? `\n  config: {\n${configFiles.map(([name, file]) => `    ${JSON.stringify(name)}: () => import(${JSON.stringify(file)}),`).join('\n')}\n  },`
    : ''
  if (options.embeddedRuntime) imports.push(`import embeddedRuntime from ${JSON.stringify(options.embeddedRuntime)} with { type: 'file' }`)
  const views = options.stxViews
    ? `{ kind: 'stx', ...${JSON.stringify(options.stxViews)} }`
    : options.staticViewsDirRelative
      ? `{ kind: 'static', dir: _viewsJoin(_viewsDirname(process.execPath), ${JSON.stringify(options.staticViewsDirRelative)}) }`
      : files.length
        ? `{ kind: 'embedded', files: {\n${files.map(([path], index) => `    ${JSON.stringify(path)}: view${index},`).join('\n')}\n  } }`
        : `{ kind: 'none' }`
  const run = `process.exit(await runWebviewApp({
  manifest: ${JSON.stringify(options.manifest, null, 2).replace(/\n/g, '\n  ')},
  views: ${views},
  module: ${options.agentEntry ? `() => import(${JSON.stringify(options.agentEntry)})` : 'undefined'},${options.embeddedRuntime ? '\n  embeddedRuntime,' : ''}${bundled ? `\n  app: {\n    routes: ${bundled.routes.replace(/\n/g, '\n  ')},\n    actions: ${bundled.actions.replace(/\n/g, '\n  ')},\n    middleware: ${bundled.middleware.replace(/\n/g, '\n  ')},\n    middlewareAliases: ${bundled.middlewareAliases.replace(/\n/g, '\n  ')},\n    validators: ${bundled.validators.replace(/\n/g, '\n  ')},\n    validatorAliases: ${bundled.validatorAliases.replace(/\n/g, '\n  ')},\n  },` : ''}${prepare}${database}${config}
}))`
  const header = `// Written by buddy build:desktop and buddy dev:desktop (desktop.webview). Do not edit.
import process from 'node:process'`
  if (!processes.length) {
    return `${header}
import { runWebviewApp } from ${JSON.stringify(launcher)}
${imports.join('\n')}

${run}
`
  }

  // A helper loads its own module and nothing of the app: no window, no lock, no config, no database.
  return `${header}
import { enterAgentProcess } from ${JSON.stringify(options.launcherModule ?? join(dirname(launcher), `agent-process${extname(launcher)}`))}
${imports.join('\n')}

const helper = await enterAgentProcess({
${processes.map(([name, file]) => `  ${JSON.stringify(name)}: () => import(${JSON.stringify(file)}),`).join('\n')}
})
if (!helper) {
${loads.map(load => `  const ${load}`).join('\n')}
  ${run.replace(/\n/g, '\n  ')}
}
`
}

/** The agent module a project uses: `agent.entry`, else `app/Desktop/Agent.ts` when it exists. */
export function webviewAgentEntry(root: string, entry?: string): string | undefined {
  if (entry) {
    const file = isAbsolute(entry) ? entry : resolve(root, entry)
    if (!existsSync(file)) throw new Error(`desktop.webview.agent.entry does not exist: ${file}`)

    return file
  }

  const conventional = join(root, 'app/Desktop/Agent.ts')
  return existsSync(conventional) ? conventional : undefined
}

/** The modules of `agent.processes`, as absolute files. A missing one stops the build. */
export function webviewAgentProcesses(root: string, processes: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(processes).map(([name, entry]) => {
    const file = resolve(root, entry)
    if (!existsSync(file)) throw new Error(`desktop.webview.agent.processes.${name} does not exist: ${file}`)

    return [name, file]
  }))
}

/** Copy a file and keep it executable. */
export function copyExecutable(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true })
  copyFileSync(from, to)
  if (process.platform !== 'win32') chmodSync(to, 0o755)
}
