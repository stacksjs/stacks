import type { CLI, DesktopLauncherConfig } from '@stacksjs/types'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import type { ResolvedMacosDesktop, ResolvedWebviewDesktop } from '@stacksjs/desktop-build'
import { assertNoUndecryptedEnvValues, isEncryptedValue } from '@stacksjs/env'
import { projectPath, storagePath } from '@stacksjs/path'
import { appStoreConnectKeyLocations } from '../app-store-connect'
import {
  AppleProvisioningError,
  diagnoseAppleApiError,
  enrichProvisioningReport,
  evaluateExpiry,
  inspectProvisioningProfilePlist,
} from '../apple-provisioning'
import { resultFailed } from '../result'

interface AppleDesktopOptions {
  appName?: string
  bundleId?: string
  teamId?: string
  appVersion?: string
  buildNumber?: string
  minimumMacos?: string
  category?: string
  appSigningIdentity?: string
  installerSigningIdentity?: string
  provisioningProfile?: string
  apiKeyId?: string
  apiIssuerId?: string
  apiKeyPath?: string
  icon?: string
  skipBuild?: boolean
  sandboxCheck?: boolean
  validateOnly?: boolean
  packageOnly?: boolean
  plan?: boolean
  apply?: boolean
  capabilities?: string
  appCertificateCsr?: string
  installerCertificateCsr?: string
  profileName?: string
  output?: string
  commonName?: string
  universal?: boolean
  craftArm64?: string
  craftX64?: string
  keychain?: string
  testflight?: string
  testers?: string
  whatsNew?: string
  app?: string
}

export interface AppleDesktopConfig {
  appName: string
  bundleId: string
  teamId: string
  version: string
  buildNumber: string
  minimumMacos: string
  category: string
  appSigningIdentity: string
  installerSigningIdentity: string
  provisioningProfile: string
  apiKeyId: string
  apiIssuerId: string
  apiKeyPath: string
  icon?: string
  /**
   * Ship one arm64 + x86_64 binary instead of the build machine's own
   * architecture. Needs a thin Craft runtime for each, from the same Craft
   * revision; the launcher is cross-compiled by Bun.
   */
  universal?: boolean
  craftArm64?: string
  craftX64?: string
  /**
   * Find the signing identities in this keychain file only, instead of the
   * user's search list. Signing then needs neither an import into the login
   * keychain nor a change to the search list - which matters on a developer
   * machine as much as on a runner (stacksjs/stacks#2199).
   */
  keychain?: string
}

const REQUIRED_TOOLS = ['codesign', 'security', 'productbuild', 'pkgutil', 'xcrun']

function env(name: string): string {
  return process.env[name]?.trim() || ''
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/** The project's native macOS app, from config/desktop.ts, or null. */
async function nativeAppleConfig(): Promise<ResolvedMacosDesktop | null> {
  const { loadMacosDesktop } = await import('@stacksjs/desktop-build')
  return loadMacosDesktop(projectPath(), packageMetadata().version)
}

/**
 * The project's web view app, from config/desktop.ts, or null, resolved as the
 * Store build sees it: `DESKTOP_DISTRIBUTION=app-store`, so without its updater
 * and with `appStore.version` over its own.
 */
async function webviewAppleConfig(): Promise<ResolvedWebviewDesktop | null> {
  const { loadDesktopConfig, resolveWebviewDesktop } = await import('@stacksjs/desktop-build')
  const config = (await loadDesktopConfig(projectPath()))?.webview
  return config ? resolveWebviewDesktop(config, packageMetadata().version, { ...process.env, DESKTOP_DISTRIBUTION: 'app-store' }) : null
}

function packageMetadata(): { name: string, version: string } {
  const packageJson = JSON.parse(readFileSync(projectPath('package.json'), 'utf8')) as { name?: string, version?: string }
  return {
    name: packageJson.name || 'Stacks',
    version: packageJson.version || '0.1.0',
  }
}

/**
 * Flags, then the environment, then `config/desktop.ts` (`macos`), then the
 * framework's defaults. A project that declares its native app there never
 * needs the Apple variables for what is not secret: the name, bundle id, team,
 * version, category and icon.
 */
export function resolveAppleDesktopConfig(options: AppleDesktopOptions = {}, native?: ResolvedMacosDesktop | null, launcher?: DesktopLauncherConfig, webview?: ResolvedWebviewDesktop | null): AppleDesktopConfig {
  const metadata = packageMetadata()
  const provisioningProfile = options.provisioningProfile || env('APPLE_PROVISIONING_PROFILE')
  const apiKeyId = options.apiKeyId || env('APP_STORE_CONNECT_API_KEY_ID') || env('APP_STORE_CONNECT_KEY_ID')
  const apiIssuerId = options.apiIssuerId || env('APP_STORE_CONNECT_API_ISSUER_ID') || env('APP_STORE_CONNECT_ISSUER_ID')
  const explicitKeyPath = options.apiKeyPath || env('APP_STORE_CONNECT_API_KEY_PATH') || env('APP_STORE_CONNECT_PRIVATE_KEY_PATH')
  const discoveredKeyPath = !explicitKeyPath && apiKeyId && /^[A-Za-z0-9]+$/.test(apiKeyId) && !env('APP_STORE_CONNECT_API_KEY') && !env('APP_STORE_CONNECT_PRIVATE_KEY')
    ? appStoreConnectKeyLocations(apiKeyId, process.env, projectPath()).find(candidate => existsSync(candidate)) || ''
    : ''
  const apiKeyPath = explicitKeyPath || discoveredKeyPath
  const craftArm64 = options.craftArm64 || env('CRAFT_BIN_ARM64')
  const craftX64 = options.craftX64 || env('CRAFT_BIN_X64')
  const keychain = options.keychain || env('APPLE_KEYCHAIN')
  return {
    appName: options.appName || env('APPLE_APP_NAME') || native?.appName || launcher?.appName || webview?.appName || env('APP_NAME') || metadata.name,
    bundleId: options.bundleId || env('APPLE_BUNDLE_ID') || native?.bundleId || launcher?.bundleId || webview?.appStore?.bundleId || webview?.macos?.bundleId || webview?.appId || '',
    teamId: options.teamId || env('APPLE_TEAM_ID') || native?.teamId || launcher?.appStore?.teamId || webview?.appStore?.teamId || '',
    version: options.appVersion || env('APPLE_APP_VERSION') || native?.version || launcher?.appStore?.version || webview?.version || metadata.version,
    buildNumber: options.buildNumber || env('APPLE_BUILD_NUMBER') || (native ? native.buildNumber : '') || env('GITHUB_RUN_NUMBER') || String(Math.floor(Date.now() / 1000)),
    minimumMacos: options.minimumMacos || env('APPLE_MINIMUM_MACOS') || native?.minimumSystemVersion || launcher?.appStore?.minimumSystemVersion || webview?.macos?.minimumSystemVersion || '13.0',
    category: options.category || env('APPLE_APP_CATEGORY') || native?.category || launcher?.appStore?.category || webview?.macos?.category || 'public.app-category.productivity',
    appSigningIdentity: options.appSigningIdentity || env('APPLE_APP_SIGNING_IDENTITY'),
    installerSigningIdentity: options.installerSigningIdentity || env('APPLE_INSTALLER_SIGNING_IDENTITY'),
    provisioningProfile: provisioningProfile ? resolve(provisioningProfile) : '',
    apiKeyId,
    apiIssuerId,
    apiKeyPath: apiKeyPath ? resolve(apiKeyPath) : '',
    icon: options.icon || env('APPLE_APP_ICON') || (native?.icon ? projectPath(native.icon) : launcher?.appStore?.icon ? projectPath(launcher.appStore.icon) : undefined),
    universal: Boolean(options.universal) || env('APPLE_UNIVERSAL') === 'true',
    craftArm64: craftArm64 ? resolve(craftArm64) : undefined,
    craftX64: craftX64 ? resolve(craftX64) : undefined,
    keychain: keychain ? resolve(keychain) : undefined,
  }
}

/**
 * The App Store Connect key as a `.p8` file, from `APP_STORE_CONNECT_API_KEY`
 * when no path was given.
 *
 * The key is a secret, so the place for it is an encrypted `.env.production`
 * value, which is what the reusable workflow already does with its secret of the
 * same name. `altool` and ts-pantry both want a file, and `altool` only finds one
 * named `AuthKey_<id>.p8`, so the value is written once into a private temporary
 * directory under that name and removed when the process ends. A value that went
 * through a dotenv file keeps its line breaks as a literal `\n`; both spellings
 * are accepted.
 */
export function withApiKeyFile(config: AppleDesktopConfig): AppleDesktopConfig {
  assertNoUndecryptedEnvValues(process.env, [
    'APP_STORE_CONNECT_API_KEY',
    'APP_STORE_CONNECT_PRIVATE_KEY',
    'APP_STORE_CONNECT_API_KEY_ID',
    'APP_STORE_CONNECT_KEY_ID',
    'APP_STORE_CONNECT_API_ISSUER_ID',
    'APP_STORE_CONNECT_ISSUER_ID',
    'APP_STORE_CONNECT_API_KEY_PATH',
    'APP_STORE_CONNECT_PRIVATE_KEY_PATH',
  ], { context: 'Apple desktop' })
  if (isEncryptedValue(config.apiKeyId) || isEncryptedValue(config.apiIssuerId) || isEncryptedValue(config.apiKeyPath))
    throw new Error('Apple desktop: App Store Connect credentials are still encrypted (missing or wrong DOTENV_PRIVATE_KEY_PRODUCTION / DOTENV_PRIVATE_KEY). Decrypt the environment before running this step.')

  const pem = (env('APP_STORE_CONNECT_API_KEY') || env('APP_STORE_CONNECT_PRIVATE_KEY')).replaceAll('\\n', '\n')
  if (config.apiKeyPath || !pem || !config.apiKeyId) return config
  if (!pem.includes('-----BEGIN PRIVATE KEY-----'))
    throw new Error('APP_STORE_CONNECT_API_KEY must hold the PEM text of the .p8 key')

  const directory = mkdtempSync(join(tmpdir(), 'apple-api-key-'))
  const apiKeyPath = join(directory, `AuthKey_${config.apiKeyId}.p8`)
  writeFileSync(apiKeyPath, `${pem}\n`, { mode: 0o600 })
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return

    cleaned = true
    try { rmSync(directory, { recursive: true, force: true }) }
    catch {}
  }
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup()
    if (process.listenerCount(signal) === 0)
      process.kill(process.pid, signal)
  }
  process.once('exit', cleanup)
  process.once('SIGINT', () => onSignal('SIGINT'))
  process.once('SIGTERM', () => onSignal('SIGTERM'))
  return { ...config, apiKeyPath }
}

export function validateAppleDesktopConfig(config: AppleDesktopConfig, includeApi = true): string[] {
  const errors: string[] = []
  if (process.platform !== 'darwin') errors.push('Mac App Store packaging must run on macOS')
  if (!config.appName) errors.push('APPLE_APP_NAME or --app-name is required')
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]+$/.test(config.bundleId)) errors.push('APPLE_BUNDLE_ID must be a reverse-DNS bundle identifier')
  if (!/^[A-Z0-9]{10}$/.test(config.teamId)) errors.push('APPLE_TEAM_ID must be the 10-character Apple Developer team ID')
  if (!/^\d+(?:\.\d+){0,2}$/.test(config.version)) errors.push('The marketing version must contain one to three numeric components')
  if (!/^[A-Za-z0-9.-]+$/.test(config.buildNumber)) errors.push('The build number must contain only letters, numbers, periods, and hyphens')
  // Resolved against App Store Connect by `desktop:apple publish`; anywhere
  // else it would reach Info.plist as the literal word.
  if (config.buildNumber === 'next') errors.push('--build-number next is resolved by desktop:apple publish; give desktop:apple package a number')
  if (!config.appSigningIdentity) errors.push('APPLE_APP_SIGNING_IDENTITY is required')
  if (!config.installerSigningIdentity) errors.push('APPLE_INSTALLER_SIGNING_IDENTITY is required')
  if (!config.provisioningProfile || !existsSync(config.provisioningProfile)) errors.push('APPLE_PROVISIONING_PROFILE must point to an existing .provisionprofile file')
  if (config.icon && !existsSync(resolve(config.icon))) errors.push(`Apple app icon does not exist: ${config.icon}`)
  // Both have defaults, so a wrong value here is not a missing one - it reaches
  // Info.plist and comes back as an App Store rejection rather than a build
  // error (stacksjs/stacks#2199).
  if (!/^\d+(?:\.\d+){0,2}$/.test(config.minimumMacos)) errors.push('APPLE_MINIMUM_MACOS must be a macOS version such as 13.0')
  if (!isAppleCategory(config.category)) errors.push('APPLE_APP_CATEGORY must be an Apple LSApplicationCategoryType such as public.app-category.productivity')

  if (includeApi) {
    if (!config.apiKeyId) errors.push('APP_STORE_CONNECT_API_KEY_ID is required')
    if (!config.apiIssuerId) errors.push('APP_STORE_CONNECT_API_ISSUER_ID is required')
    if (!config.apiKeyPath || !existsSync(config.apiKeyPath)) errors.push('APP_STORE_CONNECT_API_KEY_PATH must point to an existing .p8 file, or APP_STORE_CONNECT_API_KEY hold its text')
  }

  if (config.universal) {
    // Named up front rather than discovered after the host build and two
    // launcher compiles: a universal app needs both Craft slices, and they have
    // to be native binaries, not the dev wrapper script `CRAFT_BIN` can name.
    for (const [variable, path] of [['CRAFT_BIN_ARM64', config.craftArm64], ['CRAFT_BIN_X64', config.craftX64]] as const) {
      if (!path || !existsSync(path)) errors.push(`${variable} must point to a native Craft runtime for a universal build`)
      else if (readFileSync(path).subarray(0, 2).toString() === '#!') errors.push(`${variable} points at a script, not a native Craft runtime: ${path}`)
    }
  }

  for (const tool of config.universal ? [...REQUIRED_TOOLS, 'lipo'] : REQUIRED_TOOLS) {
    if (!Bun.which(tool)) errors.push(`Required Apple command is unavailable: ${tool}`)
  }

  return errors
}

/** Every file inside a `.app`, relative to it and POSIX-separated. */
function bundleFiles(appPath: string): string[] {
  const walk = (dir: string, prefix: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      return entry.isDirectory() ? walk(join(dir, entry.name), relative) : [relative]
    })

  return walk(appPath, '')
}

/**
 * Whether a string is shaped like an `LSApplicationCategoryType`.
 *
 * The SHAPE, not membership of a list. Apple's set changes and games carry
 * their own subcategories (`public.app-category.action-games`), so a hard-coded
 * list here would reject a legitimate value the day Apple adds one - a worse
 * failure than the one it prevents. What this catches is the actual mistake:
 * free text like `Productivity`, which App Store Connect rejects on upload
 * after everything has been built and signed.
 */
export function isAppleCategory(value: string): boolean {
  return /^public\.app-category\.[a-z][a-z0-9-]*$/.test(value)
}

/**
 * Store-rejection preflight over a built `.app` bundle's file list
 * (stacksjs/stacks#2199).
 *
 * Every one of these is a real rejection reason, and every one of them is
 * cheaper to find here than after an upload: App Review answers hours or days
 * later, and the message names a rule rather than a file.
 *
 * A pure function of the paths so it can be tested without building a bundle -
 * and this repository cannot build a signed one at all until the platform
 * identities exist (#2062).
 *
 * `paths` are relative to the `.app` directory, POSIX-separated.
 */
export function storeRejectionFindings(paths: readonly string[], executable = 'stacks-desktop'): string[] {
  const findings: string[] = []
  const has = (path: string): boolean => paths.includes(path)

  // The layout Apple requires. A bundle missing any of these is not a bundle.
  for (const required of ['Contents/Info.plist', `Contents/MacOS/${executable}`, 'Contents/embedded.provisionprofile']) {
    if (!has(required)) findings.push(`missing required bundle file: ${required}`)
  }

  for (const path of paths) {
    // Finder and archive debris. `.DS_Store` in particular rides along in any
    // bundle assembled by copying a directory, and is an automatic rejection.
    const base = path.split('/').pop() ?? ''
    if (base === '.DS_Store' || path.startsWith('__MACOSX/') || base.startsWith('._'))
      findings.push(`forbidden file in the bundle: ${path}`)

    // Nested code has to live where codesign will find and seal it. Anything
    // executable outside these directories is unsigned nested code, which is
    // the rejection that is hardest to diagnose from Apple's wording.
    if (/\.(?:dylib|so|framework|app|xpc)$/.test(path)) {
      const allowed = path.startsWith('Contents/Frameworks/')
        || path.startsWith('Contents/MacOS/')
        || path.startsWith('Contents/XPCServices/')
        || path.startsWith('Contents/PlugIns/')
      if (!allowed) findings.push(`nested code outside a signed location: ${path}`)
    }

    // Everything under Resources is data. An executable there is not sealed
    // the way code is, and Apple rejects it.
    if (path.startsWith('Contents/Resources/') && /\.(?:sh|command|dylib|so)$/.test(path))
      findings.push(`executable content under Resources: ${path}`)
  }

  return findings
}

export function renderInfoPlist(config: AppleDesktopConfig, executable = 'stacks-desktop', extra = ''): string {
  const iconEntry = config.icon
    ? '\n  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>'
    : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>${xml(config.appName)}</string>
  <key>CFBundleExecutable</key>
  <string>${xml(executable)}</string>
  <key>CFBundleIdentifier</key>
  <string>${xml(config.bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${xml(config.appName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${xml(config.version)}</string>
  <key>CFBundleVersion</key>
  <string>${xml(config.buildNumber)}</string>
  <key>LSApplicationCategoryType</key>
  <string>${xml(config.category)}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${xml(config.minimumMacos)}</string>${iconEntry}
  <key>NSHighResolutionCapable</key>
  <true/>${extra}
</dict>
</plist>
`
}

export function renderAppEntitlements(config: AppleDesktopConfig, local?: DesktopLauncherConfig['appStore'], sandboxCheck = false): string {
  const networkServer = local?.networkServer ? '\n  <key>com.apple.security.network.server</key>\n  <true/>' : ''
  const fileAccess = local?.userSelectedFiles ? '\n  <key>com.apple.security.files.user-selected.read-write</key>\n  <true/>' : ''
  const identity = sandboxCheck ? '' : `
  <key>com.apple.application-identifier</key>
  <string>${xml(config.teamId)}.${xml(config.bundleId)}</string>
  <key>com.apple.developer.team-identifier</key>
  <string>${xml(config.teamId)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>${identity}
  <key>com.apple.security.app-sandbox</key>
  <true/>
  <key>com.apple.security.network.client</key>
  <true/>${networkServer}${fileAccess}
</dict>
</plist>
`
}

export function renderHelperEntitlements(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.app-sandbox</key>
  <true/>
  <key>com.apple.security.inherit</key>
  <true/>
</dict>
</plist>
`
}

export function renderAppleWorkflowCaller(): string {
  return `name: Publish Mac App Store

on:
  workflow_dispatch:
    inputs:
      release-tag:
        description: Git tag used for the GitHub release
        required: true
        type: string
      validate-only:
        description: Validate the signed package without uploading it
        required: false
        default: true
        type: boolean
      mirror-s3:
        description: Mirror artifacts to the configured S3-compatible release registry
        required: false
        default: false
        type: boolean

jobs:
  publish:
    uses: stacksjs/stacks/.github/workflows/desktop-app-store.yml@main
    with:
      app-name: \${{ vars.APPLE_APP_NAME }}
      bundle-id: \${{ vars.APPLE_BUNDLE_ID }}
      team-id: \${{ vars.APPLE_TEAM_ID }}
      desktop-url: \${{ vars.DESKTOP_URL }}
      app-version: \${{ vars.APPLE_APP_VERSION }}
      app-signing-identity: \${{ vars.APPLE_APP_SIGNING_IDENTITY }}
      installer-signing-identity: \${{ vars.APPLE_INSTALLER_SIGNING_IDENTITY }}
      universal: \${{ vars.APPLE_UNIVERSAL == 'true' }}
      release-tag: \${{ inputs.release-tag }}
      validate-only: \${{ inputs.validate-only }}
      mirror-s3: \${{ inputs.mirror-s3 }}
      s3-provider: \${{ vars.RELEASE_S3_PROVIDER || 'hetzner' }}
      s3-bucket: \${{ vars.RELEASE_S3_BUCKET }}
      s3-region: \${{ vars.RELEASE_S3_REGION }}
      s3-endpoint: \${{ vars.RELEASE_S3_ENDPOINT }}
      s3-prefix: \${{ vars.RELEASE_S3_PREFIX }}
      s3-public-url: \${{ vars.RELEASE_S3_PUBLIC_URL }}
    secrets: inherit
`
}

function command(args: string[], cwd = projectPath(), extraEnv: Record<string, string> = {}): void {
  const result = Bun.spawnSync(args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0)
    throw new Error(`${args[0]} ${args.slice(1).join(' ')} exited with code ${result.exitCode}`)
}

/** What {@link signingPlan} needs to know; paths are absolute. */
export interface SigningPlanInput {
  identity: string
  /** The `.app` bundle. */
  appPath: string
  /** The embedded Craft runtime inside `Contents/MacOS`, or every nested executable, innermost first. */
  helperPath: string | readonly string[]
  appEntitlements: string
  helperEntitlements: string
  /** Restrict the identity lookup to this keychain file. */
  keychain?: string
}

/**
 * The `codesign` invocations for a Mac App Store bundle, in the order they
 * must run (stacksjs/stacks#2199).
 *
 * **Inner code first.** Signing the parent bundle seals a hash of everything
 * inside it, so signing the helper afterwards invalidates the parent's
 * signature - `codesign --verify` then fails with a modification error naming a
 * file nobody touched. It is the ordering mistake that is easiest to make and
 * hardest to see, because it only shows up on a runner that has real signing
 * identities, and this repository has none yet (#2062). So the order is a
 * value that can be asserted rather than a sequence of statements that cannot.
 *
 * The helper gets `com.apple.security.inherit` and the parent the real
 * entitlements, which is why they cannot share one invocation.
 */
export function signingPlan(input: SigningPlanInput): string[][] {
  const sign = (entitlements: string, target: string): string[] => [
    'codesign',
    '--force',
    '--timestamp',
    '--options',
    'runtime',
    '--entitlements',
    entitlements,
    ...(input.keychain ? ['--keychain', input.keychain] : []),
    '--sign',
    input.identity,
    target,
  ]

  const helpers = typeof input.helperPath === 'string' ? [input.helperPath] : input.helperPath
  return [
    ...helpers.map(helper => sign(input.helperEntitlements, helper)),
    sign(input.appEntitlements, input.appPath),
  ]
}

/**
 * Runs one process and returns its stdout, throwing on a non-zero exit.
 *
 * Injected wherever the packager's decisions depend on what a tool reports, so
 * a test can drive the whole sequence without `lipo`, `bun build` or anything
 * Apple installed - and assert the order the commands ran in.
 */
export type CommandRunner = (args: string[]) => string

export const captureCommand: CommandRunner = (args) => {
  const result = Bun.spawnSync(args, {
    cwd: projectPath(),
    stdin: 'inherit',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0)
    throw new Error(`${args[0]} ${args.slice(1).join(' ')} exited with code ${result.exitCode}`)

  return result.stdout.toString()
}

export type DarwinArchitecture = 'arm64' | 'x64'

/** Node's architecture names, as Mach-O and `lipo` spell them. */
export const MACH_O_ARCHITECTURE: Record<DarwinArchitecture, string> = {
  arm64: 'arm64',
  x64: 'x86_64',
}

/** The architectures `lipo -archs` printed, sorted so they compare as a set. */
export function parseLipoArchs(output: string): string[] {
  return output.trim().split(/\s+/).filter(Boolean).sort()
}

export interface UniversalBinaryInput {
  /** What the binary is, for the error message. */
  name: string
  arm64: string
  x64: string
  output: string
}

/**
 * Merge a thin arm64 and a thin x86_64 Mach-O into one universal binary, and
 * prove the result holds both (stacksjs/stacks#2199).
 *
 * Each input is checked first. `lipo -create` given two slices of the same
 * architecture fails with "have the same architectures", and given a slice that
 * is already universal it fails the same way - both read as a lipo problem
 * when the real mistake is which file was passed, so the check names the file
 * and what it actually contains.
 *
 * The output is checked last because nothing else would notice a wrong one:
 * the app launches fine on the build machine whichever slice it carries, and
 * the missing architecture only shows up on the other kind of Mac.
 */
export function mergeUniversalBinary(input: UniversalBinaryInput, run: CommandRunner = captureCommand): string[] {
  for (const architecture of ['arm64', 'x64'] as const) {
    const expected = MACH_O_ARCHITECTURE[architecture]
    const found = parseLipoArchs(run(['lipo', '-archs', input[architecture]]))
    if (found.length !== 1 || found[0] !== expected) {
      throw new Error(
        `${input.name}: the ${architecture} input ${input[architecture]} contains ${found.join(' + ') || 'no architectures'}, expected only ${expected}`,
      )
    }
  }

  run(['lipo', '-create', '-output', input.output, input.arm64, input.x64])

  const merged = parseLipoArchs(run(['lipo', '-archs', input.output]))
  const expected = Object.values(MACH_O_ARCHITECTURE).sort()
  if (merged.join(' ') !== expected.join(' '))
    throw new Error(`${input.name}: the universal binary ${input.output} contains ${merged.join(' + ') || 'no architectures'}, expected ${expected.join(' + ')}`)

  return merged
}

export interface UniversalPayloadInput {
  /** Where the per-architecture slices and the merged binaries are written. */
  directory: string
  /** The `bun build --compile` command for one launcher slice. */
  launcherCompileArgs: (architecture: DarwinArchitecture, outfile: string) => string[]
  /** A thin Craft runtime per architecture, from the same Craft revision. */
  craft: Record<DarwinArchitecture, string>
}

export interface UniversalPayload {
  launcher: string
  runtime: string
  architectures: string[]
}

/**
 * The two executables a Mac App Store bundle carries, as universal binaries.
 *
 * `build:desktop` emits the build machine's architecture only. The launcher can
 * be cross-compiled - Bun builds any darwin target from any host - so both of
 * its slices come from the same source in one run. Craft cannot be built that
 * way from here, so its slices are inputs: Craft's own releases publish one per
 * architecture, and the reusable workflow cross-compiles the second from the
 * same pinned revision.
 */
export function buildUniversalPayload(input: UniversalPayloadInput, run: CommandRunner = captureCommand): UniversalPayload {
  const slice = (architecture: DarwinArchitecture): string => join(input.directory, architecture, 'stacks-desktop')

  for (const architecture of ['arm64', 'x64'] as const) {
    mkdirSync(join(input.directory, architecture), { recursive: true })
    run(input.launcherCompileArgs(architecture, slice(architecture)))
  }

  const launcher = join(input.directory, 'stacks-desktop')
  const runtime = join(input.directory, 'craft-runtime')
  mergeUniversalBinary({ name: 'stacks-desktop', arm64: slice('arm64'), x64: slice('x64'), output: launcher }, run)
  const architectures = mergeUniversalBinary({ name: 'craft-runtime', arm64: input.craft.arm64, x64: input.craft.x64, output: runtime }, run)

  return { launcher, runtime, architectures }
}

/**
 * The launcher compile command for one darwin architecture: the same arguments
 * `build:desktop` uses, plus the cross-compilation target.
 */
export function launcherSliceCompileArgs(base: string[], architecture: DarwinArchitecture): string[] {
  return ['bun', ...base, `--target=bun-darwin-${architecture}`]
}

/**
 * The team's Mac App Store signing identities in `security find-identity -v`
 * output: the app certificate under either of the names Apple has issued it
 * under, and the installer certificate likewise. Only the team's own: a Mac
 * holding certificates for several teams must not sign with the wrong one.
 */
export function parseDistributionIdentities(output: string, teamId: string): { app?: string, installer?: string } {
  const named = (kinds: string) => new RegExp(`"((?:${kinds}): [^"]+ \\(${teamId}\\))"`).exec(output)?.[1]
  return {
    app: named('Apple Distribution|3rd Party Mac Developer Application'),
    installer: named('3rd Party Mac Developer Installer|Mac Installer Distribution'),
  }
}

/**
 * Fill the signing identities from the keychain when no flag or variable named
 * them. They are certificate names, not secrets, and the keychain already says
 * which ones this Mac can sign with, so a release from the developer's own Mac
 * needs no Apple variables beyond the App Store Connect key.
 */
export function withKeychainIdentities(config: AppleDesktopConfig, read: (keychain?: string) => string = readIdentities): AppleDesktopConfig {
  if ((config.appSigningIdentity && config.installerSigningIdentity) || !config.teamId) return config

  const found = parseDistributionIdentities(read(config.keychain), config.teamId)
  return {
    ...config,
    appSigningIdentity: config.appSigningIdentity || found.app || '',
    installerSigningIdentity: config.installerSigningIdentity || found.installer || '',
  }
}

function readIdentities(keychain?: string): string {
  // Without `-p codesigning`: installer certificates are not code signing
  // identities, and that policy hides them.
  const result = Bun.spawnSync(['security', 'find-identity', '-v', ...(keychain ? [keychain] : [])], { stdout: 'pipe', stderr: 'pipe' })
  return result.exitCode === 0 ? result.stdout.toString() : ''
}

async function appStoreClient(config: AppleDesktopConfig) {
  if (!config.apiKeyId || !config.apiIssuerId || !config.apiKeyPath || !existsSync(config.apiKeyPath))
    throw new Error('App Store Connect API key ID, issuer ID, and .p8 key (APP_STORE_CONNECT_API_KEY or APP_STORE_CONNECT_API_KEY_PATH) are required')

  const { AppStoreConnectClient } = await import('ts-pantry')
  return new AppStoreConnectClient({ keyId: config.apiKeyId, issuerId: config.apiIssuerId, keyPath: config.apiKeyPath })
}

async function appStoreAppId(client: Awaited<ReturnType<typeof appStoreClient>>, bundleId: string): Promise<string> {
  const app = await client.findApp(bundleId)
  if (!app) throw new Error(`App Store Connect has no app for ${bundleId}. Create it under Apps first.`)

  return app.id
}

/**
 * The Mac App Store profile for the bundle id, downloaded from App Store
 * Connect when no `APPLE_PROVISIONING_PROFILE` names a file. The profile is
 * embedded in every shipped app, so it is not a secret, but it expires and is
 * reissued: asking Apple for the current one beats a stale copy in a folder.
 */
async function withDownloadedProfile(config: AppleDesktopConfig): Promise<AppleDesktopConfig> {
  if (config.provisioningProfile || !config.bundleId) return config

  const client = await appStoreClient(config)
  const bundle = await client.findBundleId(config.bundleId)
  if (!bundle) throw new Error(`No Apple bundle id ${config.bundleId}. Run buddy desktop:apple provision --apply first.`)

  const now = Date.now()
  const profile = (await client.listProfiles(bundle.id))
    .filter((item) => {
      if (item.attributes.profileState !== 'ACTIVE' || !item.attributes.profileContent) return false

      const expires = Date.parse(String(item.attributes.expirationDate ?? ''))
      return !Number.isFinite(expires) || expires > now
    })
    .sort((a, b) => String(b.attributes.expirationDate).localeCompare(String(a.attributes.expirationDate)))[0]
  if (!profile) throw new Error(`No active unexpired Mac App Store profile for ${config.bundleId}. Run buddy desktop:apple provision --apply first.`)

  const expiry = evaluateExpiry({
    resource: 'profile',
    id: profile.id,
    name: String(profile.attributes.name ?? config.bundleId),
    profileState: String(profile.attributes.profileState ?? 'ACTIVE'),
    expiresAt: profile.attributes.expirationDate ? String(profile.attributes.expirationDate) : null,
  }, { now })
  if (expiry.status === 'expiring-soon')
    log.warn(expiry.message)
  // Not in desktop-dist/apple: every packager empties that directory before it
  // copies the profile into the bundle, which then found no file to copy.
  const directory = storagePath('framework/desktop-dist/profiles')
  mkdirSync(directory, { recursive: true })
  const provisioningProfile = join(directory, `${config.bundleId}.provisionprofile`)
  writeFileSync(provisioningProfile, Buffer.from(String(profile.attributes.profileContent), 'base64'), { mode: 0o644 })
  log.info(`Using the Mac App Store profile "${profile.attributes.name}" from App Store Connect`)
  return { ...config, provisioningProfile }
}

/**
 * `--build-number next`: one past the highest build App Store Connect has for
 * the app, so every upload is `<version> (<n + 1>)` without anyone keeping a
 * counter in a file or a CI variable.
 */
async function withNextBuildNumber(config: AppleDesktopConfig): Promise<AppleDesktopConfig> {
  if (config.buildNumber !== 'next') return config

  const client = await appStoreClient(config)
  const { nextBuildNumber } = await import('ts-pantry')
  const buildNumber = await nextBuildNumber(client, await appStoreAppId(client, config.bundleId))
  log.info(`Building ${config.version} (${buildNumber})`)
  return { ...config, buildNumber }
}

/** Everything a release resolves before it builds: the key file, identities, profile and build number. */
async function releaseConfig(options: AppleDesktopOptions, native: ResolvedMacosDesktop | null, launcher?: DesktopLauncherConfig, webview?: ResolvedWebviewDesktop | null): Promise<AppleDesktopConfig> {
  const config = withKeychainIdentities(withApiKeyFile(resolveAppleDesktopConfig(options, native, launcher, webview)))
  return await withNextBuildNumber(await withDownloadedProfile(config))
}

/** The calls tester management makes of App Store Connect: `AppStoreConnectClient.request`, or a fake. */
export interface AppStoreRequester {
  request: <T>(path: string, init?: RequestInit) => Promise<T>
}

interface ApiResource<T> { id: string, attributes: T }
interface BetaGroup { name: string, isInternalGroup?: boolean, hasAccessToAllBuilds?: boolean }

/** Comma- or newline-separated names or emails, trimmed, empty ones and repeats dropped. */
export function parseList(value: string | readonly string[] | undefined): string[] {
  const items = typeof value === 'string' ? value.split(/[\n,]/) : [...(value ?? [])]
  return [...new Set(items.map(item => item.trim()).filter(Boolean))]
}

/**
 * The named TestFlight groups of an app, creating the missing ones as internal
 * groups that receive every build. A release that runs on its own (a tag push)
 * has nobody to create the group by hand first, and an internal group is what
 * the team's own testers are in.
 */
export async function ensureBetaGroups(client: AppStoreRequester, appId: string, names: readonly string[]): Promise<Array<ApiResource<BetaGroup> & { created: boolean }>> {
  const query = new URLSearchParams({ 'filter[app]': appId, 'limit': '200' })
  const existing = (await client.request<{ data: Array<ApiResource<BetaGroup>> }>(`/betaGroups?${query}`)).data
  const groups: Array<ApiResource<BetaGroup> & { created: boolean }> = []

  for (const name of names) {
    const found = existing.find(group => group.attributes.name === name)

    if (found) {
      groups.push({ ...found, created: false })
      continue
    }

    const response = await client.request<{ data: ApiResource<BetaGroup> }>('/betaGroups', {
      method: 'POST',
      body: JSON.stringify({
        data: {
          type: 'betaGroups',
          attributes: { name, isInternalGroup: true, hasAccessToAllBuilds: true, feedbackEnabled: true },
          relationships: { app: { data: { type: 'apps', id: appId } } },
        },
      }),
    })
    groups.push({ ...response.data, created: true })
  }

  return groups
}

/**
 * Invite people to a TestFlight group by email, skipping those already in it.
 * A member of an internal group has to be a user of the team who can see the
 * app, so a user limited to some apps is given this one first; somebody who
 * is not a user at all is left to App Store Connect to refuse, by name.
 */
export async function inviteTestFlightTesters(client: AppStoreRequester, appId: string, groupId: string, emails: readonly string[]): Promise<{ invited: string[], existing: string[] }> {
  const invited: string[] = []
  const existing: string[] = []

  for (const email of emails) {
    const users = await client.request<{ data: Array<ApiResource<{ username?: string, allAppsVisible?: boolean }>> }>(
      `/users?${new URLSearchParams({ 'filter[username]': email, 'fields[users]': 'username,allAppsVisible', 'limit': '5' })}`,
    ).catch(() => ({ data: [] }))
    const user = users.data.find(item => item.attributes.username?.toLowerCase() === email.toLowerCase())

    if (user && !user.attributes.allAppsVisible) {
      await client.request(`/users/${user.id}/relationships/visibleApps`, {
        method: 'POST',
        body: JSON.stringify({ data: [{ type: 'apps', id: appId }] }),
      }).catch(() => undefined)
    }

    const testers = await client.request<{ data: Array<ApiResource<{ email?: string }>> }>(
      `/betaTesters?${new URLSearchParams({ 'filter[email]': email, 'filter[betaGroups]': groupId, 'limit': '10' })}`,
    )

    if (testers.data.some(tester => tester.attributes.email?.toLowerCase() === email.toLowerCase())) {
      existing.push(email)
      continue
    }

    await client.request('/betaTesters', {
      method: 'POST',
      body: JSON.stringify({
        data: {
          type: 'betaTesters',
          attributes: { email },
          relationships: { betaGroups: { data: [{ type: 'betaGroups', id: groupId }] } },
        },
      }),
    })
    invited.push(email)
  }

  return { invited, existing }
}

async function distributeToTestFlight(config: AppleDesktopConfig, groups: string[], whatsNew: string, testers: string[] = []): Promise<void> {
  const client = await appStoreClient(config)
  const { distributeTestFlightBuild } = await import('ts-pantry')
  const appId = await appStoreAppId(client, config.bundleId)

  for (const group of await ensureBetaGroups(client, appId, groups)) {
    if (group.created) log.info(`Created the internal TestFlight group "${group.attributes.name}"`)
  }

  log.info(`Waiting for App Store Connect to process ${config.version} (${config.buildNumber})...`)
  const result = await distributeTestFlightBuild(client, {
    appId,
    version: config.version,
    buildNumber: config.buildNumber,
    platform: 'MAC_OS',
    groups,
    whatsNew,
  })
  log.success(`${config.version} (${config.buildNumber}) is on TestFlight for ${result.groups.map(group => group.name).join(', ')}`)
  const first = result.groups[0]

  if (first && testers.length) {
    const { invited, existing } = await inviteTestFlightTesters(client, appId, first.id, testers)
    if (invited.length) log.success(`Invited ${invited.join(', ')} to "${first.name}"`)
    if (existing.length) log.info(`Already testing in "${first.name}": ${existing.join(', ')}`)
  }
}

/** The commit subjects since the last tag (at most 20), as TestFlight's "What to Test". */
function commitsSinceLastTag(): string {
  const run = (args: string[]) => Bun.spawnSync(args, { cwd: projectPath(), stdout: 'pipe', stderr: 'pipe' })
  const tag = run(['git', 'describe', '--tags', '--abbrev=0'])
  const range = tag.exitCode === 0 ? [`${tag.stdout.toString().trim()}..HEAD`] : []
  return run(['git', 'log', '--no-merges', '--format=- %s', '-20', ...range]).stdout.toString().trim().slice(0, 4000)
}

function signingIdentityExists(identity: string, keychain?: string): boolean {
  if (!identity) return false

  const result = Bun.spawnSync(['security', 'find-identity', '-v', ...(keychain ? [keychain] : [])], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return result.exitCode === 0 && result.stdout.toString().includes(identity)
}

function inspectProvisioningProfile(config: AppleDesktopConfig): { valid: boolean, errors: string[], warnings: string[] } {
  if (!config.provisioningProfile || !existsSync(config.provisioningProfile))
    return { valid: false, errors: [`Provisioning profile does not match ${config.teamId}.${config.bundleId}`], warnings: [] }

  const result = Bun.spawnSync(['security', 'cms', '-D', '-i', config.provisioningProfile], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0)
    return { valid: false, errors: [`Provisioning profile could not be decoded (${config.provisioningProfile})`], warnings: [] }

  const inspection = inspectProvisioningProfilePlist(result.stdout.toString(), {
    bundleId: config.bundleId,
    teamId: config.teamId,
  })
  return { valid: inspection.valid, errors: inspection.errors, warnings: inspection.warnings }
}

async function buildDesktop(): Promise<void> {
  const { runAction } = await import('@stacksjs/actions')
  const { Action } = await import('@stacksjs/enums')
  const result = await runAction(Action.BuildDesktop)
  if (resultFailed(result)) throw result.error
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** What every packager checks before it builds: the settings, both identities and the profile. */
function packagePreflight(config: AppleDesktopConfig): string[] {
  const errors = validateAppleDesktopConfig(config, false)
  if (config.keychain && !existsSync(config.keychain))
    errors.push(`APPLE_KEYCHAIN does not exist: ${config.keychain}`)
  const where = config.keychain ? ` in ${config.keychain}` : ''
  if (!signingIdentityExists(config.appSigningIdentity, config.keychain))
    errors.push(`App signing identity is not installed${where}: ${config.appSigningIdentity}`)
  if (!signingIdentityExists(config.installerSigningIdentity, config.keychain))
    errors.push(`Installer signing identity is not installed${where}: ${config.installerSigningIdentity}`)
  const profileCheck = inspectProvisioningProfile(config)
  if (!profileCheck.valid)
    errors.push(...profileCheck.errors)
  return errors
}

function readHead(path: string): Uint8Array {
  const fd = openSync(path, 'r')

  try {
    const head = new Uint8Array(4)
    return head.subarray(0, readSync(fd, head, 0, 4, 0))
  }
  finally {
    closeSync(fd)
  }
}

/** Whether these leading bytes start a Mach-O file, thin (either byte order, 32 or 64 bit) or universal. */
export function isMachO(head: Uint8Array): boolean {
  if (head.length < 4) return false

  const magic = ((head[0]! << 24) | (head[1]! << 16) | (head[2]! << 8) | head[3]!) >>> 0
  return [0xFEEDFACE, 0xFEEDFACF, 0xCEFAEDFE, 0xCFFAEDFE, 0xCAFEBABE, 0xBEBAFECA].includes(magic)
}

/**
 * The nested code of a bundle that has to be signed before the bundle itself:
 * every Mach-O file under `Contents` except the main executable, innermost
 * first, as `codesign` wants. `isCode` reads a file's first bytes.
 */
export function nestedCodePaths(files: readonly string[], executable: string, isCode: (file: string) => boolean): string[] {
  const main = `Contents/MacOS/${executable}`
  return files
    .filter(file => file.startsWith('Contents/') && file !== main && !file.startsWith('Contents/_CodeSignature/') && isCode(file))
    .sort((a, b) => b.split('/').length - a.split('/').length || a.localeCompare(b))
}

function plistEntry(key: string, value: boolean | string | readonly string[]): string {
  const rendered = typeof value === 'boolean'
    ? (value ? '<true/>' : '<false/>')
    : typeof value === 'string'
      ? `<string>${xml(value)}</string>`
      : `<array>${value.map(item => `<string>${xml(item)}</string>`).join('')}</array>`
  return `\n  <key>${xml(key)}</key>\n  ${rendered}`
}

/**
 * The entitlements of a web view app's Store build: the sandbox, the network
 * (the window talks to the agent on 127.0.0.1, so it listens as well as
 * connects), the JIT and executable memory a compiled Bun agent needs under the
 * hardened runtime, the app's identity, and whatever `webview.appStore.entitlements`
 * and `webview.macos.entitlements` add, the Store's last.
 */
export function renderWebviewStoreEntitlements(config: Pick<AppleDesktopConfig, 'teamId' | 'bundleId'>, extra: Record<string, boolean | string | string[]> = {}): string {
  const entries: Record<string, boolean | string | readonly string[]> = {
    'com.apple.application-identifier': `${config.teamId}.${config.bundleId}`,
    'com.apple.developer.team-identifier': config.teamId,
    'com.apple.security.app-sandbox': true,
    'com.apple.security.network.client': true,
    'com.apple.security.network.server': true,
    'com.apple.security.cs.allow-jit': true,
    'com.apple.security.cs.allow-unsigned-executable-memory': true,
    'com.apple.security.cs.disable-library-validation': true,
    ...extra,
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>${Object.entries(entries).map(([key, value]) => plistEntry(key, value)).join('')}
</dict>
</plist>
`
}

/** The web view build for this Mac, made the Store's way: no updater, the release's build number. */
async function buildWebviewForStore(config: AppleDesktopConfig, webview: ResolvedWebviewDesktop): Promise<string> {
  const { hostDesktopTarget } = await import('@stacksjs/desktop-build')
  const target = hostDesktopTarget()
  const result = Bun.spawnSync([process.execPath, projectPath('buddy'), 'build:desktop', '--target', target], {
    cwd: projectPath(),
    env: { ...process.env, DESKTOP_DISTRIBUTION: 'app-store', DESKTOP_BUILD_NUMBER: config.buildNumber },
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0) throw new Error(`buddy build:desktop --target ${target} exited with code ${result.exitCode}`)

  return projectPath(join(webview.output, target, `${webview.appName}.app`))
}

/**
 * The Mac App Store package of an app that is already built: a web view app
 * from `buddy build:desktop`, or one a project assembles itself (`--app`). The
 * bundle is copied, given the Store's identity, version and build number and
 * the provisioning profile, and signed inside out: every nested executable as a
 * sandboxed helper that inherits the app's sandbox, then the app.
 *
 * Build it the Store's way first (`DESKTOP_DISTRIBUTION=app-store`), so it has
 * no updater: the Store updates its own apps.
 */
async function packageBuiltApp(config: AppleDesktopConfig, source: string, webview: ResolvedWebviewDesktop | null): Promise<string> {
  if (!existsSync(join(source, 'Contents', 'Info.plist'))) throw new Error(`Not an app bundle: ${source}`)

  const appleDir = storagePath('framework/desktop-dist/apple')
  const appPath = join(appleDir, `${config.appName}.app`)
  rmSync(appleDir, { recursive: true, force: true })
  mkdirSync(appleDir, { recursive: true })
  cpSync(source, appPath, { recursive: true, verbatimSymlinks: true })
  rmSync(join(appPath, 'Contents', '_CodeSignature'), { recursive: true, force: true })

  const contents = join(appPath, 'Contents')
  const infoPlist = join(contents, 'Info.plist')
  const read = Bun.spawnSync(['plutil', '-extract', 'CFBundleExecutable', 'raw', '-o', '-', infoPlist], { stdout: 'pipe', stderr: 'pipe' })
  const executable = read.stdout.toString().trim()
  if (read.exitCode !== 0 || !executable) throw new Error(`${infoPlist} names no CFBundleExecutable`)

  for (const [key, value] of [
    ['CFBundleIdentifier', config.bundleId],
    ['CFBundleShortVersionString', config.version],
    ['CFBundleVersion', config.buildNumber],
    ['LSMinimumSystemVersion', config.minimumMacos],
    ['LSApplicationCategoryType', config.category],
  ] as const) command(['plutil', '-replace', key, '-string', value, infoPlist])

  const profile = join(contents, 'embedded.provisionprofile')
  copyFileSync(config.provisioningProfile, profile)
  chmodSync(profile, 0o644)

  const files = bundleFiles(appPath)
  const helpers = nestedCodePaths(files, executable, file => isMachO(readHead(join(appPath, file))))
    .map(file => join(appPath, file))

  const appEntitlements = join(appleDir, 'app.entitlements')
  const helperEntitlements = join(appleDir, 'helper.entitlements')
  writeFileSync(appEntitlements, renderWebviewStoreEntitlements(config, { ...webview?.macos?.entitlements, ...webview?.appStore?.entitlements }))
  writeFileSync(helperEntitlements, renderHelperEntitlements())
  command(['plutil', '-lint', infoPlist, appEntitlements, helperEntitlements])

  for (const args of signingPlan({
    identity: config.appSigningIdentity,
    appPath,
    helperPath: helpers,
    appEntitlements,
    helperEntitlements,
    keychain: config.keychain,
  })) command(args)
  command(['codesign', '--verify', '--deep', '--strict', '--verbose=2', appPath])
  command(['codesign', '-d', '--entitlements', '-', '--xml', appPath])

  await verifyStoreBundle(appPath, executable, config.minimumMacos)
  const archs = Bun.spawnSync(['lipo', '-archs', join(contents, 'MacOS', executable)], { stdout: 'pipe', stderr: 'pipe' })
  const runtime = join(contents, 'MacOS', 'craft-runtime')
  return finishPackage(config, appPath, appleDir, {
    architectures: archs.exitCode === 0 ? parseLipoArchs(archs.stdout.toString()) : [process.arch === 'x64' ? 'x86_64' : process.arch],
    craft: { kind: 'webview', ...(existsSync(runtime) ? { sha256: sha256(runtime) } : {}) },
  })
}

async function packageAppleDesktop(config: AppleDesktopConfig, skipBuild = false, native: ResolvedMacosDesktop | null = null, built?: { app?: string, webview?: ResolvedWebviewDesktop | null }): Promise<string> {
  if (built?.app || (built?.webview && !native)) {
    const errors = packagePreflight(config)
    if (config.universal) errors.push('--universal is not supported for a built app: package each architecture\'s bundle, or build it universal first')
    if (errors.length) throw new Error(errors.join('\n'))

    const source = built.app ? resolve(built.app) : skipBuild
      ? projectPath(join(built.webview!.output, (await import('@stacksjs/desktop-build')).hostDesktopTarget(), `${built.webview!.appName}.app`))
      : await buildWebviewForStore(config, built.webview!)
    return packageBuiltApp(config, source, built.webview ?? null)
  }

  const errors = validateAppleDesktopConfig(config, false)
  if (config.keychain && !existsSync(config.keychain))
    errors.push(`APPLE_KEYCHAIN does not exist: ${config.keychain}`)
  const where = config.keychain ? ` in ${config.keychain}` : ''
  if (!signingIdentityExists(config.appSigningIdentity, config.keychain))
    errors.push(`App signing identity is not installed${where}: ${config.appSigningIdentity}`)
  if (!signingIdentityExists(config.installerSigningIdentity, config.keychain))
    errors.push(`Installer signing identity is not installed${where}: ${config.installerSigningIdentity}`)
  const profileCheck = inspectProvisioningProfile(config)
  if (!profileCheck.valid)
    errors.push(...profileCheck.errors)
  for (const warning of profileCheck.warnings)
    log.warn(warning)
  if (native && config.universal) errors.push('--universal is not supported for a native macOS app yet: the AppKit host is built for this machine\'s architecture')
  if (errors.length) throw new Error(errors.join('\n'))

  if (native) return packageNativeApple(config, native)

  const { loadDesktopConfig } = await import('@stacksjs/desktop-build')
  const local = (await loadDesktopConfig(projectPath()))?.launcher?.appStore
  if (local && config.universal) throw new Error('The local App Store host supports one target architecture per build')

  if (!skipBuild) await buildDesktop()
  if (local) return packageLocalLauncher(config, local)

  const desktopDist = storagePath('framework/desktop-dist')
  let launcher = join(desktopDist, 'stacks-desktop')
  let runtime = join(desktopDist, 'craft-runtime')
  const manifest = join(desktopDist, 'desktop.json')

  for (const path of [launcher, runtime, manifest]) {
    if (!existsSync(path)) throw new Error(`Desktop build artifact is missing: ${path}`)
  }

  let architectures = [process.arch === 'x64' ? 'x86_64' : process.arch]
  let craftSlices: Record<DarwinArchitecture, string> | undefined

  if (config.universal) {
    const universalDir = join(desktopDist, 'universal')
    if (existsSync(universalDir)) rmSync(universalDir, { recursive: true })
    const { desktopLauncherCompileArgs, resolveDesktopLauncher } = await import('@stacksjs/desktop-build')
    const entry = resolveDesktopLauncher(projectPath())
    // Same switch as build:desktop, so the two slices are built the way the
    // host launcher was.
    const minify = process.env.DESKTOP_MINIFY !== 'false'
    const payload = buildUniversalPayload({
      directory: universalDir,
      launcherCompileArgs: (architecture, outfile) =>
        launcherSliceCompileArgs(desktopLauncherCompileArgs({ entry, outfile, minify }), architecture),
      craft: { arm64: config.craftArm64!, x64: config.craftX64! },
    })
    launcher = payload.launcher
    runtime = payload.runtime
    architectures = payload.architectures
    craftSlices = { arm64: config.craftArm64!, x64: config.craftX64! }
  }

  const appleDir = join(desktopDist, 'apple')
  const appPath = join(appleDir, `${config.appName}.app`)
  const contents = join(appPath, 'Contents')
  const macosDir = join(contents, 'MacOS')
  const resourcesDir = join(contents, 'Resources')
  if (existsSync(appleDir)) rmSync(appleDir, { recursive: true })
  mkdirSync(macosDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })

  copyFileSync(launcher, join(macosDir, 'stacks-desktop'))
  copyFileSync(runtime, join(macosDir, 'craft-runtime'))
  // Resources, not MacOS: codesign treats everything in MacOS as code and
  // refuses to seal a bundle with unsigned data beside the executable.
  if (config.universal) {
    // build:desktop recorded the build machine's architecture, which is no
    // longer what the bundle carries.
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>
    writeFileSync(join(resourcesDir, 'desktop.json'), `${JSON.stringify({ ...parsed, architecture: 'universal' }, null, 2)}\n`)
  }
  else {
    copyFileSync(manifest, join(resourcesDir, 'desktop.json'))
  }

  copyFileSync(config.provisioningProfile, join(contents, 'embedded.provisionprofile'))
  // copyFileSync keeps the source's mode, and a downloaded profile is kept
  // private (0600) like any credential. A 0600 file inside the bundle is
  // installed unreadable to everyone but root, which App Store Connect refuses
  // with error 90255 because the code signature then cannot be verified.
  chmodSync(join(contents, 'embedded.provisionprofile'), 0o644)
  chmodSync(join(macosDir, 'stacks-desktop'), 0o755)
  chmodSync(join(macosDir, 'craft-runtime'), 0o755)

  if (config.icon) copyFileSync(resolve(config.icon), join(resourcesDir, 'AppIcon.icns'))

  const infoPlist = join(contents, 'Info.plist')
  const appEntitlements = join(appleDir, 'app.entitlements')
  const helperEntitlements = join(appleDir, 'helper.entitlements')
  writeFileSync(infoPlist, renderInfoPlist(config))
  writeFileSync(appEntitlements, renderAppEntitlements(config))
  writeFileSync(helperEntitlements, renderHelperEntitlements())

  command(['plutil', '-lint', infoPlist, appEntitlements, helperEntitlements])

  for (const args of signingPlan({
    identity: config.appSigningIdentity,
    appPath,
    helperPath: join(macosDir, 'craft-runtime'),
    appEntitlements,
    helperEntitlements,
    keychain: config.keychain,
  })) command(args)
  command(['codesign', '--verify', '--deep', '--strict', '--verbose=2', appPath])
  command(['codesign', '-d', '--entitlements', '-', '--xml', appPath])

  await verifyStoreBundle(appPath, 'stacks-desktop', config.minimumMacos)
  return finishPackage(config, appPath, appleDir, {
    architectures,
    craft: {
      sha256: sha256(join(macosDir, 'craft-runtime')),
      // The thin inputs as well as the merged binary: the merged hash changes
      // with lipo's layout, so only these compare against a Craft release.
      ...(craftSlices && { slices: { arm64: sha256(craftSlices.arm64), x64: sha256(craftSlices.x64) } }),
    },
  })
}

async function packageLocalLauncher(config: AppleDesktopConfig, local: NonNullable<DesktopLauncherConfig['appStore']>, sandboxCheck = false): Promise<string> {
  const { renderUserlandPlistEntries, resolveCraftExecutable } = await import('@stacksjs/desktop-build')
  const desktopDist = storagePath('framework/desktop-dist')
  const executable = config.appName
  const backend = 'craft-backend'
  const runtime = local.runtime ? projectPath(local.runtime) : join(dirname(resolveCraftExecutable()), 'craft-app-store')
  const probe = Bun.spawnSync([runtime, '--distribution'], { stdout: 'pipe', stderr: 'pipe' })
  if (probe.exitCode !== 0 || probe.stdout.toString().trim() !== 'app-store')
    throw new Error(`Expected Craft's App Store runtime at ${runtime}`)

  const appleDir = join(desktopDist, 'apple')
  const app = join(appleDir, `${config.appName}.app`)
  const contents = join(app, 'Contents')
  const macOS = join(contents, 'MacOS')
  const resources = join(contents, 'Resources')
  rmSync(appleDir, { recursive: true, force: true })
  mkdirSync(macOS, { recursive: true })
  mkdirSync(resources, { recursive: true })

  const launcher = join(desktopDist, 'stacks-desktop')

  for (const [source, name] of [[runtime, executable], [launcher, backend]] as const) {
    const target = join(macOS, name)
    copyFileSync(source, target)
    chmodSync(target, 0o755)
  }

  for (const source of [projectPath('app/Desktop/Resources'), join(desktopDist, 'resources')]) {
    if (existsSync(source)) cpSync(source, resources, { recursive: true })
  }

  if (config.icon) copyFileSync(resolve(config.icon), join(resources, 'AppIcon.icns'))
  writeFileSync(join(resources, 'craft.json'), JSON.stringify({
    title: executable, appName: executable, width: 1400, height: 900, titlebarHidden: true, backend: { executable: backend },
  }))

  if (!sandboxCheck) {
    const profile = join(contents, 'embedded.provisionprofile')
    copyFileSync(config.provisioningProfile, profile)
    chmodSync(profile, 0o644)
  }

  const declared = projectPath('app/Desktop/Info.plist.json')
  const declaredInfo: Record<string, unknown> = existsSync(declared) ? JSON.parse(readFileSync(declared, 'utf8')) : {}
  for (const key of ['CFBundlePackageType', 'CFBundleInfoDictionaryVersion', 'CFBundleIconFile', 'LSApplicationCategoryType', 'LSMinimumSystemVersion', 'NSHighResolutionCapable'])
    delete declaredInfo[key]
  const extra = renderUserlandPlistEntries(declaredInfo).xml
  const plist = join(contents, 'Info.plist')
  const appEntitlements = join(appleDir, 'app.entitlements')
  const helperEntitlements = join(appleDir, 'helper.entitlements')
  writeFileSync(plist, renderInfoPlist(config, executable, extra))
  writeFileSync(appEntitlements, renderAppEntitlements(config, local, sandboxCheck))
  writeFileSync(helperEntitlements, renderHelperEntitlements())
  command(['plutil', '-lint', plist, appEntitlements, helperEntitlements])

  for (const args of signingPlan({
    identity: sandboxCheck ? '-' : config.appSigningIdentity, appPath: app, helperPath: join(macOS, backend), appEntitlements, helperEntitlements, keychain: config.keychain,
  })) command(args)
  command(['codesign', '--verify', '--deep', '--strict', app])
  if (sandboxCheck) return app

  await verifyStoreBundle(app, executable, config.minimumMacos)
  return finishPackage(config, app, appleDir, {
    architectures: [process.arch === 'x64' ? 'x86_64' : process.arch],
    craft: { kind: 'app-store-host', sha256: sha256(runtime) },
  })
}

export function unsupportedMacosTarget(loadCommands: string, minimumMacos: string): string | undefined {
  const declared = minimumMacos.split('.').map(Number)
  const targets = loadCommands.matchAll(/^\s*(?:minos\s+|cmd LC_VERSION_MIN_MACOSX\s*\n\s*cmdsize \d+\s*\n\s*version\s+)(\d+(?:\.\d+){0,2})\s*$/gm)

  for (const [, target] of targets) {
    if (!target) continue

    const components = target.split('.').map(Number)

    for (let i = 0; i < Math.max(components.length, declared.length); i++) {
      const difference = (components[i] ?? 0) - (declared[i] ?? 0)
      if (difference > 0) return target
      if (difference < 0) break
    }
  }
}

async function verifyStoreBundle(app: string, executable: string, minimumMacos: string): Promise<void> {
  const { bundleDirectoryFor } = await import('@stacksjs/desktop-build')
  const files = bundleFiles(app)
  const findings = storeRejectionFindings(files, executable)

  for (const file of files) {
    const path = join(app, file)
    if (bundleDirectoryFor(path) !== 'MacOS') continue

    const deps = Bun.spawnSync(['/usr/bin/otool', '-L', path], { stdout: 'pipe', stderr: 'pipe' })
    if (deps.exitCode !== 0) throw new Error(`Could not inspect the Mach-O dependencies of ${file}`)

    if (/^\s+\/usr\/lib\/libicucore(?:\.[^\s]+)?\.dylib\s/m.test(deps.stdout.toString()))
      findings.push(`${file} links Apple's system ICU library, which App Review flagged. Build with a Bun runtime linked to upstream ICU.`)
    const commands = Bun.spawnSync(['/usr/bin/otool', '-l', path], { stdout: 'pipe', stderr: 'pipe' })
    if (commands.exitCode !== 0) throw new Error(`Could not inspect the Mach-O deployment target of ${file}`)

    const target = unsupportedMacosTarget(commands.stdout.toString(), minimumMacos)
    if (target)
      findings.push(`${file} requires macOS ${target}, later than the app's declared minimum macOS ${minimumMacos}.`)
  }

  if (findings.length) throw new Error(`The app bundle failed Store preflight:\n${findings.map(finding => `  - ${finding}`).join('\n')}`)
}

/**
 * The Mac App Store package of a native macOS app (`config/desktop.ts`): the
 * same bundle `buddy build:desktop` makes, built for the Store: sandboxed, with
 * the application identifier and Keychain group, the provisioning profile
 * embedded, signed with the Mac App Distribution identity.
 */
async function packageNativeApple(config: AppleDesktopConfig, native: ResolvedMacosDesktop): Promise<string> {
  const { prepareMacosAgent, prepareMacosNative } = await import('@stacksjs/actions')
  const { assembleMacosApp } = await import('@stacksjs/desktop-build')
  // The Apple settings (flags, environment) win over config/desktop.ts, as everywhere else.
  const store: ResolvedMacosDesktop = {
    ...native, appName: config.appName, executable: config.appName, bundleId: config.bundleId, teamId: config.teamId,
    version: config.version, buildNumber: config.buildNumber, minimumSystemVersion: config.minimumMacos, category: config.category,
    ...(config.icon ? { icon: config.icon } : {}), sandbox: true,
  }
  // No updater in the host and no `updates` in craft-app.json: the Store updates its own apps.
  const prepared = await prepareMacosNative(store, { distribution: 'app-store' })
  const agent = store.agent ? await prepareMacosAgent(store, prepared, 'app-store') : undefined
  const appleDir = join(storagePath('framework/desktop/macos'), 'apple')
  if (existsSync(appleDir)) rmSync(appleDir, { recursive: true })
  mkdirSync(appleDir, { recursive: true })
  const assembled = assembleMacosApp({
    config: store, root: projectPath(), host: prepared.host, nativeBundle: prepared.nativeBundle, output: appleDir, distribution: 'app-store',
    provisioningProfile: config.provisioningProfile, signingIdentity: config.appSigningIdentity, keychain: config.keychain, agent,
  })
  for (const note of assembled.notes) await log.warn(note)
  command(['codesign', '-d', '--entitlements', '-', '--xml', assembled.appPath])
  await verifyStoreBundle(assembled.appPath, store.executable, config.minimumMacos)
  return finishPackage(config, assembled.appPath, appleDir, {
    architectures: [process.arch === 'x64' ? 'x86_64' : process.arch],
    craft: { kind: 'native-appkit', hostKey: prepared.hostKey, sha256: sha256(prepared.host) },
  })
}

/**
 * The installer: `productbuild` signs the package, then the checksum and the
 * provenance record are written beside it. Shared by the web-view and native
 * packages, which differ only in what is inside the `.app`.
 */
function finishPackage(config: AppleDesktopConfig, appPath: string, appleDir: string, provenance: { architectures: string[], craft: Record<string, unknown> }): string {
  const packagePath = join(appleDir, `${config.appName}-${config.version}-${config.buildNumber}.pkg`)
  command([
    'productbuild',
    '--component',
    appPath,
    '/Applications',
    ...(config.keychain ? ['--keychain', config.keychain] : []),
    '--sign',
    config.installerSigningIdentity,
    packagePath,
  ])
  command(['pkgutil', '--check-signature', packagePath])

  const packageHash = sha256(packagePath)
  writeFileSync(join(appleDir, 'checksums.sha256'), `${packageHash}  ${basename(packagePath)}\n`)
  writeFileSync(join(appleDir, 'apple-provenance.json'), `${JSON.stringify({
    schemaVersion: '1.0.0',
    appName: config.appName,
    bundleId: config.bundleId,
    teamId: config.teamId,
    version: config.version,
    buildNumber: config.buildNumber,
    minimumMacos: config.minimumMacos,
    architectures: provenance.architectures,
    package: { name: basename(packagePath), sha256: packageHash },
    sourceRevision: Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: projectPath() }).stdout.toString().trim(),
    craft: provenance.craft,
  }, null, 2)}\n`)

  return packagePath
}

function validateOrUpload(packagePath: string, config: AppleDesktopConfig, validateOnly: boolean): void {
  const errors = validateAppleDesktopConfig(config, true)
  if (errors.length) throw new Error(errors.join('\n'))

  const common = [
    '--type',
    'macos',
    '--file',
    packagePath,
    '--apiKey',
    config.apiKeyId,
    '--apiIssuer',
    config.apiIssuerId,
  ]
  // Passed to the child rather than set on process.env: altool never saw the
  // variable that way and looked for AuthKey_<id>.p8 only in its default folders.
  const keysDirectory = resolve(config.apiKeyPath, '..')
  const env = { API_PRIVATE_KEYS_DIR: keysDirectory }
  command(['xcrun', 'altool', '--validate-app', ...common], projectPath(), env)
  if (!validateOnly) command(['xcrun', 'altool', '--upload-app', ...common], projectPath(), env)
}

/**
 * What a failure prints, as a value.
 *
 * Split out so it can be asserted without running a command: `fail` itself
 * ends in `process.exit`, so the only other way to see its output is to spawn
 * a process, and spawning this CLI is not free - it refuses to start outside a
 * Stacks project and writes into the one it finds.
 */
export function renderFailure(error: unknown): string {
  return `${error instanceof Error ? error.message : String(error)}\n`
}

function fail(error: unknown): never {
  // Write synchronously before exiting. `await log.error()` resolves on its own
  // schedule, and `process.exit()` on the next line tore the process down
  // first, so every failure in these commands printed nothing at all —
  // including `desktop:apple:doctor`, whose entire job is naming what is
  // missing. It reported a bare exit code 1 and no diagnosis.
  //
  // One write, not two. The fix for that arrived as a belt-and-braces pair,
  // and since `console.error` also goes to stderr the result was every failure
  // printed twice - `desktop:apple:doctor` listing its eleven missing
  // credentials, then listing them again, which reads like two separate runs
  // disagreeing about nothing.
  process.stderr.write(renderFailure(error))
  process.exit(1)
}

export function desktopApple(buddy: CLI): void {
  buddy
    .command('desktop:apple <action>', 'Manage Mac App Store signing, provisioning, packaging, and publishing (csr, provision, doctor, init, package, publish)')
    .option('--common-name <name>', 'Certificate request common name (csr)')
    .option('--output <path>', 'Directory for keys, CSRs, plan, and downloaded Apple assets (csr, provision)')
    .option('--app-name <name>', 'Mac App Store display name')
    .option('--bundle-id <id>', 'Reverse-DNS bundle identifier')
    .option('--team-id <id>', 'Apple Developer team ID')
    .option('--app-version <version>', 'Marketing version (package, publish)')
    .option('--build-number <number>', 'Unique App Store build number, or "next" for one past the highest on App Store Connect (publish only)')
    .option('--minimum-macos <version>', 'Minimum supported macOS version (package, publish)')
    .option('--category <category>', 'LSApplicationCategoryType value (package, publish)')
    .option('--app-signing-identity <identity>', 'Mac App Distribution signing identity')
    .option('--installer-signing-identity <identity>', 'Mac Installer Distribution signing identity')
    .option('--provisioning-profile <path>', 'Mac App Store provisioning profile')
    .option('--icon <path>', 'Optional .icns app icon (package, publish)')
    .option('--skip-build', 'Package existing storage/framework/desktop-dist artifacts (package, publish)')
    .option('--universal', 'Ship one arm64 + x86_64 binary, merged with lipo (package, publish)')
    .option('--craft-arm64 <path>', 'Thin arm64 Craft runtime for --universal (or CRAFT_BIN_ARM64)')
    .option('--craft-x64 <path>', 'Thin x86_64 Craft runtime for --universal (or CRAFT_BIN_X64)')
    .option('--keychain <path>', 'Look for or sign with identities in this keychain file only (or APPLE_KEYCHAIN)')
    .option('--api-key-id <id>', 'App Store Connect API key ID')
    .option('--api-issuer-id <id>', 'App Store Connect API issuer ID')
    .option('--api-key-path <path>', 'App Store Connect AuthKey .p8 file')
    .option('--capabilities <types>', 'Comma-separated Apple capability types (provision)')
    .option('--app-certificate-csr <path>', 'CSR for a missing Mac App Distribution certificate (provision)')
    .option('--installer-certificate-csr <path>', 'CSR for a missing Mac Installer Distribution certificate (provision)')
    .option('--profile-name <name>', 'Provisioning profile name (provision)')
    .option('--plan', 'Report the idempotent Apple resource diff without mutating it (provision)')
    .option('--apply', 'Apply the Apple resource diff without revoking existing certificates (provision)')
    .option('--force', 'Replace an existing workflow (init)')
    .option('--sandbox-check', 'Make a locally signed sandboxed app for testing a configured launcher (package)')
    .option('--validate-only', 'Validate with App Store Connect without uploading (publish)')
    .option('--package-only', 'Create the signed package without contacting App Store Connect (publish)')
    .option('--testflight <groups>', 'After the upload, wait for processing and give the build to these comma-separated TestFlight groups (publish; default webview.appStore.testflightGroups)')
    .option('--testers <emails>', 'Invite these comma-separated Apple account emails to the first TestFlight group (publish; default webview.appStore.testers)')
    .option('--app <path>', 'Package this already-built .app instead of building one (package, publish)')
    .option('--whats-new <text>', 'TestFlight "What to Test" (default: the commit subjects since the last tag) (publish)')
    .example('buddy desktop:apple doctor')
    .example('buddy desktop:apple csr')
    .example('buddy desktop:apple provision --plan')
    .example('buddy desktop:apple init')
    .example('buddy desktop:apple package')
    .example('buddy desktop:apple publish --testflight beta')
    .example('buddy desktop:apple publish --build-number next --testflight \'Internal Testers\' --testers me@example.com')
    .example('buddy desktop:apple publish --app storage/framework/desktop/webview/darwin-arm64/App.app --build-number next')
    .action(async (action: string, options: AppleDesktopOptions & { force?: boolean }) => {
      try {
        const normalized = action.trim().toLowerCase()

        if (normalized === 'csr') {
          const metadata = packageMetadata()
          const outputDirectory = resolve(options.output || storagePath('framework/desktop-dist/apple/provisioning'))
          const { generateMacCertificateRequests } = await import('ts-pantry')
          generateMacCertificateRequests({
            outputDirectory,
            commonName: options.commonName || metadata.name,
          })
          log.success(`Generated Apple certificate requests and private keys in ${outputDirectory}`)
          return
        }

        if (normalized === 'provision') {
          if (options.plan && options.apply)
            throw new Error('Choose either --plan or --apply')

          const native = await nativeAppleConfig()
          const config = withApiKeyFile(resolveAppleDesktopConfig(options, native, undefined, native ? null : await webviewAppleConfig()))
          if (!config.bundleId)
            throw new Error('APPLE_BUNDLE_ID or --bundle-id is required')
          if (!config.apiKeyId || !config.apiIssuerId || !config.apiKeyPath || !existsSync(config.apiKeyPath))
            throw new Error('App Store Connect API key ID, issuer ID, and existing .p8 key path are required')

          const readCsr = (file?: string): string | undefined => {
            if (!file) return undefined

            const resolved = resolve(file)
            if (!existsSync(resolved)) throw new Error(`Apple certificate CSR does not exist: ${resolved}`)

            return readFileSync(resolved, 'utf8')
          }

          const { exportAppleCertificateP12, provisionMacApp } = await import('ts-pantry')
          let result

          try {
            result = await provisionMacApp({
              identifier: config.bundleId,
              name: config.appName,
              capabilities: options.capabilities?.split(',').map(value => value.trim()).filter(Boolean),
              appCertificateCsr: readCsr(options.appCertificateCsr),
              installerCertificateCsr: readCsr(options.installerCertificateCsr),
              profileName: options.profileName,
              keyId: config.apiKeyId,
              issuerId: config.apiIssuerId,
              keyPath: config.apiKeyPath,
              checkOnly: !options.apply,
            })
          }
          catch (error) {
            const diagnosed = diagnoseAppleApiError(error)
            if (diagnosed)
              throw new AppleProvisioningError(diagnosed, { cause: error })

            throw error
          }

          const outputDirectory = resolve(options.output || storagePath('framework/desktop-dist/apple/provisioning'))
          mkdirSync(outputDirectory, { recursive: true })

          for (const certificate of result.certificates) {
            if (!certificate.certificateContent) continue

            const fileName = certificate.type === 'MAC_APP_DISTRIBUTION'
              ? 'mac-app-distribution.cer'
              : 'mac-installer-distribution.cer'
            writeFileSync(join(outputDirectory, fileName), Buffer.from(certificate.certificateContent, 'base64'), { mode: 0o600 })
          }

          if (result.profile.profileContent) {
            writeFileSync(
              join(outputDirectory, 'mac-app-store.provisionprofile'),
              Buffer.from(result.profile.profileContent, 'base64'),
              { mode: 0o600 },
            )
          }

          const certificatePassword = env('APPLE_CERTIFICATE_PASSWORD')
          const certificateExports = [
            {
              type: 'MAC_APP_DISTRIBUTION',
              csr: options.appCertificateCsr,
              certificate: 'mac-app-distribution.cer',
              output: 'mac-app-distribution.p12',
              name: `${config.appName} Mac App Distribution`,
            },
            {
              type: 'MAC_INSTALLER_DISTRIBUTION',
              csr: options.installerCertificateCsr,
              certificate: 'mac-installer-distribution.cer',
              output: 'mac-installer-distribution.p12',
              name: `${config.appName} Mac Installer Distribution`,
            },
          ]

          for (const certificateExport of certificateExports) {
            const certificate = result.certificates.find(item => item.type === certificateExport.type)
            if (!certificate?.certificateContent || !certificateExport.csr || !certificatePassword)
              continue

            exportAppleCertificateP12({
              certificatePath: join(outputDirectory, certificateExport.certificate),
              privateKeyPath: resolve(certificateExport.csr.replace(/\.csr$/i, '.key')),
              outputPath: join(outputDirectory, certificateExport.output),
              password: certificatePassword,
              name: certificateExport.name,
            })
          }

          const certificates = result.certificates.map((item) => {
            const certificate = { ...item }
            delete certificate.certificateContent
            return certificate
          })

          const profile = { ...result.profile }
          delete profile.profileContent
          const diagnostics = enrichProvisioningReport({
            certificates: result.certificates as Array<{ id?: string, type?: string, name?: string, displayName?: string, expirationDate?: string | null }>,
            profile: result.profile as { id?: string, name?: string, profileState?: string | null, expirationDate?: string | null },
            appRecord: result.appRecord,
          })
          const report = {
            ...result,
            certificates,
            profile,
            expiryDiagnostics: diagnostics.expiryDiagnostics,
            prerequisites: diagnostics.prerequisites,
          }
          const reportPath = join(outputDirectory, 'provisioning-plan.json')
          writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
          log.success(`${options.apply ? 'Applied' : 'Planned'} Apple provisioning: ${reportPath}`)

          for (const diag of diagnostics.expiryDiagnostics) {
            if (diag.status === 'expired' || diag.status === 'expiring-soon')
              log.warn(diag.message)
          }

          if (!result.appRecord.exists && result.appRecord.manualAction)
            log.warn(result.appRecord.manualAction)
          return
        }

        if (normalized === 'doctor') {
          const native = await nativeAppleConfig()
          const config = withApiKeyFile(resolveAppleDesktopConfig(options, native, undefined, native ? null : await webviewAppleConfig()))
          const errors = validateAppleDesktopConfig(config, true)
          if (!signingIdentityExists(config.appSigningIdentity, config.keychain))
            errors.push(`App signing identity is not installed: ${config.appSigningIdentity}`)
          if (!signingIdentityExists(config.installerSigningIdentity, config.keychain))
            errors.push(`Installer signing identity is not installed: ${config.installerSigningIdentity}`)
          const profileCheck = inspectProvisioningProfile(config)
          if (!profileCheck.valid)
            errors.push(...profileCheck.errors)
          for (const warning of profileCheck.warnings)
            log.warn(warning)
          if (errors.length) throw new Error(errors.join('\n'))

          log.success(`Mac App Store prerequisites are ready for ${config.bundleId}`)
          return
        }

        if (normalized === 'init') {
          const workflowPath = projectPath('.github/workflows/apple-app-store.yml')
          if (existsSync(workflowPath) && !options.force)
            throw new Error(`${workflowPath} already exists. Use --force to replace it.`)

          mkdirSync(resolve(workflowPath, '..'), { recursive: true })
          writeFileSync(workflowPath, renderAppleWorkflowCaller())
          log.success(`Created ${workflowPath}`)
          return
        }

        if (normalized === 'package') {
          const { loadDesktopConfig } = await import('@stacksjs/desktop-build')
          const launcher = (await loadDesktopConfig(projectPath()))?.launcher
          const native = await nativeAppleConfig()
          const webview = native || launcher ? null : await webviewAppleConfig()
          const config = resolveAppleDesktopConfig(options, native, launcher, webview)

          if (options.sandboxCheck) {
            if (native || !launcher?.appStore) throw new Error('--sandbox-check requires desktop.launcher.appStore')

            if (!options.skipBuild) await buildDesktop()
            const app = await packageLocalLauncher(config, launcher.appStore, true)
            log.success(`Built sandboxed app ${app}`)
            return
          }

          const packagePath = await packageAppleDesktop(withKeychainIdentities(config), Boolean(options.skipBuild), native, { app: options.app, webview })
          log.success(`Created signed Mac App Store package ${packagePath}`)
          return
        }

        if (normalized === 'publish') {
          const { loadDesktopConfig } = await import('@stacksjs/desktop-build')
          const launcher = (await loadDesktopConfig(projectPath()))?.launcher
          const native = await nativeAppleConfig()
          const webview = native || launcher ? null : await webviewAppleConfig()
          const uploading = !options.validateOnly && !options.packageOnly
          const explicit = parseList(options.testflight)
          if ((explicit.length || options.testers) && !uploading)
            throw new Error('--testflight and --testers need an upload, so they cannot be combined with --validate-only or --package-only')

          const testers = parseList(options.testers ?? webview?.appStore?.testers)
          const groups = explicit.length ? explicit : uploading ? parseList(webview?.appStore?.testflightGroups) : []
          if (testers.length && !groups.length)
            throw new Error('Testers are invited to a TestFlight group: name one with --testflight or webview.appStore.testflightGroups')

          const config = await releaseConfig(options, native, launcher, webview)
          const packagePath = await packageAppleDesktop(config, Boolean(options.skipBuild), native, { app: options.app, webview })
          if (!options.packageOnly)
            validateOrUpload(packagePath, config, Boolean(options.validateOnly))
          log.success(options.packageOnly
            ? `Created signed Mac App Store package ${packagePath}`
            : options.validateOnly
              ? `Validated ${packagePath} with App Store Connect`
              : `Uploaded ${packagePath} to App Store Connect`)
          if (groups.length)
            await distributeToTestFlight(config, groups, options.whatsNew ?? commitsSinceLastTag(), testers)
          return
        }

        throw new Error(`Unknown desktop:apple action "${action}". Use one of: csr, provision, doctor, init, package, publish.`)
      }
      catch (error) {
        fail(error)
      }
    })
}
