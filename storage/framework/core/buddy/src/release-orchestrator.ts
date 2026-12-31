/**
 * Unified multi-platform release orchestration and receipts (stacksjs/stacks#2963).
 *
 * Binds web, desktop, iOS, and Android delivery jobs to one deterministic
 * `releaseId` derived from source commit, version, tag, and sorted package
 * digests. Retries idempotently with SHA-256 verified artifact reuse on
 * partial failures or cancellation, persists atomic receipts after each
 * platform stage, and computes aggregate status strictly from actual store
 * and artifact outcomes.
 */
import type { AndroidPlayDeliveryReceipt } from './android-play-delivery'
import type { DesktopDistributionReceipt } from './desktop-distribution'
import type { IosAppStoreDeliveryReceipt } from './ios-appstore-delivery'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { computePathDigest } from '@stacksjs/desktop-build'
import { verifyDesktopDistributionReceipt } from './desktop-distribution'
import { sha256File } from './ios-appstore-delivery'

export const UNIFIED_RELEASE_SCHEMA_VERSION = '1.0.0' as const

export const RELEASE_PLATFORMS = ['web', 'desktop', 'ios', 'android'] as const
export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number]

export type ReleaseOrchestrationMode = 'plan' | 'apply'

export type PlatformJobOutcome
  = | 'succeeded'
    | 'reused'
    | 'planned'
    | 'failed'
    | 'cancelled'
    | 'skipped'

export type AggregateReleaseStatus
  = | 'succeeded'
    | 'planned'
    | 'partial'
    | 'failed'
    | 'cancelled'

export type ReleaseArtifactKind
  = | 'bundle'
    | 'dmg'
    | 'pkg'
    | 'zip'
    | 'msi'
    | 'exe'
    | 'appimage'
    | 'deb'
    | 'rpm'
    | 'ipa'
    | 'aab'
    | 'mapping'
    | 'manifest'
    | 'other'

export type ReleaseStoreKind
  = | 'web'
    | 'github-releases'
    | 'pantry'
    | 'app-store-connect'
    | 'google-play'
    | 'custom'

export type ReleaseStoreState
  = | 'planned'
    | 'uploaded'
    | 'processing'
    | 'ready'
    | 'submitted'
    | 'committed'
    | 'failed'
    | 'skipped'

export type ReleaseOrchestrationErrorCode
  = | 'invalid-input'
    | 'dirty-worktree'
    | 'test-gate-failed'
    | 'receipt-corrupted'
    | 'cancelled'

export class ReleaseOrchestrationError extends Error {
  readonly code: ReleaseOrchestrationErrorCode

  constructor(code: ReleaseOrchestrationErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ReleaseOrchestrationError'
    this.code = code
  }
}

export interface ReleasePackageDigest {
  name: string
  version: string
  integrity?: string
  sha256?: string
}

export interface ReleaseSourceBinding {
  repository?: string
  commit: string
  branch?: string
  tag?: string
  dirty?: boolean
}

export interface ReleaseTestGateEvidence {
  command: string
  passed: boolean
  passedCount?: number
  failedCount?: number
  durationMs?: number
  reportSha256?: string
}

export interface ReleaseIdentity {
  releaseId: string
  version: string
  tag: string
  source: ReleaseSourceBinding
  packages: ReleasePackageDigest[]
  sourceDigest: string
  packagesDigest: string
}

export interface ReleaseArtifactRecord {
  kind: ReleaseArtifactKind
  path: string
  sha256: string
  bytes: number
  signed: boolean
  notarized?: boolean
}

export interface ReleaseStoreStatus {
  store: ReleaseStoreKind
  state: ReleaseStoreState
  referenceId?: string
  trackOrChannel?: string
  detail?: string
}

export interface PlatformReleaseJobResult {
  platform: ReleasePlatform
  releaseId: string
  outcome: PlatformJobOutcome
  attemptCount: number
  startedAt: string
  finishedAt: string
  sourceCommit: string
  packagesDigest: string
  artifacts: ReleaseArtifactRecord[]
  store: ReleaseStoreStatus | null
  subReceiptPath: string | null
  subReceiptSha256: string | null
  reusedFromAttempt?: number
  error?: string
  warnings: string[]
}

export interface UnifiedReleaseReceipt {
  schemaVersion: typeof UNIFIED_RELEASE_SCHEMA_VERSION
  generatedAt: string
  mode: ReleaseOrchestrationMode
  status: AggregateReleaseStatus
  attempt: number
  identity: ReleaseIdentity
  tests: ReleaseTestGateEvidence | null
  platforms: PlatformReleaseJobResult[]
  summary: {
    total: number
    succeeded: number
    reused: number
    planned: number
    failed: number
    cancelled: number
    skipped: number
    artifacts: number
  }
  errors: string[]
  warnings: string[]
  receiptSha256: string
}

export interface PlatformJobExecutionContext {
  identity: ReleaseIdentity
  mode: ReleaseOrchestrationMode
  attempt: number
  previousJob: PlatformReleaseJobResult | null
  signal?: AbortSignal
}

export interface PlatformJobRunOutput {
  outcome: Exclude<PlatformJobOutcome, 'reused'>
  artifacts?: ReleaseArtifactRecord[]
  store?: ReleaseStoreStatus | null
  subReceiptPath?: string | null
  subReceiptSha256?: string | null
  error?: string
  warnings?: string[]
}

export type PlatformReleaseRunner = (
  context: PlatformJobExecutionContext,
) => Promise<PlatformJobRunOutput> | PlatformJobRunOutput

export interface OrchestrateUnifiedReleaseOptions {
  mode?: ReleaseOrchestrationMode
  version: string
  tag?: string
  source: ReleaseSourceBinding
  packages?: readonly ReleasePackageDigest[]
  tests?: ReleaseTestGateEvidence | null
  platforms: readonly ReleasePlatform[]
  runners: Partial<Record<ReleasePlatform, PlatformReleaseRunner>>
  receiptPath?: string
  resume?: boolean
  force?: boolean
  forcePlatforms?: readonly ReleasePlatform[]
  verifyReusedArtifacts?: boolean
  allowDirty?: boolean
  failFast?: boolean
  signal?: AbortSignal
  now?: () => Date
  onEvent?: (message: string) => void
}

export interface VerifyUnifiedReleaseReceiptOptions {
  verifyArtifactsOnDisk?: boolean
  expectedCommit?: string
  expectedVersion?: string
  expectedPackages?: readonly ReleasePackageDigest[]
}

export interface UnifiedReleaseVerificationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
  checkedPlatforms: number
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

export function isReleasePlatform(value: string): value is ReleasePlatform {
  return (RELEASE_PLATFORMS as readonly string[]).includes(value)
}

export function canonicalizePackageDigests(packages: readonly ReleasePackageDigest[] = []): ReleasePackageDigest[] {
  const seen = new Map<string, ReleasePackageDigest>()

  for (const pkg of packages) {
    const name = String(pkg.name ?? '').trim()
    const version = String(pkg.version ?? '').trim()
    if (!name || !version) {
      throw new ReleaseOrchestrationError(
        'invalid-input',
        `Each package digest must include a non-empty name and version (got ${JSON.stringify(pkg)}).`,
      )
    }

    const normalized: ReleasePackageDigest = {
      name,
      version,
      ...(pkg.integrity ? { integrity: pkg.integrity.trim() } : {}),
      ...(pkg.sha256 ? { sha256: pkg.sha256.trim().toLowerCase() } : {}),
    }
    seen.set(`${name}@${version}`, normalized)
  }

  return Array.from(seen.values()).sort((a, b) =>
    a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  )
}

export function computeReleaseIdentity(input: {
  version: string
  tag?: string
  source: ReleaseSourceBinding
  packages?: readonly ReleasePackageDigest[]
}): ReleaseIdentity {

  const version = String(input.version ?? '').trim()
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new ReleaseOrchestrationError(
      'invalid-input',
      `Release version must be valid SemVer (got ${JSON.stringify(input.version ?? '')}).`,
    )
  }

  const commit = String(input.source?.commit ?? '').trim().toLowerCase()
  if (!/^[0-9a-f]{7,64}$/.test(commit)) {
    throw new ReleaseOrchestrationError(
      'invalid-input',
      `Release source commit must be a 7-64 character hex digest (got ${JSON.stringify(input.source?.commit ?? '')}).`,
    )
  }

  const tag = String(input.tag ?? input.source.tag ?? `v${version}`).trim()
  if (!tag || /\s/.test(tag)) {
    throw new ReleaseOrchestrationError('invalid-input', `Release tag must be non-empty without whitespace (got ${JSON.stringify(tag)}).`)
  }

  const packages = canonicalizePackageDigests(input.packages)
  const source: ReleaseSourceBinding = {
    ...(input.source.repository ? { repository: input.source.repository.trim() } : {}),
    commit,
    ...(input.source.branch ? { branch: input.source.branch.trim() } : {}),
    tag,
    ...(typeof input.source.dirty === 'boolean' ? { dirty: input.source.dirty } : {}),
  }

  const sourceDigest = sha256Text(stableJson({ commit, tag, version }))
  const packagesDigest = sha256Text(stableJson(packages))
  const identityHash = sha256Text(stableJson({ version, tag, commit, sourceDigest, packagesDigest }))
  const safeVer = version.replace(/[^0-9A-Za-z.-]/g, '-')
  const releaseId = `rel_${safeVer}_${commit.slice(0, 8)}_${identityHash.slice(0, 12)}`

  return {
    releaseId,
    version,
    tag,
    source,
    packages,
    sourceDigest,
    packagesDigest,
  }
}

export function buildArtifactRecord(
  filePath: string,
  kind: ReleaseArtifactKind,
  options: { signed: boolean, notarized?: boolean },
): ReleaseArtifactRecord {
  if (!existsSync(filePath)) {
    throw new ReleaseOrchestrationError('invalid-input', `Artifact file does not exist on disk: ${filePath}`)
  }

  const stats = statSync(filePath)
  if (!stats.isFile()) {
    throw new ReleaseOrchestrationError('invalid-input', `Artifact path is not a regular file: ${filePath}`)
  }

  const { sha256, bytes } = sha256File(filePath)
  return {
    kind,
    path: filePath,
    sha256,
    bytes,
    signed: options.signed,
    ...(typeof options.notarized === 'boolean' ? { notarized: options.notarized } : {}),
  }
}

export function computeUnifiedReceiptSha256(receipt: Omit<UnifiedReleaseReceipt, 'receiptSha256'>): string {
  return sha256Text(stableJson(receipt))
}

export function writeUnifiedReleaseReceipt(receiptPath: string, receipt: UnifiedReleaseReceipt): void {
  mkdirSync(dirname(receiptPath), { recursive: true })
  const tempPath = `${receiptPath}.${randomUUID()}.tmp`

  try {
    writeFileSync(tempPath, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(tempPath, receiptPath)
  }
  catch (error) {
    if (existsSync(tempPath))
      rmSync(tempPath, { force: true })
    throw error
  }
}

export function readUnifiedReleaseReceipt(receiptPath: string): UnifiedReleaseReceipt | null {
  if (!existsSync(receiptPath))
    return null

  try {
    const raw = JSON.parse(readFileSync(receiptPath, 'utf8')) as UnifiedReleaseReceipt
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== UNIFIED_RELEASE_SCHEMA_VERSION)
      return null

    return raw
  }
  catch {
    throw new ReleaseOrchestrationError('receipt-corrupted', `Unified release receipt at ${receiptPath} is not valid JSON.`)
  }
}

export function deriveAggregateReleaseStatus(
  mode: ReleaseOrchestrationMode,
  platforms: readonly PlatformReleaseJobResult[],
  options: { cancelled?: boolean, testsFailed?: boolean, errors?: readonly string[] } = {},
): AggregateReleaseStatus {
  if (options.cancelled || platforms.some(p => p.outcome === 'cancelled'))
    return 'cancelled'
  if (options.testsFailed)
    return 'failed'
  if (platforms.length === 0)
    return 'failed'

  const storeFailed = platforms.some(p => p.store?.state === 'failed')
  const failedCount = platforms.filter(p => p.outcome === 'failed').length
  const succeededOrReused = platforms.filter(p => p.outcome === 'succeeded' || p.outcome === 'reused').length
  const plannedCount = platforms.filter(p => p.outcome === 'planned').length
  const skippedCount = platforms.filter(p => p.outcome === 'skipped').length

  if (mode === 'plan') {
    if (failedCount > 0 || storeFailed || (options.errors && options.errors.length > 0))
      return succeededOrReused + plannedCount > 0 ? 'partial' : 'failed'

    return 'planned'
  }

  if (failedCount === 0 && !storeFailed && skippedCount === 0 && succeededOrReused === platforms.length)
    return 'succeeded'

  if (succeededOrReused > 0)
    return 'partial'

  return 'failed'
}

function summarizeJobs(platforms: readonly PlatformReleaseJobResult[]): UnifiedReleaseReceipt['summary'] {
  let succeeded = 0
  let reused = 0
  let planned = 0
  let failed = 0
  let cancelled = 0
  let skipped = 0
  let artifacts = 0

  for (const job of platforms) {
    artifacts += job.artifacts.length

    switch (job.outcome) {
      case 'succeeded': succeeded++; break
      case 'reused': reused++; break
      case 'planned': planned++; break
      case 'failed': failed++; break
      case 'cancelled': cancelled++; break
      case 'skipped': skipped++; break
    }
  }

  return {
    total: platforms.length,
    succeeded,
    reused,
    planned,
    failed,
    cancelled,
    skipped,
    artifacts,
  }
}

function checkArtifactReusability(
  job: PlatformReleaseJobResult,
  identity: ReleaseIdentity,
  verifyOnDisk: boolean,
): { reusable: true } | { reusable: false, reason: string } {
  if (job.outcome !== 'succeeded' && job.outcome !== 'reused')
    return { reusable: false, reason: `previous outcome was "${job.outcome}"` }
  if (job.store?.state === 'failed')
    return { reusable: false, reason: 'previous store state failed' }
  if (job.releaseId !== identity.releaseId)
    return { reusable: false, reason: `releaseId mismatch (${job.releaseId} !== ${identity.releaseId})` }
  if (job.sourceCommit !== identity.source.commit)
    return { reusable: false, reason: `source commit drifted (${job.sourceCommit} !== ${identity.source.commit})` }
  if (job.packagesDigest !== identity.packagesDigest)
    return { reusable: false, reason: 'package digests drifted since previous run' }

  if (verifyOnDisk) {
    for (const artifact of job.artifacts) {
      if (!artifact.path || !existsSync(artifact.path))
        return { reusable: false, reason: `retained artifact missing: ${artifact.path || '(empty path)'}` }

      const actualSha = lstatSync(artifact.path).isDirectory()
        ? computePathDigest(artifact.path)
        : sha256File(artifact.path).sha256
      if (actualSha !== artifact.sha256)
        return { reusable: false, reason: `artifact digest drifted for ${artifact.path}` }
    }

    if (job.subReceiptPath) {
      if (!existsSync(job.subReceiptPath))
        return { reusable: false, reason: `sub-receipt missing: ${job.subReceiptPath}` }

      if (job.subReceiptSha256) {
        const subRaw = readFileSync(job.subReceiptPath, 'utf8')
        const fileSha = sha256Text(subRaw)
        let embeddedSha: string | null = null

        try {
          const parsed = JSON.parse(subRaw) as { receiptSha256?: unknown }
          if (typeof parsed?.receiptSha256 === 'string')
            embeddedSha = parsed.receiptSha256
        }
        catch {
          return { reusable: false, reason: `sub-receipt at ${job.subReceiptPath} is not valid JSON` }
        }

        if (job.subReceiptSha256 !== fileSha && job.subReceiptSha256 !== embeddedSha)
          return { reusable: false, reason: `sub-receipt digest mismatch for ${job.subReceiptPath}` }
      }
    }
  }

  return { reusable: true }
}

/**
 * Adapts a verified `IosAppStoreDeliveryReceipt` (`#2961`) into a unified
 * `PlatformReleaseJobResult` bound to `identity`.
 */
export function adaptIosDeliveryReceipt(
  receipt: IosAppStoreDeliveryReceipt,
  identity: ReleaseIdentity,
  options: { subReceiptPath?: string | null, attemptCount?: number } = {},
): PlatformReleaseJobResult {
  const warnings = [...receipt.warnings]
  const errors = [...receipt.errors]

  const receiptCommit = receipt.source.commitSha?.trim().toLowerCase() ?? ''

  if (!receiptCommit) {
    errors.push(`iOS receipt is missing source.commitSha (expected ${identity.source.commit}).`)
  }
  else if (receiptCommit !== identity.source.commit) {
    errors.push(`iOS receipt commit (${receipt.source.commitSha}) does not match release identity commit (${identity.source.commit}).`)
  }

  if (receipt.status === 'blocked' && errors.length === 0) {
    errors.push('iOS delivery receipt status is blocked.')
  }

  const artifacts: ReleaseArtifactRecord[] = []
  const ipaVal = receipt.signing.ipaValidation

  if (ipaVal?.ipaPath && ipaVal.sha256) {
    artifacts.push({
      kind: 'ipa',
      path: ipaVal.ipaPath,
      sha256: ipaVal.sha256,
      bytes: ipaVal.bytes ?? 0,
      signed: Boolean(receipt.signing.archiveValidation?.valid ?? ipaVal.valid),
    })
  }
  else if (receipt.upload.ipaSha256) {
    artifacts.push({
      kind: 'ipa',
      path: ipaVal?.ipaPath || '',
      sha256: receipt.upload.ipaSha256,
      bytes: receipt.upload.ipaBytes ?? 0,
      signed: Boolean(ipaVal?.valid ?? true),
    })
  }

  let outcome: PlatformJobOutcome
  if (errors.length > 0 || receipt.status === 'failed' || receipt.status === 'blocked')
    outcome = 'failed'
  else if (receipt.status === 'cancelled')
    outcome = 'cancelled'
  else if (receipt.status === 'planned')
    outcome = 'planned'
  else
    outcome = 'succeeded'

  const storeState: ReleaseStoreState = outcome === 'failed'
    ? 'failed'
    : outcome === 'planned'
      ? 'planned'
      : receipt.status === 'ready-for-review'
        || receipt.appStoreVersion?.version.action === 'create'
        || (receipt.appStoreVersion?.mutations.length ?? 0) > 0
        ? 'submitted'
        : receipt.processing?.status === 'ready'
          ? 'ready'
          : receipt.upload.status === 'uploaded' || receipt.upload.status === 'reused-existing-build' || receipt.upload.status === 'reused-receipt'
            ? 'uploaded'
            : 'skipped'

  return {
    platform: 'ios',
    releaseId: identity.releaseId,
    outcome,
    attemptCount: options.attemptCount ?? Math.max(1, receipt.upload.attemptCount),
    startedAt: receipt.generatedAt,
    finishedAt: receipt.generatedAt,
    sourceCommit: receiptCommit,
    packagesDigest: identity.packagesDigest,
    artifacts,
    store: {
      store: 'app-store-connect',
      state: storeState,
      referenceId: receipt.processing?.build?.id ?? `${receipt.app.version}(${receipt.app.buildNumber})`,
      trackOrChannel: receipt.appStoreVersion ? 'App Store' : 'TestFlight',
      detail: `${receipt.app.bundleId} ${receipt.app.version} (${receipt.app.buildNumber})`,
    },
    subReceiptPath: options.subReceiptPath ?? null,
    subReceiptSha256: receipt.receiptSha256,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    warnings,
  }
}

/**
 * Adapts a verified `AndroidPlayDeliveryReceipt` (`#2962`) into a unified
 * `PlatformReleaseJobResult` bound to `identity`.
 */
export function adaptAndroidDeliveryReceipt(
  receipt: AndroidPlayDeliveryReceipt,
  identity: ReleaseIdentity,
  options: { subReceiptPath?: string | null, attemptCount?: number } = {},
): PlatformReleaseJobResult {
  const warnings = [...receipt.warnings]
  const errors = [...receipt.errors]

  const receiptCommit = receipt.source.commitSha?.trim().toLowerCase() ?? ''

  if (!receiptCommit) {
    errors.push(`Android receipt is missing source.commitSha (expected ${identity.source.commit}).`)
  }
  else if (receiptCommit !== identity.source.commit) {
    errors.push(`Android receipt commit (${receipt.source.commitSha}) does not match release identity commit (${identity.source.commit}).`)
  }

  if (receipt.status === 'blocked' && errors.length === 0) {
    errors.push('Android delivery receipt status is blocked.')
  }

  const artifacts: ReleaseArtifactRecord[] = []
  const aabVal = receipt.signing.aabValidation

  if (aabVal?.aabPath && aabVal.sha256) {
    artifacts.push({
      kind: 'aab',
      path: aabVal.aabPath,
      sha256: aabVal.sha256,
      bytes: aabVal.bytes ?? 0,
      signed: Boolean(aabVal.jarsignerVerified && aabVal.valid),
    })
  }
  else if (receipt.upload.aabSha256) {
    artifacts.push({
      kind: 'aab',
      path: aabVal?.aabPath || '',
      sha256: receipt.upload.aabSha256,
      bytes: receipt.upload.aabBytes ?? 0,
      signed: Boolean(aabVal?.valid ?? true),
    })
  }

  if (receipt.signing.mappingPath && receipt.signing.mappingSha256) {
    const bytes = existsSync(receipt.signing.mappingPath) ? statSync(receipt.signing.mappingPath).size : 0
    artifacts.push({
      kind: 'mapping',
      path: receipt.signing.mappingPath,
      sha256: receipt.signing.mappingSha256,
      bytes,
      signed: false,
    })
  }

  let outcome: PlatformJobOutcome
  if (errors.length > 0 || receipt.status === 'failed' || receipt.status === 'blocked')
    outcome = 'failed'
  else if (receipt.status === 'cancelled')
    outcome = 'cancelled'
  else if (receipt.status === 'planned')
    outcome = 'planned'
  else
    outcome = 'succeeded'

  const storeState: ReleaseStoreState = outcome === 'failed'
    ? 'failed'
    : outcome === 'planned'
      ? 'planned'
      : receipt.trackEdit?.committed
        ? 'committed'
        : receipt.trackEdit?.validated
          ? 'ready'
          : receipt.upload.status === 'uploaded' || receipt.upload.status === 'reused-existing-bundle' || receipt.upload.status === 'reused-receipt'
            ? 'uploaded'
            : 'skipped'

  return {
    platform: 'android',
    releaseId: identity.releaseId,
    outcome,
    attemptCount: options.attemptCount ?? Math.max(1, receipt.upload.attemptCount),
    startedAt: receipt.generatedAt,
    finishedAt: receipt.generatedAt,
    sourceCommit: receiptCommit,
    packagesDigest: identity.packagesDigest,
    artifacts,
    store: {
      store: 'google-play',
      state: storeState,
      referenceId: receipt.trackEdit?.editId ?? String(receipt.app.versionCode),
      trackOrChannel: receipt.app.track,
      detail: `${receipt.app.packageName} ${receipt.app.versionName} (${receipt.app.versionCode})`,
    },
    subReceiptPath: options.subReceiptPath ?? null,
    subReceiptSha256: receipt.receiptSha256,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    warnings,
  }
}

function mapDesktopArtifactKind(kind: DesktopDistributionReceipt['artifacts'][number]['kind']): ReleaseArtifactKind {
  switch (kind) {
    case 'app': return 'bundle'
    case 'dmg':
    case 'pkg':
    case 'zip':
    case 'msi':
    case 'exe':
    case 'appimage':
    case 'deb':
    case 'rpm':
      return kind
    default:
      return 'other'
  }
}

/**
 * Adapts a verified `DesktopDistributionReceipt` (`#2059`, S3-101) into a
 * unified `PlatformReleaseJobResult` bound to `identity`.
 */
export function adaptDesktopDeliveryReceipt(
  receipt: DesktopDistributionReceipt,
  identity: ReleaseIdentity,
  options: { subReceiptPath?: string | null, attemptCount?: number } = {},
): PlatformReleaseJobResult {
  const warnings = [...receipt.warnings]
  const errors = [...receipt.errors]

  const integrity = verifyDesktopDistributionReceipt(receipt)
  if (!integrity.valid)
    errors.push(...integrity.errors)

  const receiptCommit = receipt.source?.commitSha?.trim().toLowerCase() ?? ''

  if (!receiptCommit) {
    errors.push(`Desktop receipt is missing source.commitSha (expected ${identity.source.commit}).`)
  }
  else if (receiptCommit !== identity.source.commit) {
    errors.push(`Desktop receipt commit (${receipt.source.commitSha}) does not match release identity commit (${identity.source.commit}).`)
  }

  if (receipt.app?.version && receipt.app.version !== identity.version) {
    errors.push(`Desktop receipt version (${receipt.app.version}) does not match release identity version (${identity.version}).`)
  }

  if (receipt.status === 'blocked' && errors.length === 0) {
    errors.push('Desktop distribution receipt status is blocked.')
  }

  const artifacts: ReleaseArtifactRecord[] = (receipt.artifacts ?? []).map(entry => ({
    kind: mapDesktopArtifactKind(entry.kind),
    path: entry.path,
    sha256: entry.sha256,
    bytes: entry.bytes,
    signed: entry.signed,
    notarized: entry.notarized,
  }))

  let outcome: PlatformJobOutcome
  if (errors.length > 0 || receipt.status === 'failed' || receipt.status === 'blocked')
    outcome = 'failed'
  else if (receipt.status === 'cancelled')
    outcome = 'cancelled'
  else if (receipt.status === 'planned')
    outcome = 'planned'
  else
    outcome = 'succeeded'

  const primaryDelivery = receipt.deliveries?.[0] ?? null
  const storeKind: ReleaseStoreKind = primaryDelivery?.store
    ?? (receipt.verification?.macAppStore ? 'app-store-connect' : 'github-releases')

  const storeState: ReleaseStoreState = outcome === 'failed'
    ? 'failed'
    : outcome === 'planned'
      ? 'planned'
      : primaryDelivery?.state === 'uploaded'
        ? 'uploaded'
        : primaryDelivery?.state === 'ready' || primaryDelivery?.state === 'validated' || receipt.status === 'distributed' || receipt.status === 'verified'
          ? 'ready'
          : 'skipped'

  return {
    platform: 'desktop',
    releaseId: identity.releaseId,
    outcome,
    attemptCount: options.attemptCount ?? 1,
    startedAt: receipt.generatedAt,
    finishedAt: receipt.generatedAt,
    sourceCommit: receiptCommit,
    packagesDigest: identity.packagesDigest,
    artifacts,
    store: {
      store: storeKind,
      state: storeState,
      ...(primaryDelivery?.referenceId ? { referenceId: primaryDelivery.referenceId } : {}),
      trackOrChannel: primaryDelivery?.channel ?? (receipt.verification?.macAppStore ? 'mac-app-store' : 'direct-notarized'),
      detail: `${receipt.app.bundleId} ${receipt.app.version} (${artifacts.length} verified artifact(s))`,
    },
    subReceiptPath: options.subReceiptPath ?? null,
    subReceiptSha256: receipt.receiptSha256,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    warnings,
  }
}

/**
 * Executes or resumes a unified multi-platform release under one deterministic
 * `releaseId`, persisting an integrity-hashed JSON receipt after each platform
 * stage and reusing verified platform artifacts idempotently across retries.
 */
export async function orchestrateUnifiedRelease(
  options: OrchestrateUnifiedReleaseOptions,
): Promise<UnifiedReleaseReceipt> {
  const mode: ReleaseOrchestrationMode = options.mode ?? 'apply'
  if (mode !== 'plan' && mode !== 'apply')
    throw new ReleaseOrchestrationError('invalid-input', `Invalid release mode: ${String(mode)}`)

  const uniquePlatforms: ReleasePlatform[] = []

  for (const p of options.platforms) {
    if (!isReleasePlatform(p))
      throw new ReleaseOrchestrationError('invalid-input', `Unsupported release platform: ${String(p)}`)

    if (!uniquePlatforms.includes(p))
      uniquePlatforms.push(p)
  }

  if (uniquePlatforms.length === 0)
    throw new ReleaseOrchestrationError('invalid-input', 'At least one target platform must be specified.')

  if (options.source.dirty && !options.allowDirty && mode === 'apply') {
    throw new ReleaseOrchestrationError(
      'dirty-worktree',
      'Refusing to apply a release from a dirty Git worktree. Commit or stash changes, or pass allowDirty: true.',
    )
  }

  const now = options.now ?? (() => new Date())
  const identity = computeReleaseIdentity({
    version: options.version,
    tag: options.tag,
    source: options.source,
    packages: options.packages,
  })

  const errors: string[] = []
  const warnings: string[] = []
  const tests = options.tests ?? null
  const testsFailed = Boolean(tests && !tests.passed)

  // Load prior receipt for idempotent retry & artifact reuse
  let priorReceipt: UnifiedReleaseReceipt | null = null

  if (options.receiptPath && options.resume !== false && existsSync(options.receiptPath)) {
    priorReceipt = readUnifiedReleaseReceipt(options.receiptPath)

    if (priorReceipt) {
      const priorCheck = verifyUnifiedReleaseReceipt(priorReceipt, { verifyArtifactsOnDisk: false })
      if (!priorCheck.valid) {
        throw new ReleaseOrchestrationError(
          'receipt-corrupted',
          `Existing receipt at ${options.receiptPath} failed integrity verification: ${priorCheck.errors.join('; ')}`,
        )
      }

      if (priorReceipt.identity.releaseId !== identity.releaseId) {
        warnings.push(
          `Prior receipt identity ${priorReceipt.identity.releaseId} differs from current ${identity.releaseId}; starting fresh without artifact reuse.`,
        )
        priorReceipt = null
      }
    }
  }

  const attempt = priorReceipt ? priorReceipt.attempt + 1 : 1
  const forceSet = new Set(options.forcePlatforms ?? [])
  const verifyReused = options.verifyReusedArtifacts !== false
  const results: PlatformReleaseJobResult[] = []

  const buildSnapshot = (cancelled: boolean): UnifiedReleaseReceipt => {
    const status = deriveAggregateReleaseStatus(mode, results, { cancelled, testsFailed, errors })
    const body: Omit<UnifiedReleaseReceipt, 'receiptSha256'> = {
      schemaVersion: UNIFIED_RELEASE_SCHEMA_VERSION,
      generatedAt: now().toISOString(),
      mode,
      status,
      attempt,
      identity,
      tests,
      platforms: results,
      summary: summarizeJobs(results),
      errors: [...errors],
      warnings: [...warnings],
    }
    return {
      ...body,
      receiptSha256: computeUnifiedReceiptSha256(body),
    }
  }

  const persistIfConfigured = (cancelled: boolean): UnifiedReleaseReceipt => {
    const snap = buildSnapshot(cancelled)
    if (options.receiptPath)
      writeUnifiedReleaseReceipt(options.receiptPath, snap)
    return snap
  }

  if (testsFailed) {
    errors.push(`Release test gate failed (${tests?.command ?? 'tests'}). No platform release jobs were executed.`)

    for (const platform of uniquePlatforms) {
      const ts = now().toISOString()
      results.push({
        platform,
        releaseId: identity.releaseId,
        outcome: 'skipped',
        attemptCount: 0,
        startedAt: ts,
        finishedAt: ts,
        sourceCommit: identity.source.commit,
        packagesDigest: identity.packagesDigest,
        artifacts: [],
        store: null,
        subReceiptPath: null,
        subReceiptSha256: null,
        warnings: ['Skipped because the release test gate failed.'],
      })
    }

    return persistIfConfigured(false)
  }

  let cancelled = false
  let haltedByFailFast = false

  for (const platform of uniquePlatforms) {
    const priorJob = priorReceipt?.platforms.find(j => j.platform === platform) ?? null
    const startedAt = now().toISOString()

    if (options.signal?.aborted) {
      cancelled = true
      results.push({
        platform,
        releaseId: identity.releaseId,
        outcome: 'cancelled',
        attemptCount: priorJob?.attemptCount ?? 0,
        startedAt,
        finishedAt: now().toISOString(),
        sourceCommit: identity.source.commit,
        packagesDigest: identity.packagesDigest,
        artifacts: [],
        store: null,
        subReceiptPath: null,
        subReceiptSha256: null,
        error: 'Release orchestration cancelled before platform execution.',
        warnings: [],
      })
      continue
    }

    if (haltedByFailFast) {
      results.push({
        platform,
        releaseId: identity.releaseId,
        outcome: 'skipped',
        attemptCount: priorJob?.attemptCount ?? 0,
        startedAt,
        finishedAt: now().toISOString(),
        sourceCommit: identity.source.commit,
        packagesDigest: identity.packagesDigest,
        artifacts: [],
        store: null,
        subReceiptPath: null,
        subReceiptSha256: null,
        warnings: ['Skipped because an earlier platform job failed with failFast enabled.'],
      })
      continue
    }

    // Attempt idempotent reuse when prior platform job succeeded and artifacts/digests remain valid
    if (priorJob && !options.force && !forceSet.has(platform)) {
      const reuseCheck = checkArtifactReusability(priorJob, identity, verifyReused)

      if (reuseCheck.reusable) {
        options.onEvent?.(`[${platform}] Reusing verified result & ${priorJob.artifacts.length} artifact(s) for ${identity.releaseId}`)
        results.push({
          ...priorJob,
          outcome: 'reused',
          reusedFromAttempt: priorJob.reusedFromAttempt ?? priorJob.attemptCount,
          warnings: [...priorJob.warnings],
        })
        persistIfConfigured(false)
        continue
      }
      else if (priorJob.outcome === 'succeeded' || priorJob.outcome === 'reused') {
        warnings.push(`[${platform}] Could not reuse prior job (${reuseCheck.reason}); re-running platform release.`)
      }
    }

    const runner = options.runners[platform]

    if (!runner) {
      const msg = `No release runner configured for platform "${platform}".`
      errors.push(msg)
      results.push({
        platform,
        releaseId: identity.releaseId,
        outcome: 'failed',
        attemptCount: (priorJob?.attemptCount ?? 0) + 1,
        startedAt,
        finishedAt: now().toISOString(),
        sourceCommit: identity.source.commit,
        packagesDigest: identity.packagesDigest,
        artifacts: [],
        store: null,
        subReceiptPath: null,
        subReceiptSha256: null,
        error: msg,
        warnings: [],
      })
      persistIfConfigured(false)
      if (options.failFast)
        haltedByFailFast = true
      continue
    }

    options.onEvent?.(`[${platform}] Executing ${mode} release for ${identity.releaseId}...`)

    try {
      const output = await runner({
        identity,
        mode,
        attempt: (priorJob?.attemptCount ?? 0) + 1,
        previousJob: priorJob,
        signal: options.signal,
      })

      const finishedAt = now().toISOString()
      const jobResult: PlatformReleaseJobResult = {
        platform,
        releaseId: identity.releaseId,
        outcome: output.outcome,
        attemptCount: (priorJob?.attemptCount ?? 0) + 1,
        startedAt,
        finishedAt,
        sourceCommit: identity.source.commit,
        packagesDigest: identity.packagesDigest,
        artifacts: output.artifacts ?? [],
        store: output.store ?? null,
        subReceiptPath: output.subReceiptPath ?? null,
        subReceiptSha256: output.subReceiptSha256 ?? null,
        ...(output.error ? { error: output.error } : {}),
        warnings: output.warnings ?? [],
      }

      if (jobResult.outcome === 'cancelled')
        cancelled = true

      if (jobResult.outcome === 'failed') {
        errors.push(`[${platform}] ${jobResult.error || 'Platform release job failed.'}`)
        if (options.failFast)
          haltedByFailFast = true
      }

      results.push(jobResult)
      persistIfConfigured(cancelled)
    }
    catch (err) {
      const finishedAt = now().toISOString()
      const aborted = Boolean(options.signal?.aborted)
      const message = err instanceof Error ? err.message : String(err)
      if (aborted)
        cancelled = true
      else
        errors.push(`[${platform}] ${message}`)

      results.push({
        platform,
        releaseId: identity.releaseId,
        outcome: aborted ? 'cancelled' : 'failed',
        attemptCount: (priorJob?.attemptCount ?? 0) + 1,
        startedAt,
        finishedAt,
        sourceCommit: identity.source.commit,
        packagesDigest: identity.packagesDigest,
        artifacts: [],
        store: null,
        subReceiptPath: null,
        subReceiptSha256: null,
        error: message,
        warnings: [],
      })
      persistIfConfigured(cancelled)
      if (!aborted && options.failFast)
        haltedByFailFast = true
    }
  }

  return persistIfConfigured(cancelled)
}

/**
 * Verifies a unified release receipt's cryptographic hash, release identity
 * binding, source & package digests across every platform sub-receipt,
 * optional on-disk artifact SHA-256 digests, and aggregate status truthfulness.
 */
export function verifyUnifiedReleaseReceipt(
  receipt: UnifiedReleaseReceipt,
  options: VerifyUnifiedReleaseReceiptOptions = {},
): UnifiedReleaseVerificationResult {
  const errors: string[] = []
  const warnings: string[] = []
  let verifiedArtifacts = 0

  if (!receipt || typeof receipt !== 'object') {
    return { valid: false, errors: ['Receipt must be a JSON object.'], warnings, checkedPlatforms: 0, verifiedArtifacts: 0 }
  }

  if (receipt.schemaVersion !== UNIFIED_RELEASE_SCHEMA_VERSION)
    errors.push(`Unsupported receipt schemaVersion: ${String(receipt.schemaVersion)}`)

  const { receiptSha256, ...body } = receipt
  const expectedSha = computeUnifiedReceiptSha256(body)
  if (!receiptSha256 || receiptSha256 !== expectedSha)
    errors.push('Receipt integrity check failed: receiptSha256 does not match receipt contents.')

  // Recompute deterministic release identity
  try {
    const recomputed = computeReleaseIdentity({
      version: receipt.identity.version,
      tag: receipt.identity.tag,
      source: receipt.identity.source,
      packages: receipt.identity.packages,
    })
    if (recomputed.releaseId !== receipt.identity.releaseId)
      errors.push(`releaseId mismatch: receipt claims ${receipt.identity.releaseId} but recomputed ${recomputed.releaseId}.`)
    if (recomputed.sourceDigest !== receipt.identity.sourceDigest)
      errors.push('sourceDigest does not match source commit/tag/version.')
    if (recomputed.packagesDigest !== receipt.identity.packagesDigest)
      errors.push('packagesDigest does not match canonical package list.')

    if (options.expectedCommit && receipt.identity.source.commit !== options.expectedCommit.trim().toLowerCase())
      errors.push(`Source commit mismatch: expected ${options.expectedCommit}, got ${receipt.identity.source.commit}.`)
    if (options.expectedVersion && receipt.identity.version !== options.expectedVersion.trim())
      errors.push(`Version mismatch: expected ${options.expectedVersion}, got ${receipt.identity.version}.`)

    if (options.expectedPackages) {
      const expectedPkgDigest = sha256Text(stableJson(canonicalizePackageDigests(options.expectedPackages)))
      if (expectedPkgDigest !== receipt.identity.packagesDigest)
        errors.push('Package digests do not match expected package set.')
    }
  }
  catch (err) {
    errors.push(`Invalid release identity: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Verify every platform job matches the unified identity and digests
  for (const job of receipt.platforms ?? []) {
    if (job.releaseId !== receipt.identity.releaseId)
      errors.push(`[${job.platform}] job releaseId (${job.releaseId}) does not match unified releaseId (${receipt.identity.releaseId}).`)
    if (job.sourceCommit !== receipt.identity.source.commit)
      errors.push(`[${job.platform}] sourceCommit (${job.sourceCommit}) does not match unified source commit (${receipt.identity.source.commit}).`)
    if (job.packagesDigest !== receipt.identity.packagesDigest)
      errors.push(`[${job.platform}] packagesDigest does not match unified packagesDigest.`)

    if (options.verifyArtifactsOnDisk) {
      for (const artifact of job.artifacts) {
        if (!artifact.path) {
          warnings.push(`[${job.platform}] artifact (${artifact.kind}) has no local path for on-disk digest verification.`)
          continue
        }

        if (!existsSync(artifact.path)) {
          errors.push(`[${job.platform}] missing artifact on disk: ${artifact.path}`)
          continue
        }

        if (lstatSync(artifact.path).isDirectory()) {
          const actualSha = computePathDigest(artifact.path)
          if (actualSha !== artifact.sha256)
            errors.push(`[${job.platform}] artifact SHA-256 mismatch for ${artifact.path}`)
          else
            verifiedArtifacts++
        }
        else {
          const { sha256: actualSha, bytes: actualBytes } = sha256File(artifact.path)
          if (actualSha !== artifact.sha256)
            errors.push(`[${job.platform}] artifact SHA-256 mismatch for ${artifact.path}`)
          else if (actualBytes !== artifact.bytes)
            errors.push(`[${job.platform}] artifact byte-size mismatch for ${artifact.path}`)
          else
            verifiedArtifacts++
        }
      }
    }
  }

  // Verify aggregate status matches actual underlying platform & test results
  const expectedStatus = deriveAggregateReleaseStatus(receipt.mode, receipt.platforms ?? [], {
    cancelled: receipt.status === 'cancelled' && (receipt.platforms ?? []).some(p => p.outcome === 'cancelled'),
    testsFailed: Boolean(receipt.tests && !receipt.tests.passed),
    errors: receipt.errors,
  })
  if (receipt.status !== expectedStatus)
    errors.push(`Aggregate status "${receipt.status}" disagrees with actual platform/test results (expected "${expectedStatus}").`)

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    checkedPlatforms: receipt.platforms?.length ?? 0,
    verifiedArtifacts,
  }
}

export function formatUnifiedReleaseSummary(receipt: UnifiedReleaseReceipt): string {
  const lines = [
    `Release ${receipt.identity.releaseId} (${receipt.identity.tag}, commit ${receipt.identity.source.commit.slice(0, 12)})`,
    `Mode: ${receipt.mode} · Attempt: ${receipt.attempt} · Aggregate status: ${receipt.status.toUpperCase()}`,
    `Packages: ${receipt.identity.packages.length} (digest ${receipt.identity.packagesDigest.slice(0, 12)}) · Receipt SHA-256: ${receipt.receiptSha256.slice(0, 16)}`,
  ]

  if (receipt.tests) {
    lines.push(`Tests: ${receipt.tests.passed ? 'PASSED' : 'FAILED'} (${receipt.tests.command})`)
  }

  for (const job of receipt.platforms) {
    const storePart = job.store ? ` · ${job.store.store}: ${job.store.state}${job.store.trackOrChannel ? ` (${job.store.trackOrChannel})` : ''}` : ''
    const reusedPart = job.outcome === 'reused' && job.reusedFromAttempt ? ` [reused from attempt #${job.reusedFromAttempt}]` : ''
    const errorPart = job.error ? ` — ${job.error}` : ''
    lines.push(`  - ${job.platform.padEnd(8)} ${job.outcome.toUpperCase()}${reusedPart} (${job.artifacts.length} artifact(s))${storePart}${errorPart}`)
  }

  if (receipt.warnings.length > 0) {
    lines.push(`Warnings (${receipt.warnings.length}):`)
    for (const warning of receipt.warnings)
      lines.push(`  ! ${warning}`)
  }

  if (receipt.errors.length > 0) {
    lines.push(`Errors (${receipt.errors.length}):`)
    for (const error of receipt.errors)
      lines.push(`  x ${error}`)
  }

  return lines.join('\n')
}
