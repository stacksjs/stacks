/**
 * Desktop signing, multi-platform artifact verification, and distribution
 * receipts (stacksjs/stacks#2059, S3-101).
 *
 * Covers Mac App Store (.app + .pkg), notarized direct macOS (.app + .dmg +
 * update .zip), Windows Authenticode (.msi + .exe), and Linux artifacts
 * (.AppImage, .deb, .rpm, optional GPG signature), plus Ed25519 update manifest
 * and install/rollback lifecycle verification. Emits a tamper-evident SHA-256
 * receipt that feeds directly into `buddy release:orchestrate --desktop-receipt`.
 */
import type {
  DesktopUpdateManifest,
  DesktopVerifiedInstallResult,
} from '@stacksjs/desktop-build'
import type { CommandRunner } from './ios-upload'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, relative } from 'node:path'
import {
  computePathDigest,
  signtoolVerifyArgs,
  validateUpdateManifest,
  verifyUpdateManifestSignature,
} from '@stacksjs/desktop-build'
import { assertNoUndecryptedEnvValues } from '@stacksjs/env'
import { sha256File } from './ios-appstore-delivery'
import { runCommand } from './ios-upload'

export const DESKTOP_DISTRIBUTION_SCHEMA_VERSION = '1.0.0' as const

export type DesktopDistributionMode = 'plan' | 'apply'
export type DesktopDistributionChannel = 'mac-app-store' | 'direct-notarized' | 'windows' | 'linux'
export type DesktopDistributionStatus = 'verified' | 'distributed' | 'planned' | 'blocked' | 'failed' | 'cancelled'
export type DesktopArtifactKind = 'app' | 'pkg' | 'dmg' | 'zip' | 'msi' | 'exe' | 'appimage' | 'deb' | 'rpm' | 'other'

export type DesktopDistributionErrorCode
  = | 'invalid-input'
    | 'signing-validation-failed'
    | 'artifact-validation-failed'
    | 'notarization-failed'
    | 'lifecycle-failed'
    | 'encrypted-secret'
    | 'cancelled'

export class DesktopDistributionError extends Error {
  readonly code: DesktopDistributionErrorCode

  constructor(code: DesktopDistributionErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'DesktopDistributionError'
    this.code = code
  }
}

export interface DesktopNestedBinaryCheck {
  relativePath: string
  verified: boolean
  error?: string
}

export interface MacosAppVerificationResult {
  valid: boolean
  channel: 'mac-app-store' | 'direct-notarized'
  appPath: string
  treeSha256: string | null
  bundleId: string | null
  version: string | null
  buildNumber: string | null
  minimumMacos: string | null
  teamIdentifier: string | null
  authorities: string[]
  hardenedRuntime: boolean
  sandboxEnabled: boolean
  entitlements: string[]
  embeddedProfilePresent: boolean
  codesignVerified: boolean
  nestedBinaries: DesktopNestedBinaryCheck[]
  notarized: boolean
  stapled: boolean
  gatekeeperAccepted: boolean
  errors: string[]
  warnings: string[]
}

export interface VerifyMacosAppBundleOptions {
  appPath: string
  channel: 'mac-app-store' | 'direct-notarized'
  expectedBundleId?: string
  expectedVersion?: string
  expectedBuildNumber?: string
  expectedTeamId?: string
  requireNotarized?: boolean
  requireHardenedRuntime?: boolean
  run?: CommandRunner
  signal?: AbortSignal
}

export interface MacosPackageVerificationResult {
  valid: boolean
  channel: 'mac-app-store' | 'direct-notarized'
  packagePath: string
  sha256: string | null
  bytes: number | null
  xarHeaderValid: boolean
  signed: boolean
  installerAuthority: string | null
  teamIdentifier: string | null
  notarized: boolean
  stapled: boolean
  errors: string[]
  warnings: string[]
}

export interface VerifyMacosPackageOptions {
  packagePath: string
  channel: 'mac-app-store' | 'direct-notarized'
  expectedTeamId?: string
  requireNotarized?: boolean
  run?: CommandRunner
  signal?: AbortSignal
}

export interface MacosDmgVerificationResult {
  valid: boolean
  dmgPath: string
  sha256: string | null
  bytes: number | null
  signed: boolean
  authorities: string[]
  teamIdentifier: string | null
  notarized: boolean
  stapled: boolean
  gatekeeperAccepted: boolean
  errors: string[]
  warnings: string[]
}

export interface VerifyMacosDmgOptions {
  dmgPath: string
  expectedTeamId?: string
  requireSigned?: boolean
  requireNotarized?: boolean
  run?: CommandRunner
  signal?: AbortSignal
}

export interface WindowsArtifactVerificationResult {
  valid: boolean
  artifactPath: string
  kind: 'msi' | 'exe'
  sha256: string | null
  bytes: number | null
  formatHeaderValid: boolean
  signed: boolean
  timestamped: boolean
  publisherSubject: string | null
  verifier: 'signtool' | 'powershell'
  errors: string[]
  warnings: string[]
}

export interface VerifyWindowsArtifactOptions {
  artifactPath: string
  expectedPublisher?: string
  allowUnsigned?: boolean
  requireTimestamp?: boolean
  verifier?: 'signtool' | 'powershell'
  run?: CommandRunner
  signal?: AbortSignal
}

export interface LinuxArtifactVerificationResult {
  valid: boolean
  artifactPath: string
  kind: 'appimage' | 'deb' | 'rpm'
  sha256: string | null
  bytes: number | null
  formatHeaderValid: boolean
  executable: boolean | null
  packageName: string | null
  packageVersion: string | null
  architecture: string | null
  gpgVerified: boolean
  gpgSignaturePath: string | null
  gpgSigner: string | null
  errors: string[]
  warnings: string[]
}

export interface VerifyLinuxArtifactOptions {
  artifactPath: string
  expectedVersion?: string
  expectedArchitecture?: string
  expectedSha256?: string
  signaturePath?: string
  requireGpgSignature?: boolean
  requireExecutable?: boolean
  inspectMetadata?: boolean
  run?: CommandRunner
  signal?: AbortSignal
}

export interface DesktopVerifiedArtifactEntry {
  channel: DesktopDistributionChannel
  platform: 'darwin' | 'win32' | 'linux'
  architecture?: string
  kind: DesktopArtifactKind
  path: string
  sha256: string
  bytes: number
  signed: boolean
  notarized: boolean
}

export interface DesktopStoreDeliveryResult {
  channel: DesktopDistributionChannel
  store: 'app-store-connect' | 'github-releases' | 'pantry' | 'custom'
  state: 'planned' | 'validated' | 'uploaded' | 'ready' | 'failed' | 'skipped'
  referenceId?: string
  detail?: string
}

export interface DesktopUpdateManifestCheck {
  platform: string
  architecture: string
  version: string
  signingKeyId: string
  sha256: string
  valid: boolean
  error?: string
}

export interface DesktopDistributionReceipt {
  schemaVersion: typeof DESKTOP_DISTRIBUTION_SCHEMA_VERSION
  generatedAt: string
  mode: DesktopDistributionMode
  status: DesktopDistributionStatus
  reusedFromReceipt: boolean
  app: {
    name: string
    bundleId: string
    version: string
    buildNumber?: string
    teamId?: string
  }
  source: {
    commitSha: string
    tag: string
    branch?: string
  }
  artifacts: DesktopVerifiedArtifactEntry[]
  verification: {
    macAppStore: {
      app: MacosAppVerificationResult | null
      pkg: MacosPackageVerificationResult | null
    } | null
    macDirect: {
      app: MacosAppVerificationResult | null
      dmg: MacosDmgVerificationResult | null
      updateZipSha256: string | null
    } | null
    windows: WindowsArtifactVerificationResult[]
    linux: LinuxArtifactVerificationResult[]
    updateManifests: DesktopUpdateManifestCheck[]
  }
  lifecycle: DesktopVerifiedInstallResult[]
  deliveries: DesktopStoreDeliveryResult[]
  errors: string[]
  warnings: string[]
  receiptSha256: string
}

export interface ExecuteDesktopDistributionOptions {
  mode?: DesktopDistributionMode
  app: {
    name: string
    bundleId: string
    version: string
    buildNumber?: string
    teamId?: string
  }
  source: {
    commitSha: string
    tag?: string
    branch?: string
  }
  macAppStore?: {
    appPath?: string
    packagePath?: string
    architecture?: string
    deliver?: (context: { mode: DesktopDistributionMode, packagePath?: string, appPath?: string, signal?: AbortSignal }) => Promise<DesktopStoreDeliveryResult>
  }
  macDirect?: {
    appPath?: string
    dmgPath?: string
    updateZipPath?: string
    architecture?: string
    requireNotarized?: boolean
    requireSigned?: boolean
    deliver?: (context: { mode: DesktopDistributionMode, dmgPath?: string, appPath?: string, updateZipPath?: string, signal?: AbortSignal }) => Promise<DesktopStoreDeliveryResult>
  }
  windows?: Array<{
    artifactPath: string
    architecture?: string
    expectedPublisher?: string
    allowUnsigned?: boolean
    requireTimestamp?: boolean
    verifier?: 'signtool' | 'powershell'
  }>
  linux?: Array<{
    artifactPath: string
    architecture?: string
    expectedVersion?: string
    expectedSha256?: string
    signaturePath?: string
    requireGpgSignature?: boolean
    requireExecutable?: boolean
    inspectMetadata?: boolean
  }>
  updateManifests?: Array<{
    manifest: DesktopUpdateManifest
    trustedKeys: Record<string, string>
    artifactPath?: string
  }>
  lifecycle?: DesktopVerifiedInstallResult[]
  receiptPath?: string
  force?: boolean
  env?: Record<string, string | undefined>
  run?: CommandRunner
  signal?: AbortSignal
  now?: () => Date
}

export interface VerifyDesktopDistributionReceiptOptions {
  verifyArtifactsOnDisk?: boolean
  expectedCommit?: string
  expectedVersion?: string
  expectedBundleId?: string
}

export interface DesktopReceiptVerificationReport {
  valid: boolean
  errors: string[]
  warnings: string[]
  verifiedArtifacts: number
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map(item => stableJson(item)).join(',')}]`

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
}

function sha256Text(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

export function computeDesktopReceiptSha256(body: Omit<DesktopDistributionReceipt, 'receiptSha256'>): string {
  return sha256Text(stableJson(body))
}

function assertNotCancelled(signal?: AbortSignal, phase = 'desktop distribution'): void {
  if (signal?.aborted) {
    throw new DesktopDistributionError('cancelled', `Cancelled during ${phase}.`)
  }
}

function readMagicBytes(filePath: string, length: number): Buffer {
  const fd = openSync(filePath, 'r')

  try {
    const buf = Buffer.alloc(length)
    const read = readSync(fd, buf, 0, length, 0)
    return buf.subarray(0, read)
  }
  finally {
    closeSync(fd)
  }
}

const MACH_O_MAGICS = new Set([0xFEEDFACE, 0xFEEDFACF, 0xCEFAEDFE, 0xCFFAEDFE, 0xCAFEBABE, 0xBEBAFECA])

function isMachOBinaryFile(filePath: string): boolean {
  try {
    const stats = lstatSync(filePath)
    if (!stats.isFile() || stats.size < 4)
      return false

    const magic = readMagicBytes(filePath, 4)
    if (magic.length < 4)
      return false

    return MACH_O_MAGICS.has(magic.readUInt32BE(0))
  }
  catch {
    return false
  }
}

function collectNestedMachOBinaries(appPath: string): string[] {
  const contentsDir = join(appPath, 'Contents')
  if (!existsSync(contentsDir))
    return []

  const candidates: string[] = []
  const subdirs = ['MacOS', 'Frameworks', 'Helpers', 'PlugIns', 'XPCServices', 'Library']
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry)
      const stats = lstatSync(full)
      if (stats.isSymbolicLink())
        continue

      if (stats.isDirectory()) {
        walk(full)
      }
      else if (isMachOBinaryFile(full)) {
        candidates.push(full)
      }
    }
  }

  for (const sub of subdirs) {
    const full = join(contentsDir, sub)
    if (existsSync(full) && lstatSync(full).isDirectory())
      walk(full)
  }

  return candidates
}

function parseXmlPlistStrings(xml: string): Record<string, string> {
  const result: Record<string, string> = {}
  const pattern = /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g

  for (const match of xml.matchAll(pattern)) {
    const key = match[1]?.trim()
    const value = match[2]?.trim()
    if (key)
      result[key] = value ?? ''
  }

  return result
}

function parseEntitlementKeys(xml: string): { keys: string[], booleans: Record<string, boolean> } {
  const keys: string[] = []
  const booleans: Record<string, boolean> = {}
  const keyPattern = /<key>([^<]+)<\/key>\s*<(true|false|string|array|dict)\b/g

  for (const match of xml.matchAll(keyPattern)) {
    const key = match[1]?.trim()
    const tag = match[2]
    if (!key)
      continue

    keys.push(key)
    if (tag === 'true')
      booleans[key] = true
    else if (tag === 'false')
      booleans[key] = false
  }

  return { keys, booleans }
}

function parseCodesignDetails(output: string): {
  identifier: string | null
  teamIdentifier: string | null
  authorities: string[]
  hardenedRuntime: boolean
  adhoc: boolean
} {
  const identifier = output.match(/^Identifier=(.+)$/m)?.[1]?.trim() ?? null
  const rawTeam = output.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim() ?? null
  const teamIdentifier = rawTeam && rawTeam !== 'not set' ? rawTeam : null
  const authorities = [...output.matchAll(/^Authority=(.+)$/gm)]
    .map(match => match[1]?.trim() ?? '')
    .filter(Boolean)
  const flagsLine = output.match(/^CodeDirectory\b.*flags=0x[0-9a-f]+\(([^)]*)\)/mi)?.[1] ?? ''
  const flags = flagsLine.split(',').map(part => part.trim().toLowerCase()).filter(Boolean)
  const hardenedRuntime = flags.includes('runtime')
  const adhoc = flags.includes('adhoc') || /^Signature=adhoc$/m.test(output)
  return { identifier, teamIdentifier, authorities, hardenedRuntime, adhoc }
}

/**
 * Verify a macOS `.app` bundle's Info.plist metadata, nested Mach-O signatures,
 * outer codesign seal, distribution authority, App Sandbox entitlements,
 * embedded provisioning profile (for Mac App Store), and notarization/Gatekeeper
 * status (for notarized direct distribution).
 */
export async function verifyMacosAppBundle(options: VerifyMacosAppBundleOptions): Promise<MacosAppVerificationResult> {
  assertNotCancelled(options.signal, 'macOS app bundle verification')
  const run = options.run ?? runCommand
  const errors: string[] = []
  const warnings: string[] = []
  const nestedBinaries: DesktopNestedBinaryCheck[] = []

  const empty: MacosAppVerificationResult = {
    valid: false,
    channel: options.channel,
    appPath: options.appPath,
    treeSha256: null,
    bundleId: null,
    version: null,
    buildNumber: null,
    minimumMacos: null,
    teamIdentifier: null,
    authorities: [],
    hardenedRuntime: false,
    sandboxEnabled: false,
    entitlements: [],
    embeddedProfilePresent: false,
    codesignVerified: false,
    nestedBinaries,
    notarized: false,
    stapled: false,
    gatekeeperAccepted: false,
    errors,
    warnings,
  }

  if (!options.appPath || !existsSync(options.appPath) || !lstatSync(options.appPath).isDirectory()) {
    errors.push(`macOS app bundle does not exist or is not a directory: ${options.appPath}`)
    return empty
  }

  const treeSha256 = computePathDigest(options.appPath)
  const plistPath = join(options.appPath, 'Contents', 'Info.plist')
  let bundleId: string | null = null
  let version: string | null = null
  let buildNumber: string | null = null
  let minimumMacos: string | null = null

  if (!existsSync(plistPath)) {
    errors.push(`Missing Info.plist in app bundle: ${plistPath}`)
  }
  else {
    const rawPlist = readFileSync(plistPath, 'utf8')

    if (rawPlist.includes('<plist')) {
      const parsed = parseXmlPlistStrings(rawPlist)
      bundleId = parsed.CFBundleIdentifier ?? null
      version = parsed.CFBundleShortVersionString ?? null
      buildNumber = parsed.CFBundleVersion ?? null
      minimumMacos = parsed.LSMinimumSystemVersion ?? null
    }
    else {
      const converted = await run(['plutil', '-convert', 'json', '-o', '-', plistPath])

      if (converted.code === 0) {
        try {
          const parsed = JSON.parse(converted.output) as Record<string, unknown>
          bundleId = typeof parsed.CFBundleIdentifier === 'string' ? parsed.CFBundleIdentifier : null
          version = typeof parsed.CFBundleShortVersionString === 'string' ? parsed.CFBundleShortVersionString : null
          buildNumber = typeof parsed.CFBundleVersion === 'string' ? parsed.CFBundleVersion : null
          minimumMacos = typeof parsed.LSMinimumSystemVersion === 'string' ? parsed.LSMinimumSystemVersion : null
        }
        catch {
          errors.push(`Failed to parse Info.plist JSON for ${plistPath}`)
        }
      }
      else {
        errors.push(`Failed to inspect Info.plist (${plistPath}): ${converted.output.trim()}`)
      }
    }
  }

  if (options.expectedBundleId && bundleId !== options.expectedBundleId)
    errors.push(`Bundle identifier mismatch: expected ${options.expectedBundleId}, got ${bundleId ?? 'missing'}.`)
  if (options.expectedVersion && version !== options.expectedVersion)
    errors.push(`Bundle version mismatch: expected ${options.expectedVersion}, got ${version ?? 'missing'}.`)
  if (options.expectedBuildNumber && buildNumber !== options.expectedBuildNumber)
    errors.push(`Bundle build number mismatch: expected ${options.expectedBuildNumber}, got ${buildNumber ?? 'missing'}.`)

  // 1. Verify every nested Mach-O executable/helper inside the bundle.
  const machos = collectNestedMachOBinaries(options.appPath)

  for (const binary of machos) {
    assertNotCancelled(options.signal, `nested binary signature check (${basename(binary)})`)
    const rel = relative(options.appPath, binary)
    const nestedResult = await run(['codesign', '--verify', '--strict', '--verbose=2', binary])

    if (nestedResult.code === 0) {
      nestedBinaries.push({ relativePath: rel, verified: true })
    }
    else {
      const msg = nestedResult.output.trim() || `codesign exited ${nestedResult.code}`
      nestedBinaries.push({ relativePath: rel, verified: false, error: msg })
      errors.push(`Nested Mach-O binary failed codesign verification (${rel}): ${msg}`)
    }
  }

  // 2. Verify outer bundle deep strict signature.
  assertNotCancelled(options.signal, 'macOS bundle codesign --verify')
  const verifyResult = await run(['codesign', '--verify', '--deep', '--strict', '--verbose=2', options.appPath])
  const codesignVerified = verifyResult.code === 0

  if (!codesignVerified) {
    errors.push(`macOS bundle failed codesign --verify --deep --strict: ${verifyResult.output.trim() || `exit ${verifyResult.code}`}`)
  }

  // 3. Inspect signing authority, team ID, and hardened runtime flags.
  assertNotCancelled(options.signal, 'macOS bundle codesign -dvv')
  const detailsResult = await run(['codesign', '-dvv', options.appPath])
  const details = parseCodesignDetails(detailsResult.output)

  if (detailsResult.code !== 0) {
    errors.push(`Failed to read codesign metadata: ${detailsResult.output.trim() || `exit ${detailsResult.code}`}`)
  }

  if (details.adhoc) {
    errors.push('App bundle is signed ad hoc; release artifacts require an Apple distribution or Developer ID certificate.')
  }

  if (options.expectedTeamId && details.teamIdentifier !== options.expectedTeamId) {
    errors.push(`TeamIdentifier mismatch: expected ${options.expectedTeamId}, got ${details.teamIdentifier ?? 'missing'}.`)
  }

  if (options.expectedBundleId && details.identifier && details.identifier !== options.expectedBundleId) {
    errors.push(`Code signature identifier mismatch: expected ${options.expectedBundleId}, got ${details.identifier}.`)
  }

  if (options.channel === 'mac-app-store') {
    const hasMasAuthority = details.authorities.some(a =>
      a.startsWith('Apple Distribution:') || a.startsWith('3rd Party Mac Developer Application:'),
    )

    if (!hasMasAuthority) {
      errors.push(`Mac App Store bundle must be signed with Apple Distribution or 3rd Party Mac Developer Application (found: ${details.authorities.join(', ') || 'none'}).`)
    }
  }
  else {
    const hasDevId = details.authorities.some(a => a.startsWith('Developer ID Application:'))

    if (!hasDevId) {
      errors.push(`Direct-distribution macOS bundle must be signed with Developer ID Application (found: ${details.authorities.join(', ') || 'none'}).`)
    }

    if ((options.requireHardenedRuntime ?? true) && !details.hardenedRuntime) {
      errors.push('Direct-distribution macOS bundle is missing hardened runtime (codesign --options runtime).')
    }
  }

  // 4. Inspect signed entitlements & App Sandbox.
  assertNotCancelled(options.signal, 'macOS bundle entitlements check')
  const entResult = await run(['codesign', '-d', '--entitlements', ':-', '--xml', options.appPath])
  const parsedEnt = entResult.code === 0 ? parseEntitlementKeys(entResult.output) : { keys: [], booleans: {} }
  const sandboxEnabled = parsedEnt.booleans['com.apple.security.app-sandbox'] === true
  const embeddedProfilePresent = existsSync(join(options.appPath, 'Contents', 'embedded.provisionprofile'))

  if (options.channel === 'mac-app-store') {
    if (!sandboxEnabled)
      errors.push('Mac App Store bundle is missing com.apple.security.app-sandbox=true entitlement.')
    if (!embeddedProfilePresent)
      errors.push('Mac App Store bundle is missing Contents/embedded.provisionprofile.')
  }

  // 5. Notarization, stapling, and Gatekeeper assessment (for direct-notarized).
  let stapled = false
  let gatekeeperAccepted = false
  const requireNotarized = options.requireNotarized ?? (options.channel === 'direct-notarized')

  if (options.channel === 'direct-notarized' && requireNotarized) {
    assertNotCancelled(options.signal, 'macOS bundle stapler validate')
    const stapler = await run(['xcrun', 'stapler', 'validate', options.appPath])
    stapled = stapler.code === 0
    if (!stapled)
      errors.push(`Notarization ticket is not stapled to app bundle: ${stapler.output.trim() || `exit ${stapler.code}`}`)

    assertNotCancelled(options.signal, 'macOS bundle spctl assessment')
    const spctl = await run(['spctl', '-a', '-t', 'exec', '-vv', options.appPath])
    gatekeeperAccepted = spctl.code === 0
    if (!gatekeeperAccepted)
      errors.push(`Gatekeeper (spctl) rejected app bundle: ${spctl.output.trim() || `exit ${spctl.code}`}`)
  }

  const notarized = options.channel === 'direct-notarized' ? (stapled && gatekeeperAccepted) : false

  return {
    valid: errors.length === 0,
    channel: options.channel,
    appPath: options.appPath,
    treeSha256,
    bundleId: bundleId ?? details.identifier,
    version,
    buildNumber,
    minimumMacos,
    teamIdentifier: details.teamIdentifier,
    authorities: details.authorities,
    hardenedRuntime: details.hardenedRuntime,
    sandboxEnabled,
    entitlements: parsedEnt.keys,
    embeddedProfilePresent,
    codesignVerified,
    nestedBinaries,
    notarized,
    stapled,
    gatekeeperAccepted,
    errors,
    warnings,
  }
}

/**
 * Verify a signed macOS `.pkg` installer (Mac App Store or Developer ID direct)
 * using XAR container magic, `pkgutil --check-signature`, and optional stapled
 * notarization ticket verification.
 */
export async function verifyMacosPackage(options: VerifyMacosPackageOptions): Promise<MacosPackageVerificationResult> {
  assertNotCancelled(options.signal, 'macOS installer package verification')
  const run = options.run ?? runCommand
  const errors: string[] = []
  const warnings: string[] = []

  if (!options.packagePath || !existsSync(options.packagePath) || !lstatSync(options.packagePath).isFile()) {
    errors.push(`macOS installer package does not exist: ${options.packagePath}`)
    return {
      valid: false,
      channel: options.channel,
      packagePath: options.packagePath,
      sha256: null,
      bytes: null,
      xarHeaderValid: false,
      signed: false,
      installerAuthority: null,
      teamIdentifier: null,
      notarized: false,
      stapled: false,
      errors,
      warnings,
    }
  }

  const { sha256, bytes } = sha256File(options.packagePath)
  const magic = readMagicBytes(options.packagePath, 4)
  const xarHeaderValid = magic.toString('ascii') === 'xar!'
  if (!xarHeaderValid)
    errors.push(`macOS .pkg does not begin with a valid XAR header ("xar!"): ${options.packagePath}`)

  const pkgCheck = await run(['pkgutil', '--check-signature', options.packagePath])
  const out = pkgCheck.output
  const signed = pkgCheck.code === 0 && /Status:\s*signed/i.test(out)

  if (!signed) {
    errors.push(`Installer package failed pkgutil --check-signature: ${out.trim() || `exit ${pkgCheck.code}`}`)
  }

  const authorityMatch = out.match(/1\.\s+([^\r\n]+)/)
  const installerAuthority = authorityMatch?.[1]?.trim() ?? null
  const teamMatch = installerAuthority?.match(/\(([A-Z0-9]{10})\)\s*$/)
  const teamIdentifier = teamMatch?.[1] ?? null

  if (options.channel === 'mac-app-store') {
    const validMasInstaller = Boolean(
      installerAuthority
      && (installerAuthority.startsWith('3rd Party Mac Developer Installer:')
        || installerAuthority.startsWith('Apple Distribution:')),
    )

    if (signed && !validMasInstaller) {
      errors.push(`Mac App Store .pkg must be signed with 3rd Party Mac Developer Installer (found: ${installerAuthority ?? 'none'}).`)
    }
  }
  else {
    const validDirectInstaller = Boolean(installerAuthority && installerAuthority.startsWith('Developer ID Installer:'))

    if (signed && !validDirectInstaller) {
      errors.push(`Direct-distribution .pkg must be signed with Developer ID Installer (found: ${installerAuthority ?? 'none'}).`)
    }
  }

  if (options.expectedTeamId && teamIdentifier !== options.expectedTeamId) {
    errors.push(`Installer package TeamIdentifier mismatch: expected ${options.expectedTeamId}, got ${teamIdentifier ?? 'missing'}.`)
  }

  let stapled = false
  const requireNotarized = options.requireNotarized ?? (options.channel === 'direct-notarized')

  if (options.channel === 'direct-notarized' && requireNotarized) {
    const stapler = await run(['xcrun', 'stapler', 'validate', options.packagePath])
    stapled = stapler.code === 0
    if (!stapled)
      errors.push(`Direct-distribution .pkg is missing a stapled notarization ticket: ${stapler.output.trim() || `exit ${stapler.code}`}`)
  }

  return {
    valid: errors.length === 0,
    channel: options.channel,
    packagePath: options.packagePath,
    sha256,
    bytes,
    xarHeaderValid,
    signed,
    installerAuthority,
    teamIdentifier,
    notarized: stapled,
    stapled,
    errors,
    warnings,
  }
}

/**
 * Verify a direct-distribution macOS `.dmg` disk image: Developer ID signature,
 * Gatekeeper primary-signature assessment (`spctl`), and stapled notarization ticket.
 */
export async function verifyMacosDmg(options: VerifyMacosDmgOptions): Promise<MacosDmgVerificationResult> {
  assertNotCancelled(options.signal, 'macOS DMG verification')
  const run = options.run ?? runCommand
  const errors: string[] = []
  const warnings: string[] = []

  if (!options.dmgPath || !existsSync(options.dmgPath) || !lstatSync(options.dmgPath).isFile()) {
    errors.push(`macOS DMG does not exist: ${options.dmgPath}`)
    return {
      valid: false,
      dmgPath: options.dmgPath,
      sha256: null,
      bytes: null,
      signed: false,
      authorities: [],
      teamIdentifier: null,
      notarized: false,
      stapled: false,
      gatekeeperAccepted: false,
      errors,
      warnings,
    }
  }

  const { sha256, bytes } = sha256File(options.dmgPath)
  if (bytes === 0)
    errors.push(`macOS DMG is empty: ${options.dmgPath}`)

  const requireSigned = options.requireSigned ?? true
  const requireNotarized = options.requireNotarized ?? true

  const verify = await run(['codesign', '--verify', '--verbose=2', options.dmgPath])
  const detailsRes = await run(['codesign', '-dvv', options.dmgPath])
  const details = parseCodesignDetails(detailsRes.output)
  const hasDevId = details.authorities.some(a => a.startsWith('Developer ID Application:'))
  const signed = verify.code === 0 && detailsRes.code === 0 && !details.adhoc && hasDevId

  if (requireSigned && !signed) {
    errors.push(`macOS DMG must be signed with Developer ID Application (verify exit=${verify.code}, authorities=${details.authorities.join(', ') || 'none'}).`)
  }

  if (options.expectedTeamId && details.teamIdentifier !== options.expectedTeamId) {
    errors.push(`DMG TeamIdentifier mismatch: expected ${options.expectedTeamId}, got ${details.teamIdentifier ?? 'missing'}.`)
  }

  let stapled = false
  let gatekeeperAccepted = false

  if (requireNotarized) {
    const spctl = await run(['spctl', '-a', '-t', 'open', '--context', 'context:primary-signature', options.dmgPath])
    gatekeeperAccepted = spctl.code === 0
    if (!gatekeeperAccepted)
      errors.push(`Gatekeeper (spctl) rejected DMG: ${spctl.output.trim() || `exit ${spctl.code}`}`)

    const stapler = await run(['xcrun', 'stapler', 'validate', options.dmgPath])
    stapled = stapler.code === 0
    if (!stapled)
      errors.push(`Notarization ticket is not stapled to DMG: ${stapler.output.trim() || `exit ${stapler.code}`}`)
  }

  return {
    valid: errors.length === 0,
    dmgPath: options.dmgPath,
    sha256,
    bytes,
    signed,
    authorities: details.authorities,
    teamIdentifier: details.teamIdentifier,
    notarized: stapled && gatekeeperAccepted,
    stapled,
    gatekeeperAccepted,
    errors,
    warnings,
  }
}

/**
 * Verify a Windows desktop artifact (`.msi` or `.exe`): binary container header
 * (OLE Compound File for MSI, MZ PE header for EXE), SHA-256 digest, and
 * Authenticode signature + RFC3161 timestamp verification (fail-closed by default).
 */
export async function verifyWindowsSignedArtifact(options: VerifyWindowsArtifactOptions): Promise<WindowsArtifactVerificationResult> {
  assertNotCancelled(options.signal, 'Windows artifact verification')
  const run = options.run ?? runCommand
  const verifier = options.verifier ?? 'signtool'
  const ext = extname(options.artifactPath).toLowerCase()
  const kind: 'msi' | 'exe' = ext === '.exe' ? 'exe' : 'msi'
  const errors: string[] = []
  const warnings: string[] = []

  if (!options.artifactPath || !existsSync(options.artifactPath) || !lstatSync(options.artifactPath).isFile()) {
    errors.push(`Windows artifact does not exist: ${options.artifactPath}`)
    return {
      valid: false,
      artifactPath: options.artifactPath,
      kind,
      sha256: null,
      bytes: null,
      formatHeaderValid: false,
      signed: false,
      timestamped: false,
      publisherSubject: null,
      verifier,
      errors,
      warnings,
    }
  }

  const { sha256, bytes } = sha256File(options.artifactPath)
  const magic = readMagicBytes(options.artifactPath, 8)
  let formatHeaderValid = false

  if (kind === 'exe') {
    formatHeaderValid = magic.length >= 2 && magic[0] === 0x4D && magic[1] === 0x5A
    if (!formatHeaderValid)
      errors.push(`Windows .exe does not begin with a valid PE/MZ header: ${options.artifactPath}`)
  }
  else {
    // OLE2 Compound File Binary Format header: D0 CF 11 E0 A1 B1 1A E1
    const ole = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]
    formatHeaderValid = magic.length >= 8 && ole.every((byte, idx) => magic[idx] === byte)
    if (!formatHeaderValid)
      errors.push(`Windows .msi does not begin with a valid OLE Compound File header: ${options.artifactPath}`)
  }

  let signed = false
  let timestamped = false
  let publisherSubject: string | null = null

  if (verifier === 'signtool') {
    const res = await run(signtoolVerifyArgs(options.artifactPath))
    const out = res.output
    signed = res.code === 0 && /Successfully verified/i.test(out)
    const subjectMatch = out.match(/Issued to:\s*([^\r\n]+)/i) ?? out.match(/Subject:\s*([^\r\n]+)/i)
    publisherSubject = subjectMatch?.[1]?.trim() ?? null
    timestamped = /The signature is timestamped:|Timestamp Verified by:/i.test(out)

    if (!signed) {
      if (options.allowUnsigned)
        warnings.push(`Windows artifact is unsigned or failed signtool verify (allowed by allowUnsigned): ${out.trim()}`)
      else
        errors.push(`Windows Authenticode verification failed (signtool): ${out.trim() || `exit ${res.code}`}`)
    }
  }
  else {
    const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:STACKS_SIGNER_FILE; Write-Output ("STATUS=" + $s.Status); if ($s.SignerCertificate) { Write-Output ("SUBJECT=" + $s.SignerCertificate.Subject) }; if ($s.TimeStamperCertificate) { Write-Output ("TIMESTAMP=" + $s.TimeStamperCertificate.Subject) }'
    const res = await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], {
      env: { STACKS_SIGNER_FILE: options.artifactPath },
    })
    const status = res.output.match(/^STATUS=(.+)$/m)?.[1]?.trim() ?? ''
    publisherSubject = res.output.match(/^SUBJECT=(.+)$/m)?.[1]?.trim() ?? null
    timestamped = /^TIMESTAMP=.+$/m.test(res.output)
    signed = res.code === 0 && status === 'Valid'

    if (!signed) {
      if (options.allowUnsigned)
        warnings.push(`Windows artifact Authenticode status is "${status || 'unknown'}" (allowed by allowUnsigned).`)
      else
        errors.push(`Windows Authenticode verification failed (status=${status || `exit ${res.code}`}): ${res.output.trim()}`)
    }
  }

  if (signed && (options.requireTimestamp ?? true) && !timestamped) {
    errors.push(`Windows Authenticode signature on ${basename(options.artifactPath)} is missing a trusted timestamp counter-signature.`)
  }

  if (signed && options.expectedPublisher) {
    const expected = options.expectedPublisher.trim().toLowerCase()

    if (!publisherSubject || !publisherSubject.toLowerCase().includes(expected)) {
      errors.push(`Windows signer subject mismatch: expected "${options.expectedPublisher}", got "${publisherSubject ?? 'missing'}".`)
    }
  }

  return {
    valid: errors.length === 0,
    artifactPath: options.artifactPath,
    kind,
    sha256,
    bytes,
    formatHeaderValid,
    signed,
    timestamped,
    publisherSubject,
    verifier,
    errors,
    warnings,
  }
}

/**
 * Verify a Linux desktop artifact (`.AppImage`, `.deb`, or `.rpm`): binary
 * format magic, executable bit (for AppImage), optional SHA-256 pinning,
 * package metadata inspection (`dpkg-deb` / `rpm`), and optional detached GPG
 * signature verification (`gpg --batch --verify`).
 */
export async function verifyLinuxDesktopArtifact(options: VerifyLinuxArtifactOptions): Promise<LinuxArtifactVerificationResult> {
  assertNotCancelled(options.signal, 'Linux artifact verification')
  const run = options.run ?? runCommand
  const lower = options.artifactPath.toLowerCase()
  const kind: 'appimage' | 'deb' | 'rpm' = lower.endsWith('.deb') ? 'deb' : lower.endsWith('.rpm') ? 'rpm' : 'appimage'
  const errors: string[] = []
  const warnings: string[] = []

  if (!options.artifactPath || !existsSync(options.artifactPath) || !lstatSync(options.artifactPath).isFile()) {
    errors.push(`Linux artifact does not exist: ${options.artifactPath}`)
    return {
      valid: false,
      artifactPath: options.artifactPath,
      kind,
      sha256: null,
      bytes: null,
      formatHeaderValid: false,
      executable: null,
      packageName: null,
      packageVersion: null,
      architecture: null,
      gpgVerified: false,
      gpgSignaturePath: options.signaturePath ?? null,
      gpgSigner: null,
      errors,
      warnings,
    }
  }

  const { sha256, bytes } = sha256File(options.artifactPath)

  if (options.expectedSha256 && sha256 !== options.expectedSha256.trim().toLowerCase()) {
    errors.push(`Linux artifact SHA-256 mismatch: expected ${options.expectedSha256}, got ${sha256}.`)
  }

  const magic = readMagicBytes(options.artifactPath, 8)
  let formatHeaderValid = false
  let executable: boolean | null = null
  let packageName: string | null = null
  let packageVersion: string | null = null
  let architecture: string | null = null

  if (kind === 'appimage') {
    formatHeaderValid = magic.length >= 4 && magic[0] === 0x7F && magic[1] === 0x45 && magic[2] === 0x4C && magic[3] === 0x46
    if (!formatHeaderValid)
      errors.push(`Linux AppImage does not begin with a valid ELF header: ${options.artifactPath}`)
    executable = (statSync(options.artifactPath).mode & 0o111) !== 0
    if ((options.requireExecutable ?? true) && !executable)
      errors.push(`Linux AppImage is not marked executable (chmod +x): ${options.artifactPath}`)
  }
  else if (kind === 'deb') {
    formatHeaderValid = magic.toString('ascii') === '!<arch>\n'
    if (!formatHeaderValid)
      errors.push(`Linux .deb does not begin with a valid ar archive header ("!<arch>\\n"): ${options.artifactPath}`)

    if (options.inspectMetadata) {
      const info = await run(['dpkg-deb', '--field', options.artifactPath])

      if (info.code !== 0) {
        errors.push(`dpkg-deb failed to inspect ${options.artifactPath}: ${info.output.trim() || `exit ${info.code}`}`)
      }
      else {
        packageName = info.output.match(/^Package:\s*(.+)$/m)?.[1]?.trim() ?? null
        packageVersion = info.output.match(/^Version:\s*(.+)$/m)?.[1]?.trim() ?? null
        architecture = info.output.match(/^Architecture:\s*(.+)$/m)?.[1]?.trim() ?? null
      }
    }
  }
  else {
    formatHeaderValid = magic.length >= 4 && magic[0] === 0xED && magic[1] === 0xAB && magic[2] === 0xEE && magic[3] === 0xDB
    if (!formatHeaderValid)
      errors.push(`Linux .rpm does not begin with a valid RPM lead header: ${options.artifactPath}`)

    if (options.inspectMetadata) {
      const check = await run(['rpm', '-K', options.artifactPath])
      if (check.code !== 0)
        errors.push(`rpm -K verification failed for ${options.artifactPath}: ${check.output.trim() || `exit ${check.code}`}`)
      const query = await run(['rpm', '-qp', '--qf', '%{NAME}|%{VERSION}|%{ARCH}\n', options.artifactPath])

      if (query.code === 0) {
        const [name, ver, arch] = query.output.trim().split('|')
        packageName = name || null
        packageVersion = ver || null
        architecture = arch || null
      }
    }
  }

  if (options.expectedVersion && packageVersion && packageVersion !== options.expectedVersion) {
    errors.push(`Linux package version mismatch: expected ${options.expectedVersion}, got ${packageVersion}.`)
  }

  if (options.expectedArchitecture && architecture && architecture !== options.expectedArchitecture) {
    errors.push(`Linux package architecture mismatch: expected ${options.expectedArchitecture}, got ${architecture}.`)
  }

  let gpgVerified = false
  let gpgSigner: string | null = null
  const signaturePath = options.signaturePath ?? null

  if (options.requireGpgSignature && !signaturePath) {
    errors.push(`Detached GPG signature path is required for ${basename(options.artifactPath)}.`)
  }
  else if (signaturePath) {
    if (!existsSync(signaturePath)) {
      errors.push(`Detached GPG signature file does not exist: ${signaturePath}`)
    }
    else {
      const gpg = await run(['gpg', '--batch', '--verify', signaturePath, options.artifactPath])
      gpgVerified = gpg.code === 0 && /Good signature from/i.test(gpg.output)
      gpgSigner = gpg.output.match(/Good signature from "([^"]+)"/i)?.[1]?.trim() ?? null
      if (!gpgVerified)
        errors.push(`GPG signature verification failed for ${basename(options.artifactPath)}: ${gpg.output.trim() || `exit ${gpg.code}`}`)
    }
  }

  return {
    valid: errors.length === 0,
    artifactPath: options.artifactPath,
    kind,
    sha256,
    bytes,
    formatHeaderValid,
    executable,
    packageName,
    packageVersion,
    architecture,
    gpgVerified,
    gpgSignaturePath: signaturePath,
    gpgSigner,
    errors,
    warnings,
  }
}

export function writeDesktopDistributionReceipt(receiptPath: string, receipt: DesktopDistributionReceipt): void {
  mkdirSync(dirname(receiptPath), { recursive: true })
  const temp = `${receiptPath}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 })

  try {
    renameSync(temp, receiptPath)
  }
  catch (err) {
    rmSync(temp, { force: true })
    throw err
  }
}

export function readDesktopDistributionReceipt(receiptPath: string): DesktopDistributionReceipt | null {
  if (!existsSync(receiptPath))
    return null

  try {
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as DesktopDistributionReceipt
    if (!parsed || parsed.schemaVersion !== DESKTOP_DISTRIBUTION_SCHEMA_VERSION || typeof parsed.receiptSha256 !== 'string')
      return null

    return parsed
  }
  catch {
    return null
  }
}

/**
 * Verify a desktop distribution receipt's SHA-256 integrity, source/app bindings,
 * optional on-disk artifact digests, and status truthfulness.
 */
export function verifyDesktopDistributionReceipt(
  receipt: DesktopDistributionReceipt,
  options: VerifyDesktopDistributionReceiptOptions = {},
): DesktopReceiptVerificationReport {
  const errors: string[] = []
  const warnings: string[] = []
  let verifiedArtifacts = 0

  if (!receipt || typeof receipt !== 'object') {
    return { valid: false, errors: ['Desktop distribution receipt must be a JSON object.'], warnings, verifiedArtifacts: 0 }
  }

  if (receipt.schemaVersion !== DESKTOP_DISTRIBUTION_SCHEMA_VERSION)
    errors.push(`Unsupported desktop receipt schemaVersion: ${String(receipt.schemaVersion)}`)

  const { receiptSha256, ...body } = receipt
  const expectedSha = computeDesktopReceiptSha256(body)
  if (!receiptSha256 || receiptSha256 !== expectedSha)
    errors.push('Desktop receipt integrity check failed: receiptSha256 does not match receipt contents.')

  if (options.expectedCommit && receipt.source.commitSha.trim().toLowerCase() !== options.expectedCommit.trim().toLowerCase())
    errors.push(`Source commit mismatch: expected ${options.expectedCommit}, got ${receipt.source.commitSha}.`)
  if (options.expectedVersion && receipt.app.version !== options.expectedVersion.trim())
    errors.push(`Version mismatch: expected ${options.expectedVersion}, got ${receipt.app.version}.`)
  if (options.expectedBundleId && receipt.app.bundleId !== options.expectedBundleId.trim())
    errors.push(`Bundle identifier mismatch: expected ${options.expectedBundleId}, got ${receipt.app.bundleId}.`)

  if ((receipt.status === 'verified' || receipt.status === 'distributed') && receipt.errors.length > 0)
    errors.push(`Receipt claims status "${receipt.status}" while recording ${receipt.errors.length} error(s).`)

  if (options.verifyArtifactsOnDisk) {
    for (const artifact of receipt.artifacts ?? []) {
      if (!artifact.path || !existsSync(artifact.path)) {
        errors.push(`Missing desktop artifact on disk: ${artifact.path || '(empty path)'}`)
        continue
      }

      const actualSha = lstatSync(artifact.path).isDirectory()
        ? computePathDigest(artifact.path)
        : sha256File(artifact.path).sha256
      if (actualSha !== artifact.sha256)
        errors.push(`Desktop artifact SHA-256 mismatch for ${artifact.path}`)
      else
        verifiedArtifacts++
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    verifiedArtifacts,
  }
}

/**
 * Execute a full desktop signing, verification, and distribution run across
 * Mac App Store, notarized direct macOS, Windows, and Linux artifacts, with
 * idempotent receipt reuse, encrypted-secret guarding, and AbortSignal support.
 */
export async function executeDesktopDistribution(options: ExecuteDesktopDistributionOptions): Promise<DesktopDistributionReceipt> {
  const mode: DesktopDistributionMode = options.mode ?? 'apply'
  const now = options.now ?? (() => new Date())

  const name = String(options.app?.name ?? '').trim()
  const bundleId = String(options.app?.bundleId ?? '').trim()
  const version = String(options.app?.version ?? '').trim()
  const commitSha = String(options.source?.commitSha ?? '').trim().toLowerCase()
  const tag = String(options.source?.tag ?? `v${version}`).trim()

  if (!name)
    throw new DesktopDistributionError('invalid-input', 'app.name is required.')
  if (!bundleId || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundleId))
    throw new DesktopDistributionError('invalid-input', `app.bundleId must be reverse-DNS (got ${JSON.stringify(bundleId)}).`)
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version))
    throw new DesktopDistributionError('invalid-input', `app.version must be valid SemVer (got ${JSON.stringify(version)}).`)
  if (!/^[0-9a-f]{7,64}$/.test(commitSha))
    throw new DesktopDistributionError('invalid-input', `source.commitSha must be a 7-64 character hex digest (got ${JSON.stringify(options.source?.commitSha ?? '')}).`)

  if (options.env) {
    try {
      assertNoUndecryptedEnvValues(options.env, Object.keys(options.env), { context: 'Desktop distribution' })
    }
    catch (error) {
      throw new DesktopDistributionError(
        'encrypted-secret',
        error instanceof Error ? error.message : String(error),
        { cause: error },
      )
    }
  }

  // Idempotent receipt reuse when prior verified/distributed receipt matches source + artifacts on disk.
  if (options.receiptPath && !options.force && mode === 'apply') {
    const prior = readDesktopDistributionReceipt(options.receiptPath)

    if (prior && (prior.status === 'verified' || prior.status === 'distributed')) {
      const check = verifyDesktopDistributionReceipt(prior, {
        verifyArtifactsOnDisk: true,
        expectedCommit: commitSha,
        expectedVersion: version,
        expectedBundleId: bundleId,
      })

      if (check.valid && prior.artifacts.length > 0) {
        const reusedBody: Omit<DesktopDistributionReceipt, 'receiptSha256'> = {
          ...prior,
          generatedAt: now().toISOString(),
          reusedFromReceipt: true,
        }
        const reused: DesktopDistributionReceipt = {
          ...reusedBody,
          receiptSha256: computeDesktopReceiptSha256(reusedBody),
        }
        writeDesktopDistributionReceipt(options.receiptPath, reused)
        return reused
      }
    }
  }

  const artifacts: DesktopVerifiedArtifactEntry[] = []
  const deliveries: DesktopStoreDeliveryResult[] = []
  const errors: string[] = []
  const warnings: string[] = []
  const windowsResults: WindowsArtifactVerificationResult[] = []
  const linuxResults: LinuxArtifactVerificationResult[] = []
  const manifestChecks: DesktopUpdateManifestCheck[] = []
  let macAppStoreResult: { app: MacosAppVerificationResult | null, pkg: MacosPackageVerificationResult | null } | null = null
  let macDirectResult: { app: MacosAppVerificationResult | null, dmg: MacosDmgVerificationResult | null, updateZipSha256: string | null } | null = null
  const lifecycle = [...(options.lifecycle ?? [])]

  const finalize = (status: DesktopDistributionStatus): DesktopDistributionReceipt => {
    const body: Omit<DesktopDistributionReceipt, 'receiptSha256'> = {
      schemaVersion: DESKTOP_DISTRIBUTION_SCHEMA_VERSION,
      generatedAt: now().toISOString(),
      mode,
      status,
      reusedFromReceipt: false,
      app: {
        name,
        bundleId,
        version,
        ...(options.app.buildNumber ? { buildNumber: options.app.buildNumber } : {}),
        ...(options.app.teamId ? { teamId: options.app.teamId } : {}),
      },
      source: {
        commitSha,
        tag,
        ...(options.source.branch ? { branch: options.source.branch } : {}),
      },
      artifacts,
      verification: {
        macAppStore: macAppStoreResult,
        macDirect: macDirectResult,
        windows: windowsResults,
        linux: linuxResults,
        updateManifests: manifestChecks,
      },
      lifecycle,
      deliveries,
      errors,
      warnings,
    }
    const receipt: DesktopDistributionReceipt = {
      ...body,
      receiptSha256: computeDesktopReceiptSha256(body),
    }
    if (options.receiptPath)
      writeDesktopDistributionReceipt(options.receiptPath, receipt)
    return receipt
  }

  try {
    assertNotCancelled(options.signal, 'startup')

    // 1. Mac App Store (.app + .pkg)
    if (options.macAppStore) {
      let appRes: MacosAppVerificationResult | null = null
      let pkgRes: MacosPackageVerificationResult | null = null

      if (options.macAppStore.appPath) {
        appRes = await verifyMacosAppBundle({
          appPath: options.macAppStore.appPath,
          channel: 'mac-app-store',
          expectedBundleId: bundleId,
          expectedVersion: version,
          expectedBuildNumber: options.app.buildNumber,
          expectedTeamId: options.app.teamId,
          run: options.run,
          signal: options.signal,
        })
        errors.push(...appRes.errors)
        warnings.push(...appRes.warnings)

        if (appRes.treeSha256) {
          artifacts.push({
            channel: 'mac-app-store',
            platform: 'darwin',
            architecture: options.macAppStore.architecture ?? 'universal',
            kind: 'app',
            path: appRes.appPath,
            sha256: appRes.treeSha256,
            bytes: 0,
            signed: appRes.codesignVerified && appRes.valid,
            notarized: false,
          })
        }
      }

      if (options.macAppStore.packagePath) {
        pkgRes = await verifyMacosPackage({
          packagePath: options.macAppStore.packagePath,
          channel: 'mac-app-store',
          expectedTeamId: options.app.teamId,
          run: options.run,
          signal: options.signal,
        })
        errors.push(...pkgRes.errors)
        warnings.push(...pkgRes.warnings)

        if (pkgRes.sha256) {
          artifacts.push({
            channel: 'mac-app-store',
            platform: 'darwin',
            architecture: options.macAppStore.architecture ?? 'universal',
            kind: 'pkg',
            path: pkgRes.packagePath,
            sha256: pkgRes.sha256,
            bytes: pkgRes.bytes ?? 0,
            signed: pkgRes.signed && pkgRes.valid,
            notarized: false,
          })
        }
      }

      macAppStoreResult = { app: appRes, pkg: pkgRes }

      if (options.macAppStore.deliver && errors.length === 0) {
        assertNotCancelled(options.signal, 'Mac App Store delivery')
        const delivery = await options.macAppStore.deliver({
          mode,
          packagePath: options.macAppStore.packagePath,
          appPath: options.macAppStore.appPath,
          signal: options.signal,
        })
        deliveries.push(delivery)
        if (delivery.state === 'failed')
          errors.push(delivery.detail || 'Mac App Store delivery failed.')
      }
    }

    // 2. Direct notarized macOS (.app + .dmg + optional update .zip)
    if (options.macDirect) {
      let appRes: MacosAppVerificationResult | null = null
      let dmgRes: MacosDmgVerificationResult | null = null
      let updateZipSha256: string | null = null

      if (options.macDirect.appPath) {
        appRes = await verifyMacosAppBundle({
          appPath: options.macDirect.appPath,
          channel: 'direct-notarized',
          expectedBundleId: bundleId,
          expectedVersion: version,
          expectedBuildNumber: options.app.buildNumber,
          expectedTeamId: options.app.teamId,
          requireNotarized: options.macDirect.requireNotarized ?? true,
          run: options.run,
          signal: options.signal,
        })
        errors.push(...appRes.errors)
        warnings.push(...appRes.warnings)

        if (appRes.treeSha256) {
          artifacts.push({
            channel: 'direct-notarized',
            platform: 'darwin',
            architecture: options.macDirect.architecture ?? 'arm64',
            kind: 'app',
            path: appRes.appPath,
            sha256: appRes.treeSha256,
            bytes: 0,
            signed: appRes.codesignVerified && appRes.valid,
            notarized: appRes.notarized,
          })
        }
      }

      if (options.macDirect.dmgPath) {
        dmgRes = await verifyMacosDmg({
          dmgPath: options.macDirect.dmgPath,
          expectedTeamId: options.app.teamId,
          requireSigned: options.macDirect.requireSigned ?? true,
          requireNotarized: options.macDirect.requireNotarized ?? true,
          run: options.run,
          signal: options.signal,
        })
        errors.push(...dmgRes.errors)
        warnings.push(...dmgRes.warnings)

        if (dmgRes.sha256) {
          artifacts.push({
            channel: 'direct-notarized',
            platform: 'darwin',
            architecture: options.macDirect.architecture ?? 'arm64',
            kind: 'dmg',
            path: dmgRes.dmgPath,
            sha256: dmgRes.sha256,
            bytes: dmgRes.bytes ?? 0,
            signed: dmgRes.signed,
            notarized: dmgRes.notarized,
          })
        }
      }

      if (options.macDirect.updateZipPath) {
        if (!existsSync(options.macDirect.updateZipPath)) {
          errors.push(`macOS update zip does not exist: ${options.macDirect.updateZipPath}`)
        }
        else {
          const { sha256, bytes } = sha256File(options.macDirect.updateZipPath)
          updateZipSha256 = sha256
          artifacts.push({
            channel: 'direct-notarized',
            platform: 'darwin',
            architecture: options.macDirect.architecture ?? 'arm64',
            kind: 'zip',
            path: options.macDirect.updateZipPath,
            sha256,
            bytes,
            signed: Boolean(appRes?.codesignVerified ?? true),
            notarized: Boolean(appRes?.notarized ?? false),
          })
        }
      }

      macDirectResult = { app: appRes, dmg: dmgRes, updateZipSha256 }

      if (options.macDirect.deliver && errors.length === 0) {
        assertNotCancelled(options.signal, 'direct macOS delivery')
        const delivery = await options.macDirect.deliver({
          mode,
          dmgPath: options.macDirect.dmgPath,
          appPath: options.macDirect.appPath,
          updateZipPath: options.macDirect.updateZipPath,
          signal: options.signal,
        })
        deliveries.push(delivery)
        if (delivery.state === 'failed')
          errors.push(delivery.detail || 'Direct macOS distribution failed.')
      }
    }

    // 3. Windows signed artifacts (.msi, .exe)
    for (const win of options.windows ?? []) {
      const res = await verifyWindowsSignedArtifact({
        artifactPath: win.artifactPath,
        expectedPublisher: win.expectedPublisher,
        allowUnsigned: win.allowUnsigned,
        requireTimestamp: win.requireTimestamp,
        verifier: win.verifier,
        run: options.run,
        signal: options.signal,
      })
      windowsResults.push(res)
      errors.push(...res.errors)
      warnings.push(...res.warnings)

      if (res.sha256) {
        artifacts.push({
          channel: 'windows',
          platform: 'win32',
          architecture: win.architecture ?? 'x64',
          kind: res.kind,
          path: res.artifactPath,
          sha256: res.sha256,
          bytes: res.bytes ?? 0,
          signed: res.signed,
          notarized: false,
        })
      }
    }

    // 4. Linux artifacts (.AppImage, .deb, .rpm)
    for (const lin of options.linux ?? []) {
      const res = await verifyLinuxDesktopArtifact({
        artifactPath: lin.artifactPath,
        expectedVersion: lin.expectedVersion ?? version,
        expectedArchitecture: lin.architecture,
        expectedSha256: lin.expectedSha256,
        signaturePath: lin.signaturePath,
        requireGpgSignature: lin.requireGpgSignature,
        requireExecutable: lin.requireExecutable,
        inspectMetadata: lin.inspectMetadata,
        run: options.run,
        signal: options.signal,
      })
      linuxResults.push(res)
      errors.push(...res.errors)
      warnings.push(...res.warnings)

      if (res.sha256) {
        artifacts.push({
          channel: 'linux',
          platform: 'linux',
          architecture: lin.architecture ?? 'x64',
          kind: res.kind,
          path: res.artifactPath,
          sha256: res.sha256,
          bytes: res.bytes ?? 0,
          signed: res.gpgVerified,
          notarized: false,
        })
      }
    }

    // 5. Ed25519 update manifests
    for (const entry of options.updateManifests ?? []) {
      assertNotCancelled(options.signal, 'update manifest signature verification')

      try {
        const validated = validateUpdateManifest(entry.manifest)
        verifyUpdateManifestSignature(validated, entry.trustedKeys)
        if (validated.version !== version)
          throw new Error(`Update manifest version (${validated.version}) does not match release version (${version}).`)
        if (validated.sourceRevision.toLowerCase() !== commitSha)
          throw new Error(`Update manifest sourceRevision (${validated.sourceRevision}) does not match commit (${commitSha}).`)

        if (entry.artifactPath) {
          const actual = sha256File(entry.artifactPath)
          if (actual.sha256 !== validated.sha256 || actual.bytes !== validated.size)
            throw new Error(`Update manifest artifact digest mismatch for ${entry.artifactPath}.`)
        }

        manifestChecks.push({
          platform: validated.platform,
          architecture: validated.architecture,
          version: validated.version,
          signingKeyId: validated.signingKeyId,
          sha256: validated.sha256,
          valid: true,
        })
      }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        errors.push(`Update manifest verification failed: ${msg}`)
        manifestChecks.push({
          platform: entry.manifest?.platform ?? 'unknown',
          architecture: entry.manifest?.architecture ?? 'unknown',
          version: entry.manifest?.version ?? 'unknown',
          signingKeyId: entry.manifest?.signingKeyId ?? 'unknown',
          sha256: entry.manifest?.sha256 ?? '',
          valid: false,
          error: msg,
        })
      }
    }

    // 6. Lifecycle install/update/rollback checks
    for (const check of lifecycle) {
      if (check.status === 'cancelled') {
        errors.push(`Desktop lifecycle check was cancelled (${check.kind}): ${check.error ?? 'cancelled'}`)
      }
      else if (check.status === 'rolled-back') {
        if (!check.previousDigest || check.restoredDigest !== check.previousDigest) {
          errors.push(`Desktop rollback check did not prove byte-identical restoration (${check.kind}).`)
        }
      }
    }

    if (errors.length > 0)
      return finalize('failed')
    if (mode === 'plan')
      return finalize('planned')
    if (deliveries.some(d => d.state === 'uploaded' || d.state === 'ready'))
      return finalize('distributed')

    return finalize('verified')
  }
  catch (err) {
    if (err instanceof DesktopDistributionError && err.code === 'cancelled') {
      errors.push(err.message)
      return finalize('cancelled')
    }

    const msg = err instanceof Error ? err.message : String(err)
    errors.push(msg)
    return finalize('failed')
  }
}

export function formatDesktopDistributionSummary(receipt: DesktopDistributionReceipt): string {
  const lines = [
    `Desktop Distribution (${receipt.mode}): ${receipt.status.toUpperCase()}${receipt.reusedFromReceipt ? ' [reused]' : ''}`,
    `  App: ${receipt.app.name} (${receipt.app.bundleId}) ${receipt.app.version}${receipt.app.buildNumber ? ` (${receipt.app.buildNumber})` : ''}`,
    `  Source: ${receipt.source.tag} (${receipt.source.commitSha.slice(0, 12)})`,
    `  Artifacts: ${receipt.artifacts.length} · Receipt SHA-256: ${receipt.receiptSha256.slice(0, 16)}`,
  ]

  for (const artifact of receipt.artifacts) {
    const flags = [
      artifact.signed ? 'signed' : 'unsigned',
      ...(artifact.notarized ? ['notarized'] : []),
    ].join(', ')
    lines.push(`  - [${artifact.channel}] ${artifact.kind} (${artifact.platform}/${artifact.architecture ?? 'any'}) ${basename(artifact.path)} [${flags}] sha256=${artifact.sha256.slice(0, 12)}`)
  }

  if (receipt.verification.updateManifests.length > 0) {
    const validCount = receipt.verification.updateManifests.filter(m => m.valid).length
    lines.push(`  Update manifests: ${validCount}/${receipt.verification.updateManifests.length} verified`)
  }

  if (receipt.lifecycle.length > 0) {
    lines.push(`  Lifecycle checks: ${receipt.lifecycle.map(l => `${l.kind}:${l.status}`).join(', ')}`)
  }

  if (receipt.deliveries.length > 0) {
    lines.push(`  Deliveries: ${receipt.deliveries.map(d => `${d.channel}/${d.store}:${d.state}`).join(', ')}`)
  }

  for (const warn of receipt.warnings)
    lines.push(`  ! ${warn}`)
  for (const err of receipt.errors)
    lines.push(`  x ${err}`)
  return lines.join('\n')
}
