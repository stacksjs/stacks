import type { AgentBundleFiles, DesktopAgentManifest, MacosAgentBundle, MacosDistribution, ResolvedMacosDesktop } from '@stacksjs/desktop-build'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { log } from '@stacksjs/cli'
import { appConfigFileNames, userConfigFileNames } from '@stacksjs/config/sources'
import { schemaDumpMigrations } from '@stacksjs/database/compiled-migrations'
import { AGENT_MANIFEST, agentHostArguments, bundleForHomeApp, compareVersions, compressHomeAppBundleZstd, desktopLauncherCompileArgs, HOME_APP_VERSION, macosOutputDirectory, macosScreens, macosSelfUpdates, renderAgentEntry, resolveHomeAppRuntime, resolveSlimZigJs, validateMacosDesktop } from '@stacksjs/desktop-build'
import { activeEnvName, environmentFiles, loadEnv } from '@stacksjs/env'
import { projectPath, storagePath } from '@stacksjs/path'
import { craftBuilderVersion } from './craft-entry'

/**
 * What a native macOS app needs before it can be a bundle: its stx screens
 * compiled to the script Craft's AppKit host runs, and the host itself. Shared
 * by `buddy build:desktop` (a development app), `buddy release:desktop` (the
 * Developer ID app people download) and `buddy desktop:apple:package` (the
 * sandboxed Mac App Store app), so the three cannot drift.
 *
 * Nothing here is project-specific. The Zig compiler and the zig-js engine the
 * host is built with come from Craft's `resolveMacOSToolchain` (Pantry installs
 * the pinned compiler), so an app carries no toolchain lock file of its own.
 */

interface CraftMacosBuilder {
  buildMacOSNative: (options: {
    outdir: string
    nativeBundle: string
    minimumSystemVersion: string
    webkit?: boolean
    updater?: boolean
    maps?: boolean
    audio?: boolean
    media?: boolean
    notifications?: boolean
    testDriver?: boolean
    zigJS?: { source: string, library: string }
    zig?: string
  }) => Promise<{ executable: string, bundle: string }>
  resolveZig?: () => Promise<string>
}

/** Environment variable naming a standalone desktop config directory (e.g. a sample inside a project repo). */
export const DESKTOP_ROOT_ENV = 'STACKS_DESKTOP_ROOT'

/**
 * The desktop app root to build from: `STACKS_DESKTOP_ROOT` when a command
 * targeted a standalone `config/desktop.ts` directory (via `--project`,
 * `--config`, or `--root`), otherwise the enclosing Stacks project root.
 */
export function resolveDesktopBuildRoot(
  fallbackRoot: string = projectPath(),
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env[DESKTOP_ROOT_ENV]?.trim()
  return configured ? resolve(fallbackRoot, configured) : fallbackRoot
}

/**
 * Load a standalone desktop directory's own env files, so a sample run with
 * `--root` is configured by the `.env` beside it: its `config/desktop.ts` reads
 * them, and its screens read `import.meta.env.STX_PUBLIC_*`. They come after
 * the enclosing project's, which this process already holds, so the directory's
 * value wins over the project's and a shell export wins over both.
 */
export function loadDesktopEnv(root: string, fallbackRoot: string = projectPath()): void {
  if (resolve(root) === resolve(fallbackRoot)) return
  const name = activeEnvName()
  const files = (dir: string): string[] => environmentFiles(name, dir).map(file => join(dir, file))
  const own = files(root)
  if (own.length) loadEnv({ path: [...files(fallbackRoot), ...own], env: name, cwd: fallbackRoot, quiet: true })
}

/**
 * Read the fallback package version for a desktop app: the app directory's own
 * `package.json` first, then the enclosing project's when the app directory
 * holds only `config/desktop.ts` and its screens.
 */
export function readDesktopPackageVersion(root: string, fallbackRoot: string = projectPath()): string | undefined {
  for (const dir of root === fallbackRoot ? [root] : [root, fallbackRoot]) {
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    try {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.trim())
        return parsed.version.trim()
    }
    catch {}
  }
  return undefined
}

/** The file an entry URL names: the Craft source in a checkout, or the published `dist` module. */
function entryFile(entry: string, root: string, fallbackRoot?: string): string | null {
  if (entry.startsWith('file:')) {
    try {
      return new URL(entry).pathname
    }
    catch {
      return null
    }
  }
  const roots = fallbackRoot && fallbackRoot !== root ? [root, fallbackRoot] : [root]
  for (const candidate of roots) {
    try {
      return Bun.resolveSync(entry, candidate)
    }
    catch {}
  }
  return null
}

/**
 * Whether this Craft's `buildMacOSNative` takes `webkit`. Read from its source
 * rather than assumed from a version: the option lands in a checkout before it
 * lands in a release, and a Craft that does not know it would build a host
 * without WebKit and say nothing, leaving every `<WebView>` blank.
 */
export function craftSupportsWebkit(source: string): boolean {
  // `options.webkit` (or `e.webkit` once minified), or `{ webkit }` destructured.
  return /\.webkit\b|[{,]\s*webkit\s*[,}=]/.test(source)
}

/**
 * Whether this Craft's `buildMacOSNative` takes `updater`, which compiles the
 * in-app updater into the host (Craft's `CRAFT_UPDATER` compile flag, as
 * `webkit` is its `CRAFT_WEBKIT`). Read from its source for the same reason:
 * a Craft that does not know the option would build a host that never
 * updates, and a release would ship it without a word.
 */
export function craftSupportsUpdater(source: string): boolean {
  return /\.updater\b|[{,]\s*updater\s*[,}=]/.test(source)
}

/**
 * Whether this Craft's `buildMacOSNative` takes `maps`, which links MapKit so
 * screens can draw `<Map>` (Craft's `CRAFT_MAPS` compile flag). Read from its
 * source for the same reason as `webkit`: a Craft that does not know it would
 * build a host whose every map says it is unsupported.
 */
export function craftSupportsMaps(source: string): boolean {
  return /\.maps\b|[{,]\s*maps\s*[,}=]/.test(source)
}

/** Whether this Craft's `buildMacOSNative` takes `audio` (AVFoundation for `craft.audio`). */
export function craftSupportsAudio(source: string): boolean {
  return /\.audio\b|[{,]\s*audio\s*[,}=]/.test(source)
}

/** Whether this Craft's `buildMacOSNative` takes `media` (AVKit for `<Video>`). */
export function craftSupportsMedia(source: string): boolean {
  return /\.media\b|[{,]\s*media\s*[,}=]/.test(source)
}

/** Whether this Craft's `buildMacOSNative` takes `notifications` (UserNotifications). */
export function craftSupportsNotifications(source: string): boolean {
  return /\.notifications\b|[{,]\s*notifications\s*[,}=]/.test(source)
}

/** Whether this Craft's `buildMacOSNative` takes `testDriver` (its `--test-dir` control automation). */
export function craftSupportsTestDriver(source: string): boolean {
  return /\.testDriver\b|[{,]\s*testDriver\s*[,}=]/.test(source)
}

/** Whether this Craft macOS host supports per-route `native-screens/` directories (`__runtime.js` + `<Route>.js`). */
export function craftSupportsRouteBundles(source: string): boolean {
  return /\bnativeRouteBundles\b/.test(source)
}

/**
 * Whether `DESKTOP_TEST_DRIVER=1` asks for a host that tests can drive: started
 * with `--test-dir <folder>`, the app presses, types and reports its screens as
 * the files there say. Only a development app may have it, never one people get.
 */
export function macosTestDriver(distribution: MacosDistribution | undefined, env: Record<string, string | undefined> = process.env): boolean {
  if (env.DESKTOP_TEST_DRIVER !== '1') return false
  if (distribution !== 'development')
    throw new Error(`DESKTOP_TEST_DRIVER lets a test control the app, so it is for development builds only, not ${distribution ?? 'app-store'}. Unset it.`)
  return true
}

type CompileNativeBundle = (options: {
  screens: Record<string, string>
  initialScreen?: string
  minify?: boolean
  outFile?: string
  routesDir?: string
  sharedRuntime?: boolean
  root?: string
  app?: string
  shareStorage?: Record<string, string>
}) => Promise<{ outFile?: string, routes?: Record<string, string>, diagnostics?: Array<{ level?: string, message: string, file?: string }> }>

/** `CRAFT_MACOS_SRC` (a Craft checkout's packages/macos/src/index.ts) or the copy of craft-native the desktop package resolves. */
export function craftMacosEntry(root: string, fallbackRoot?: string): string {
  if (process.env.CRAFT_MACOS_SRC) return pathToFileURL(process.env.CRAFT_MACOS_SRC).href
  const roots = fallbackRoot && fallbackRoot !== root ? [root, fallbackRoot] : [root]
  for (const candidate of roots) {
    try {
      const desktop = Bun.resolveSync('@stacksjs/desktop-build/package.json', candidate)
      return pathToFileURL(Bun.resolveSync('craft-native/macos', dirname(desktop))).href
    }
    catch {}
  }
  return 'craft-native/macos'
}

/** What the host binary depends on, so a rebuilt screen reuses it and a new Craft does not. */
function hostKey(entry: string, root: string, minimumSystemVersion: string, webkit = false, updater = false, maps = false, audio = false, media = false, notifications = false, testDriver = false, fallbackRoot?: string, slimZigJsLib?: string): string {
  const hash = createHash('sha256')
  hash.update(`minimumSystemVersion:${minimumSystemVersion}`)
  // A host with WebKit linked is a different binary from one without, and so are updater, MapKit, AVFoundation, AVKit, and UserNotifications.
  if (webkit) hash.update('webkit')
  if (updater) hash.update('updater')
  if (maps) hash.update('maps')
  if (audio) hash.update('audio')
  if (media) hash.update('media')
  if (notifications) hash.update('notifications')
  if (testDriver) hash.update('test-driver')
  if (slimZigJsLib && existsSync(slimZigJsLib)) {
    hash.update('zig-js-slim')
    const stat = statSync(slimZigJsLib)
    hash.update(String(stat.size))
    hash.update(String(Math.floor(stat.mtimeMs)))
  }
  const path = entry.startsWith('file:') ? new URL(entry).pathname : entry
  const version = craftBuilderVersion(entry, root)?.version
    ?? (fallbackRoot && fallbackRoot !== root ? craftBuilderVersion(entry, fallbackRoot)?.version : undefined)
  hash.update(version ?? 'unversioned')
  if (process.env.CRAFT_MACOS_SRC || !version) {
    const templates = join(dirname(path), '../templates')
    if (existsSync(templates)) for (const file of readdirSync(templates).sort()) hash.update(readFileSync(join(templates, file)))
  }
  return hash.digest('hex').slice(0, 16)
}

export function macosHostMinimumVersionProblem(output: string, declared: string): string | undefined {
  const targets = Array.from(output.matchAll(/^[ \t]*minos[ \t]+(\d+(?:\.\d+){0,2})[ \t]*$/gm), match => match[1]!)
  if (targets.length === 0) return 'The deployment target of the Craft AppKit executable could not be verified.'
  const semver = (version: string) => `${version}.0.0`.split('.').slice(0, 3).join('.')
  const requested = semver(declared)
  const unsupported = targets.find(target => compareVersions(semver(target), requested) > 0)
  if (unsupported)
    return `The Craft AppKit executable requires macOS ${unsupported}, but macos.minimumSystemVersion is ${declared}. Use a Craft builder that compiles for the declared version.`
}

export interface PreparedMacosNative {
  root: string
  /** Where the app goes. */
  output: string
  /** The compiled screens. */
  nativeBundle: string
  /** Craft's AppKit host executable. */
  host: string
  /** What the host was built from, for provenance. */
  hostKey: string
  /** Whether the host was compiled with Craft's updater. Never for the Mac App Store. */
  updater: boolean
}

export interface PrepareMacosNativeOptions {
  root?: string
  /**
   * Who the build is for. It decides whether the host carries the updater:
   * only a development or Developer ID build of an app with `macos.updates`
   * does. Unset, the host has none, which is what a Store build needs.
   */
  distribution?: MacosDistribution
  /** AbortSignal to cancel compilation or host construction cleanly. */
  signal?: AbortSignal
}

export async function prepareMacosNative(config: ResolvedMacosDesktop, options: PrepareMacosNativeOptions = {}): Promise<PreparedMacosNative> {
  if (options.signal?.aborted)
    throw new Error('Native macOS build cancelled before start')
  const hostRoot = projectPath()
  const root = options.root ?? resolveDesktopBuildRoot(hostRoot)
  const errors = validateMacosDesktop(config)
  if (errors.length) throw new Error(`config/desktop.ts macos is not buildable:\n${errors.map(error => `  - ${error}`).join('\n')}`)
  if (process.platform !== 'darwin') throw new Error('The native macOS app builds on macOS')

  const output = macosOutputDirectory(root, config)
  const work = join(output, '.build')
  mkdirSync(work, { recursive: true })

  // 1. The screens: stx compiled to the script (or per-route directory) Craft's AppKit host runs.
  const entry = craftMacosEntry(root, hostRoot)
  const entryPath = entryFile(entry, root, hostRoot)
  const entrySource = entryPath && existsSync(entryPath) ? readFileSync(entryPath, 'utf8') : ''
  const screens = Object.fromEntries(Object.entries(macosScreens(config)).map(([name, file]) => [name, join(root, file)]))
  for (const [name, file] of Object.entries(screens)) if (!existsSync(file)) throw new Error(`macos.nativeScreens: screen "${name}" is ${file}, which does not exist`)
  if (options.signal?.aborted)
    throw new Error('Native macOS build cancelled before screen compilation')
  // `STX_NATIVE_SRC` (an stx checkout's packages/stx/src/native/index.ts) is the development override, as `CRAFT_MACOS_SRC` is for Craft.
  const { compileNativeBundle } = await import(process.env.STX_NATIVE_SRC ? pathToFileURL(process.env.STX_NATIVE_SRC).href : '@stacksjs/stx/native') as { compileNativeBundle: CompileNativeBundle }
  const app = config.nativeApp ? join(root, config.nativeApp) : undefined
  const useRouteBundles = (Object.keys(screens).length > 1 || Boolean(app)) && craftSupportsRouteBundles(entrySource)
  const routesDir = join(work, 'native-screens')
  const singleOutFile = join(work, 'native-screen.js')
  rmSync(useRouteBundles ? singleOutFile : routesDir, { recursive: true, force: true })
  if (useRouteBundles) rmSync(routesDir, { recursive: true, force: true })
  const compiled = await compileNativeBundle({
    screens,
    initialScreen: config.initialScreen,
    minify: true,
    ...(useRouteBundles ? { routesDir, sharedRuntime: true } : { outFile: singleOutFile }),
    root,
    ...(app ? { app } : {}),
    ...(config.shareStorage && Object.keys(config.shareStorage).length ? { shareStorage: { ...config.shareStorage } } : {}),
  })
  // A <script> in a native screen is run by the host, not drawn: stx notes it as dropped from the view tree.
  const problems = (compiled.diagnostics ?? []).filter(item => item.message !== 'dropped-subtree: script')
  for (const item of problems) await log.warn(`${item.file ? `${item.file}: ` : ''}${item.message}`)
  if (problems.some(item => item.level === 'error')) throw new Error('The native screens did not compile')
  const nativeBundle = useRouteBundles && compiled.routes && Object.keys(compiled.routes).length
    ? routesDir
    : (compiled.outFile ?? singleOutFile)
  if (options.signal?.aborted)
    throw new Error('Native macOS build cancelled before host build')

  // 2. The host: Craft's AppKit renderer, built once per Craft revision.
  const webkit = config.webkit === true
  if (webkit) {
    const file = entryFile(entry, root, hostRoot)
    if (!file || !existsSync(file) || !craftSupportsWebkit(readFileSync(file, 'utf8')))
      throw new Error(`macos.webkit needs a Craft whose buildMacOSNative links WebKit, and ${file ?? entry} does not. Upgrade craft-native, or point CRAFT_MACOS_SRC at a Craft checkout that has it.`)
  }
  const maps = config.maps === true
  if (maps) {
    const file = entryFile(entry, root, hostRoot)
    if (!file || !existsSync(file) || !craftSupportsMaps(readFileSync(file, 'utf8')))
      throw new Error(`macos.maps needs a Craft whose buildMacOSNative links MapKit, and ${file ?? entry} does not. Upgrade craft-native, or point CRAFT_MACOS_SRC at a Craft checkout that has it.`)
  }
  const audio = config.audio === true
  if (audio) {
    const file = entryFile(entry, root, hostRoot)
    if (!file || !existsSync(file) || !craftSupportsAudio(readFileSync(file, 'utf8')))
      throw new Error(`macos.audio needs a Craft whose buildMacOSNative links AVFoundation, and ${file ?? entry} does not. Upgrade craft-native, or point CRAFT_MACOS_SRC at a Craft checkout that has it.`)
  }
  const media = config.media === true
  if (media) {
    const file = entryFile(entry, root, hostRoot)
    if (!file || !existsSync(file) || !craftSupportsMedia(readFileSync(file, 'utf8')))
      throw new Error(`macos.media needs a Craft whose buildMacOSNative links AVKit, and ${file ?? entry} does not. Upgrade craft-native, or point CRAFT_MACOS_SRC at a Craft checkout that has it.`)
  }
  const notifications = config.notifications === true
  if (notifications) {
    const file = entryFile(entry, root, hostRoot)
    if (!file || !existsSync(file) || !craftSupportsNotifications(readFileSync(file, 'utf8')))
      throw new Error(`macos.notifications needs a Craft whose buildMacOSNative links UserNotifications, and ${file ?? entry} does not. Upgrade craft-native, or point CRAFT_MACOS_SRC at a Craft checkout that has it.`)
  }
  const testDriver = macosTestDriver(options.distribution)
  if (testDriver) {
    const file = entryFile(entry, root, hostRoot)
    if (!file || !existsSync(file) || !craftSupportsTestDriver(readFileSync(file, 'utf8')))
      throw new Error(`DESKTOP_TEST_DRIVER needs a Craft whose buildMacOSNative compiles the test driver, and ${file ?? entry} does not. Upgrade craft-native, or point CRAFT_MACOS_SRC at a Craft checkout that has it.`)
  }
  // The updater is compiled in only where the app may replace itself: never for the Mac App Store.
  let updater = macosSelfUpdates(config, options.distribution)
  if (updater) {
    const file = entryFile(entry, root, hostRoot)
    if (!file || !existsSync(file) || !craftSupportsUpdater(readFileSync(file, 'utf8'))) {
      const reason = `macos.updates needs a Craft whose buildMacOSNative compiles the updater, and ${file ?? entry} does not. Upgrade craft-native, or point CRAFT_MACOS_SRC at a Craft checkout that has it.`
      // A release that could never update itself is refused; a development run goes on without it.
      if (options.distribution === 'developer-id') throw new Error(reason)
      await log.warn(`${reason} This development build has no updater.`)
      updater = false
    }
  }
  const { minimumSystemVersion } = config
  const slimZigJs = resolveSlimZigJs(minimumSystemVersion)
  const key = hostKey(entry, root, minimumSystemVersion, webkit, updater, maps, audio, media, notifications, testDriver, hostRoot, slimZigJs?.library)
  const hostDirectory = storagePath(`framework/desktop/host/${key}`)
  const host = join(hostDirectory, 'craft-native-macos')
  const sharedHostDir = join(homedir(), '.cache/stacks/desktop-host', key)
  const sharedHost = join(sharedHostDir, 'craft-native-macos')
  if (!existsSync(host) && existsSync(sharedHost)) {
    mkdirSync(hostDirectory, { recursive: true })
    copyFileSync(sharedHost, host)
  }
  if (!existsSync(host)) {
    const parts = [slimZigJs && 'slim zig-js', webkit && 'WebKit', maps && 'MapKit', audio && 'AVFoundation', media && 'AVKit', notifications && 'UserNotifications', testDriver && 'the test driver', updater && 'the updater'].filter(Boolean)
    await log.info(`Building the AppKit host${parts.length ? ` with ${parts.join(' and ')}` : ''} (first build for this Craft; the toolchain installs through Pantry)`)
    const builder = await import(entry) as CraftMacosBuilder
    mkdirSync(hostDirectory, { recursive: true })
    const zigPath = slimZigJs ? (process.env.CRAFT_ZIG || (builder.resolveZig ? await builder.resolveZig() : undefined)) : undefined
    await builder.buildMacOSNative({
      outdir: hostDirectory,
      nativeBundle,
      minimumSystemVersion,
      ...(webkit ? { webkit: true } : {}),
      ...(maps ? { maps: true } : {}),
      ...(audio ? { audio: true } : {}),
      ...(media ? { media: true } : {}),
      ...(notifications ? { notifications: true } : {}),
      ...(testDriver ? { testDriver: true } : {}),
      ...(updater ? { updater: true } : {}),
      ...(slimZigJs ? { zigJS: slimZigJs, ...(zigPath ? { zig: zigPath } : {}) } : {}),
    })
    if (existsSync(host)) {
      try {
        mkdirSync(sharedHostDir, { recursive: true })
        copyFileSync(host, sharedHost)
      }
      catch {}
    }
  }
  const buildVersion = Bun.spawnSync(['xcrun', 'vtool', '-show-build', host], { stdout: 'pipe', stderr: 'pipe' })
  const targetProblem = macosHostMinimumVersionProblem(buildVersion.exitCode === 0 ? buildVersion.stdout.toString() : '', minimumSystemVersion)
  if (targetProblem) {
    if (options.distribution !== 'development') throw new Error(targetProblem)
    await log.warn(targetProblem)
  }

  return { root, output, nativeBundle, host, hostKey: key, updater }
}

/** Where the agent's own routes are: `macos.agent.entry`, else `app/Desktop/Agent.ts` when the project has one. */
export function macosAgentEntry(root: string, config: Pick<ResolvedMacosDesktop, 'agent'>): string | undefined {
  if (!config.agent) return undefined
  if (config.agent.entry) {
    const entry = resolve(root, config.agent.entry)
    if (!existsSync(entry)) throw new Error(`macos.agent.entry does not exist: ${entry}`)
    return entry
  }
  const conventional = join(root, 'app/Desktop/Agent.ts')
  return existsSync(conventional) ? conventional : undefined
}

/** `macos.agent.resources` as absolute paths in the project, for a manifest. */
function agentResources(config: ResolvedMacosDesktop, root: string): Pick<DesktopAgentManifest, 'resources'> {
  const resources = config.agent?.resources
  return resources && Object.keys(resources).length ? { resources: Object.fromEntries(Object.entries(resources).map(([name, path]) => [name, resolve(root, path)])) } : {}
}

/**
 * The manifest the agent launcher reads, for a run from the project
 * (`buddy dev:desktop`): absolute paths to the host and screens just built,
 * and the project's route registry loaded unless the config says otherwise.
 */
export function macosAgentDevManifest(config: ResolvedMacosDesktop, prepared: Pick<PreparedMacosNative, 'host' | 'nativeBundle' | 'root'>): DesktopAgentManifest {
  return {
    appName: config.appName,
    bundleId: config.bundleId,
    version: config.version,
    host: prepared.host,
    nativeBundle: prepared.nativeBundle,
    hostArguments: agentHostArguments(config),
    ...(config.agent?.port ? { port: config.agent.port } : {}),
    ...(config.agent?.staticDir ? { staticDir: resolve(prepared.root, config.agent.staticDir) } : {}),
    ...agentResources(config, prepared.root),
    projectRoot: prepared.root,
    appRoutes: config.agent?.appRoutes !== false,
  }
}

/**
 * The project's route files, as `app/Routes.ts` names and mounts them (the
 * same rules as the router's `loadRoutes`): the key is the prefix unless the
 * entry sets one, `web` and `prefix: ''` mount at the root.
 */
export async function macosAgentRouteFiles(root: string): Promise<Array<{ file: string, prefix?: string, middleware?: string[] }>> {
  const manifest = join(root, 'app/Routes.ts')
  const loaded = existsSync(manifest) ? (await import(pathToFileURL(manifest).href) as { default?: Record<string, string | { path: string, prefix?: string, middleware?: string | string[] }> }).default : undefined
  const registry = loaded && typeof loaded === 'object' && Object.keys(loaded).length ? loaded : { api: 'api' }
  const files: Array<{ file: string, prefix?: string, middleware?: string[] }> = []
  for (const [key, definition] of Object.entries(registry)) {
    const config = typeof definition === 'string' ? { path: definition } : definition
    const file = ['.ts', '.js'].map(extension => join(root, 'routes', `${config.path}${extension}`)).find(candidate => existsSync(candidate))
    if (!file) continue
    const prefix = config.prefix !== undefined ? (config.prefix ? (config.prefix.startsWith('/') ? config.prefix : `/${config.prefix}`) : undefined) : (key === 'web' ? undefined : `/${key}`)
    const middleware = config.middleware === undefined ? [] : Array.isArray(config.middleware) ? config.middleware : [config.middleware]
    files.push({ file, ...(prefix ? { prefix } : {}), ...(middleware.length ? { middleware } : {}) })
  }
  return files
}

/**
 * The actions the given source files name by string (`'Actions/SaveTab'`),
 * resolved the way the router resolves them: the app's `app/Actions` first,
 * then the framework defaults. A name that resolves nowhere is left out; the
 * router reports it on the request that uses it, as it would in development.
 */
export function macosAgentActionFiles(root: string, sources: string[]): Record<string, string> {
  const actions: Record<string, string> = {}
  for (const source of sources) {
    if (!existsSync(source)) continue
    for (const match of readFileSync(source, 'utf8').matchAll(/['"`](Actions\/[\w/-]+?)(?:\.ts)?['"`]/g)) {
      const name = match[1]!
      if (actions[name]) continue
      const file = [join(root, 'app', `${name}.ts`), join(root, 'storage/framework/defaults/app', `${name}.ts`)].find(candidate => existsSync(candidate))
      if (file) actions[name] = file
    }
  }
  return actions
}

function parseMiddlewareAliases(files: readonly string[]): Map<string, string> {
  const aliases = new Map<string, string>()
  const pairRe = /(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*:\s*['"]([A-Za-z0-9_]+)['"]/g
  for (const file of files) {
    if (!existsSync(file)) continue
    const source = readFileSync(file, 'utf8')
    let match: RegExpExecArray | null
    pairRe.lastIndex = 0
    while ((match = pairRe.exec(source)) !== null)
      aliases.set((match[1] ?? match[2])!, match[3]!)
  }
  return aliases
}

function normalizeMiddlewareToken(raw: string): string {
  const stripped = raw.trim().replace(/^!+/, '')
  return stripped
}

/**
 * Resolve which framework default middleware classes are reachable from a
 * compiled desktop app's routes, actions, and entrypoints. Returns `null` when
 * a dynamic middleware expression is detected so the caller falls back to
 * bundling every default middleware.
 */
function reachableDefaultMiddlewareClasses(
  root: string,
  sources: readonly string[],
  routeMiddleware: readonly string[],
  defaultClasses: ReadonlySet<string>,
): Set<string> | null {
  const keep = new Set<string>()
  // Csrf is checked implicitly by the router on unsafe requests even when no
  // route explicitly lists it.
  if (defaultClasses.has('Csrf'))
    keep.add('Csrf')

  const aliases = parseMiddlewareAliases(macosAgentMiddlewareAliasFiles(root))
  const addRef = (raw: string): void => {
    const token = normalizeMiddlewareToken(raw)
    if (!token) return
    const exactAlias = aliases.get(token)
    if (exactAlias && defaultClasses.has(exactAlias)) {
      keep.add(exactAlias)
      return
    }
    const colonIdx = token.indexOf(':')
    const base = colonIdx === -1 ? token : token.slice(0, colonIdx)
    const baseAlias = aliases.get(base)
    if (baseAlias && defaultClasses.has(baseAlias))
      keep.add(baseAlias)
    if (defaultClasses.has(base))
      keep.add(base)
  }

  for (const entry of routeMiddleware)
    addRef(entry)

  const filesToScan = new Set<string>(sources)
  for (const extra of ['app/Middleware.ts', 'config/app.ts', 'config/security.ts']) {
    const abs = join(root, extra)
    if (existsSync(abs))
      filesToScan.add(abs)
  }

  // Detect dynamic `.middleware(ident)` / `middleware: ident` calls where the
  // target name cannot be determined statically.
  const dynamicCallRe = /\.middleware\(\s*(?!['"`[\]])(?![)\s])/
  const dynamicPropRe = /\bmiddleware\s*:\s*(?!['"`[\]]|undefined\b|null\b)/
  const stringLiteralRe = /['"]([^'"\r\n]{1,64})['"]/g

  for (const file of filesToScan) {
    if (!existsSync(file)) continue
    const source = readFileSync(file, 'utf8')
    if (dynamicCallRe.test(source) || dynamicPropRe.test(source))
      return null
    stringLiteralRe.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = stringLiteralRe.exec(source)) !== null)
      addRef(match[1]!)
  }

  return keep
}

/**
 * Every middleware a compiled app can be asked for, by class name: the app's
 * `app/Middleware/*.ts` first, then the framework defaults behind them.
 *
 * When `options.sources` is provided, every app-authored middleware and `Csrf`
 * are always kept, while unreferenced framework defaults (such as auth/WAF/RBAC
 * middleware unused by a local desktop app) are pruned to avoid pulling
 * `@stacksjs/auth` and `@stacksjs/security` into the desktop bundle. Any
 * dynamic middleware reference falls back conservatively to all defaults.
 */
export function macosAgentMiddlewareFiles(
  root: string,
  options?: { sources?: readonly string[], routeMiddleware?: readonly string[] },
): Record<string, string> {
  const middleware: Record<string, string> = {}
  const defaultDir = [
    join(root, 'storage/framework/defaults/app/Middleware'),
    join(root, 'node_modules/@stacksjs/defaults/app/Middleware'),
  ].find(dir => existsSync(dir))

  const defaults: Record<string, string> = {}
  if (defaultDir && existsSync(defaultDir)) {
    for (const file of readdirSync(defaultDir)) {
      if (!file.endsWith('.ts') || file.endsWith('.d.ts') || file.endsWith('.test.ts')) continue
      defaults[file.slice(0, -3)] = join(defaultDir, file)
    }
  }

  const reachable = options?.sources
    ? reachableDefaultMiddlewareClasses(root, options.sources, options.routeMiddleware ?? [], new Set(Object.keys(defaults)))
    : null

  for (const [name, file] of Object.entries(defaults)) {
    if (!reachable || reachable.has(name))
      middleware[name] = file
  }

  // The app's directory second, so every app-authored middleware is always
  // included and overrides any framework default of the same name.
  const appDir = join(root, 'app/Middleware')
  if (existsSync(appDir)) {
    for (const file of readdirSync(appDir)) {
      if (!file.endsWith('.ts') || file.endsWith('.d.ts') || file.endsWith('.test.ts')) continue
      middleware[file.slice(0, -3)] = join(appDir, file)
    }
  }
  return middleware
}

/**
 * Middleware alias registry modules (`Middleware.ts`) in override order:
 * framework defaults first (vendored or packaged), then the app's own
 * `app/Middleware.ts` second so user aliases override defaults.
 */
export function macosAgentMiddlewareAliasFiles(root: string): string[] {
  const defaultAliases = [
    join(root, 'storage/framework/defaults/app/Middleware.ts'),
    join(root, 'node_modules/@stacksjs/defaults/app/Middleware.ts'),
  ].find(file => existsSync(file))
  const userAliases = join(root, 'app/Middleware.ts')
  return [
    ...(defaultAliases ? [defaultAliases] : []),
    ...(existsSync(userAliases) ? [userAliases] : []),
  ]
}

/**
 * Every custom validator a compiled app can reference in `Action.validations`,
 * by relative path without `.ts` (`IsoDate`, `Postline/ChannelHandle`):
 * framework defaults first (vendored or packaged), then the app's own
 * `app/Validators/` overriding defaults of the same key (stacksjs/stacks#3768).
 */
export function macosAgentValidatorFiles(root: string): Record<string, string> {
  const collected = new Map<string, string>()
  const defaultDir = [
    join(root, 'storage/framework/defaults/app/Validators'),
    join(root, 'node_modules/@stacksjs/defaults/app/Validators'),
  ].find(dir => existsSync(dir))
  const dirs = [
    ...(defaultDir ? [defaultDir] : []),
    join(root, 'app/Validators'),
  ]
  const glob = new Bun.Glob('**/*.ts')
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const match of [...glob.scanSync({ cwd: dir, onlyFiles: true })].sort()) {
      const name = basename(match)
      if (name.endsWith('.d.ts') || name.endsWith('.test.ts') || name.endsWith('.spec.ts') || name === 'index.ts')
        continue
      const key = match.replace(/\\/g, '/').replace(/\.ts$/, '')
      collected.set(key, join(dir, match))
    }
  }
  const validators: Record<string, string> = {}
  for (const key of [...collected.keys()].sort())
    validators[key] = collected.get(key)!
  return validators
}

/**
 * Validator alias registry modules (`Validators.ts`) in override order:
 * framework defaults first (vendored or packaged), then the app's own
 * `app/Validators.ts` second so user aliases override defaults
 * (stacksjs/stacks#3768).
 */
export function macosAgentValidatorAliasFiles(root: string): string[] {
  const defaultAliases = [
    join(root, 'storage/framework/defaults/app/Validators.ts'),
    join(root, 'node_modules/@stacksjs/defaults/app/Validators.ts'),
  ].find(file => existsSync(file))
  const userAliases = join(root, 'app/Validators.ts')
  return [
    ...(defaultAliases ? [defaultAliases] : []),
    ...(existsSync(userAliases) ? [userAliases] : []),
  ]
}

/**
 * Everything of the project a compiled app's agent carries so it can serve the
 * app's own routes: the registry's route files, the actions those files and
 * `extraSources` (the agent's own module) name by string, every middleware,
 * and every custom validator and alias registry. Shared by the macOS agent and
 * the web view build (stacksjs/stacks#3368, stacksjs/stacks#3768).
 */
export async function appBundleFiles(root: string, extraSources: string[] = []): Promise<Required<AgentBundleFiles>> {
  const routes = await macosAgentRouteFiles(root)
  const actions = macosAgentActionFiles(root, [...routes.map(route => route.file), ...extraSources])
  const routeMiddleware = routes.flatMap(route => route.middleware ?? [])
  const middlewareSources = [...routes.map(route => route.file), ...extraSources, ...Object.values(actions)]
  return {
    routes,
    actions,
    middleware: macosAgentMiddlewareFiles(root, { sources: middlewareSources, routeMiddleware }),
    middlewareAliases: macosAgentMiddlewareAliasFiles(root),
    validators: macosAgentValidatorFiles(root),
    validatorAliases: macosAgentValidatorAliasFiles(root),
  }
}

/** A page's `src` for one of the project's own scripts: `/assets/scripts/app.ts`. */
const CLIENT_SCRIPT_SRC = /\bsrc\s*=\s*["'](\/assets\/[\w./-]+\.(?:ts|tsx|mts))["']/g

const CLIENT_SCRIPT_URL = /^\/assets\/[\w./-]+\.(?:ts|tsx|mts)$/
const CLIENT_SCRIPT_EXTERNALS = ['/assets/*.ts', '/assets/*.tsx', '/assets/*.mts']

async function clientAssetReferences(code: string, filename: string, typescript = false): Promise<Set<string>> {
  const [
    { parse },
    {
      isExportAllDeclaration,
      isExportNamedDeclaration,
      isExportSpecifier,
      isIdentifier,
      isImportDeclaration,
      isImportExpression,
      isImportSpecifier,
      isMemberExpression,
      isMetaProperty,
      isNewExpression,
      isStringLiteral,
      traverseFast,
    },
  ] = await Promise.all([
    import('@babel/parser'),
    import('@babel/types'),
  ])
  const paths = new Set<string>()
  const program = parse(code, {
    sourceFilename: filename,
    sourceType: 'module',
    createImportExpressions: true,
    plugins: typescript ? ['typescript'] : [],
    allowReturnOutsideFunction: typescript,
  }).program
  traverseFast(program, (node) => {
    if (isImportExpression(node) || isImportDeclaration(node) || isExportNamedDeclaration(node) || isExportAllDeclaration(node)) {
      if ('importKind' in node && node.importKind === 'type') return
      if ('exportKind' in node && node.exportKind === 'type') return
      if (isImportDeclaration(node) && node.specifiers.length && node.specifiers.every(specifier => isImportSpecifier(specifier) && specifier.importKind === 'type')) return
      if (isExportNamedDeclaration(node) && node.specifiers.length && node.specifiers.every(specifier => isExportSpecifier(specifier) && specifier.exportKind === 'type')) return
      if (isStringLiteral(node.source) && CLIENT_SCRIPT_URL.test(node.source.value)) paths.add(node.source.value)
    }
    else if (isNewExpression(node) && isIdentifier(node.callee, { name: 'URL' })) {
      const [asset, base] = node.arguments
      if (isStringLiteral(asset) && CLIENT_SCRIPT_URL.test(asset.value)
        && isMemberExpression(base) && !base.computed && isIdentifier(base.property, { name: 'url' })
        && isMetaProperty(base.object) && isIdentifier(base.object.meta, { name: 'import' }) && isIdentifier(base.object.property, { name: 'meta' }))
        paths.add(asset.value)
    }
  })
  return paths
}

/**
 * The scripts the project's pages load from `resources/assets`, bundled for
 * the browser, by the URL a page asks for: `/assets/scripts/app.ts` to the
 * JavaScript file written under `outDir` (stacksjs/stacks#3368).
 *
 * The dev server transpiles a `.ts` asset as it serves it; a built app has no
 * such server. Every `.stx` under `resources/` is read for those `src`
 * attributes and browser asset URLs in its inline client scripts. Each entry
 * is bundled with its local imports. Literal browser
 * module URLs remain separate and are collected from the emitted JavaScript,
 * including references in bundled dependencies. A missing script fails the build.
 */
export async function appClientScripts(root: string, outDir: string): Promise<Record<string, string>> {
  const referenced = new Set<string>()
  const resources = join(root, 'resources')
  if (existsSync(resources)) {
    const { blankScriptDirectives, extractScriptBlocks, substituteInterpolationsInPlace } = await import('@stacksjs/stx/stx-virtual-ts')
    for (const file of new Bun.Glob('**/*.stx').scanSync({ cwd: resources, absolute: true })) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(CLIENT_SCRIPT_SRC))
        referenced.add(match[1]!)
      for (const block of extractScriptBlocks(source)) {
        if (block.kind === 'server' || !block.code.includes('/assets/')) continue
        const code = substituteInterpolationsInPlace(blankScriptDirectives(block.code))
        for (const asset of await clientAssetReferences(code, file, true)) referenced.add(asset)
      }
    }
  }

  const scripts: Record<string, string> = {}
  const pending = new Set([...referenced].sort())
  for (const url of pending) {
    if (url.split('/').some(segment => segment === '.' || segment === '..'))
      throw new Error(`Browser asset URLs must use a canonical path: ${url}`)
    const source = join(resources, url)
    if (!existsSync(source))
      throw new Error(`A page loads ${url}, but resources${url} does not exist.`)
    const built = await Bun.build({
      entrypoints: [source], target: 'browser', format: 'esm', minify: true, external: CLIENT_SCRIPT_EXTERNALS,
    })
    if (!built.success || built.outputs.length !== 1)
      throw new Error(`Could not bundle resources${url} for the browser:\n${built.logs.map(entry => String(entry)).join('\n')}`)
    const code = await built.outputs[0]!.text()
    for (const asset of await clientAssetReferences(code, source)) pending.add(asset)

    const target = join(outDir, `${url}.js`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, code)
    scripts[url] = target
  }
  return scripts
}

/**
 * The project's config files a compiled app carries, by name (`app`): every
 * `config/<name>.ts` the config loader reads that the project has, the app's
 * own namespaces included (`config/maps.ts`, stacksjs/stacks#3582). The
 * loader cannot follow its own `import()` into a compiled app, so the entry
 * names these statically instead (stacksjs/stacks#3368).
 */
export function appConfigFiles(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const name of userConfigFileNames()) {
    const file = join(root, 'config', `${name}.ts`)
    if (existsSync(file)) files[name] = file
  }
  const directory = join(root, 'config')
  for (const name of appConfigFileNames(existsSync(directory) ? readdirSync(directory) : []))
    files[name] = join(directory, `${name}.ts`)
  return files
}

/** The folder a project's migrations are in when nothing names another. */
const PROJECT_MIGRATIONS = 'database/migrations'

/**
 * The schema dump `buddy migrate` loads first into a fresh SQLite database,
 * when there is one. Migrations in a folder of their own
 * (`agent.database.migrations`) keep their dump in it, under `schema/`: the
 * project's dump describes the project's database, not this one.
 */
export function appSchemaDump(root: string, migrations?: string): string | undefined {
  const file = migrations
    ? join(resolve(root, migrations), 'schema/sqlite-schema.sql')
    : join(root, 'database/schema/sqlite-schema.sql')
  return existsSync(file) ? file : undefined
}

/** Runs `buddy migrate` for {@link appMigrationFiles}; tests stand in for it. */
export type MigrateRunner = (command: string[], env: Record<string, string | undefined>) => { exitCode: number, output: string }

/**
 * The migrations a compiled app applies to its own database, by file name:
 * exactly the ones `buddy migrate` applies, read from a run against a scratch
 * file. Choosing them here would be a second copy of the framework's rules
 * (it skips the migrations of features the app has not installed), and the
 * copy would drift (stacksjs/stacks#3368).
 *
 * `--no-generate`: a build applies the migrations the project has; it does
 * not write new ones into it. The ones the schema dump records may be gone
 * (`schema:dump --prune`): the build carries the dump for them.
 *
 * `migrations` is a folder of the app's own, for a project whose site and
 * desktop app keep different tables. The run reads only that folder and the
 * dump inside it, so none of the site's tables reach the app.
 */
export function buddyMigrateCommand(root: string, platform: NodeJS.Platform = process.platform, execPath: string = process.execPath): string[] {
  if (platform === 'win32') {
    const cli = join(root, 'node_modules/@stacksjs/buddy/dist/cli.js')
    if (existsSync(cli))
      return [execPath, cli, 'migrate', '--no-generate']
  }
  return ['./buddy', 'migrate', '--no-generate']
}

export async function appMigrationFiles(root: string, run?: MigrateRunner, migrations?: string): Promise<Record<string, string>> {
  const runner: MigrateRunner = run ?? ((command, env) => {
    const result = Bun.spawnSync(command, { cwd: root, env: env as Record<string, string>, stdout: 'pipe', stderr: 'pipe' })
    return { exitCode: result.exitCode ?? 1, output: `${result.stderr.toString()}${result.stdout.toString()}` }
  })
  const directory = resolve(root, migrations ?? PROJECT_MIGRATIONS)
  if (migrations && !existsSync(directory))
    throw new Error(`desktop.webview.agent.database.migrations does not exist: ${directory}`)
  const scratch = mkdtempSync(join(tmpdir(), 'stacks-desktop-migrations-'))
  const databasePath = join(scratch, 'template.sqlite')
  try {
    const result = runner(buddyMigrateCommand(root), {
      ...process.env,
      DB_CONNECTION: 'sqlite',
      DB_DATABASE_PATH: databasePath,
      ...(migrations ? { DB_MIGRATIONS_PATH: directory, DB_SCHEMA_PATH: join(directory, 'schema') } : {}),
    })
    if (result.exitCode !== 0 || !existsSync(databasePath))
      throw new Error(`buddy migrate failed while listing the app's migrations:\n${result.output.slice(-2000)}`)

    const database = new Database(databasePath, { readonly: true })
    let applied: string[]
    try {
      applied = (database.query('SELECT migration FROM migrations ORDER BY id').all() as Array<{ migration: string }>).map(row => row.migration)
    }
    finally {
      database.close()
    }

    const schema = appSchemaDump(root, migrations)
    const dumped = new Set(schema ? schemaDumpMigrations(readFileSync(schema, 'utf8')) : [])
    const files: Record<string, string> = {}
    const missing: string[] = []
    for (const name of applied) {
      const file = join(directory, name)
      if (existsSync(file)) files[name] = file
      else if (!dumped.has(name)) missing.push(name)
    }
    if (missing.length)
      throw new Error(`buddy migrate applied migrations that are not in ${migrations ?? PROJECT_MIGRATIONS}: ${missing.join(', ')}`)
    return files
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * The agent launcher, written and compiled for the bundle. A compiled binary
 * cannot read route files off disk (the router refuses: they could not
 * resolve the framework packages from there), so the project's route files
 * are imported statically and travel inside the launcher, the same in a
 * development build and a Mac App Store one. So are the actions those files
 * name by string, which the router would otherwise import off disk too.
 */
export async function prepareMacosAgent(config: ResolvedMacosDesktop, prepared: PreparedMacosNative, _distribution: MacosDistribution): Promise<MacosAgentBundle> {
  if (!config.agent) throw new Error('config/desktop.ts has no macos.agent')
  const work = join(prepared.output, '.build')
  const agentEntry = macosAgentEntry(prepared.root, config)
  const manifest = {
    appName: config.appName,
    bundleId: config.bundleId,
    version: config.version,
    hostArguments: agentHostArguments(config),
    ...(config.agent.port ? { port: config.agent.port } : {}),
    ...(config.agent.staticDir ? { staticDir: resolve(prepared.root, config.agent.staticDir) } : {}),
    ...agentResources(config, prepared.root),
    appRoutes: false,
  }

  // Standalone `appRoutes: false` agents run on Home's ~5.3 MB native `home-app`
  // runtime + zstd-compressed sibling bundle instead of a ~95 MB compiled Bun binary.
  const useHomeApp = config.agent.appRoutes === false
    && process.env.DESKTOP_AGENT_RUNTIME !== 'bun'
    && process.platform === 'darwin'
    && process.arch === 'arm64'
    && Boolean(agentEntry)

  if (useHomeApp && agentEntry) {
    const launcher = await resolveHomeAppRuntime('darwin-arm64', { root: prepared.root })
    const launcherModule = Bun.resolveSync('@stacksjs/desktop-build/agent-launcher', prepared.root)
    const homeEntry = join(work, 'agent-home-entry.ts')
    writeFileSync(homeEntry, [
      '// Generated by Stacks desktop-macos (Home standalone agent, zero Bun).',
      `import process from 'node:process'`,
      `import { findAgentManifest, readAgentManifest, runDesktopAgentApp } from ${JSON.stringify(launcherModule)}`,
      `import nativeAgentHandler from ${JSON.stringify(agentEntry)}`,
      '',
      'const file = findAgentManifest()',
      'if (!file) {',
      `  console.error('No desktop-agent.json beside this executable, and STACKS_DESKTOP_AGENT_MANIFEST is not set.')`,
      '  process.exit(1)',
      '}',
      'const manifest = readAgentManifest(file)',
      'process.exit(await runDesktopAgentApp({',
      '  manifest,',
      '  handler: () => Promise.resolve(nativeAgentHandler),',
      '}))',
      '',
    ].join('\n'))
    const virtualExe = join(prepared.output, `${config.appName}.app`, 'Contents', 'MacOS', config.executable)
    const bundleJs = await bundleForHomeApp(homeEntry, virtualExe, { root: prepared.root, minify: true })
    const launcherBundleZst = compressHomeAppBundleZstd(bundleJs)
    return {
      launcher,
      launcherBundleZst,
      runtime: 'home-app',
      homeAppVersion: HOME_APP_VERSION,
      manifest,
    }
  }

  const entry = join(work, 'agent-entry.ts')
  const routes = config.agent.appRoutes === false ? [] : await macosAgentRouteFiles(prepared.root)
  const actions = macosAgentActionFiles(prepared.root, [...routes.map(route => route.file), ...(agentEntry ? [agentEntry] : [])])
  const routeMiddleware = routes.flatMap(route => route.middleware ?? [])
  const middlewareSources = [...routes.map(route => route.file), ...(agentEntry ? [agentEntry] : []), ...Object.values(actions)]
  const middleware = config.agent.appRoutes === false ? {} : macosAgentMiddlewareFiles(prepared.root, { sources: middlewareSources, routeMiddleware })
  const middlewareAliases = config.agent.appRoutes === false ? [] : macosAgentMiddlewareAliasFiles(prepared.root)
  const includeValidators = config.agent.appRoutes !== false || Object.keys(actions).length > 0
  const validators = includeValidators ? macosAgentValidatorFiles(prepared.root) : {}
  const validatorAliases = includeValidators ? macosAgentValidatorAliasFiles(prepared.root) : []
  writeFileSync(entry, renderAgentEntry({ agentEntry, routes, actions, middleware, middlewareAliases, validators, validatorAliases }))
  const launcher = join(work, `${config.executable}-agent`)
  const compile = Bun.spawnSync(['bun', ...desktopLauncherCompileArgs({ entry, outfile: launcher, runtimeExecutable: process.env.DESKTOP_BUN_EXECUTABLE })], { cwd: prepared.root, stdout: 'pipe', stderr: 'pipe' })
  if (compile.exitCode !== 0)
    throw new Error(`Compiling the agent launcher failed:\n${compile.stderr.toString().trim() || compile.stdout.toString().trim()}`)
  return {
    launcher,
    runtime: 'bun',
    manifest,
  }
}

/** Where `buddy dev:desktop` writes the manifest it runs the launcher from source with. */
export function macosAgentDevFiles(prepared: Pick<PreparedMacosNative, 'output'>): { entry: string, manifest: string } {
  const work = join(prepared.output, '.build')
  return { entry: join(work, 'agent-entry.ts'), manifest: join(work, AGENT_MANIFEST) }
}
