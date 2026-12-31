import type { AppStoreConnect, AppStoreConnectCredentials, TestFlightBuild } from './app-store-connect'
import type { AppleProvisioningClient, ProvisioningProfileInspection } from './apple-provisioning'
import type { CommandRunner } from './ios-upload'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { inspectProvisioningProfilePlist } from './apple-provisioning'
import { archiveBundles, uploadIpa } from './ios-upload'

export type IosDeliveryMode = 'plan' | 'apply'
export type AppStorePlatform = 'IOS' | 'MAC_OS' | 'TV_OS' | 'VISION_OS'
export type AppStoreReleaseType = 'MANUAL' | 'AFTER_APPROVAL' | 'SCHEDULED'

export type IosDeliveryErrorCode
  = | 'invalid-input'
    | 'cancelled'
    | 'signing-validation-failed'
    | 'test-gate-failed'
    | 'upload-failed'
    | 'processing-failed'
    | 'version-locked'
    | 'version-conflict'
    | 'api-error'

export class IosDeliveryError extends Error {
  readonly code: IosDeliveryErrorCode

  constructor(code: IosDeliveryErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'IosDeliveryError'
    this.code = code
  }
}

export interface IosBundleValidation {
  bundlePath: string
  bundleId: string | null
  version: string | null
  buildNumber: string | null
  codesignVerified: boolean
  authorities: string[]
  teamIdentifier: string | null
  profilePath: string | null
  profileInspection: ProvisioningProfileInspection | null
  errors: string[]
  warnings: string[]
}

export interface IosArchiveValidationResult {
  valid: boolean
  archivePath: string
  expectedBundleId: string
  expectedVersion: string
  expectedBuild: number
  teamId: string
  bundles: IosBundleValidation[]
  errors: string[]
  warnings: string[]
}

export interface ValidateSignedIosArchiveOptions {
  archive: string
  expectedBundleId: string
  expectedVersion: string
  expectedBuild: number
  teamId: string
  run?: CommandRunner
  now?: () => number
  expiryWarningDays?: number
  requireEmbeddedProfile?: boolean
  requireDistributionAuthority?: boolean
  signal?: AbortSignal
}

export interface IosIpaValidationResult {
  valid: boolean
  ipaPath: string
  sha256: string | null
  bytes: number | null
  altoolValidated: boolean
  errors: string[]
  warnings: string[]
}

export interface ValidateSignedIosIpaOptions {
  ipa: string
  credentials?: AppStoreConnectCredentials
  run?: CommandRunner
  env?: Record<string, string | undefined>
  runAltoolValidate?: boolean
  signal?: AbortSignal
}

export type IosProcessingPhase
  = | 'waiting-for-build'
    | 'processing'
    | 'valid'
    | 'testflight-assigning'
    | 'in-beta-testing'
    | 'failed'
    | 'invalid'
    | 'expired'
    | 'timed-out'
    | 'cancelled'

export interface IosProcessingTransition {
  at: string
  elapsedMs: number
  phase: IosProcessingPhase
  buildId?: string
  processingState?: string
  internalBuildState?: string
  detail?: string
}

export type IosBuildMonitoringStatus
  = | 'ready'
    | 'processing-failed'
    | 'expired'
    | 'timed-out'
    | 'cancelled'

export interface IosBuildMonitoringResult {
  status: IosBuildMonitoringStatus
  build: TestFlightBuild | null
  internalBuildState: string | null
  groupIds: string[]
  expiredOlderBuildIds: string[]
  transitions: IosProcessingTransition[]
  error?: string
}

export interface MonitorIosBuildDeliveryOptions {
  appId: string
  version: string
  buildNumber: number
  groups?: readonly string[]
  notes?: Record<string, string>
  keepBuilds?: number
  timeoutMs: number
  intervalMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
  onStateChange?: (transition: IosProcessingTransition) => void
}

export interface AppStoreLocalizationInput {
  whatsNew?: string
  description?: string
  keywords?: string
  promotionalText?: string
  supportUrl?: string
  marketingUrl?: string
}

export type AppStoreVersionAction
  = | 'reuse'
    | 'create'
    | 'would-create'
    | 'locked'
    | 'conflict'

export type AppStoreAttributeAction = 'unchanged' | 'updated' | 'would-update' | 'skipped'
export type AppStoreBuildAttachAction = 'unchanged' | 'attached' | 'would-attach' | 'skipped'
export type AppStoreLocalizationAction = 'unchanged' | 'updated' | 'created' | 'would-update' | 'would-create'

export interface AppStoreLocalizationSyncEntry {
  locale: string
  id: string | null
  action: AppStoreLocalizationAction
  changedFields: string[]
}

export interface AppStoreVersionMutation {
  resource: 'appStoreVersion' | 'appStoreVersionBuild' | 'appStoreVersionLocalization'
  action: 'created' | 'updated' | 'attached'
  id: string
  detail: string
}

export interface AppStoreReviewReadiness {
  ready: boolean
  blockers: string[]
  warnings: string[]
}

export interface AppStoreVersionSyncResult {
  mode: IosDeliveryMode
  platform: AppStorePlatform
  version: {
    id: string | null
    versionString: string
    appStoreState: string | null
    releaseType: AppStoreReleaseType | null
    earliestReleaseDate: string | null
    copyright: string | null
    action: AppStoreVersionAction
    attributesAction: AppStoreAttributeAction
  }
  buildAttachment: {
    requestedBuildId: string | null
    attachedBuildId: string | null
    attachedBuildState: string | null
    attachedBuildExpired: boolean
    action: AppStoreBuildAttachAction
  }
  localizations: AppStoreLocalizationSyncEntry[]
  reviewReadiness: AppStoreReviewReadiness
  mutations: AppStoreVersionMutation[]
}

export interface SyncAppStoreVersionOptions {
  appId: string
  versionString: string
  platform?: AppStorePlatform
  mode?: IosDeliveryMode
  buildId?: string | null
  releaseType?: AppStoreReleaseType
  earliestReleaseDate?: string
  copyright?: string
  localizations?: Record<string, AppStoreLocalizationInput>
  requireWhatsNew?: boolean
  requireCopyright?: boolean
  signal?: AbortSignal
}

export interface IosDeliverySourceEvidence {
  repository?: string
  commitSha: string | null
  branch: string | null
  tag: string
}

export interface IosDeliveryPackageEvidence {
  name: string
  version: string
  sha256?: string
}

export interface IosDeliveryTestEvidence {
  passed: boolean
  command?: string
  summary?: string
  evidencePath?: string
  evidenceSha256?: string
}

export type IosUploadStatus
  = | 'uploaded'
    | 'reused-existing-build'
    | 'reused-receipt'
    | 'validated-only'
    | 'planned'
    | 'skipped'
    | 'failed'

export type IosDeliveryReceiptStatus
  = | 'ready-for-review'
    | 'delivered-testflight'
    | 'planned'
    | 'blocked'
    | 'failed'
    | 'cancelled'

export interface IosAppStoreDeliveryReceipt {
  schemaVersion: '1.0.0'
  generatedAt: string
  mode: IosDeliveryMode
  status: IosDeliveryReceiptStatus
  source: IosDeliverySourceEvidence
  packages: IosDeliveryPackageEvidence[]
  tests: IosDeliveryTestEvidence | null
  app: {
    bundleId: string
    appId: string | null
    teamId: string
    version: string
    buildNumber: number
  }
  signing: {
    archiveValidation: IosArchiveValidationResult | null
    ipaValidation: IosIpaValidationResult | null
  }
  upload: {
    status: IosUploadStatus
    ipaSha256: string | null
    ipaBytes: number | null
    uploadedAt: string | null
    attemptCount: number
    error?: string
  }
  processing: IosBuildMonitoringResult | null
  appStoreVersion: AppStoreVersionSyncResult | null
  errors: string[]
  warnings: string[]
  receiptSha256: string
}

export type IosDeliveryApi = Pick<
  AppStoreConnect,
  | 'appId'
  | 'build'
  | 'builds'
  | 'internalTestFlightGroups'
  | 'assignBuildToInternalGroups'
  | 'testFlightStatus'
  | 'setWhatToTest'
  | 'expire'
  | 'syncAppStoreVersion'
>

export interface DeliverIosAppStoreReleaseOptions {
  mode?: IosDeliveryMode
  source: IosDeliverySourceEvidence
  packages?: readonly IosDeliveryPackageEvidence[]
  tests?: IosDeliveryTestEvidence | null
  bundleId: string
  appId?: string
  teamId: string
  version: string
  buildNumber: number
  archivePath?: string
  ipaPath?: string
  receiptPath?: string
  credentials?: AppStoreConnectCredentials
  api: IosDeliveryApi
  run?: CommandRunner
  env?: Record<string, string | undefined>
  validateArchive?: boolean
  validateWithAltool?: boolean
  requireEmbeddedProfile?: boolean
  requireDistributionAuthority?: boolean
  forceReupload?: boolean
  groups?: readonly string[]
  testFlightNotes?: Record<string, string>
  keepBuilds?: number
  timeoutMs?: number
  intervalMs?: number
  appStore?: Omit<SyncAppStoreVersionOptions, 'appId' | 'versionString' | 'mode' | 'buildId' | 'signal'>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
  onStep?: (message: string) => void
  onStateChange?: (transition: IosProcessingTransition) => void
}

const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9-]+$/
const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/
const VERSION_STRING_PATTERN = /^\d+(?:\.\d+){1,2}$/
const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const EDITABLE_APP_STORE_STATES = new Set([
  'PREPARE_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
  'INVALID_BINARY',
  'WAITING_FOR_REVIEW',
])
const SUBMITTABLE_APP_STORE_STATES = new Set([
  'PREPARE_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
])
const VALID_PLATFORMS = new Set<AppStorePlatform>(['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS'])
const VALID_RELEASE_TYPES = new Set<AppStoreReleaseType>(['MANUAL', 'AFTER_APPROVAL', 'SCHEDULED'])
const LOCALIZATION_FIELDS: readonly (keyof AppStoreLocalizationInput)[] = [
  'whatsNew',
  'description',
  'keywords',
  'promotionalText',
  'supportUrl',
  'marketingUrl',
]

function assertNotAborted(signal?: AbortSignal, context = 'iOS App Store delivery'): void {
  if (!signal?.aborted) return

  throw new IosDeliveryError('cancelled', `${context} was cancelled.`, { cause: signal.reason })
}

function isAbortError(error: unknown): boolean {
  if (error instanceof IosDeliveryError && error.code === 'cancelled') return true

  if (error instanceof Error) {
    if (error.name === 'AbortError') return true
    if (/\b(?:aborted|cancelled|canceled)\b/i.test(error.message)) return true
  }

  return false
}

async function defaultRunCommand(argv: readonly string[]): Promise<{ code: number, output: string }> {
  const proc = Bun.spawn([...argv], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, output: stdout + (stderr ? (stdout ? '\n' : '') + stderr : '') }
}

async function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
  baseSleep?: (ms: number) => Promise<void>,
): Promise<void> {
  assertNotAborted(signal)

  if (baseSleep) {
    if (!signal) {
      await baseSleep(ms)
      return
    }

    let onAbort: (() => void) | undefined

    try {
      await Promise.race([
        baseSleep(ms),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new IosDeliveryError('cancelled', 'iOS App Store delivery was cancelled.', { cause: signal.reason }))
          signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
    }
    finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }

    assertNotAborted(signal)
    return
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return

      settled = true
      clearTimeout(timer)
      reject(new IosDeliveryError('cancelled', 'iOS App Store delivery was cancelled.', { cause: signal?.reason }))
    }
    const timer = setTimeout(() => {
      if (settled) return

      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map(item => canonicalJson(item)).join(',')}]`

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/**
 * Compute deterministic SHA-256 hex digest and byte length of a file on disk.
 */
export function sha256File(filePath: string): { sha256: string, bytes: number } {
  const bytes = readFileSync(filePath)
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
  }
}

/**
 * Compute the integrity SHA-256 digest of a delivery receipt (excluding `receiptSha256`).
 */
export function computeIosDeliveryReceiptHash(receipt: Omit<IosAppStoreDeliveryReceipt, 'receiptSha256'> & { receiptSha256?: string }): string {
  const { receiptSha256: _ignored, ...body } = receipt
  return createHash('sha256').update(canonicalJson(body)).digest('hex')
}

function finalizeReceipt(body: Omit<IosAppStoreDeliveryReceipt, 'receiptSha256'>): IosAppStoreDeliveryReceipt {
  return {
    ...body,
    receiptSha256: computeIosDeliveryReceiptHash(body),
  }
}

/**
 * Verify that a parsed delivery receipt matches its declared schema and SHA-256 digest.
 */
export function verifyIosDeliveryReceipt(receipt: unknown): receipt is IosAppStoreDeliveryReceipt {
  if (!receipt || typeof receipt !== 'object') return false

  const candidate = receipt as Partial<IosAppStoreDeliveryReceipt>
  if (candidate.schemaVersion !== '1.0.0') return false
  if (typeof candidate.receiptSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.receiptSha256)) return false
  if (!candidate.source || !candidate.app || !candidate.upload) return false

  return computeIosDeliveryReceiptHash(candidate as IosAppStoreDeliveryReceipt) === candidate.receiptSha256
}

/**
 * Atomically persist a delivery receipt to disk (0o600 temp file + rename).
 */
export function writeIosDeliveryReceipt(filePath: string, receipt: IosAppStoreDeliveryReceipt): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${randomUUID()}.tmp`

  try {
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, filePath)
  }
  catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * Read and verify a previously persisted delivery receipt from disk.
 */
export function readIosDeliveryReceipt(filePath: string): { receipt: IosAppStoreDeliveryReceipt | null, valid: boolean, error?: string } {
  if (!existsSync(filePath))
    return { receipt: null, valid: false }

  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!verifyIosDeliveryReceipt(parsed))
      return { receipt: null, valid: false, error: `Delivery receipt at ${filePath} failed schema or SHA-256 integrity verification.` }

    return { receipt: parsed, valid: true }
  }
  catch (error) {
    return {
      receipt: null,
      valid: false,
      error: `Could not parse delivery receipt at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function parseCodesignInfo(output: string): { authorities: string[], teamIdentifier: string | null } {
  const authorities: string[] = []
  let teamIdentifier: string | null = null

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()

    if (line.startsWith('Authority=')) {
      const value = line.slice('Authority='.length).trim()
      if (value) authorities.push(value)
    }
    else if (line.startsWith('TeamIdentifier=')) {
      const value = line.slice('TeamIdentifier='.length).trim()
      if (value && value !== 'not set') teamIdentifier = value
    }
  }

  return { authorities, teamIdentifier }
}

async function readPlistKey(run: CommandRunner, plistPath: string, key: string): Promise<string | null> {
  const result = await run(['plutil', '-extract', key, 'raw', '-o', '-', plistPath])
  if (result.code !== 0) return null

  const value = result.output.trim()
  return value || null
}

/**
 * Validate a signed `.xcarchive` before upload: verifies every nested bundle's
 * Info.plist metadata, `codesign --verify --deep --strict`, Distribution
 * authority / TeamIdentifier, and embedded `.mobileprovision` expiry & identity.
 */
export async function validateSignedIosArchive(options: ValidateSignedIosArchiveOptions): Promise<IosArchiveValidationResult> {
  assertNotAborted(options.signal, 'Archive signing validation')
  const archivePath = options.archive?.trim()
  const expectedBundleId = options.expectedBundleId?.trim()
  const expectedVersion = options.expectedVersion?.trim()
  const teamId = options.teamId?.trim().toUpperCase()

  if (!archivePath)
    throw new IosDeliveryError('invalid-input', 'Archive path must be a non-empty string.')
  if (!expectedBundleId || !BUNDLE_ID_PATTERN.test(expectedBundleId))
    throw new IosDeliveryError('invalid-input', `Invalid expected bundle identifier: ${JSON.stringify(options.expectedBundleId)}.`)
  if (!expectedVersion || !VERSION_STRING_PATTERN.test(expectedVersion))
    throw new IosDeliveryError('invalid-input', `Invalid expected marketing version: ${JSON.stringify(options.expectedVersion)}.`)
  if (!Number.isSafeInteger(options.expectedBuild) || options.expectedBuild <= 0)
    throw new IosDeliveryError('invalid-input', `Expected build number must be a positive integer, got ${String(options.expectedBuild)}.`)
  if (!teamId || !TEAM_ID_PATTERN.test(teamId))
    throw new IosDeliveryError('invalid-input', `Team ID ${JSON.stringify(options.teamId)} must be a 10-character Apple team identifier.`)

  const run = options.run ?? defaultRunCommand
  const now = options.now ?? Date.now
  const requireEmbeddedProfile = options.requireEmbeddedProfile ?? true
  const requireDistributionAuthority = options.requireDistributionAuthority ?? true
  const errors: string[] = []
  const warnings: string[] = []
  const bundles: IosBundleValidation[] = []

  if (!existsSync(archivePath)) {
    errors.push(`Signed archive does not exist at ${archivePath}.`)
    return {
      valid: false,
      archivePath,
      expectedBundleId,
      expectedVersion,
      expectedBuild: options.expectedBuild,
      teamId,
      bundles,
      errors,
      warnings,
    }
  }

  let discoveredBundles: string[]

  try {
    discoveredBundles = archiveBundles(archivePath)
  }
  catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
    return {
      valid: false,
      archivePath,
      expectedBundleId,
      expectedVersion,
      expectedBuild: options.expectedBuild,
      teamId,
      bundles,
      errors,
      warnings,
    }
  }

  for (const [index, bundlePath] of discoveredBundles.entries()) {
    assertNotAborted(options.signal, 'Archive signing validation')
    const isMainApp = index === 0
    const bundleErrors: string[] = []
    const bundleWarnings: string[] = []
    const plistPath = join(bundlePath, 'Info.plist')

    const bundleId = await readPlistKey(run, plistPath, 'CFBundleIdentifier')
    const version = await readPlistKey(run, plistPath, 'CFBundleShortVersionString')
    const buildNumber = await readPlistKey(run, plistPath, 'CFBundleVersion')

    if (!bundleId)
      bundleErrors.push(`Missing CFBundleIdentifier in ${plistPath}.`)

    if (isMainApp) {
      if (bundleId && bundleId !== expectedBundleId)
        bundleErrors.push(`Archive app bundle identifier (${bundleId}) does not match expected ${expectedBundleId}.`)
      if (version !== expectedVersion)
        bundleErrors.push(`Archive CFBundleShortVersionString (${version ?? 'missing'}) does not match expected ${expectedVersion}.`)
      if (buildNumber !== String(options.expectedBuild))
        bundleErrors.push(`Archive CFBundleVersion (${buildNumber ?? 'missing'}) does not match expected ${options.expectedBuild}.`)
    }
    else if (bundleId && !bundleId.startsWith(`${expectedBundleId}.`)) {
      bundleWarnings.push(`Nested bundle ${bundleId} does not share prefix ${expectedBundleId}.`)
    }

    const verifyResult = await run(['codesign', '--verify', '--deep', '--strict', '--verbose=2', bundlePath])
    const codesignVerified = verifyResult.code === 0
    if (!codesignVerified)
      bundleErrors.push(`Code signature verification failed for ${bundlePath}: ${verifyResult.output.trim() || `exit code ${verifyResult.code}`}.`)

    const detailResult = await run(['codesign', '-dvv', bundlePath])
    const { authorities, teamIdentifier } = parseCodesignInfo(detailResult.output)

    if (detailResult.code !== 0) {
      bundleErrors.push(`Could not inspect code signature details for ${bundlePath}: ${detailResult.output.trim() || `exit code ${detailResult.code}`}.`)
    }
    else {
      if (!teamIdentifier) {
        bundleErrors.push(`Code signature for ${bundlePath} does not declare a TeamIdentifier.`)
      }
      else if (teamIdentifier.toUpperCase() !== teamId) {
        bundleErrors.push(`Code signature TeamIdentifier (${teamIdentifier}) for ${bundlePath} does not match expected team ${teamId}.`)
      }

      if (requireDistributionAuthority && !authorities.some(auth => /^(?:Apple|iPhone) Distribution:/.test(auth))) {
        bundleErrors.push(
          authorities.length
            ? `Code signature for ${bundlePath} is not signed with an Apple Distribution authority (found: ${authorities.join(', ')}).`
            : `Code signature for ${bundlePath} reported no signing Authority.`,
        )
      }
    }

    const embeddedProfile = join(bundlePath, 'embedded.mobileprovision')
    let profilePath: string | null = null
    let profileInspection: ProvisioningProfileInspection | null = null

    if (existsSync(embeddedProfile)) {
      profilePath = embeddedProfile
      const decoded = await run(['security', 'cms', '-D', '-i', embeddedProfile])

      if (decoded.code !== 0 || !decoded.output.includes('<plist')) {
        bundleErrors.push(`Could not decode embedded provisioning profile ${embeddedProfile}: ${decoded.output.trim() || `exit code ${decoded.code}`}.`)
      }
      else {
        profileInspection = inspectProvisioningProfilePlist(
          decoded.output,
          { bundleId: bundleId ?? expectedBundleId, teamId },
          { now: now(), warningDays: options.expiryWarningDays },
        )
        bundleErrors.push(...profileInspection.errors)
        bundleWarnings.push(...profileInspection.warnings)
      }
    }
    else if (requireEmbeddedProfile) {
      bundleErrors.push(`Missing embedded.mobileprovision in ${bundlePath}.`)
    }

    bundles.push({
      bundlePath,
      bundleId,
      version,
      buildNumber,
      codesignVerified,
      authorities,
      teamIdentifier,
      profilePath,
      profileInspection,
      errors: bundleErrors,
      warnings: bundleWarnings,
    })
    errors.push(...bundleErrors)
    warnings.push(...bundleWarnings)
  }

  return {
    valid: errors.length === 0,
    archivePath,
    expectedBundleId,
    expectedVersion,
    expectedBuild: options.expectedBuild,
    teamId,
    bundles,
    errors,
    warnings,
  }
}

/**
 * Validate a signed `.ipa` artifact: confirms existence, non-empty regular file,
 * computes SHA-256 digest, and optionally runs `altool --validate-app`.
 */
export async function validateSignedIosIpa(options: ValidateSignedIosIpaOptions): Promise<IosIpaValidationResult> {
  assertNotAborted(options.signal, 'IPA validation')
  const ipaPath = options.ipa?.trim()
  if (!ipaPath)
    throw new IosDeliveryError('invalid-input', 'IPA path must be a non-empty string.')

  const errors: string[] = []
  const warnings: string[] = []

  if (!existsSync(ipaPath)) {
    return {
      valid: false,
      ipaPath,
      sha256: null,
      bytes: null,
      altoolValidated: false,
      errors: [`Signed IPA does not exist at ${ipaPath}.`],
      warnings,
    }
  }

  const stat = statSync(ipaPath)

  if (!stat.isFile()) {
    return {
      valid: false,
      ipaPath,
      sha256: null,
      bytes: null,
      altoolValidated: false,
      errors: [`IPA path ${ipaPath} is not a regular file.`],
      warnings,
    }
  }

  if (stat.size <= 0) {
    return {
      valid: false,
      ipaPath,
      sha256: null,
      bytes: 0,
      altoolValidated: false,
      errors: [`IPA file ${ipaPath} is empty (0 bytes).`],
      warnings,
    }
  }

  const { sha256, bytes } = sha256File(ipaPath)
  let altoolValidated = false

  if (options.runAltoolValidate) {
    if (!options.credentials) {
      errors.push('altool validation requested without App Store Connect credentials.')
    }
    else {
      assertNotAborted(options.signal, 'IPA altool validation')

      try {
        await uploadIpa({
          ipa: ipaPath,
          credentials: options.credentials,
          run: options.run,
          env: options.env,
          validate: true,
        })
        altoolValidated = true
      }
      catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
    }
  }

  return {
    valid: errors.length === 0,
    ipaPath,
    sha256,
    bytes,
    altoolValidated,
    errors,
    warnings,
  }
}

/**
 * Monitor App Store Connect build ingestion, processing state transitions,
 * TestFlight What to Test & internal group distribution, and older build
 * retirement with cancellation support and structured state history.
 */
export async function monitorIosBuildDelivery(
  api: Pick<
    AppStoreConnect,
    | 'build'
    | 'builds'
    | 'internalTestFlightGroups'
    | 'assignBuildToInternalGroups'
    | 'testFlightStatus'
    | 'setWhatToTest'
    | 'expire'
  >,
  options: MonitorIosBuildDeliveryOptions,
): Promise<IosBuildMonitoringResult> {
  const appId = options.appId?.trim()
  const version = options.version?.trim()
  const interval = options.intervalMs ?? 30_000
  const keep = options.keepBuilds ?? 1

  if (!appId)
    throw new IosDeliveryError('invalid-input', 'App Store Connect appId is required for build monitoring.')
  if (!version || !VERSION_STRING_PATTERN.test(version))
    throw new IosDeliveryError('invalid-input', `Invalid marketing version for build monitoring: ${JSON.stringify(options.version)}.`)
  if (!Number.isSafeInteger(options.buildNumber) || options.buildNumber <= 0)
    throw new IosDeliveryError('invalid-input', `Build number must be a positive integer, got ${String(options.buildNumber)}.`)
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0 || !Number.isFinite(interval) || interval <= 0 || !Number.isSafeInteger(keep) || keep < 0)
    throw new IosDeliveryError('invalid-input', 'Monitoring requires a non-negative timeout/retention count and positive polling interval.')

  const now = options.now ?? Date.now
  const start = now()
  const transitions: IosProcessingTransition[] = []
  let lastPhaseKey = ''

  const record = (phase: IosProcessingPhase, extra: Omit<IosProcessingTransition, 'at' | 'elapsedMs' | 'phase'> = {}) => {
    const key = `${phase}:${extra.buildId ?? ''}:${extra.processingState ?? ''}:${extra.internalBuildState ?? ''}:${extra.detail ?? ''}`
    if (key === lastPhaseKey) return

    lastPhaseKey = key
    const entry: IosProcessingTransition = {
      at: new Date(now()).toISOString(),
      elapsedMs: Math.max(0, now() - start),
      phase,
      ...extra,
    }
    transitions.push(entry)
    options.onStateChange?.(entry)
  }

  let lastBuild: TestFlightBuild | null = null
  let lastInternalState: string | null = null
  let lastGroupIds: string[] = []
  const expiredOlderBuildIds: string[] = []

  try {
    assertNotAborted(options.signal, 'Build monitoring')
    const targetGroups = options.groups?.length ? await api.internalTestFlightGroups(appId, options.groups) : []
    let appliedBuildId: string | undefined

    for (;;) {
      assertNotAborted(options.signal, 'Build monitoring')
      const build = await api.build(appId, version, options.buildNumber)
      lastBuild = build

      if (!build) {
        record('waiting-for-build', { detail: `Waiting for ${version} (${options.buildNumber}) to appear in App Store Connect` })
      }
      else if (build.expired) {
        const message = `App Store Connect build ${version} (${options.buildNumber}) is expired.`
        record('expired', { buildId: build.id, processingState: build.processingState, detail: message })
        return {
          status: 'expired',
          build,
          internalBuildState: lastInternalState,
          groupIds: lastGroupIds,
          expiredOlderBuildIds,
          transitions,
          error: message,
        }
      }
      else if (build.processingState === 'FAILED' || build.processingState === 'INVALID') {
        const phase: IosProcessingPhase = build.processingState === 'INVALID' ? 'invalid' : 'failed'
        const message = `App Store Connect build ${version} (${options.buildNumber}) finished with processingState ${build.processingState}.`
        record(phase, { buildId: build.id, processingState: build.processingState, detail: message })
        return {
          status: 'processing-failed',
          build,
          internalBuildState: lastInternalState,
          groupIds: lastGroupIds,
          expiredOlderBuildIds,
          transitions,
          error: message,
        }
      }
      else if (build.processingState === 'VALID') {
        record('valid', { buildId: build.id, processingState: build.processingState })

        if (appliedBuildId !== build.id) {
          if (options.notes && Object.keys(options.notes).length)
            await api.setWhatToTest(build.id, options.notes)

          if (targetGroups.length) {
            record('testflight-assigning', { buildId: build.id, processingState: build.processingState, detail: `Assigning to ${targetGroups.map(g => g.name).join(', ')}` })
            await api.assignBuildToInternalGroups(appId, build, options.groups ?? [])
          }

          appliedBuildId = build.id
        }

        const status = await api.testFlightStatus(build.id)
        lastInternalState = status.internalBuildState || null
        lastGroupIds = status.groupIds

        const testFlightSatisfied = targetGroups.length === 0
          ? true
          : status.internalBuildState === 'IN_BETA_TESTING' && targetGroups.every(group => status.groupIds.includes(group.id))

        if (testFlightSatisfied) {
          if (status.internalBuildState === 'IN_BETA_TESTING')
            record('in-beta-testing', { buildId: build.id, processingState: build.processingState, internalBuildState: status.internalBuildState })

          if (options.timeoutMs > 0 && now() - start > options.timeoutMs) {
            const message = `Build ${version} (${options.buildNumber}) exceeded the ${options.timeoutMs}ms delivery timeout.`
            record('timed-out', { buildId: build.id, processingState: build.processingState, internalBuildState: status.internalBuildState, detail: message })
            return {
              status: 'timed-out',
              build,
              internalBuildState: lastInternalState,
              groupIds: lastGroupIds,
              expiredOlderBuildIds,
              transitions,
              error: message,
            }
          }

          if (options.keepBuilds !== undefined) {
            const older = (await api.builds(appId)).filter(candidate => candidate.number < options.buildNumber)
            const liveOlder = older
              .filter(candidate => !candidate.expired && candidate.processingState === 'VALID')
              .sort((a, b) => b.number - a.number)

            for (const retiring of liveOlder.slice(Math.max(0, keep))) {
              assertNotAborted(options.signal, 'Build retirement')
              await api.expire(retiring.id)
              expiredOlderBuildIds.push(retiring.id)
            }
          }

          return {
            status: 'ready',
            build,
            internalBuildState: lastInternalState,
            groupIds: lastGroupIds,
            expiredOlderBuildIds,
            transitions,
          }
        }
      }
      else {
        record('processing', {
          buildId: build.id,
          processingState: build.processingState,
          detail: `App Store Connect is processing build ${version} (${options.buildNumber})`,
        })
      }

      const elapsed = now() - start

      if (elapsed + interval > options.timeoutMs) {
        const message = `Timed out after ${elapsed}ms waiting for build ${version} (${options.buildNumber}) to become ready.`
        record('timed-out', {
          ...(lastBuild ? { buildId: lastBuild.id, processingState: lastBuild.processingState } : {}),
          ...(lastInternalState ? { internalBuildState: lastInternalState } : {}),
          detail: message,
        })
        return {
          status: 'timed-out',
          build: lastBuild,
          internalBuildState: lastInternalState,
          groupIds: lastGroupIds,
          expiredOlderBuildIds,
          transitions,
          error: message,
        }
      }

      await sleepAbortable(interval, options.signal, options.sleep)
    }
  }
  catch (error) {
    if (isAbortError(error)) {
      const message = 'Build monitoring was cancelled before completion.'
      record('cancelled', {
        ...(lastBuild ? { buildId: lastBuild.id, processingState: lastBuild.processingState } : {}),
        ...(lastInternalState ? { internalBuildState: lastInternalState } : {}),
        detail: message,
      })
      return {
        status: 'cancelled',
        build: lastBuild,
        internalBuildState: lastInternalState,
        groupIds: lastGroupIds,
        expiredOlderBuildIds,
        transitions,
        error: message,
      }
    }

    throw error
  }
}

function validateUrl(value: string, field: string, locale: string): void {
  let parsed: URL

  try {
    parsed = new URL(value)
  }
  catch {
    throw new IosDeliveryError('invalid-input', `Invalid URL for localization ${locale}.${field}: ${JSON.stringify(value)}.`)
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new IosDeliveryError('invalid-input', `Localization ${locale}.${field} must use http or https: ${JSON.stringify(value)}.`)
}

function validateSyncVersionOptions(options: SyncAppStoreVersionOptions): {
  appId: string
  versionString: string
  platform: AppStorePlatform
  mode: IosDeliveryMode
  releaseType?: AppStoreReleaseType
  earliestReleaseDate?: string
  copyright?: string
  localizations: Record<string, AppStoreLocalizationInput>
} {
  const appId = options.appId?.trim()
  const versionString = options.versionString?.trim()
  const platform: AppStorePlatform = options.platform ?? 'IOS'
  const mode: IosDeliveryMode = options.mode ?? 'apply'

  if (!appId)
    throw new IosDeliveryError('invalid-input', 'App Store Connect appId must be non-empty.')
  if (!versionString || !VERSION_STRING_PATTERN.test(versionString))
    throw new IosDeliveryError('invalid-input', `App Store versionString must be numeric semver (e.g. 1.2.3), got ${JSON.stringify(options.versionString)}.`)
  if (!VALID_PLATFORMS.has(platform))
    throw new IosDeliveryError('invalid-input', `Unsupported App Store platform: ${String(options.platform)}.`)
  if (mode !== 'plan' && mode !== 'apply')
    throw new IosDeliveryError('invalid-input', `Sync mode must be 'plan' or 'apply', got ${String(options.mode)}.`)
  if (options.releaseType !== undefined && !VALID_RELEASE_TYPES.has(options.releaseType))
    throw new IosDeliveryError('invalid-input', `Unsupported App Store releaseType: ${String(options.releaseType)}.`)
  if (options.releaseType === 'SCHEDULED') {
    const parsed = options.earliestReleaseDate ? Date.parse(options.earliestReleaseDate) : Number.NaN
    if (!Number.isFinite(parsed))
      throw new IosDeliveryError('invalid-input', 'releaseType SCHEDULED requires a valid ISO-8601 earliestReleaseDate.')
  }

  const localizations: Record<string, AppStoreLocalizationInput> = {}
  for (const [rawLocale, fields] of Object.entries(options.localizations ?? {})) {
    const locale = rawLocale.trim()
    if (!LOCALE_PATTERN.test(locale))
      throw new IosDeliveryError('invalid-input', `Invalid App Store locale identifier: ${JSON.stringify(rawLocale)}.`)
    if (!fields || typeof fields !== 'object')
      throw new IosDeliveryError('invalid-input', `Localization payload for ${locale} must be an object.`)

    if (fields.supportUrl !== undefined && fields.supportUrl !== '')
      validateUrl(fields.supportUrl, 'supportUrl', locale)
    if (fields.marketingUrl !== undefined && fields.marketingUrl !== '')
      validateUrl(fields.marketingUrl, 'marketingUrl', locale)
    localizations[locale] = fields
  }

  return {
    appId,
    versionString,
    platform,
    mode,
    releaseType: options.releaseType,
    earliestReleaseDate: options.earliestReleaseDate,
    copyright: options.copyright,
    localizations,
  }
}

/**
 * Idempotently synchronize an App Store version, its attached processed build,
 * and localized store metadata (`whatsNew`, `description`, `keywords`,
 * `promotionalText`, `supportUrl`, `marketingUrl`) without creating duplicate
 * versions, and evaluate actual App Store review readiness.
 */
export async function syncAppStoreVersionAndMetadata(
  client: AppleProvisioningClient,
  options: SyncAppStoreVersionOptions,
): Promise<AppStoreVersionSyncResult> {
  assertNotAborted(options.signal, 'App Store version synchronization')
  const validated = validateSyncVersionOptions(options)
  const { appId, versionString, platform, mode, releaseType, earliestReleaseDate, copyright, localizations } = validated
  const mutations: AppStoreVersionMutation[] = []
  const blockers: string[] = []
  const warnings: string[] = []

  const existingVersions = await client.pages(
    `/v1/apps/${encodeURIComponent(appId)}/appStoreVersions?filter[platform]=${encodeURIComponent(platform)}&limit=200&fields[appStoreVersions]=versionString,appStoreState,releaseType,earliestReleaseDate,copyright,platform`,
    options.signal,
  )

  const hasReleasedVersion = existingVersions.some(row => String(row.attributes?.appStoreState ?? '') === 'READY_FOR_SALE')
  const matchingVersions = existingVersions.filter(row => String(row.attributes?.versionString ?? '') === versionString)
  const editableMatch = matchingVersions.find(row => EDITABLE_APP_STORE_STATES.has(String(row.attributes?.appStoreState ?? '')))
  const exactMatch = editableMatch ?? matchingVersions[0] ?? null
  const conflictingEditable = !exactMatch
    ? existingVersions.find(row => EDITABLE_APP_STORE_STATES.has(String(row.attributes?.appStoreState ?? '')) && String(row.attributes?.versionString ?? '') !== versionString)
    : null

  let versionId: string | null = exactMatch ? String(exactMatch.id) : null
  let appStoreState: string | null = exactMatch ? String(exactMatch.attributes?.appStoreState ?? '') || null : null
  let currentReleaseType: AppStoreReleaseType | null = exactMatch?.attributes?.releaseType ? String(exactMatch.attributes.releaseType) as AppStoreReleaseType : null
  let currentEarliestReleaseDate: string | null = exactMatch?.attributes?.earliestReleaseDate ? String(exactMatch.attributes.earliestReleaseDate) : null
  let currentCopyright: string | null = exactMatch?.attributes?.copyright ? String(exactMatch.attributes.copyright) : null
  let versionAction: AppStoreVersionAction
  let attributesAction: AppStoreAttributeAction = 'unchanged'

  if (exactMatch) {
    if (!appStoreState || !EDITABLE_APP_STORE_STATES.has(appStoreState)) {
      versionAction = 'locked'
      attributesAction = 'skipped'
      blockers.push(`App Store version ${versionString} (${platform}) is in non-editable state ${appStoreState ?? 'UNKNOWN'}; bump the marketing version instead of mutating or duplicating it.`)
    }
    else {
      versionAction = 'reuse'
      const patchAttrs: Record<string, unknown> = {}
      if (releaseType !== undefined && releaseType !== currentReleaseType)
        patchAttrs.releaseType = releaseType
      if (earliestReleaseDate !== undefined && earliestReleaseDate !== currentEarliestReleaseDate)
        patchAttrs.earliestReleaseDate = earliestReleaseDate
      if (copyright !== undefined && copyright !== currentCopyright)
        patchAttrs.copyright = copyright

      if (Object.keys(patchAttrs).length > 0) {
        if (mode === 'plan') {
          attributesAction = 'would-update'
        }
        else {
          assertNotAborted(options.signal, 'App Store version attribute update')
          const patched = await client.request(`/v1/appStoreVersions/${encodeURIComponent(versionId!)}`, {
            method: 'PATCH',
            signal: options.signal,
            body: JSON.stringify({
              data: {
                type: 'appStoreVersions',
                id: versionId,
                attributes: patchAttrs,
              },
            }),
          })
          attributesAction = 'updated'
          currentReleaseType = (patched?.data?.attributes?.releaseType ?? releaseType ?? currentReleaseType) as AppStoreReleaseType | null
          currentEarliestReleaseDate = typeof patched?.data?.attributes?.earliestReleaseDate === 'string'
            ? patched.data.attributes.earliestReleaseDate
            : (earliestReleaseDate ?? currentEarliestReleaseDate)
          currentCopyright = typeof patched?.data?.attributes?.copyright === 'string'
            ? patched.data.attributes.copyright
            : (copyright ?? currentCopyright)
          mutations.push({
            resource: 'appStoreVersion',
            action: 'updated',
            id: versionId!,
            detail: `Updated version ${versionString} attributes (${Object.keys(patchAttrs).join(', ')})`,
          })
        }
      }
    }
  }
  else if (conflictingEditable) {
    versionAction = 'conflict'
    attributesAction = 'skipped'
    const otherVersion = String(conflictingEditable.attributes?.versionString ?? 'unknown')
    const otherState = String(conflictingEditable.attributes?.appStoreState ?? 'UNKNOWN')
    blockers.push(`Cannot create App Store version ${versionString} (${platform}) because another editable version ${otherVersion} is currently in ${otherState}.`)
  }
  else if (mode === 'plan') {
    versionAction = 'would-create'
    attributesAction = 'skipped'
    appStoreState = 'PREPARE_FOR_SUBMISSION'
    currentReleaseType = releaseType ?? null
    currentEarliestReleaseDate = earliestReleaseDate ?? null
    currentCopyright = copyright ?? null
    blockers.push(`App Store version ${versionString} (${platform}) has not been created yet (plan mode).`)
  }
  else {
    assertNotAborted(options.signal, 'App Store version creation')
    const attributes: Record<string, unknown> = { platform, versionString }
    if (releaseType !== undefined) attributes.releaseType = releaseType
    if (earliestReleaseDate !== undefined) attributes.earliestReleaseDate = earliestReleaseDate
    if (copyright !== undefined) attributes.copyright = copyright

    const created = await client.request('/v1/appStoreVersions', {
      method: 'POST',
      signal: options.signal,
      body: JSON.stringify({
        data: {
          type: 'appStoreVersions',
          attributes,
          relationships: {
            app: { data: { type: 'apps', id: appId } },
          },
        },
      }),
    })
    if (!created?.data?.id)
      throw new IosDeliveryError('api-error', `App Store Connect did not return an ID when creating version ${versionString}.`)

    versionId = String(created.data.id)
    appStoreState = String(created.data.attributes?.appStoreState ?? 'PREPARE_FOR_SUBMISSION')
    currentReleaseType = (created.data.attributes?.releaseType ?? releaseType ?? null) as AppStoreReleaseType | null
    currentEarliestReleaseDate = typeof created.data.attributes?.earliestReleaseDate === 'string'
      ? created.data.attributes.earliestReleaseDate
      : (earliestReleaseDate ?? null)
    currentCopyright = typeof created.data.attributes?.copyright === 'string'
      ? created.data.attributes.copyright
      : (copyright ?? null)
    versionAction = 'create'
    attributesAction = 'unchanged'
    mutations.push({
      resource: 'appStoreVersion',
      action: 'created',
      id: versionId,
      detail: `Created ${platform} App Store version ${versionString}`,
    })
  }

  // Reconcile attached build
  const requestedBuildId = options.buildId?.trim() || null
  let attachedBuildId: string | null = null
  let attachedBuildState: string | null = null
  let attachedBuildExpired = false
  let buildAction: AppStoreBuildAttachAction = 'skipped'

  if (versionId && versionAction !== 'locked' && versionAction !== 'conflict') {
    assertNotAborted(options.signal, 'App Store version build inspection')

    try {
      const currentBuild = await client.request(
        `/v1/appStoreVersions/${encodeURIComponent(versionId)}/build?fields[builds]=version,processingState,expired`,
        { signal: options.signal },
      )

      if (currentBuild?.data?.id) {
        attachedBuildId = String(currentBuild.data.id)
        attachedBuildState = String(currentBuild.data.attributes?.processingState ?? '') || null
        attachedBuildExpired = Boolean(currentBuild.data.attributes?.expired)
      }
    }
    catch (error) {
      if (isAbortError(error)) throw error

      const message = error instanceof Error ? error.message : String(error)
      if (!/answered 404\b/.test(message)) throw error
    }

    if (requestedBuildId) {
      if (attachedBuildId === requestedBuildId) {
        buildAction = 'unchanged'
      }
      else if (mode === 'plan') {
        buildAction = 'would-attach'
        blockers.push(`Build ${requestedBuildId} is not yet attached to App Store version ${versionString} (plan mode).`)
      }
      else {
        assertNotAborted(options.signal, 'App Store build attachment')
        await client.request(`/v1/appStoreVersions/${encodeURIComponent(versionId)}/relationships/build`, {
          method: 'PATCH',
          signal: options.signal,
          body: JSON.stringify({ data: { type: 'builds', id: requestedBuildId } }),
        })
        attachedBuildId = requestedBuildId
        attachedBuildState = 'VALID'
        attachedBuildExpired = false
        buildAction = 'attached'
        mutations.push({
          resource: 'appStoreVersionBuild',
          action: 'attached',
          id: requestedBuildId,
          detail: `Attached build ${requestedBuildId} to App Store version ${versionString}`,
        })
      }
    }
  }
  else if (requestedBuildId && versionAction === 'would-create') {
    buildAction = 'would-attach'
  }

  // Reconcile localizations
  const localizationEntries: AppStoreLocalizationSyncEntry[] = []
  const effectiveLocalizations = new Map<string, AppStoreLocalizationInput>()

  if (versionId && versionAction !== 'locked' && versionAction !== 'conflict') {
    assertNotAborted(options.signal, 'App Store localization inspection')
    const existingLocalizations = await client.pages(
      `/v1/appStoreVersions/${encodeURIComponent(versionId)}/appStoreVersionLocalizations?limit=200&fields[appStoreVersionLocalizations]=locale,whatsNew,description,keywords,promotionalText,supportUrl,marketingUrl`,
      options.signal,
    )
    const byLocale = new Map<string, { id: string, attrs: Record<string, string | undefined> }>()

    for (const row of existingLocalizations) {
      const locale = String(row.attributes?.locale ?? '')
      if (!locale) continue

      const attrs: Record<string, string | undefined> = {}

      for (const field of LOCALIZATION_FIELDS) {
        const value = row.attributes?.[field]
        if (typeof value === 'string') attrs[field] = value
      }

      byLocale.set(locale, { id: String(row.id), attrs })
      effectiveLocalizations.set(locale, { ...attrs })
    }

    for (const [locale, desired] of Object.entries(localizations)) {
      assertNotAborted(options.signal, `App Store localization sync (${locale})`)
      const current = byLocale.get(locale)

      if (current) {
        const patch: Record<string, string> = {}
        const changedFields: string[] = []

        for (const field of LOCALIZATION_FIELDS) {
          if (desired[field] !== undefined && desired[field] !== current.attrs[field]) {
            patch[field] = desired[field]!
            changedFields.push(field)
          }
        }

        if (changedFields.length === 0) {
          localizationEntries.push({ locale, id: current.id, action: 'unchanged', changedFields: [] })
        }
        else if (mode === 'plan') {
          localizationEntries.push({ locale, id: current.id, action: 'would-update', changedFields })
          blockers.push(`Localization ${locale} has unapplied metadata changes (${changedFields.join(', ')}) in plan mode.`)
        }
        else {
          await client.request(`/v1/appStoreVersionLocalizations/${encodeURIComponent(current.id)}`, {
            method: 'PATCH',
            signal: options.signal,
            body: JSON.stringify({
              data: {
                type: 'appStoreVersionLocalizations',
                id: current.id,
                attributes: patch,
              },
            }),
          })
          effectiveLocalizations.set(locale, { ...current.attrs, ...patch })
          localizationEntries.push({ locale, id: current.id, action: 'updated', changedFields })
          mutations.push({
            resource: 'appStoreVersionLocalization',
            action: 'updated',
            id: current.id,
            detail: `Updated ${locale} localization (${changedFields.join(', ')})`,
          })
        }
      }
      else {
        const createAttrs: Record<string, string> = { locale }
        const changedFields: string[] = []

        for (const field of LOCALIZATION_FIELDS) {
          if (desired[field] !== undefined) {
            createAttrs[field] = desired[field]!
            changedFields.push(field)
          }
        }

        if (mode === 'plan') {
          localizationEntries.push({ locale, id: null, action: 'would-create', changedFields })
          blockers.push(`Localization ${locale} does not exist yet on version ${versionString} (plan mode).`)
        }
        else {
          const created = await client.request('/v1/appStoreVersionLocalizations', {
            method: 'POST',
            signal: options.signal,
            body: JSON.stringify({
              data: {
                type: 'appStoreVersionLocalizations',
                attributes: createAttrs,
                relationships: {
                  appStoreVersion: { data: { type: 'appStoreVersions', id: versionId } },
                },
              },
            }),
          })
          const locId = String(created?.data?.id ?? '')
          effectiveLocalizations.set(locale, { ...desired })
          localizationEntries.push({ locale, id: locId || null, action: 'created', changedFields })
          mutations.push({
            resource: 'appStoreVersionLocalization',
            action: 'created',
            id: locId || locale,
            detail: `Created ${locale} localization on App Store version ${versionString}`,
          })
        }
      }
    }
  }
  else if (versionAction === 'would-create') {
    for (const [locale, desired] of Object.entries(localizations)) {
      const changedFields = LOCALIZATION_FIELDS.filter(field => desired[field] !== undefined)
      localizationEntries.push({ locale, id: null, action: 'would-create', changedFields })
    }
  }

  // Evaluate actual review readiness (never fabricate readiness)
  if (versionAction !== 'locked' && versionAction !== 'conflict') {
    if (appStoreState && !SUBMITTABLE_APP_STORE_STATES.has(appStoreState))
      blockers.push(`App Store version ${versionString} is in state ${appStoreState}, which cannot be submitted for review.`)

    if (!attachedBuildId) {
      if (buildAction !== 'would-attach')
        blockers.push(`App Store version ${versionString} has no processed build attached.`)
    }
    else if (attachedBuildExpired) {
      blockers.push(`Attached build ${attachedBuildId} is expired and cannot be submitted for review.`)
    }
    else if (attachedBuildState && attachedBuildState !== 'VALID') {
      blockers.push(`Attached build ${attachedBuildId} has processingState ${attachedBuildState} (must be VALID).`)
    }

    const requireWhatsNew = options.requireWhatsNew ?? hasReleasedVersion

    if (versionId) {
      if (effectiveLocalizations.size === 0) {
        blockers.push(`App Store version ${versionString} has no localizations.`)
      }
      else {
        const hasDescription = [...effectiveLocalizations.values()].some(loc => Boolean(loc.description?.trim()))
        if (!hasDescription)
          blockers.push(`App Store version ${versionString} is missing a localized description.`)

        if (requireWhatsNew) {
          for (const [locale, loc] of effectiveLocalizations.entries()) {
            if (!loc.whatsNew?.trim())
              blockers.push(`Localization ${locale} is missing required whatsNew release notes for an app update.`)
          }
        }
      }
    }

    if (!currentCopyright?.trim()) {
      if (options.requireCopyright)
        blockers.push(`App Store version ${versionString} is missing required copyright metadata.`)
      else
        warnings.push(`App Store version ${versionString} has no copyright text configured.`)
    }
  }

  return {
    mode,
    platform,
    version: {
      id: versionId,
      versionString,
      appStoreState,
      releaseType: currentReleaseType,
      earliestReleaseDate: currentEarliestReleaseDate,
      copyright: currentCopyright,
      action: versionAction,
      attributesAction,
    },
    buildAttachment: {
      requestedBuildId,
      attachedBuildId,
      attachedBuildState,
      attachedBuildExpired,
      action: buildAction,
    },
    localizations: localizationEntries,
    reviewReadiness: {
      ready: blockers.length === 0 && mode === 'apply',
      blockers,
      warnings,
    },
    mutations,
  }
}

/**
 * Reusable end-to-end iOS App Store delivery orchestrator.
 *
 * Binds source, packages, test gates, signed archive/IPA validation, idempotent
 * upload retry without duplicate builds or versions, TestFlight processing
 * monitoring, and App Store version/metadata synchronization into a single
 * verifiable SHA-256-hashed delivery receipt.
 */
export async function deliverIosAppStoreRelease(options: DeliverIosAppStoreReleaseOptions): Promise<IosAppStoreDeliveryReceipt> {
  const mode: IosDeliveryMode = options.mode ?? 'apply'
  const now = options.now ?? Date.now
  const step = options.onStep ?? (() => {})
  const errors: string[] = []
  const warnings: string[] = []

  if (mode !== 'plan' && mode !== 'apply')
    throw new IosDeliveryError('invalid-input', `Delivery mode must be 'plan' or 'apply', got ${String(options.mode)}.`)

  const bundleId = options.bundleId?.trim()
  const teamId = options.teamId?.trim().toUpperCase()
  const version = options.version?.trim()
  if (!bundleId || !BUNDLE_ID_PATTERN.test(bundleId))
    throw new IosDeliveryError('invalid-input', `Invalid bundleId: ${JSON.stringify(options.bundleId)}.`)
  if (!teamId || !TEAM_ID_PATTERN.test(teamId))
    throw new IosDeliveryError('invalid-input', `Invalid teamId: ${JSON.stringify(options.teamId)}.`)
  if (!version || !VERSION_STRING_PATTERN.test(version))
    throw new IosDeliveryError('invalid-input', `Invalid version: ${JSON.stringify(options.version)}.`)
  if (!Number.isSafeInteger(options.buildNumber) || options.buildNumber <= 0)
    throw new IosDeliveryError('invalid-input', `Invalid buildNumber: ${String(options.buildNumber)}.`)
  if (!options.source?.tag?.trim())
    throw new IosDeliveryError('invalid-input', 'source.tag is required to bind a delivery receipt.')

  let appId: string | null = options.appId?.trim() || null
  let archiveValidation: IosArchiveValidationResult | null = null
  let ipaValidation: IosIpaValidationResult | null = null
  let uploadStatus: IosUploadStatus = 'skipped'
  let ipaSha256: string | null = null
  let ipaBytes: number | null = null
  let uploadedAt: string | null = null
  let attemptCount = 0
  let uploadError: string | undefined
  let processing: IosBuildMonitoringResult | null = null
  let appStoreVersion: AppStoreVersionSyncResult | null = null

  const buildReceipt = (status: IosDeliveryReceiptStatus): IosAppStoreDeliveryReceipt => finalizeReceipt({
    schemaVersion: '1.0.0',
    generatedAt: new Date(now()).toISOString(),
    mode,
    status,
    source: { ...options.source },
    packages: [...(options.packages ?? [])],
    tests: options.tests ? { ...options.tests } : null,
    app: {
      bundleId,
      appId,
      teamId,
      version,
      buildNumber: options.buildNumber,
    },
    signing: {
      archiveValidation,
      ipaValidation,
    },
    upload: {
      status: uploadStatus,
      ipaSha256,
      ipaBytes,
      uploadedAt,
      attemptCount,
      ...(uploadError ? { error: uploadError } : {}),
    },
    processing,
    appStoreVersion,
    errors: [...errors],
    warnings: [...warnings],
  })

  const persist = (status: IosDeliveryReceiptStatus): IosAppStoreDeliveryReceipt => {
    const receipt = buildReceipt(status)
    if (options.receiptPath)
      writeIosDeliveryReceipt(options.receiptPath, receipt)
    return receipt
  }

  try {
    assertNotAborted(options.signal)

    // 1. Refuse release if provided test gate failed
    if (options.tests && !options.tests.passed) {
      errors.push(`Release test gate failed${options.tests.summary ? `: ${options.tests.summary}` : '.'}`)
      return persist('failed')
    }

    // 2. Inspect prior receipt for idempotent retry
    let priorReceipt: IosAppStoreDeliveryReceipt | null = null

    if (options.receiptPath && existsSync(options.receiptPath)) {
      const prior = readIosDeliveryReceipt(options.receiptPath)

      if (prior.valid && prior.receipt) {
        if (
          prior.receipt.app.bundleId === bundleId
          && prior.receipt.app.version === version
          && prior.receipt.app.buildNumber === options.buildNumber
        ) {
          priorReceipt = prior.receipt
          attemptCount = prior.receipt.upload.attemptCount
        }
        else {
          warnings.push(`Ignoring prior receipt at ${options.receiptPath} because it belongs to ${prior.receipt.app.bundleId} ${prior.receipt.app.version} (${prior.receipt.app.buildNumber}).`)
        }
      }
      else if (prior.error) {
        warnings.push(prior.error)
      }
    }

    // 3. Validate signed archive and IPA
    if (options.archivePath && (options.validateArchive ?? true)) {
      step(`Validating signed archive ${options.archivePath}`)
      archiveValidation = await validateSignedIosArchive({
        archive: options.archivePath,
        expectedBundleId: bundleId,
        expectedVersion: version,
        expectedBuild: options.buildNumber,
        teamId,
        run: options.run,
        now,
        requireEmbeddedProfile: options.requireEmbeddedProfile,
        requireDistributionAuthority: options.requireDistributionAuthority,
        signal: options.signal,
      })
      warnings.push(...archiveValidation.warnings)

      if (!archiveValidation.valid) {
        errors.push(...archiveValidation.errors)
        return persist('failed')
      }
    }

    if (options.ipaPath) {
      step(`Validating signed IPA ${options.ipaPath}`)
      ipaValidation = await validateSignedIosIpa({
        ipa: options.ipaPath,
        credentials: options.credentials,
        run: options.run,
        env: options.env,
        runAltoolValidate: options.validateWithAltool === true,
        signal: options.signal,
      })
      ipaSha256 = ipaValidation.sha256
      ipaBytes = ipaValidation.bytes
      warnings.push(...ipaValidation.warnings)

      if (!ipaValidation.valid) {
        errors.push(...ipaValidation.errors)
        return persist('failed')
      }
    }

    // 4. Resolve App Store Connect app ID & check for already-uploaded build
    assertNotAborted(options.signal)
    if (!appId)
      appId = await options.api.appId(bundleId)

    const existingBuild = await options.api.build(appId, version, options.buildNumber)
    const reusableStoreBuild = existingBuild
      && !existingBuild.expired
      && existingBuild.processingState !== 'FAILED'
      && existingBuild.processingState !== 'INVALID'
      ? existingBuild
      : null

    const priorAcceptedUpload = priorReceipt
      && ['uploaded', 'reused-existing-build', 'reused-receipt'].includes(priorReceipt.upload.status)
      && (!ipaSha256 || !priorReceipt.upload.ipaSha256 || priorReceipt.upload.ipaSha256 === ipaSha256)

    if (reusableStoreBuild && !options.forceReupload) {
      uploadStatus = 'reused-existing-build'
      uploadedAt = reusableStoreBuild.uploadedDate || priorReceipt?.upload.uploadedAt || null
      step(`Reusing existing App Store Connect build ${reusableStoreBuild.id} for ${version} (${options.buildNumber}); skipping duplicate upload`)
    }
    else if (priorAcceptedUpload && !options.forceReupload) {
      uploadStatus = 'reused-receipt'
      uploadedAt = priorReceipt!.upload.uploadedAt
      if (!ipaSha256) ipaSha256 = priorReceipt!.upload.ipaSha256
      if (ipaBytes === null) ipaBytes = priorReceipt!.upload.ipaBytes
      step(`Reusing verified prior upload receipt for ${version} (${options.buildNumber}); skipping duplicate upload`)
    }
    else if (mode === 'plan') {
      uploadStatus = ipaValidation?.altoolValidated ? 'validated-only' : 'planned'
      step(`Plan mode: would upload ${options.ipaPath ?? `${version} (${options.buildNumber})`}`)
    }
    else if (options.ipaPath) {
      if (!options.credentials) {
        uploadStatus = 'failed'
        uploadError = 'App Store Connect credentials are required to upload the IPA.'
        errors.push(uploadError)
        return persist('failed')
      }

      assertNotAborted(options.signal)
      attemptCount += 1
      step(`Uploading signed IPA for ${version} (${options.buildNumber}) to App Store Connect`)

      try {
        await uploadIpa({
          ipa: options.ipaPath,
          credentials: options.credentials,
          run: options.run,
          env: options.env,
        })
        uploadStatus = 'uploaded'
        uploadedAt = new Date(now()).toISOString()
        // Persist immediately after upload succeeds so an interrupted monitor never double-uploads.
        persist('blocked')
      }
      catch (error) {
        uploadStatus = 'failed'
        uploadError = error instanceof Error ? error.message : String(error)
        errors.push(uploadError)
        return persist('failed')
      }
    }
    else {
      uploadStatus = 'skipped'
    }

    // 5. Monitor processing & TestFlight delivery
    assertNotAborted(options.signal)
    const shouldMonitor = mode === 'apply' || reusableStoreBuild !== null

    if (shouldMonitor) {
      step(`Monitoring App Store Connect processing for ${version} (${options.buildNumber})`)
      processing = await monitorIosBuildDelivery(options.api, {
        appId,
        version,
        buildNumber: options.buildNumber,
        groups: mode === 'apply' ? options.groups : undefined,
        notes: mode === 'apply' ? options.testFlightNotes : undefined,
        keepBuilds: mode === 'apply' ? options.keepBuilds : undefined,
        timeoutMs: mode === 'plan' ? 0 : (options.timeoutMs ?? 60 * 60_000),
        intervalMs: options.intervalMs ?? 30_000,
        now,
        sleep: options.sleep,
        signal: options.signal,
        onStateChange: options.onStateChange,
      })

      if (processing.status === 'cancelled') {
        if (processing.error) errors.push(processing.error)
        return persist('cancelled')
      }

      if (processing.status !== 'ready' && mode === 'apply') {
        if (processing.error) errors.push(processing.error)
        return persist('failed')
      }
    }

    // 6. Synchronize App Store version & localized metadata
    assertNotAborted(options.signal)

    if (options.appStore) {
      step(`${mode === 'plan' ? 'Planning' : 'Synchronizing'} App Store version ${version} and localized metadata`)
      const validBuildId = processing?.build?.processingState === 'VALID' && !processing.build.expired
        ? processing.build.id
        : null

      appStoreVersion = await options.api.syncAppStoreVersion({
        appId,
        versionString: version,
        mode,
        buildId: validBuildId,
        ...options.appStore,
        signal: options.signal,
      })
      warnings.push(...appStoreVersion.reviewReadiness.warnings)

      if (mode === 'apply' && !appStoreVersion.reviewReadiness.ready) {
        errors.push(...appStoreVersion.reviewReadiness.blockers)
        return persist('blocked')
      }
    }

    if (mode === 'plan')
      return persist('planned')

    if (appStoreVersion)
      return persist(appStoreVersion.reviewReadiness.ready ? 'ready-for-review' : 'blocked')

    return persist(processing?.status === 'ready' ? 'delivered-testflight' : 'failed')
  }
  catch (error) {
    if (isAbortError(error)) {
      const message = error instanceof Error ? error.message : 'iOS App Store delivery was cancelled.'
      if (!errors.includes(message)) errors.push(message)
      return persist('cancelled')
    }

    if (error instanceof IosDeliveryError && error.code === 'invalid-input')
      throw error

    const message = error instanceof Error ? error.message : String(error)
    errors.push(message)
    return persist('failed')
  }
}

/**
 * Format a concise human-readable summary of an iOS App Store delivery receipt.
 */
export function formatIosDeliverySummary(receipt: IosAppStoreDeliveryReceipt): string {
  const lines: string[] = [
    `iOS App Store Delivery (${receipt.mode}): ${receipt.status}`,
    `  App: ${receipt.app.bundleId} ${receipt.app.version} (build ${receipt.app.buildNumber}, team ${receipt.app.teamId})`,
    `  Source: tag=${receipt.source.tag}${receipt.source.commitSha ? ` sha=${receipt.source.commitSha.slice(0, 12)}` : ''}${receipt.source.branch ? ` branch=${receipt.source.branch}` : ''}`,
    `  Upload: ${receipt.upload.status}${receipt.upload.ipaSha256 ? ` (sha256=${receipt.upload.ipaSha256.slice(0, 16)}...)` : ''}`,
  ]

  if (receipt.signing.archiveValidation) {
    const a = receipt.signing.archiveValidation
    lines.push(`  Archive signing: ${a.valid ? 'valid' : 'invalid'} (${a.bundles.length} bundle${a.bundles.length === 1 ? '' : 's'})`)
  }

  if (receipt.processing) {
    const p = receipt.processing
    lines.push(`  Processing: ${p.status}${p.build ? ` (build ${p.build.id}, state=${p.build.processingState})` : ''}${p.internalBuildState ? ` [TestFlight=${p.internalBuildState}]` : ''}`)
  }

  if (receipt.appStoreVersion) {
    const v = receipt.appStoreVersion
    lines.push(`  App Store version: ${v.version.versionString} (${v.version.action}, state=${v.version.appStoreState ?? 'none'}, build=${v.buildAttachment.action}, reviewReady=${v.reviewReadiness.ready})`)
    if (v.localizations.length)
      lines.push(`  Localizations: ${v.localizations.map(loc => `${loc.locale}:${loc.action}`).join(', ')}`)
  }

  if (receipt.warnings.length) {
    lines.push('  Warnings:')
    for (const warning of receipt.warnings)
      lines.push(`    - ${warning}`)
  }

  if (receipt.errors.length) {
    lines.push('  Errors / Blockers:')
    for (const error of receipt.errors)
      lines.push(`    - ${error}`)
  }

  lines.push(`  Receipt SHA-256: ${receipt.receiptSha256}`)
  return lines.join('\n')
}
