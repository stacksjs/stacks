import { createHash } from 'node:crypto'

export type AppleProvisioningPlatform = 'IOS' | 'MAC_OS'
export type AppleProvisioningMode = 'plan' | 'apply'
export type AppleCertificateType = 'MAC_APP_DISTRIBUTION' | 'MAC_INSTALLER_DISTRIBUTION' | 'DISTRIBUTION' | 'IOS_DISTRIBUTION'
export type AppleProfileType = 'MAC_APP_STORE' | 'IOS_APP_STORE'

export type AppleResourceAction
  = | 'reuse'
    | 'create'
    | 'replace'
    | 'would-create'
    | 'would-replace'
    | 'missing-prerequisite'

export type AppleExpiryStatus = 'valid' | 'expiring-soon' | 'expired' | 'unknown'

export interface AppleExpiryDiagnostic {
  resource: 'certificate' | 'profile'
  id?: string
  name: string
  certificateType?: string
  profileState?: string
  expiresAt: string | null
  daysRemaining: number | null
  status: AppleExpiryStatus
  message: string
}

export type ApplePrerequisiteCode
  = | 'invalid-input'
    | 'authentication-failed'
    | 'insufficient-role'
    | 'agreement-pending'
    | 'certificate-limit'
    | 'missing-csr'
    | 'missing-app-record'
    | 'expired-certificate'
    | 'expiring-certificate'
    | 'expired-profile'
    | 'expiring-profile'
    | 'profile-invalid'
    | 'profile-mismatch'
    | 'cancelled'

export interface ApplePrerequisiteDiagnostic {
  code: ApplePrerequisiteCode
  severity: 'error' | 'warning'
  message: string
  remediation: string
}

export interface AppleBundleIdPlan {
  id: string | null
  identifier: string
  name: string
  platform: AppleProvisioningPlatform
  action: AppleResourceAction
}

export interface AppleCapabilityPlan {
  capabilityType: string
  id: string | null
  action: AppleResourceAction
}

export interface AppleCertificatePlan {
  type: AppleCertificateType
  id: string | null
  name: string | null
  serialNumber: string | null
  sha1: string | null
  expirationDate: string | null
  action: AppleResourceAction
  matchedLocalKeychain?: boolean
}

export interface AppleProfilePlan {
  id: string | null
  name: string
  uuid: string | null
  profileType: AppleProfileType
  profileState: string | null
  expirationDate: string | null
  action: AppleResourceAction
  replacedProfileIds?: string[]
}

export interface AppleAppRecordStatus {
  exists: boolean
  id: string | null
  name: string | null
}

export interface AppleProvisioningMutation {
  resource: 'bundleId' | 'capability' | 'certificate' | 'profile'
  action: 'created' | 'deleted'
  id: string
  detail: string
}

export interface AppleProvisioningReceipt {
  schemaVersion: '1.0.0'
  platform: AppleProvisioningPlatform
  mode: AppleProvisioningMode
  bundleId: string
  checkedAt: string
  ready: boolean
  bundleIdentifier: AppleBundleIdPlan
  capabilities: AppleCapabilityPlan[]
  certificates: AppleCertificatePlan[]
  profile: AppleProfilePlan
  appRecord: AppleAppRecordStatus
  expiryDiagnostics: AppleExpiryDiagnostic[]
  prerequisites: ApplePrerequisiteDiagnostic[]
  mutations: AppleProvisioningMutation[]
  receiptSha256: string
}

export interface AppleProvisioningArtifacts {
  certificates: Array<{ type: AppleCertificateType, id: string, certificateContent: string }>
  profile: { id: string, name: string, uuid: string | null, profileContent: string } | null
}

export interface ReconcileAppleResourcesResult {
  receipt: AppleProvisioningReceipt
  artifacts: AppleProvisioningArtifacts
}

export interface AppleApiResource {
  id: string
  type?: string
  attributes?: Record<string, unknown>
  relationships?: Record<string, unknown>
}

export interface AppleProvisioningClient {
  request: <T = { data?: AppleApiResource }>(path: string, init?: RequestInit) => Promise<T>
  pages: (path: string, signal?: AbortSignal) => Promise<AppleApiResource[]>
}

export interface ReconcileAppleResourcesOptions {
  platform: AppleProvisioningPlatform
  bundleId: string
  appName: string
  mode?: AppleProvisioningMode
  capabilities?: readonly string[]
  profileName?: string
  csrs?: Partial<Record<AppleCertificateType, string>>
  localCertificateSha1s?: readonly string[]
  expiryWarningDays?: number
  now?: () => number
  signal?: AbortSignal
}

export interface ProvisioningProfileInspection {
  valid: boolean
  name: string | null
  uuid: string | null
  teamIds: string[]
  applicationIdentifier: string | null
  expiresAt: string | null
  expiry: AppleExpiryDiagnostic
  errors: string[]
  warnings: string[]
}

export class AppleProvisioningError extends Error {
  readonly diagnostic: ApplePrerequisiteDiagnostic

  constructor(diagnostic: ApplePrerequisiteDiagnostic, options?: { cause?: unknown }) {
    super(`${diagnostic.message} ${diagnostic.remediation}`.trim(), options)
    this.name = 'AppleProvisioningError'
    this.diagnostic = diagnostic
  }
}

const DEFAULT_EXPIRY_WARNING_DAYS = 30
const MS_PER_DAY = 24 * 60 * 60 * 1000
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9-]+$/
const CAPABILITY_PATTERN = /^[A-Z][A-Z0-9_]+$/
const CSR_PATTERN = /-----BEGIN (?:NEW )?CERTIFICATE REQUEST-----[\s\S]+-----END (?:NEW )?CERTIFICATE REQUEST-----/

function assertNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return

  throw new AppleProvisioningError({
    code: 'cancelled',
    severity: 'error',
    message: 'Apple provisioning reconciliation was cancelled.',
    remediation: 'Re-run plan or apply to reconcile remaining resources idempotently.',
  }, { cause: signal.reason })
}

/**
 * Evaluate certificate or provisioning profile expiration against `now`.
 */
export function evaluateExpiry(
  input: {
    resource: 'certificate' | 'profile'
    id?: string
    name: string
    certificateType?: string
    profileState?: string
    expiresAt?: string | null
  },
  options: { now?: number, warningDays?: number } = {},
): AppleExpiryDiagnostic {
  const now = options.now ?? Date.now()
  const warningDays = options.warningDays ?? DEFAULT_EXPIRY_WARNING_DAYS
  const raw = input.expiresAt?.trim() || null
  const label = input.resource === 'certificate' ? 'Certificate' : 'Provisioning profile'

  if (!raw) {
    return {
      resource: input.resource,
      ...(input.id ? { id: input.id } : {}),
      name: input.name,
      ...(input.certificateType ? { certificateType: input.certificateType } : {}),
      ...(input.profileState ? { profileState: input.profileState } : {}),
      expiresAt: null,
      daysRemaining: null,
      status: 'unknown',
      message: `${label} "${input.name}" has no expiration date.`,
    }
  }

  const timestamp = Date.parse(raw)

  if (!Number.isFinite(timestamp)) {
    return {
      resource: input.resource,
      ...(input.id ? { id: input.id } : {}),
      name: input.name,
      ...(input.certificateType ? { certificateType: input.certificateType } : {}),
      ...(input.profileState ? { profileState: input.profileState } : {}),
      expiresAt: raw,
      daysRemaining: null,
      status: 'unknown',
      message: `${label} "${input.name}" has an unreadable expiration date (${raw}).`,
    }
  }

  const daysRemaining = Math.floor((timestamp - now) / MS_PER_DAY)
  const iso = new Date(timestamp).toISOString()

  if (timestamp <= now) {
    return {
      resource: input.resource,
      ...(input.id ? { id: input.id } : {}),
      name: input.name,
      ...(input.certificateType ? { certificateType: input.certificateType } : {}),
      ...(input.profileState ? { profileState: input.profileState } : {}),
      expiresAt: iso,
      daysRemaining,
      status: 'expired',
      message: `${label} "${input.name}" expired on ${iso.slice(0, 10)}.`,
    }
  }

  if (daysRemaining <= warningDays) {
    return {
      resource: input.resource,
      ...(input.id ? { id: input.id } : {}),
      name: input.name,
      ...(input.certificateType ? { certificateType: input.certificateType } : {}),
      ...(input.profileState ? { profileState: input.profileState } : {}),
      expiresAt: iso,
      daysRemaining,
      status: 'expiring-soon',
      message: `${label} "${input.name}" expires in ${daysRemaining} day${daysRemaining === 1 ? '' : 's'} (${iso.slice(0, 10)}).`,
    }
  }

  return {
    resource: input.resource,
    ...(input.id ? { id: input.id } : {}),
    name: input.name,
    ...(input.certificateType ? { certificateType: input.certificateType } : {}),
    ...(input.profileState ? { profileState: input.profileState } : {}),
    expiresAt: iso,
    daysRemaining,
    status: 'valid',
    message: `${label} "${input.name}" is valid until ${iso.slice(0, 10)} (${daysRemaining} days remaining).`,
  }
}

/**
 * Translate an App Store Connect API error into a concrete permission or
 * account-prerequisite diagnostic.
 */
export function diagnoseAppleApiError(error: unknown): ApplePrerequisiteDiagnostic | null {
  if (error instanceof AppleProvisioningError)
    return error.diagnostic

  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : ''

  if (name === 'AbortError' || /\b(?:aborted|cancelled|canceled)\b/i.test(message)) {
    return {
      code: 'cancelled',
      severity: 'error',
      message: 'Apple provisioning request was cancelled before completion.',
      remediation: 'Re-run plan or apply to reconcile remaining resources idempotently.',
    }
  }

  if (/answered 401\b|\bNOT_AUTHORIZED\b/i.test(message)) {
    return {
      code: 'authentication-failed',
      severity: 'error',
      message: 'App Store Connect rejected the API key credentials (HTTP 401).',
      remediation: 'Verify APP_STORE_CONNECT_API_KEY_ID, APP_STORE_CONNECT_API_ISSUER_ID, and the active .p8 key in Users and Access -> Integrations -> App Store Connect API.',
    }
  }

  if (/answered 403\b/i.test(message) && /(?:AGREEMENT|PROGRAM_LICENSE|PAID_APPLICATIONS|CONTRACT|MEMBERSHIP)/i.test(message)) {
    return {
      code: 'agreement-pending',
      severity: 'error',
      message: 'Apple Developer Program or App Store Connect agreement requires acceptance before managing signing resources (HTTP 403).',
      remediation: 'Have the Account Holder accept pending agreements in Apple Developer Portal and App Store Connect -> Business -> Agreements.',
    }
  }

  if (/answered 403\b|\bFORBIDDEN(?:_ERROR)?\b|\bROLES_NOT_ALLOWED\b/i.test(message)) {
    return {
      code: 'insufficient-role',
      severity: 'error',
      message: 'The App Store Connect API key lacks permission to inspect or create signing resources (HTTP 403).',
      remediation: 'Use an API key with the Admin role (or App Manager with Certificates, Identifiers & Profiles access) in App Store Connect -> Users and Access.',
    }
  }

  if (/(?:answered 409\b|MAX_CERTIFICATES|CERTIFICATE_LIMIT|maximum number of certificates)/i.test(message) && /cert/i.test(message)) {
    return {
      code: 'certificate-limit',
      severity: 'error',
      message: 'The Apple Developer team has reached its certificate limit for this distribution type (HTTP 409).',
      remediation: 'Reuse an existing valid team certificate or revoke an unused certificate in Apple Developer Portal before creating a new one.',
    }
  }

  return null
}

function plistString(xml: string, key: string): string | null {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(xml)
  return match?.[1]?.trim() || null
}

function plistDate(xml: string, key: string): string | null {
  const match = new RegExp(`<key>${key}</key>\\s*<date>([^<]*)</date>`).exec(xml)
  return match?.[1]?.trim() || null
}

function plistStringArray(xml: string, key: string): string[] {
  const block = new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`).exec(xml)
  if (!block?.[1]) return []

  return [...block[1].matchAll(/<string>([^<]*)<\/string>/g)].map(m => m[1]!.trim()).filter(Boolean)
}

function applicationIdentifierMatches(declared: string, expectedTeamId: string, expectedBundleId: string): boolean {
  const target = `${expectedTeamId}.${expectedBundleId}`
  if (declared === target) return true
  if (!declared.endsWith('.*')) return false

  const prefix = declared.slice(0, -1) // keeps trailing `.`
  return target.startsWith(prefix)
}

/**
 * Parse a CMS-decoded `.provisionprofile` / `.mobileprovision` XML plist and
 * validate team ID, exact/wildcard application identifier, and expiration.
 */
export function inspectProvisioningProfilePlist(
  plistXml: string,
  expected: { bundleId: string, teamId: string },
  options: { now?: number, warningDays?: number } = {},
): ProvisioningProfileInspection {
  const name = plistString(plistXml, 'Name')
  const uuid = plistString(plistXml, 'UUID')
  const teamIds = plistStringArray(plistXml, 'TeamIdentifier')
  const expiresAt = plistDate(plistXml, 'ExpirationDate')
  const entitlementsMatch = /<key>Entitlements<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plistXml)
  const entitlementsXml = entitlementsMatch?.[1] ?? ''
  const applicationIdentifier
    = plistString(entitlementsXml, 'com.apple.application-identifier')
      ?? plistString(entitlementsXml, 'application-identifier')

  const expiry = evaluateExpiry(
    { resource: 'profile', name: name ?? expected.bundleId, expiresAt },
    options,
  )

  const errors: string[] = []
  const warnings: string[] = []

  if (!teamIds.includes(expected.teamId)) {
    errors.push(
      teamIds.length
        ? `Provisioning profile team (${teamIds.join(', ')}) does not match ${expected.teamId}`
        : `Provisioning profile does not declare TeamIdentifier ${expected.teamId}`,
    )
  }

  if (!applicationIdentifier) {
    errors.push(`Provisioning profile does not declare an application identifier for ${expected.teamId}.${expected.bundleId}`)
  }
  else if (!applicationIdentifierMatches(applicationIdentifier, expected.teamId, expected.bundleId)) {
    errors.push(`Provisioning profile application identifier (${applicationIdentifier}) does not match ${expected.teamId}.${expected.bundleId}`)
  }

  if (expiry.status === 'expired')
    errors.push(expiry.message)
  else if (expiry.status === 'expiring-soon')
    warnings.push(expiry.message)

  return {
    valid: errors.length === 0,
    name,
    uuid,
    teamIds,
    applicationIdentifier,
    expiresAt: expiry.expiresAt,
    expiry,
    errors,
    warnings,
  }
}

function certificateSha1(base64Content: string | undefined): string | null {
  if (!base64Content) return null

  return createHash('sha1').update(Buffer.from(base64Content, 'base64')).digest('hex').toUpperCase()
}

function requiredCertificateSpecs(platform: AppleProvisioningPlatform): Array<{
  type: AppleCertificateType
  compatibleTypes: readonly AppleCertificateType[]
  csrFlagHint: string
}> {
  if (platform === 'MAC_OS') {
    return [
      {
        type: 'MAC_APP_DISTRIBUTION',
        compatibleTypes: ['MAC_APP_DISTRIBUTION'],
        csrFlagHint: '--app-certificate-csr',
      },
      {
        type: 'MAC_INSTALLER_DISTRIBUTION',
        compatibleTypes: ['MAC_INSTALLER_DISTRIBUTION'],
        csrFlagHint: '--installer-certificate-csr',
      },
    ]
  }
  return [
    {
      type: 'DISTRIBUTION',
      compatibleTypes: ['DISTRIBUTION', 'IOS_DISTRIBUTION'],
      csrFlagHint: 'a DISTRIBUTION CSR',
    },
  ]
}

function validateOptions(options: ReconcileAppleResourcesOptions): void {
  if (options.platform !== 'IOS' && options.platform !== 'MAC_OS') {
    throw new AppleProvisioningError({
      code: 'invalid-input',
      severity: 'error',
      message: `Unsupported Apple provisioning platform: ${JSON.stringify(options.platform)}.`,
      remediation: 'Use platform "IOS" or "MAC_OS".',
    })
  }

  if (!BUNDLE_ID_PATTERN.test(options.bundleId.trim())) {
    throw new AppleProvisioningError({
      code: 'invalid-input',
      severity: 'error',
      message: `Invalid Apple bundle identifier: ${JSON.stringify(options.bundleId)}.`,
      remediation: 'Supply a reverse-DNS bundle identifier such as com.example.app.',
    })
  }

  if (!options.appName.trim()) {
    throw new AppleProvisioningError({
      code: 'invalid-input',
      severity: 'error',
      message: 'Apple app name is required for provisioning.',
      remediation: 'Pass a non-empty appName.',
    })
  }

  const mode = options.mode ?? 'plan'
  if (mode !== 'plan' && mode !== 'apply') {
    throw new AppleProvisioningError({
      code: 'invalid-input',
      severity: 'error',
      message: `Unsupported provisioning mode: ${JSON.stringify(mode)}.`,
      remediation: 'Use mode "plan" or "apply".',
    })
  }

  if (options.expiryWarningDays !== undefined && (!Number.isFinite(options.expiryWarningDays) || options.expiryWarningDays < 0)) {
    throw new AppleProvisioningError({
      code: 'invalid-input',
      severity: 'error',
      message: `expiryWarningDays must be a non-negative number (received ${JSON.stringify(options.expiryWarningDays)}).`,
      remediation: 'Pass 0 or a positive number of days.',
    })
  }

  for (const capability of options.capabilities ?? []) {
    if (!CAPABILITY_PATTERN.test(capability.trim())) {
      throw new AppleProvisioningError({
        code: 'invalid-input',
        severity: 'error',
        message: `Invalid Apple capability type: ${JSON.stringify(capability)}.`,
        remediation: 'Use uppercase Apple capability enum names such as ICLOUD or PUSH_NOTIFICATIONS.',
      })
    }
  }

  for (const [certType, csr] of Object.entries(options.csrs ?? {})) {
    if (csr !== undefined && !CSR_PATTERN.test(csr)) {
      throw new AppleProvisioningError({
        code: 'invalid-input',
        severity: 'error',
        message: `Invalid PEM certificate signing request for ${certType}.`,
        remediation: 'Generate a PEM CSR with `buddy desktop:apple csr` (BEGIN CERTIFICATE REQUEST).',
      })
    }
  }
}

function withReceiptHash(body: Omit<AppleProvisioningReceipt, 'receiptSha256'>): AppleProvisioningReceipt {
  const receiptSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  return { ...body, receiptSha256 }
}

/**
 * Inspect and idempotently reconcile Apple signing and provisioning resources
 * (bundle identifier, capabilities, distribution certificates, provisioning
 * profile, and app record prerequisite) against App Store Connect.
 *
 * - In `plan` mode, performs read-only inspection and reports every resource
 *   to reuse, create, or replace plus expiry and prerequisite diagnostics.
 * - In `apply` mode, reuses valid existing team resources, creates only missing
 *   resources (never revoking existing certificates), replaces only stale
 *   managed profiles of the same name, and returns a deterministic receipt.
 */
export async function reconcileAppleSigningResources(
  client: AppleProvisioningClient,
  options: ReconcileAppleResourcesOptions,
): Promise<ReconcileAppleResourcesResult> {
  validateOptions(options)
  assertNotAborted(options.signal)

  const mode: AppleProvisioningMode = options.mode ?? 'plan'
  const bundleId = options.bundleId.trim()
  const appName = options.appName.trim()
  const nowMs = (options.now ?? Date.now)()
  const warningDays = options.expiryWarningDays ?? DEFAULT_EXPIRY_WARNING_DAYS
  const profileType: AppleProfileType = options.platform === 'MAC_OS' ? 'MAC_APP_STORE' : 'IOS_APP_STORE'
  const profileName = options.profileName?.trim() || `Stacks ${options.platform === 'MAC_OS' ? 'Mac' : 'iOS'} App Store ${bundleId}`
  const requestedCapabilities = [...new Set((options.capabilities ?? []).map(c => c.trim()).filter(Boolean))]
  const localSha1Set = new Set((options.localCertificateSha1s ?? []).map(hash => hash.trim().toUpperCase()).filter(Boolean))

  const expiryDiagnostics: AppleExpiryDiagnostic[] = []
  const prerequisites: ApplePrerequisiteDiagnostic[] = []
  const mutations: AppleProvisioningMutation[] = []
  const artifacts: AppleProvisioningArtifacts = { certificates: [], profile: null }

  const wrapCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    assertNotAborted(options.signal)

    try {
      return await fn()
    }
    catch (error) {
      const diagnosed = diagnoseAppleApiError(error)
      if (diagnosed)
        throw new AppleProvisioningError(diagnosed, { cause: error })

      throw error
    }
  }

  // 1. Reconcile Bundle Identifier
  const bundleRows = await wrapCall(() =>
    client.pages(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(bundleId)}&limit=200&fields[bundleIds]=identifier,name,platform`, options.signal),
  )
  let bundleRow = bundleRows.find(row => row?.attributes?.identifier === bundleId)
  let bundleIdentifier: AppleBundleIdPlan

  if (bundleRow) {
    bundleIdentifier = {
      id: String(bundleRow.id),
      identifier: bundleId,
      name: String(bundleRow.attributes?.name ?? appName),
      platform: (bundleRow.attributes?.platform ?? options.platform) as AppleProvisioningPlatform,
      action: 'reuse',
    }
  }
  else if (mode === 'plan') {
    bundleIdentifier = {
      id: null,
      identifier: bundleId,
      name: appName,
      platform: options.platform,
      action: 'would-create',
    }
  }
  else {
    const created = await wrapCall(() =>
      client.request('/v1/bundleIds', {
        method: 'POST',
        signal: options.signal,
        body: JSON.stringify({
          data: {
            type: 'bundleIds',
            attributes: { identifier: bundleId, name: appName, platform: options.platform },
          },
        }),
      }),
    )
    bundleRow = created?.data
    if (!bundleRow?.id)
      throw new Error(`App Store Connect did not return an id when registering bundle id ${bundleId}`)

    bundleIdentifier = {
      id: String(bundleRow.id),
      identifier: bundleId,
      name: String(bundleRow.attributes?.name ?? appName),
      platform: (bundleRow.attributes?.platform ?? options.platform) as AppleProvisioningPlatform,
      action: 'create',
    }
    mutations.push({ resource: 'bundleId', action: 'created', id: String(bundleRow.id), detail: bundleId })
  }

  // 2. Reconcile Bundle ID Capabilities
  const capabilities: AppleCapabilityPlan[] = []

  if (requestedCapabilities.length > 0) {
    const existingCapabilities = bundleIdentifier.id
      ? await wrapCall(() =>
          client.pages(`/v1/bundleIds/${encodeURIComponent(bundleIdentifier.id!)}/bundleIdCapabilities?limit=200`, options.signal),
        )
      : []

    for (const capabilityType of requestedCapabilities) {
      const existing = existingCapabilities.find(row => row?.attributes?.capabilityType === capabilityType)

      if (existing) {
        capabilities.push({ capabilityType, id: String(existing.id), action: 'reuse' })
      }
      else if (mode === 'plan' || !bundleIdentifier.id) {
        capabilities.push({ capabilityType, id: null, action: 'would-create' })
      }
      else {
        const created = await wrapCall(() =>
          client.request('/v1/bundleIdCapabilities', {
            method: 'POST',
            signal: options.signal,
            body: JSON.stringify({
              data: {
                type: 'bundleIdCapabilities',
                attributes: { capabilityType, settings: [] },
                relationships: { bundleId: { data: { type: 'bundleIds', id: bundleIdentifier.id } } },
              },
            }),
          }),
        )
        const id = String(created?.data?.id ?? '')
        capabilities.push({ capabilityType, id: id || null, action: 'create' })
        if (id)
          mutations.push({ resource: 'capability', action: 'created', id, detail: capabilityType })
      }
    }
  }

  // 3. Reconcile Certificates (reuse existing valid team certificates, never revoke)
  const certSpecs = requiredCertificateSpecs(options.platform)
  const allQueriedTypes = [...new Set(certSpecs.flatMap(spec => spec.compatibleTypes))]
  const certRows = await wrapCall(() =>
    client.pages(`/v1/certificates?filter[certificateType]=${allQueriedTypes.join(',')}&limit=200&fields[certificates]=certificateType,certificateContent,displayName,name,serialNumber,expirationDate`, options.signal),
  )

  const certificates: AppleCertificatePlan[] = []
  let appDistributionCertId: string | null = null

  for (const spec of certSpecs) {
    const matching = certRows.filter(row => spec.compatibleTypes.includes(row?.attributes?.certificateType as AppleCertificateType))
    const evaluated = matching.map((row) => {
      const content = typeof row?.attributes?.certificateContent === 'string' ? row.attributes.certificateContent : undefined
      const sha1 = certificateSha1(content)
      const name = String(row?.attributes?.displayName ?? row?.attributes?.name ?? spec.type)
      const expiresAt = typeof row?.attributes?.expirationDate === 'string' ? row.attributes.expirationDate : null
      const diag = evaluateExpiry(
        { resource: 'certificate', id: String(row.id), name, certificateType: String(row?.attributes?.certificateType ?? spec.type), expiresAt },
        { now: nowMs, warningDays },
      )
      return { row, content, sha1, name, expiresAt, diag }
    })

    const validCandidates = evaluated
      .filter(item => item.diag.status !== 'expired')
      .sort((a, b) => {
        const aLocal = a.sha1 && localSha1Set.has(a.sha1) ? 1 : 0
        const bLocal = b.sha1 && localSha1Set.has(b.sha1) ? 1 : 0
        if (aLocal !== bLocal) return bLocal - aLocal

        return String(b.expiresAt ?? '').localeCompare(String(a.expiresAt ?? ''))
      })

    const selected = validCandidates[0]

    if (selected) {
      expiryDiagnostics.push(selected.diag)

      if (selected.diag.status === 'expiring-soon') {
        prerequisites.push({
          code: 'expiring-certificate',
          severity: 'warning',
          message: selected.diag.message,
          remediation: `Rotate the ${spec.type} certificate before ${selected.diag.expiresAt?.slice(0, 10) ?? 'expiry'}.`,
        })
      }

      certificates.push({
        type: spec.type,
        id: String(selected.row.id),
        name: selected.name,
        serialNumber: selected.row.attributes?.serialNumber ? String(selected.row.attributes.serialNumber) : null,
        sha1: selected.sha1,
        expirationDate: selected.diag.expiresAt,
        action: 'reuse',
        ...(selected.sha1 && localSha1Set.size > 0 ? { matchedLocalKeychain: localSha1Set.has(selected.sha1) } : {}),
      })
      if (selected.content)
        artifacts.certificates.push({ type: spec.type, id: String(selected.row.id), certificateContent: selected.content })
      if (spec.type === 'MAC_APP_DISTRIBUTION' || spec.type === 'DISTRIBUTION')
        appDistributionCertId = String(selected.row.id)
      continue
    }

    // Record expired certificate diagnostics when only expired ones exist on the team.
    for (const expired of evaluated.filter(item => item.diag.status === 'expired')) {
      expiryDiagnostics.push(expired.diag)
      prerequisites.push({
        code: 'expired-certificate',
        severity: 'warning',
        message: expired.diag.message,
        remediation: `Create a replacement ${spec.type} certificate with a fresh CSR.`,
      })
    }

    const csr = options.csrs?.[spec.type]

    if (!csr) {
      certificates.push({
        type: spec.type,
        id: null,
        name: null,
        serialNumber: null,
        sha1: null,
        expirationDate: null,
        action: 'missing-prerequisite',
      })
      prerequisites.push({
        code: 'missing-csr',
        severity: 'error',
        message: `No valid unexpired ${spec.type} certificate exists on the team and no CSR was provided.`,
        remediation: `Generate a CSR with \`buddy desktop:apple csr\` and pass ${spec.csrFlagHint}.`,
      })
      continue
    }

    if (mode === 'plan') {
      certificates.push({
        type: spec.type,
        id: null,
        name: null,
        serialNumber: null,
        sha1: null,
        expirationDate: null,
        action: 'would-create',
      })
      continue
    }

    const created = await wrapCall(() =>
      client.request('/v1/certificates', {
        method: 'POST',
        signal: options.signal,
        body: JSON.stringify({
          data: {
            type: 'certificates',
            attributes: { certificateType: spec.type, csrContent: csr },
          },
        }),
      }),
    )
    const row = created?.data
    if (!row?.id)
      throw new Error(`App Store Connect did not return an id when creating ${spec.type} certificate`)

    const content = typeof row.attributes?.certificateContent === 'string' ? row.attributes.certificateContent : undefined
    const sha1 = certificateSha1(content)
    const expiresAt = typeof row.attributes?.expirationDate === 'string' ? row.attributes.expirationDate : null
    const name = String(row.attributes?.displayName ?? row.attributes?.name ?? spec.type)
    const diag = evaluateExpiry({ resource: 'certificate', id: String(row.id), name, certificateType: spec.type, expiresAt }, { now: nowMs, warningDays })
    expiryDiagnostics.push(diag)
    certificates.push({
      type: spec.type,
      id: String(row.id),
      name,
      serialNumber: row.attributes?.serialNumber ? String(row.attributes.serialNumber) : null,
      sha1,
      expirationDate: diag.expiresAt,
      action: 'create',
    })
    if (content)
      artifacts.certificates.push({ type: spec.type, id: String(row.id), certificateContent: content })
    if (spec.type === 'MAC_APP_DISTRIBUTION' || spec.type === 'DISTRIBUTION')
      appDistributionCertId = String(row.id)
    mutations.push({ resource: 'certificate', action: 'created', id: String(row.id), detail: spec.type })
  }

  // 4. Reconcile Provisioning Profile
  let profile: AppleProfilePlan
  const staleManagedIds: string[] = []
  let reusedProfile: { row: AppleApiResource, diag: AppleExpiryDiagnostic } | null = null

  if (bundleIdentifier.id) {
    const profileRows = await wrapCall(() =>
      client.pages(`/v1/bundleIds/${encodeURIComponent(bundleIdentifier.id!)}/profiles?limit=200&fields[profiles]=name,profileType,profileState,uuid,expirationDate,profileContent`, options.signal),
    )

    const matchingProfiles = profileRows.filter(row => row?.attributes?.profileType === profileType)

    for (const row of matchingProfiles) {
      const pName = String(row?.attributes?.name ?? profileName)
      const pState = String(row?.attributes?.profileState ?? '')
      const expiresAt = typeof row?.attributes?.expirationDate === 'string' ? row.attributes.expirationDate : null
      const diag = evaluateExpiry(
        { resource: 'profile', id: String(row.id), name: pName, profileState: pState, expiresAt },
        { now: nowMs, warningDays },
      )
      const usable = pState === 'ACTIVE' && diag.status !== 'expired' && typeof row?.attributes?.profileContent === 'string'

      if (usable && appDistributionCertId && !reusedProfile) {
        const linkedCerts = await wrapCall(() =>
          client.pages(`/v1/profiles/${encodeURIComponent(String(row.id))}/certificates?limit=200&fields[certificates]=serialNumber`, options.signal),
        )

        if (linkedCerts.some(cert => String(cert.id) === appDistributionCertId)) {
          reusedProfile = { row, diag }
          continue
        }
      }

      if (diag.status === 'expired') {
        expiryDiagnostics.push(diag)
        prerequisites.push({
          code: 'expired-profile',
          severity: 'warning',
          message: diag.message,
          remediation: 'Re-run provisioning with --apply to regenerate the managed profile.',
        })
      }
      else if (pState && pState !== 'ACTIVE') {
        expiryDiagnostics.push(diag)
        prerequisites.push({
          code: 'profile-invalid',
          severity: 'warning',
          message: `Provisioning profile "${pName}" is in state ${pState} and cannot sign releases.`,
          remediation: 'Re-run provisioning with --apply to replace the invalid managed profile.',
        })
      }

      if (pName === profileName)
        staleManagedIds.push(String(row.id))
    }
  }

  if (reusedProfile) {
    const { row, diag } = reusedProfile
    expiryDiagnostics.push(diag)

    if (diag.status === 'expiring-soon') {
      prerequisites.push({
        code: 'expiring-profile',
        severity: 'warning',
        message: diag.message,
        remediation: `Regenerate provisioning profile "${diag.name}" before ${diag.expiresAt?.slice(0, 10) ?? 'expiry'}.`,
      })
    }

    profile = {
      id: String(row.id),
      name: String(row.attributes?.name ?? profileName),
      uuid: row.attributes?.uuid ? String(row.attributes.uuid) : null,
      profileType,
      profileState: String(row.attributes?.profileState ?? 'ACTIVE'),
      expirationDate: diag.expiresAt,
      action: 'reuse',
    }

    if (typeof row.attributes?.profileContent === 'string') {
      artifacts.profile = {
        id: String(row.id),
        name: profile.name,
        uuid: profile.uuid,
        profileContent: row.attributes.profileContent,
      }
    }
  }
  else if (mode === 'plan') {
    const appCertMissingPrereq = certificates.some(c => (c.type === 'MAC_APP_DISTRIBUTION' || c.type === 'DISTRIBUTION') && c.action === 'missing-prerequisite')
    profile = {
      id: null,
      name: profileName,
      uuid: null,
      profileType,
      profileState: null,
      expirationDate: null,
      action: appCertMissingPrereq ? 'missing-prerequisite' : (staleManagedIds.length ? 'would-replace' : 'would-create'),
      ...(staleManagedIds.length ? { replacedProfileIds: [...staleManagedIds] } : {}),
    }
  }
  else if (!bundleIdentifier.id || !appDistributionCertId) {
    profile = {
      id: null,
      name: profileName,
      uuid: null,
      profileType,
      profileState: null,
      expirationDate: null,
      action: 'missing-prerequisite',
    }
  }
  else {
    for (const staleId of staleManagedIds) {
      await wrapCall(() => client.request(`/v1/profiles/${encodeURIComponent(staleId)}`, { method: 'DELETE', signal: options.signal }))
      mutations.push({ resource: 'profile', action: 'deleted', id: staleId, detail: `stale managed profile ${profileName}` })
    }

    const created = await wrapCall(() =>
      client.request('/v1/profiles', {
        method: 'POST',
        signal: options.signal,
        body: JSON.stringify({
          data: {
            type: 'profiles',
            attributes: { name: profileName, profileType },
            relationships: {
              bundleId: { data: { type: 'bundleIds', id: bundleIdentifier.id } },
              certificates: { data: [{ type: 'certificates', id: appDistributionCertId }] },
            },
          },
        }),
      }),
    )
    const row = created?.data
    if (!row?.id || typeof row.attributes?.profileContent !== 'string')
      throw new Error(`App Store Connect created no usable ${profileType} profile for ${bundleId}`)

    const expiresAt = typeof row.attributes?.expirationDate === 'string' ? row.attributes.expirationDate : null
    const diag = evaluateExpiry(
      { resource: 'profile', id: String(row.id), name: String(row.attributes?.name ?? profileName), profileState: String(row.attributes?.profileState ?? 'ACTIVE'), expiresAt },
      { now: nowMs, warningDays },
    )
    expiryDiagnostics.push(diag)
    profile = {
      id: String(row.id),
      name: String(row.attributes?.name ?? profileName),
      uuid: row.attributes?.uuid ? String(row.attributes.uuid) : null,
      profileType,
      profileState: String(row.attributes?.profileState ?? 'ACTIVE'),
      expirationDate: diag.expiresAt,
      action: staleManagedIds.length ? 'replace' : 'create',
      ...(staleManagedIds.length ? { replacedProfileIds: [...staleManagedIds] } : {}),
    }
    artifacts.profile = {
      id: String(row.id),
      name: profile.name,
      uuid: profile.uuid,
      profileContent: row.attributes.profileContent,
    }
    mutations.push({ resource: 'profile', action: 'created', id: String(row.id), detail: profile.name })
  }

  // 5. Inspect App Store Connect app record prerequisite
  const appRows = await wrapCall(() =>
    client.pages(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=50&fields[apps]=bundleId,name`, options.signal),
  )
  const appRow = appRows.find(row => row?.attributes?.bundleId === bundleId)
  const appRecord: AppleAppRecordStatus = appRow
    ? { exists: true, id: String(appRow.id), name: String(appRow.attributes?.name ?? appName) }
    : { exists: false, id: null, name: null }

  if (!appRecord.exists) {
    prerequisites.push({
      code: 'missing-app-record',
      severity: 'warning',
      message: `App Store Connect has no app record for ${bundleId}.`,
      remediation: 'Create the app record once in App Store Connect -> Apps using an Admin or Account Holder account (Apple does not expose app creation via API).',
    })
  }

  const allSatisfied = (action: AppleResourceAction): boolean => action === 'reuse' || action === 'create' || action === 'replace'
  const ready = !prerequisites.some(item => item.severity === 'error')
    && allSatisfied(bundleIdentifier.action)
    && capabilities.every(cap => allSatisfied(cap.action))
    && certificates.every(cert => allSatisfied(cert.action))
    && allSatisfied(profile.action)

  const receipt = withReceiptHash({
    schemaVersion: '1.0.0',
    platform: options.platform,
    mode,
    bundleId,
    checkedAt: new Date(nowMs).toISOString(),
    ready,
    bundleIdentifier,
    capabilities,
    certificates,
    profile,
    appRecord,
    expiryDiagnostics,
    prerequisites,
    mutations,
  })

  return { receipt, artifacts }
}

/**
 * Compute expiry and prerequisite diagnostics for a `ts-pantry` `provisionMacApp`
 * report so `buddy desktop:apple provision` persists the same diagnostic schema.
 */
export function enrichProvisioningReport(
  report: {
    certificates?: Array<{ id?: string, type?: string, name?: string, displayName?: string, expirationDate?: string | null }>
    profile?: { id?: string, name?: string, profileState?: string | null, expirationDate?: string | null }
    appRecord?: { exists?: boolean, manualAction?: string }
  },
  options: { now?: number, warningDays?: number } = {},
): { expiryDiagnostics: AppleExpiryDiagnostic[], prerequisites: ApplePrerequisiteDiagnostic[] } {
  const expiryDiagnostics: AppleExpiryDiagnostic[] = []
  const prerequisites: ApplePrerequisiteDiagnostic[] = []

  for (const cert of report.certificates ?? []) {
    if (!cert.expirationDate) continue

    const diag = evaluateExpiry(
      { resource: 'certificate', id: cert.id, name: cert.displayName ?? cert.name ?? cert.type ?? 'Apple Certificate', certificateType: cert.type, expiresAt: cert.expirationDate },
      options,
    )
    expiryDiagnostics.push(diag)

    if (diag.status === 'expired') {
      prerequisites.push({
        code: 'expired-certificate',
        severity: 'error',
        message: diag.message,
        remediation: `Create a replacement ${cert.type ?? 'distribution'} certificate with a fresh CSR.`,
      })
    }
    else if (diag.status === 'expiring-soon') {
      prerequisites.push({
        code: 'expiring-certificate',
        severity: 'warning',
        message: diag.message,
        remediation: `Rotate the ${cert.type ?? 'distribution'} certificate before ${diag.expiresAt?.slice(0, 10) ?? 'expiry'}.`,
      })
    }
  }

  if (report.profile?.expirationDate) {
    const diag = evaluateExpiry(
      { resource: 'profile', id: report.profile.id, name: report.profile.name ?? 'Provisioning Profile', profileState: report.profile.profileState ?? undefined, expiresAt: report.profile.expirationDate },
      options,
    )
    expiryDiagnostics.push(diag)

    if (diag.status === 'expired') {
      prerequisites.push({
        code: 'expired-profile',
        severity: 'error',
        message: diag.message,
        remediation: 'Re-run `buddy desktop:apple provision --apply` to regenerate the profile.',
      })
    }
    else if (diag.status === 'expiring-soon') {
      prerequisites.push({
        code: 'expiring-profile',
        severity: 'warning',
        message: diag.message,
        remediation: `Regenerate provisioning profile before ${diag.expiresAt?.slice(0, 10) ?? 'expiry'}.`,
      })
    }
  }

  if (report.appRecord && !report.appRecord.exists) {
    prerequisites.push({
      code: 'missing-app-record',
      severity: 'warning',
      message: 'App Store Connect app record does not exist yet.',
      remediation: report.appRecord.manualAction || 'Create the app record once in App Store Connect -> Apps.',
    })
  }

  return { expiryDiagnostics, prerequisites }
}

/**
 * Render a human-readable summary whose visible status agrees with the receipt.
 */
export function formatAppleProvisioningSummary(receipt: AppleProvisioningReceipt): string {
  const lines: string[] = [
    `Apple provisioning (${receipt.platform}, ${receipt.mode}) for ${receipt.bundleId}: ${receipt.ready ? 'ready' : 'action required'}`,
    `  bundleId: ${receipt.bundleIdentifier.action}${receipt.bundleIdentifier.id ? ` (${receipt.bundleIdentifier.id})` : ''}`,
  ]
  for (const cap of receipt.capabilities)
    lines.push(`  capability ${cap.capabilityType}: ${cap.action}`)
  for (const cert of receipt.certificates)
    lines.push(`  certificate ${cert.type}: ${cert.action}${cert.id ? ` (${cert.id})` : ''}`)
  lines.push(`  profile ${receipt.profile.name}: ${receipt.profile.action}${receipt.profile.id ? ` (${receipt.profile.id})` : ''}`)
  lines.push(`  appRecord: ${receipt.appRecord.exists ? `present (${receipt.appRecord.id})` : 'missing'}`)

  for (const diag of receipt.expiryDiagnostics) {
    if (diag.status === 'expired' || diag.status === 'expiring-soon')
      lines.push(`  expiry [${diag.status}]: ${diag.message}`)
  }

  for (const prereq of receipt.prerequisites)
    lines.push(`  prerequisite [${prereq.severity}/${prereq.code}]: ${prereq.message}`)
  lines.push(`  receiptSha256: ${receipt.receiptSha256}`)
  return lines.join('\n')
}
