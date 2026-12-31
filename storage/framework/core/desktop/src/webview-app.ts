import type { DesktopTargetName, DesktopUpdatesConfig, WebviewDesktopConfig } from '@stacksjs/types'
import type { BundleCommand } from './macos-bundle'
import type { DesktopResolveContext } from './inferred-defaults'
import type { WebviewAppManifest } from './webview-launcher'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { gzipSync } from 'node:zlib'
import { buildOptimizedIcns } from './home-app'
import { codesignArgs, desktopLauncherCompileArgs, plistValue, renderInfoPlist } from './index'
import { extractSharedDesktopConfig, inferDesktopProjectDefaults, mergeSharedWebviewDesktopConfig, resolveUpdatesWithFeedUrl } from './inferred-defaults'
import { loadDesktopConfig } from './macos-app'
import { makeIcns, runBundleCommand } from './macos-bundle'
import { desktopUpdatesProblems } from './update-signing'
import { validWebviewDatabaseFilename, webviewComponentDirs } from './webview-agent'
import { OPTIONAL_CRAFT_FLAGS, WEBVIEW_RUNTIME_NAME } from './webview-launcher'

/**
 * `desktop.webview` resolved, and the pieces `buddy build:desktop` puts
 * together for it: which targets, how each is compiled, and what each
 * platform's package is made from.
 */

export const DESKTOP_TARGETS: readonly DesktopTargetName[] = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']

export const WEBVIEW_DEFAULTS = {
  views: 'resources/desktop',
  output: 'storage/framework/desktop/webview',
  width: 1280,
  height: 800,
  minimumSystemVersion: '13.0',
  category: 'public.app-category.developer-tools',
} as const

export interface ResolvedWebviewDesktop extends Omit<WebviewDesktopConfig, 'appName' | 'appId' | 'updates'> {
  appName: string
  appId: string
  updates?: DesktopUpdatesConfig & { feedUrl: string }
  version: string
  /** `CFBundleVersion`: the configured build number, `DESKTOP_BUILD_NUMBER`, or the version without its pre-release tag. */
  buildNumber: string
  window: Required<Pick<NonNullable<WebviewDesktopConfig['window']>, 'title' | 'width' | 'height'>> & NonNullable<WebviewDesktopConfig['window']>
  agent: NonNullable<WebviewDesktopConfig['agent']> & { views: string }
  output: string
  /** The executable's file name, less `.exe`: the app's name without what a file system or a shell would trip on. */
  executable: string
  /** Lower-case and dash-separated: the Linux binary and package name. */
  slug: string
}

/** Whether the project declares a web view desktop app. */
export async function hasWebviewDesktop(root: string): Promise<boolean> {
  return Boolean((await loadDesktopConfig(root))?.webview)
}

export async function loadWebviewDesktop(root: string, packageVersion = '0.0.0'): Promise<ResolvedWebviewDesktop | null> {
  const config = await loadDesktopConfig(root)
  if (!config?.webview) return null

  const inferred = inferDesktopProjectDefaults(root)
  return resolveWebviewDesktop(config.webview, packageVersion, process.env, { shared: extractSharedDesktopConfig(config), inferred })
}

/** Whether this build is the Mac App Store one: `DESKTOP_DISTRIBUTION=app-store`, which `buddy desktop:apple publish` sets. */
export function isAppStoreDistribution(env: Record<string, string | undefined> = process.env): boolean {
  return env.DESKTOP_DISTRIBUTION?.trim() === 'app-store'
}

export function resolveWebviewDesktop(
  rawConfig: WebviewDesktopConfig,
  packageVersion = '0.0.0',
  env: Record<string, string | undefined> = process.env,
  context?: DesktopResolveContext,
): ResolvedWebviewDesktop {
  const config = mergeSharedWebviewDesktopConfig(rawConfig, context)
  const store = isAppStoreDistribution(env)
  const version = (store ? config.appStore?.version : undefined) ?? config.version ?? packageVersion
  // The Store updates its own apps, and App Review refuses one that
  // downloads a newer copy of itself: a Store build has no updater.
  const { updates: rawUpdates, ...rest } = config
  const updates = resolveUpdatesWithFeedUrl(rawUpdates, config.homepage)
  const appName = config.appName ?? ''
  const appId = config.appId ?? ''
  return {
    ...rest,
    appName,
    appId,
    ...(updates && !store ? { updates } : {}),
    version,
    buildNumber: String(config.buildNumber ?? env.DESKTOP_BUILD_NUMBER ?? '').trim() || version.replace(/-.*$/, ''),
    window: { ...config.window, title: config.window?.title ?? appName, width: config.window?.width ?? WEBVIEW_DEFAULTS.width, height: config.window?.height ?? WEBVIEW_DEFAULTS.height },
    agent: { ...config.agent, views: config.agent?.views ?? WEBVIEW_DEFAULTS.views },
    output: config.output ?? WEBVIEW_DEFAULTS.output,
    executable: appName.replace(/[^\w .-]+/g, '').trim() || 'App',
    slug: appName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app',
  }
}

/** Why a config cannot build, as a list; empty when it can. */
export function validateWebviewDesktop(config: ResolvedWebviewDesktop): string[] {
  const errors: string[] = []
  if (!config.appName?.trim()) errors.push('webview.appName is required')
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(config.appId ?? '')) errors.push(`webview.appId must be reverse-DNS, like org.example.app (got ${JSON.stringify(config.appId)})`)
  const versionValid = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(config.version)
  if (!versionValid) errors.push(`webview.version must be a semantic version (got ${JSON.stringify(config.version)})`)
  // A build number taken from an invalid version would only repeat that error.
  if ((versionValid || config.buildNumber !== config.version) && !/^\d+(\.\d+){0,2}$/.test(config.buildNumber)) errors.push(`webview.buildNumber must be one to three dot-separated integers, as CFBundleVersion is (got ${JSON.stringify(config.buildNumber)})`)

  for (const scheme of config.urlSchemes ?? []) {
    if (!/^[a-z][a-z0-9+.-]*$/i.test(scheme)) errors.push(`webview.urlSchemes: ${JSON.stringify(scheme)} is not a URL scheme`)
  }

  if (config.updates) errors.push(...desktopUpdatesProblems(config.updates, 'webview.updates'))
  const database = config.agent.database

  if (database && typeof database === 'object') {
    if (database.filename !== undefined && !validWebviewDatabaseFilename(database.filename))
      errors.push('webview.agent.database.filename must be a filename within the app data directory')
    if (database.auth !== undefined && typeof database.auth !== 'boolean')
      errors.push('webview.agent.database.auth must be a boolean')
    if (database.migrations !== undefined && (typeof database.migrations !== 'string' || !database.migrations.trim()))
      errors.push('webview.agent.database.migrations must be a folder, relative to the project root')
  }

  return errors
}

export function hostDesktopTarget(): DesktopTargetName {
  return `${process.platform}-${process.arch}` as DesktopTargetName
}

/** `darwin-arm64,linux-x64`, or `all`, as targets. Default: the machine's own. */
export function parseDesktopTargets(input: string | undefined, host: DesktopTargetName = hostDesktopTarget()): DesktopTargetName[] {
  if (!input?.trim()) return [host]
  if (input.trim() === 'all') return [...DESKTOP_TARGETS]

  const targets = input.split(',').map(part => part.trim()).filter(Boolean).map((part) => {
    // The names people reach for: macos, windows.
    const name = part.replace(/^macos-/, 'darwin-').replace(/^windows-/, 'win32-')
    if (!(DESKTOP_TARGETS as readonly string[]).includes(name)) throw new Error(`Unknown desktop target ${JSON.stringify(part)}. Targets: ${DESKTOP_TARGETS.join(', ')}, or all.`)

    return name as DesktopTargetName
  })

  return [...new Set(targets)]
}

export function splitDesktopTarget(target: DesktopTargetName): { platform: 'darwin' | 'linux' | 'win32', architecture: 'arm64' | 'x64' } {
  const [platform, architecture] = target.split('-') as ['darwin' | 'linux' | 'win32', 'arm64' | 'x64']
  return { platform, architecture }
}

/** Bun's name for a compile target (`--target=bun-windows-x64`). */
export function bunCompileTarget(target: DesktopTargetName): string {
  const { platform, architecture } = splitDesktopTarget(target)
  return `bun-${platform === 'win32' ? 'windows' : platform}-${architecture}`
}

/** Build the same compact agent on the host and when cross-compiling. */
export function webviewCompileArgs(options: { entry: string, outfile: string, target: DesktopTargetName, host?: DesktopTargetName, minify?: boolean }): string[] {
  const cross = options.target !== (options.host ?? hostDesktopTarget())
  const [command, ...args] = desktopLauncherCompileArgs(options)
  return [
    command!,
    ...(cross ? [`--target=${bunCompileTarget(options.target)}`] : []),
    // No console window behind the app on Windows.
    ...(options.target.startsWith('win32-') ? ['--windows-hide-console'] : []),
    ...args,
  ]
}

/**
 * The Craft web view binary for a target: the path the config names, then
 * `CRAFT_BIN_<PLATFORM>_<ARCH>`, then (for the build machine's own target)
 * `hostRuntime`. Craft publishes one per platform with each release
 * (`craft-<os>-<arch>.zip`); a cross-build needs the other platforms' unpacked
 * somewhere and named here.
 */
export function webviewRuntimeFor(config: Pick<WebviewDesktopConfig, 'runtime'>, target: DesktopTargetName, options: { root: string, env?: Record<string, string | undefined>, host?: DesktopTargetName, hostRuntime?: () => string }): string {
  const configured = configuredWebviewRuntime(config, target, options)
  if (configured) return configured

  throw new Error(`No Craft runtime for ${target}. Unpack that platform's Craft release and name its binary in desktop.webview.runtime['${target}'] or CRAFT_BIN_${target.replace('-', '_').toUpperCase()}.`)
}

/** Whether a file is a script (`#!`) rather than a native binary (reads only 2 bytes, never the whole binary). */
export function isWrapperScript(file: string): boolean {
  const fd = openSync(file, 'r')

  try {
    const header = Buffer.allocUnsafe(2)
    const bytesRead = readSync(fd, header, 0, 2, 0)
    return bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21
  }
  finally {
    closeSync(fd)
  }
}

/**
 * The build machine's own Craft, when it is one an app can carry.
 *
 * The runtime is copied into the app verbatim, so it has to be the native
 * binary. A package manager's `craft` on the PATH is often a shell shim that
 * execs the real one from its own store, and a development checkout has a
 * wrapper script: both run on this machine and neither works from inside an
 * app. Throwing here, where "no Craft installed" also throws, lets the build
 * fall through to the runtime Craft published instead of stopping.
 */
export function nativeHostRuntime(hostRuntime: () => string): string {
  const found = hostRuntime()
  if (isWrapperScript(found)) throw new Error(`The Craft on this machine is a wrapper script, not a native binary: ${found}. Name the native binary in CRAFT_BIN, or let the build fetch the published runtime.`)
  // Prefer the dedicated webview-only Craft binary (~2 MB vs ~15 MB full Craft) when it sits beside `craft`.
  const siblingName = process.platform === 'win32' ? 'craft-webview.exe' : 'craft-webview'

  if (basename(found).toLowerCase() !== siblingName) {
    const webviewSibling = join(dirname(found), siblingName)
    if (existsSync(webviewSibling) && !isWrapperScript(webviewSibling))
      return webviewSibling
  }

  return found
}

/**
 * The runtime a project or this machine already has for a target, or null
 * when neither does: the one named in the config or the environment, else the
 * host's own Craft for the host's target. `buddy build:desktop` fetches the
 * published runtime for a target this answers null for.
 */
export function configuredWebviewRuntime(config: Pick<WebviewDesktopConfig, 'runtime'>, target: DesktopTargetName, options: { root: string, env?: Record<string, string | undefined>, host?: DesktopTargetName, hostRuntime?: () => string }): string | null {
  const env = options.env ?? process.env
  const variable = `CRAFT_BIN_${target.replace('-', '_').toUpperCase()}`
  const named = config.runtime?.[target] ?? env[variable]

  if (named) {
    const file = isAbsolute(named) ? named : resolve(options.root, named)
    if (!existsSync(file)) throw new Error(`The Craft runtime for ${target} does not exist: ${file}`)

    return file
  }

  if (target === (options.host ?? hostDesktopTarget()) && options.hostRuntime) return options.hostRuntime()

  return null
}

/**
 * Which of the optional flags a Craft binary understands, read from the binary
 * itself: a flag it parses is a string inside it. Nothing is run, so this
 * works for another platform's runtime too. An older Craft that is handed a
 * flag it does not know opens its demo window instead of the app's.
 */
export function probeCraftFlags(runtime: string, flags: readonly string[] = OPTIONAL_CRAFT_FLAGS): string[] {
  const binary = readFileSync(runtime)
  return flags.filter(flag => binary.includes(flag))
}

/** What the launcher reads, from the config. `runtime` says where the Craft binary will be. */
export function webviewManifest(config: ResolvedWebviewDesktop, options: { runtime: string, runtimeFlags?: string[], platform?: NodeJS.Platform, development?: boolean, sourceRevision?: string }): WebviewAppManifest {
  const windowArguments = [...(config.window.arguments ?? [])]

  if ((options.platform ?? process.platform) === 'darwin' && config.window.keepRunning !== undefined) {
    const flag = config.window.keepRunning ? '--keep-running' : '--quit-on-close'
    if (!options.runtimeFlags?.includes(flag))
      throw new Error(`webview.window.keepRunning requires a macOS Craft runtime that supports ${flag}. Update the runtime or remove the setting.`)

    windowArguments.push(flag)
  }

  return {
    appName: config.appName,
    appId: config.appId,
    version: config.version,
    runtime: options.runtime,
    window: {
      title: config.window.title,
      width: config.window.width,
      height: config.window.height,
      ...(config.window.darkMode !== undefined ? { darkMode: config.window.darkMode } : {}),
      ...(options.development || config.window.devtools ? { devtools: true } : {}),
      ...(config.window.titlebarHidden ? { titlebarHidden: true } : {}),
      ...(config.window.frameAutosave ? { frameAutosave: config.window.frameAutosave } : {}),
      ...(windowArguments.length ? { arguments: windowArguments } : {}),
    },
    ...(config.agent.port ? { port: config.agent.port } : {}),
    ...(config.agent.startPath ? { startPath: config.agent.startPath } : {}),
    ...(config.agent.publicPaths?.length ? { publicPaths: config.agent.publicPaths } : {}),
    ...(config.urlSchemes?.length ? { urlSchemes: config.urlSchemes } : {}),
    // A development run has no installed copy to replace.
    ...(config.updates && !options.development
      ? { updates: { feedUrl: config.updates.feedUrl, publicKeys: config.updates.publicKeys, ...(config.updates.channel ? { channel: config.updates.channel } : {}), ...(config.updates.checkEveryHours !== undefined ? { checkEveryHours: config.updates.checkEveryHours } : {}) } }
      : {}),
    ...(options.runtimeFlags?.length ? { runtimeFlags: options.runtimeFlags } : {}),
    ...(options.sourceRevision ? { sourceRevision: options.sourceRevision } : {}),
  }
}

/** Every file under a directory of built views, as request path (`/about/index.html`) to file. */
export function collectViewFiles(directory: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      if (entry === '.DS_Store') continue

      const file = join(current, entry)
      if (statSync(file).isDirectory()) walk(file)
      else files[`/${relative(directory, file).split(sep).join('/')}`] = file
    }
  }
  if (existsSync(directory)) walk(directory)
  return files
}

/** What a compiled Bun executable needs under the hardened runtime, which notarization requires: a JIT, and the memory it writes code into. */
export const BUN_HARDENED_ENTITLEMENTS: Readonly<Record<string, boolean>> = {
  'com.apple.security.cs.allow-jit': true,
  'com.apple.security.cs.allow-unsigned-executable-memory': true,
  'com.apple.security.cs.disable-library-validation': true,
}

export function renderWebviewEntitlements(config: Pick<ResolvedWebviewDesktop, 'macos'>, options: { noJit?: boolean } = {}): string {
  const base = options.noJit ? {} : BUN_HARDENED_ENTITLEMENTS
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue({ ...base, ...config.macos?.entitlements })}
</plist>
`
}

export function renderWebviewInfoPlist(config: ResolvedWebviewDesktop, options: { iconFile?: string } = {}): { xml: string, ignored: string[] } {
  const schemes = config.urlSchemes ?? []
  return renderInfoPlist({
    appName: config.appName,
    bundleId: config.macos?.bundleId ?? config.appId,
    version: config.version,
    buildNumber: config.buildNumber,
    executable: config.executable,
    iconFile: options.iconFile,
    // The window only ever talks to the agent on loopback.
    ownsLauncher: true,
    declared: {
      LSMinimumSystemVersion: config.macos?.minimumSystemVersion ?? WEBVIEW_DEFAULTS.minimumSystemVersion,
      LSApplicationCategoryType: config.macos?.category ?? WEBVIEW_DEFAULTS.category,
      ...(schemes.length ? { CFBundleURLTypes: [{ CFBundleURLName: config.appId, CFBundleURLSchemes: schemes }] } : {}),
      ...config.macos?.usageDescriptions,
      ...config.macos?.infoPlist,
    },
  })
}

export interface AssembleWebviewMacosAppOptions {
  config: ResolvedWebviewDesktop
  root: string
  /** The compiled agent, which becomes the bundle's executable. */
  agent: string
  /** Craft's web view binary, placed beside it as `craft-runtime`. */
  runtime: string
  /** The directory that will hold `<appName>.app`. */
  output: string
  /** A codesign identity (name or hash). `-` (default) signs ad hoc, which runs on this Mac only. */
  signingIdentity?: string
  /** Optional zstd-compressed Home launcher bundle written to `Contents/Resources/launcher.bundle.js.zst`. */
  launcherBundleZst?: Uint8Array
  /** Optional native webview launcher manifest written to `Contents/Resources/webview-native.json`. */
  nativeManifestJson?: string
  /** Omit Bun JIT entitlements when signing a pure native Mach-O launcher. */
  noJitEntitlements?: boolean
  /** Optional static views directory staged into `Contents/Resources/views`. */
  staticViewsDir?: string
  /** Precompress compressible text assets (> 4 KB) in `Contents/Resources/views` as `.gz`. Default `true`. */
  compressStaticViews?: boolean
  run?: BundleCommand
}

const COMPRESSIBLE_VIEW_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.ts', '.css', '.json', '.svg', '.txt', '.vtt', '.xml', '.map'])

export function stageStaticViews(sourceDir: string, targetDir: string, compress: boolean): { files: number, bytes: number, savedBytes: number } {
  let files = 0
  let bytes = 0
  let savedBytes = 0
  const walk = (src: string, dst: string): void => {
    mkdirSync(dst, { recursive: true })

    for (const entry of readdirSync(src).sort()) {
      if (entry === '.DS_Store') continue

      const from = join(src, entry)
      const to = join(dst, entry)

      if (statSync(from).isDirectory()) {
        walk(from, to)
        continue
      }

      files++
      const ext = extname(entry).toLowerCase()

      if (compress && COMPRESSIBLE_VIEW_EXTENSIONS.has(ext)) {
        const raw = readFileSync(from)

        if (raw.byteLength > 4096) {
          const gz = gzipSync(raw, { level: 9 })

          if (gz.byteLength + 128 < raw.byteLength) {
            writeFileSync(`${to}.gz`, gz)
            bytes += gz.byteLength
            savedBytes += raw.byteLength - gz.byteLength
            continue
          }
        }

        writeFileSync(to, raw)
        bytes += raw.byteLength
        continue
      }

      copyFileSync(from, to)
      bytes += statSync(to).size
    }
  }
  if (existsSync(sourceDir)) walk(sourceDir, targetDir)
  return { files, bytes, savedBytes }
}

/**
 * Lay out and sign `<App>.app`: the agent as the executable, Craft beside it.
 * Inside out, as codesign wants: the runtime first, then the bundle, both with
 * the hardened runtime so the same bundle can be notarized.
 */
export function assembleWebviewMacosApp(options: AssembleWebviewMacosAppOptions): { appPath: string, entitlementsPath: string, ignoredPlistKeys: string[], staticViews?: { files: number, bytes: number, savedBytes: number } } {
  const { config } = options
  const run = options.run ?? runBundleCommand
  const identity = options.signingIdentity ?? '-'
  const appPath = join(options.output, `${config.appName}.app`)
  const macos = join(appPath, 'Contents', 'MacOS')
  const resources = join(appPath, 'Contents', 'Resources')
  rmSync(appPath, { recursive: true, force: true })
  mkdirSync(macos, { recursive: true })
  mkdirSync(resources, { recursive: true })

  const executable = join(macos, config.executable)
  const runtime = join(macos, WEBVIEW_RUNTIME_NAME)
  copyFileSync(options.agent, executable)
  copyFileSync(options.runtime, runtime)
  chmodSync(executable, 0o755)
  chmodSync(runtime, 0o755)

  if (options.launcherBundleZst) {
    writeFileSync(join(resources, 'launcher.bundle.js.zst'), options.launcherBundleZst)
  }

  if (options.nativeManifestJson) {
    writeFileSync(join(resources, 'webview-native.json'), options.nativeManifestJson)
  }

  const staticViews = options.staticViewsDir
    ? stageStaticViews(options.staticViewsDir, join(resources, 'views'), options.compressStaticViews !== false)
    : undefined

  let iconFile: string | undefined

  if (config.icon) {
    const icon = resolve(options.root, config.icon)
    if (!existsSync(icon)) throw new Error(`webview.icon does not exist: ${icon}`)

    if (icon.endsWith('.icns')) copyFileSync(icon, join(resources, 'AppIcon.icns'))
    else if (!options.run) {
      const scratch = join(options.output, '.icns-scratch')
      try { buildOptimizedIcns(icon, join(resources, 'AppIcon.icns'), scratch) }
      finally { rmSync(scratch, { recursive: true, force: true }) }
    }
    else makeIcns(icon, join(resources, 'AppIcon.icns'), options.output, run)
    iconFile = 'AppIcon'
  }

  const plist = renderWebviewInfoPlist(config, { iconFile })
  writeFileSync(join(appPath, 'Contents', 'Info.plist'), plist.xml)
  const entitlementsPath = join(options.output, `${config.appName}.entitlements`)
  writeFileSync(entitlementsPath, renderWebviewEntitlements(config, { noJit: options.noJitEntitlements }))

  // Craft runs as a child process but presents itself to Notification Center
  // as the enclosing app. macOS checks both the bundle and the caller's signature.
  run(codesignArgs({ identity, target: runtime, identifier: config.macos?.bundleId ?? config.appId }))
  run(codesignArgs({ identity, target: appPath, entitlements: entitlementsPath }))
  return { appPath, entitlementsPath, ignoredPlistKeys: plist.ignored, ...(staticViews ? { staticViews } : {}) }
}

/**
 * The input to Craft's packaging (`packageApp` from `craft-native`) for a
 * Windows or Linux target, written beside the staged files as
 * `craft-package.json`. On Windows the Craft runtime rides along as an
 * additional file; on Linux it is compiled into the one binary Craft's
 * AppImage, deb and rpm builders take.
 */
export function webviewPackageConfig(config: ResolvedWebviewDesktop, target: DesktopTargetName, staged: { binary: string, additionalFiles?: string[], outDir: string, icon?: string, certificatePassword?: string }): Record<string, unknown> {
  const { platform, architecture } = splitDesktopTarget(target)
  const base = {
    name: config.appName,
    version: config.version,
    ...(config.description ? { description: config.description } : {}),
    ...(config.publisher ? { author: config.publisher } : {}),
    ...(config.homepage ? { homepage: config.homepage } : {}),
    bundleId: config.appId,
    binaryPath: staged.binary,
    ...(staged.icon ? { iconPath: staged.icon } : {}),
    outDir: staged.outDir,
  }

  if (platform === 'win32') {
    return {
      ...base,
      platforms: ['windows'],
      windows: {
        msi: config.windows?.msi ?? true,
        zip: config.windows?.zip ?? true,
        architecture,
        ...(staged.additionalFiles?.length ? { additionalFiles: staged.additionalFiles } : {}),
        ...(config.urlSchemes?.length ? { urlSchemes: config.urlSchemes } : {}),
        ...(config.windows?.certificatePath ? { certificatePath: config.windows.certificatePath, ...(staged.certificatePassword ? { certificatePassword: staged.certificatePassword } : {}) } : {}),
      },
    }
  }

  return {
    ...base,
    platforms: ['linux'],
    linux: {
      packageName: config.linux?.packageName ?? config.slug,
      arch: architecture,
      appImage: config.linux?.appImage ?? true,
      deb: config.linux?.deb ?? true,
      rpm: config.linux?.rpm ?? true,
      categories: config.linux?.categories ?? ['Development'],
      ...(config.urlSchemes?.length ? { urlSchemes: config.urlSchemes } : {}),
      ...(config.linux?.debDependencies ? { debDependencies: config.linux.debDependencies } : {}),
      ...(config.linux?.rpmDependencies ? { rpmDependencies: config.linux.rpmDependencies } : {}),
    },
  }
}

/**
 * Which steps of a target's build need that target's own operating system.
 * Compiling the agent does not: Bun cross-compiles. Everything that makes an
 * installer does.
 */
export function nativeBuildSteps(target: DesktopTargetName): string {
  const { platform } = splitDesktopTarget(target)
  if (platform === 'darwin') return 'The .app is assembled and signed with codesign, notarized with notarytool and imaged with hdiutil: macOS only.'
  if (platform === 'win32') return 'The MSI is built with WiX (candle, light) and signed with signtool: Windows only.'

  return 'The AppImage (appimagetool), deb (dpkg-deb) and rpm (rpmbuild) are built with Linux tools: Linux only.'
}

/** `signtool` arguments that sign one Windows file with a `.pfx`, SHA-256, with a trusted timestamp so the signature outlives the certificate. */
export function signtoolArgs(options: { file: string, certificatePath: string, certificatePassword?: string, timestampUrl?: string }): string[] {
  return [
    'signtool.exe',
    'sign',
    '/f',
    options.certificatePath,
    ...(options.certificatePassword ? ['/p', options.certificatePassword] : []),
    '/fd',
    'SHA256',
    '/tr',
    options.timestampUrl ?? 'http://timestamp.digicert.com',
    '/td',
    'SHA256',
    options.file,
  ]
}

/** `signtool` arguments that verify a Windows Authenticode signature against the default policy with verbose signer details. */
export function signtoolVerifyArgs(file: string): string[] {
  return ['signtool.exe', 'verify', '/pa', '/v', file]
}

/** The file names a release publishes for a target: the one an installed app updates from, and what a person downloads first. */
export function releaseArtifactNames(config: Pick<ResolvedWebviewDesktop, 'appName' | 'version'>, target: DesktopTargetName): { update: string, downloads: string[] } {
  const { platform, architecture } = splitDesktopTarget(target)
  const base = `${config.appName.replace(/[^\w.-]+/g, '-')}-${config.version}-${architecture}`
  // downloads: what a person takes, the usual choice first. On Linux and Windows the first is also what the app updates from.
  if (platform === 'darwin') return { update: `${base}.zip`, downloads: [`${base}.dmg`] }
  if (platform === 'win32') return { update: `${base}.msi`, downloads: [`${base}.msi`] }

  return { update: `${base}.AppImage`, downloads: [`${base}.AppImage`, `${base}.deb`, `${base}.rpm`] }
}

/** What kind of file a release artifact is, by its name: `dmg`, `zip`, `msi`, `appimage`, `deb`, `rpm`. */
export function releaseArtifactFormat(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1).toLowerCase()
}

/**
 * What to say about the identity a Mac build was signed with, when a release
 * could not use it. A build signs with the first identity it finds unless
 * told, and that is often an Apple Development certificate: fine on this Mac,
 * refused by notarization. Nothing when the build was told which to use.
 */
export function signingIdentityNote(identity: string, chosen: boolean): string | undefined {
  // An identity the build was told to use is the developer's call, whatever it is.
  if (chosen) return undefined

  const fix = 'Set DESKTOP_SIGNING_IDENTITY (or pass --identity) to a Developer ID Application certificate to build what a release can notarize; `buddy release:desktop --identity` signs it again otherwise.'
  if (identity === '-') return `Signed ad hoc: it runs on this Mac only. ${fix}`

  return `Signed with the Apple Development certificate found on this Mac: it runs here, and cannot be notarized. ${fix}`
}

/**
 * Sign an assembled `<App>.app` again with another identity: the runtime
 * first, then the bundle with the app's entitlements, as the build does. What
 * a release does to a bundle that was built with a development identity.
 */
export function resignWebviewMacosApp(options: { appPath: string, config: Pick<ResolvedWebviewDesktop, 'macos'>, signingIdentity: string, entitlementsPath?: string, run?: BundleCommand }): void {
  const run = options.run ?? runBundleCommand
  const runtime = join(options.appPath, 'Contents', 'MacOS', WEBVIEW_RUNTIME_NAME)
  if (!existsSync(runtime)) throw new Error(`${options.appPath} has no ${WEBVIEW_RUNTIME_NAME}: it is not a web view app this build made.`)

  const plist = readFileSync(join(options.appPath, 'Contents', 'Info.plist'), 'utf8')
  const identifier = /<key>CFBundleIdentifier<\/key>\s*<string>([a-z0-9.-]+)<\/string>/i.exec(plist)?.[1]
  if (!identifier) throw new Error(`${options.appPath} has no valid CFBundleIdentifier in its Info.plist.`)

  let entitlements = options.entitlementsPath

  if (!entitlements || !existsSync(entitlements)) {
    entitlements = join(dirname(options.appPath), `${basename(options.appPath, '.app')}.entitlements`)
    writeFileSync(entitlements, renderWebviewEntitlements(options.config))
  }

  run(codesignArgs({ identity: options.signingIdentity, target: runtime, identifier }))
  run(codesignArgs({ identity: options.signingIdentity, target: options.appPath, entitlements }))
}

/**
 * Why a version must not be published over what a channel already serves, or
 * nothing when it may. A feed that went backwards, or served two different
 * builds under one version, would leave installed apps unable to tell which
 * they have.
 */
export function releaseVersionProblem(version: string, published: string | null | undefined, compare: (left: string, right: string) => number): string | undefined {
  if (!published) return undefined

  const order = compare(version, published)
  if (order === 0) return `${version} is already published. Bump the version; a published build is never replaced under the same number.`
  if (order < 0) return `${published} is already published, which is newer than ${version}.`

  return undefined
}

/** `webview.agent.components`, as absolute directories, in the order the config lists them. */
export function resolveWebviewComponents(root: string, components: readonly string[] | undefined): string[] {
  return (components ?? []).map(directory => resolve(root, directory))
}

/**
 * The script `buddy build:desktop` runs to render an app's views to static
 * files. It hands stx the same component directories, in the same order, as
 * the server `buddy dev:desktop` starts.
 */
export function renderViewsBuildScript(options: { appName: string, root: string, viewsDir: string, outDir: string, components?: readonly string[], spa?: boolean }): string {
  const pages = relative(options.root, options.viewsDir)
  const site = {
    name: options.appName,
    url: 'http://127.0.0.1',
    pagesDir: pages,
    outDir: options.outDir,
    publicDir: join(pages, 'public'),
    ...webviewComponentDirs(resolveWebviewComponents(options.root, options.components)),
    ...(options.spa === false ? { spa: false } : {}),
    sitemap: false,
    robots: false,
  }
  return `// Written by buddy build:desktop. Do not edit.
import { buildStaticSite } from '@stacksjs/stx'

await buildStaticSite(${JSON.stringify(site, null, 2)})
`
}
