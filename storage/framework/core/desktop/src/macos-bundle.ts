import type { DesktopAgentManifest } from './agent-launcher'
import type { MacosDistribution, ResolvedMacosDesktop } from './macos-app'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { AGENT_MANIFEST } from './agent-launcher'
import { buildOptimizedIcns } from './home-app'
import { ICONSET_SIZES, RESERVED_RESOURCES, renderHostConfig, renderMacosEntitlements, renderMacosHostEntitlements, renderMacosInfoPlist, renderPrivacyManifest } from './macos-app'

/** The AppKit host's name inside `Contents/MacOS` when an agent launcher is the executable. */
export const AGENT_HOST_EXECUTABLE = 'craft-runtime'

export interface MacosAgentBundle {
  /** The compiled agent launcher (a Home or Bun executable), which becomes the app's executable. */
  launcher: string
  /** Optional zstd-compressed sibling bundle (`Contents/Resources/launcher.bundle.js.zst`) for `home-app`. */
  launcherBundleZst?: Uint8Array
  /** Runtime used for the agent launcher (`home-app` or `bun`). */
  runtime?: 'home-app' | 'bun'
  /** Version of `home-app` when `runtime === 'home-app'`. */
  homeAppVersion?: string
  /** What the launcher reads at start; `host`, `nativeBundle`, `staticDir` and `resources` are rewritten to the bundle's own copies. */
  manifest: Omit<DesktopAgentManifest, 'host' | 'nativeBundle'>
}

export type BundleCommand = (args: string[]) => void

export const runBundleCommand: BundleCommand = (args) => {
  const result = Bun.spawnSync(args, { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0)
    throw new Error(`${args[0]} ${args.slice(1).join(' ')} exited with ${result.exitCode}: ${result.stderr.toString().trim() || result.stdout.toString().trim()}`)
}

export interface AssembleMacosAppOptions {
  config: ResolvedMacosDesktop
  /** The project root, which `config.icon` is relative to. */
  root: string
  /** Craft's AppKit host executable. */
  host: string
  /** The compiled stx screens (one JavaScript file). */
  nativeBundle: string
  /** The directory that will hold `<appName>.app` and its entitlements. */
  output: string
  distribution: MacosDistribution
  /** A `.provisionprofile`, embedded for the Mac App Store. */
  provisioningProfile?: string
  /** A codesign identity (name or hash). `-` (default) signs ad hoc. A `developer-id` build names a Developer ID Application certificate. */
  signingIdentity?: string
  /** Look for the identity in this keychain file only. */
  keychain?: string
  /** Sign without the sandbox, so a development run reads the login Keychain without a provisioning profile. A `developer-id` build never has it. */
  unsandboxed?: boolean
  /** `macos.agent`: the launcher and its manifest. The host then sits beside the launcher as `craft-runtime`. */
  agent?: MacosAgentBundle
  /**
   * Let a `developer-id` build be signed ad hoc: a release rehearsal
   * (`release:desktop --dry-run`) on a Mac without the certificate. The
   * bundle is laid out as the release would be, and no other Mac opens it.
   */
  rehearsal?: boolean
  run?: BundleCommand
}

export interface BundledMacosAsset {
  /** Path relative to `Contents/Resources`, POSIX-normalized (`sprites/knight.png`). */
  path: string
  bytes: number
  sha256: string
}

export interface AssembledMacosApp {
  appPath: string
  entitlementsPath: string
  /** Info.plist keys the app declared that the build owns, and so ignored. */
  ignoredPlistKeys: string[]
  /** What was left out and why, for the build to print. */
  notes: string[]
  /** Deterministic sorted inventory of staged `macos.assets` files inside `Contents/Resources`. */
  bundledAssets: BundledMacosAsset[]
}

const FORBIDDEN_BUNDLE_RESOURCE_PATTERN = /(?:^|\/)(?:\.env(?:\.keys(?:\.[^/]+)?|\.local|\.[^/]+\.local)?|id_(?:rsa|dsa|ecdsa|ed25519))$|\.(?:p8|p12|pfx|jks|keystore)$/i

function isAllowedBundleResourcePath(sourcePath: string): boolean {
  return !FORBIDDEN_BUNDLE_RESOURCE_PATTERN.test(sourcePath.replace(/\\/g, '/'))
}

function assertPathWithinRoot(rootReal: string, source: string, label: string): void {
  const targetReal = realpathSync(source)
  if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`))
    throw new Error(`${label} escapes the project root: ${source}`)

  const stat = lstatSync(targetReal)

  if (stat.isDirectory()) {
    for (const entry of readdirSync(targetReal)) {
      const child = join(targetReal, entry)
      if (!isAllowedBundleResourcePath(child)) continue

      assertPathWithinRoot(rootReal, child, `${label}/${entry}`)
    }
  }
}

function collectBundledAssets(resourcesRoot: string, target: string, entries: BundledMacosAsset[]): void {
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return

  if (stat.isDirectory()) {
    for (const entry of readdirSync(target).sort())
      collectBundledAssets(resourcesRoot, join(target, entry), entries)
    return
  }

  if (stat.isFile()) {
    const bytes = readFileSync(target)
    entries.push({
      path: relative(resourcesRoot, target).replace(/\\/g, '/'),
      bytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
  }
}

/**
 * Ensure staged `Contents/Resources/` trees are world-readable/traversable so
 * `mkdtempSync` (`0o700`) or private (`0o600`) inputs never fail verification
 * or runtime reads when macOS Installer installs the bundle as `root:wheel`.
 */
function ensureBundleTreeReadable(target: string): void {
  const stat = lstatSync(target)
  if (stat.isSymbolicLink()) return

  if (stat.isDirectory()) {
    chmodSync(target, 0o755)
    for (const entry of readdirSync(target))
      ensureBundleTreeReadable(join(target, entry))
    return
  }

  if (stat.isFile())
    chmodSync(target, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644)
}

/** A `.icns` from a square PNG: compact Retina PNG chunks by default, or `iconutil` when a custom runner is injected. */
export function makeIcns(png: string, output: string, scratch: string, run: BundleCommand = runBundleCommand): void {
  if (run === runBundleCommand) {
    const iconScratch = join(scratch, 'icon-opt-scratch')
    rmSync(iconScratch, { recursive: true, force: true })

    try {
      buildOptimizedIcns(png, output, iconScratch)
      return
    }
    finally {
      rmSync(iconScratch, { recursive: true, force: true })
    }
  }

  const iconset = join(scratch, 'AppIcon.iconset')
  rmSync(iconset, { recursive: true, force: true })
  mkdirSync(iconset, { recursive: true })
  for (const { file, pixels } of ICONSET_SIZES) run(['sips', '-z', String(pixels), String(pixels), png, '--out', join(iconset, file)])
  run(['iconutil', '-c', 'icns', iconset, '-o', output])
  rmSync(iconset, { recursive: true, force: true })
}

/**
 * Lay out and sign the `.app`: the host as the executable, the compiled
 * screens and host settings in Resources, then `codesign` with the entitlements
 * for the chosen distribution. The same function builds the development app,
 * the Developer ID app and the Mac App Store app, so what runs locally is what ships.
 */
export function assembleMacosApp(options: AssembleMacosAppOptions): AssembledMacosApp {
  const run = options.run ?? runBundleCommand
  const { config } = options
  const notes: string[] = []
  const appPath = join(options.output, `${config.appName}.app`)
  const contents = join(appPath, 'Contents')
  const macos = join(contents, 'MacOS')
  const resources = join(contents, 'Resources')
  rmSync(appPath, { recursive: true, force: true })
  mkdirSync(macos, { recursive: true })
  mkdirSync(resources, { recursive: true })

  const isRouteBundleDir = lstatSync(options.nativeBundle).isDirectory()
  const nativeBundleResource = isRouteBundleDir ? 'native-screens' : 'native-screen.js'

  if (options.agent) {
    if (!config.agent) throw new Error('An agent launcher was given for an app whose config has no macos.agent')
    // The launcher is the executable, so the app's identity (its permissions,
    // its Dock icon) is the bundle's; the host it spawns from inside the bundle
    // reads craft-app.json from the same Resources.
    copyFileSync(options.agent.launcher, join(macos, config.executable))
    copyFileSync(options.host, join(macos, AGENT_HOST_EXECUTABLE))
    chmodSync(join(macos, AGENT_HOST_EXECUTABLE), 0o755)
    const manifest: DesktopAgentManifest = { ...options.agent.manifest, host: `../MacOS/${AGENT_HOST_EXECUTABLE}`, nativeBundle: nativeBundleResource }

    if (options.agent.manifest.staticDir) {
      const webDir = join(resources, 'web')
      cpSync(options.agent.manifest.staticDir, webDir, { recursive: true, filter: isAllowedBundleResourcePath })
      ensureBundleTreeReadable(webDir)
      manifest.staticDir = 'web'
    }

    if (options.agent.manifest.resources) {
      for (const [name, source] of Object.entries(options.agent.manifest.resources)) {
        if (!name || name === '.' || name === '..' || name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0'))
          throw new Error(`Invalid macos.agent.resources name "${name}": must be a single path segment inside Contents/Resources`)
        if (!existsSync(source)) throw new Error(`macos.agent.resources.${name} does not exist: ${source}`)
        if (!isAllowedBundleResourcePath(source) || !isAllowedBundleResourcePath(name))
          throw new Error(`macos.agent.resources.${name} points to private key or local env material that cannot be bundled into an app`)

        const resourceTarget = resolve(resources, name)
        if (!resourceTarget.startsWith(`${resolve(resources)}/`))
          throw new Error(`Invalid macos.agent.resources target outside Contents/Resources: ${name}`)

        cpSync(source, resourceTarget, { recursive: true, dereference: true, filter: isAllowedBundleResourcePath })
        ensureBundleTreeReadable(resourceTarget)
      }

      manifest.resources = Object.fromEntries(Object.keys(options.agent.manifest.resources).map(name => [name, name]))
    }

    writeFileSync(join(resources, AGENT_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)

    if (options.agent.launcherBundleZst) {
      const bundlePath = join(resources, 'launcher.bundle.js.zst')
      writeFileSync(bundlePath, options.agent.launcherBundleZst)
      chmodSync(bundlePath, 0o644)
    }
  }
  else {
    copyFileSync(options.host, join(macos, config.executable))
  }

  chmodSync(join(macos, config.executable), 0o755)

  if (isRouteBundleDir) {
    const routesTarget = join(resources, 'native-screens')
    cpSync(options.nativeBundle, routesTarget, { recursive: true })
    ensureBundleTreeReadable(routesTarget)
  }
  else {
    copyFileSync(options.nativeBundle, join(resources, 'native-screen.js'))
  }

  writeFileSync(join(resources, 'craft-app.json'), renderHostConfig(config, options.distribution))
  writeFileSync(join(resources, 'PrivacyInfo.xcprivacy'), renderPrivacyManifest(config))

  const bundledAssets: BundledMacosAsset[] = []

  if (config.assets && Object.keys(config.assets).length > 0) {
    const rootReal = realpathSync(resolve(options.root))
    const resourcesReal = resolve(resources)
    const agentResourceNames = new Set(Object.keys(options.agent?.manifest.resources ?? {}))

    for (const name of Object.keys(config.assets).sort()) {
      const configuredPath = config.assets[name]!
      if (!/^[\w-][\w.-]*$/.test(name) || RESERVED_RESOURCES.has(name) || agentResourceNames.has(name))
        throw new Error(`Invalid macos.assets name "${name}": must be a single non-reserved path segment inside Contents/Resources`)
      if (!configuredPath.trim())
        throw new Error(`macos.assets.${name} must be a non-empty path`)

      const source = resolve(options.root, configuredPath)
      if (!existsSync(source))
        throw new Error(`macos.assets.${name} does not exist: ${source}`)
      if (!isAllowedBundleResourcePath(source) || !isAllowedBundleResourcePath(name))
        throw new Error(`macos.assets.${name} points to private key or local env material that cannot be bundled into an app`)

      assertPathWithinRoot(rootReal, source, `macos.assets.${name}`)
      const assetTarget = resolve(resources, name)
      if (!assetTarget.startsWith(`${resourcesReal}${sep}`))
        throw new Error(`Invalid macos.assets target outside Contents/Resources: ${name}`)

      cpSync(source, assetTarget, { recursive: true, dereference: true, filter: isAllowedBundleResourcePath })
      ensureBundleTreeReadable(assetTarget)
      collectBundledAssets(resources, assetTarget, bundledAssets)
    }

    bundledAssets.sort((a, b) => a.path.localeCompare(b.path))
  }

  let iconFile: string | undefined

  if (config.icon) {
    const icon = resolve(options.root, config.icon)
    if (!existsSync(icon)) throw new Error(`macos.icon does not exist: ${icon}`)

    if (icon.endsWith('.icns')) copyFileSync(icon, join(resources, 'AppIcon.icns'))
    else makeIcns(icon, join(resources, 'AppIcon.icns'), options.output, run)
    iconFile = 'AppIcon'
  }
  else notes.push('No macos.icon: the app has the generic icon, which the Mac App Store rejects.')

  const plist = renderMacosInfoPlist(config, { iconFile })
  writeFileSync(join(contents, 'Info.plist'), plist.xml)

  if (options.distribution === 'app-store') {
    if (!options.provisioningProfile) throw new Error('A Mac App Store build needs a provisioning profile')

    const embedded = join(contents, 'embedded.provisionprofile')
    copyFileSync(options.provisioningProfile, embedded)
    // copyFileSync keeps the source's mode, and a downloaded profile is kept
    // private (0600) like any credential. A 0600 file inside the bundle is
    // installed unreadable to everyone but root, which App Store Connect refuses
    // with error 90255 because the code signature then cannot be verified.
    chmodSync(embedded, 0o644)
  }

  const identity = options.signingIdentity || '-'
  if (options.distribution === 'developer-id' && identity === '-' && !options.rehearsal)
    throw new Error('A Developer ID build needs a Developer ID Application identity: Gatekeeper refuses an ad hoc signature on every other Mac.')
  // A Developer ID app replaces its own bundle to update, which the sandbox forbids.
  const signed = options.unsandboxed || options.distribution === 'developer-id' ? { ...config, sandbox: false } : config
  const entitlementsPath = join(options.output, `${config.appName}.entitlements`)
  writeFileSync(entitlementsPath, renderMacosEntitlements(signed, options.distribution))
  const hostEntitlements = join(options.output, `${config.appName}.host.entitlements`)
  if (options.agent) writeFileSync(hostEntitlements, renderMacosHostEntitlements(signed, options.distribution))
  run(['plutil', '-lint', join(contents, 'Info.plist'), join(resources, 'PrivacyInfo.xcprivacy'), entitlementsPath, ...(options.agent ? [hostEntitlements] : [])])

  if (options.agent) {
    // Nested code is signed before the bundle that seals it.
    run([
      'codesign', '--force', '--options', 'runtime', ...(identity === '-' ? [] : ['--timestamp']),
      '--entitlements', hostEntitlements, ...(options.keychain ? ['--keychain', options.keychain] : []), '--sign', identity, join(macos, AGENT_HOST_EXECUTABLE),
    ])
  }

  run([
    'codesign', '--force', '--options', 'runtime', ...(identity === '-' ? [] : ['--timestamp']),
    '--entitlements', entitlementsPath, ...(options.keychain ? ['--keychain', options.keychain] : []), '--sign', identity, appPath,
  ])
  run(['codesign', '--verify', '--deep', '--strict', appPath])
  return { appPath, entitlementsPath, ignoredPlistKeys: plist.ignored, notes, bundledAssets }
}

/**
 * The first "Apple Development" identity in `security find-identity -v -p codesigning`
 * output, by its hash (a name can be shared by two certificates).
 */
export function parseDevelopmentIdentity(output: string): string | undefined {
  for (const line of output.split('\n')) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"Apple Development:/.exec(line)
    if (match) return match[1]
  }

  return undefined
}

/**
 * The first "Developer ID Application" identity in `security find-identity -v
 * -p codesigning` output, by its hash: what a `developer-id` build is signed
 * with when it was not told which.
 */
export function parseDeveloperIdIdentity(output: string): string | undefined {
  for (const line of output.split('\n')) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"Developer ID Application:/.exec(line)
    if (match) return match[1]
  }

  return undefined
}

export function findDeveloperIdIdentity(read: () => string = () => Bun.spawnSync(['security', 'find-identity', '-v', '-p', 'codesigning'], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString()): string | undefined {
  try { return parseDeveloperIdIdentity(read()) }
  catch { return undefined }
}

/**
 * What `buddy build:desktop` writes beside a `macos` app
 * (`<App>.build.json`): what was built, from which commit, for whom. A release
 * reads it to refuse a bundle built for development, from another commit, or
 * at another version than the config now says.
 */
export interface MacosBuildRecord {
  appName: string
  bundleId: string
  version: string
  buildNumber: string
  url: string | null
  standalone?: boolean
  agent: boolean
  runtime?: 'home-app' | 'bun'
  homeAppVersion?: string
  webkit: boolean
  audio?: boolean
  media?: boolean
  notifications?: boolean
  maps?: boolean
  host: { key: string, sha256: string }
  assets?: BundledMacosAsset[]
  signedWith: string
  sandboxed: boolean
  distribution: MacosDistribution
  /** Whether the host was built with Craft's updater, and `craft-app.json` carries `updates`. */
  updater: boolean
  /** A Node architecture id: the machine the host was compiled on. */
  architecture: string
  /** The full commit the build came out of; null outside a Git checkout. */
  sourceRevision: string | null
}

export function macosBuildRecordFile(output: string, appName: string): string {
  return join(output, `${appName}.build.json`)
}

/** The record of the last build, or null when there is none or it predates the fields a release needs. */
export function readMacosBuildRecord(output: string, appName: string): MacosBuildRecord | null {
  const file = macosBuildRecordFile(output, appName)
  if (!existsSync(file)) return null

  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as Partial<MacosBuildRecord>
    return typeof record.version === 'string' && typeof record.distribution === 'string' && typeof record.architecture === 'string' ? record as MacosBuildRecord : null
  }
  catch {
    return null
  }
}

/**
 * The identity a development build is signed with, when the machine has one.
 *
 * Ad hoc signing gives every rebuild a new code hash, and a Keychain item's
 * access list trusts the code that wrote it: the next launch of a rebuilt app
 * stops on a "wants to use your confidential information" prompt, with no
 * window until someone answers it. A stable certificate keeps the app's
 * designated requirement the same across rebuilds, so the item stays trusted.
 */
export function findDevelopmentIdentity(read: () => string = () => Bun.spawnSync(['security', 'find-identity', '-v', '-p', 'codesigning'], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString()): string | undefined {
  try { return parseDevelopmentIdentity(read()) }
  catch { return undefined }
}
