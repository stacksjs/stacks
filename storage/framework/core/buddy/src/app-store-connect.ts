/**
 * Just enough of the App Store Connect API for `buddy release:ios`.
 *
 * TestFlight shows Xcode Cloud's build number, not the tag's: Xcode Cloud
 * numbers every run, failed ones too, so `v1.0.0-build.4` arrived as build
 * (10) beside builds 3, 4, 5, 7 and 9, and nothing said which was which. With
 * an API key the release names its tag after the number Xcode Cloud will give
 * it, and expires the builds it supersedes, so TestFlight lists the newest.
 *
 * The key is an App Store Connect API key (Users and Access → Integrations →
 * App Store Connect API), App Manager role or above:
 *   APP_STORE_CONNECT_KEY_ID, APP_STORE_CONNECT_ISSUER_ID, and the .p8 key as
 *   APP_STORE_CONNECT_PRIVATE_KEY (its contents) or _PRIVATE_KEY_PATH, or as
 *   `AuthKey_<key id>.p8` where Apple's tools already look for it
 *   (`~/.appstoreconnect/private_keys` and the rest).
 * Without one, releases work as before and say what they cannot do.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { nextBuildNumber } from '@stacksjs/bumpx'
import { assertNoUndecryptedEnvValues } from '@stacksjs/env'
import type { ReconcileAppleResourcesOptions, ReconcileAppleResourcesResult } from './apple-provisioning'
import type { AppStoreVersionSyncResult, SyncAppStoreVersionOptions } from './ios-appstore-delivery'
import { reconcileAppleSigningResources } from './apple-provisioning'
import { syncAppStoreVersionAndMetadata } from './ios-appstore-delivery'

interface AscResource {
  id: string
  type?: string
  attributes?: Record<string, unknown>
  relationships?: Record<string, unknown>
}

interface AscResponse<TData = AscResource> {
  data?: TData
  links?: { next?: string }
}

export {
  AppleProvisioningError,
  diagnoseAppleApiError,
  enrichProvisioningReport,
  evaluateExpiry,
  formatAppleProvisioningSummary,
  inspectProvisioningProfilePlist,
  reconcileAppleSigningResources,
} from './apple-provisioning'
export type {
  AppleExpiryDiagnostic,
  ApplePrerequisiteDiagnostic,
  AppleProvisioningReceipt,
  ProvisioningProfileInspection,
  ReconcileAppleResourcesOptions,
  ReconcileAppleResourcesResult,
} from './apple-provisioning'
export {
  computeIosDeliveryReceiptHash,
  deliverIosAppStoreRelease,
  formatIosDeliverySummary,
  IosDeliveryError,
  monitorIosBuildDelivery,
  readIosDeliveryReceipt,
  sha256File,
  syncAppStoreVersionAndMetadata,
  validateSignedIosArchive,
  validateSignedIosIpa,
  verifyIosDeliveryReceipt,
  writeIosDeliveryReceipt,
} from './ios-appstore-delivery'
export type {
  AppStoreLocalizationInput,
  AppStoreLocalizationSyncEntry,
  AppStorePlatform,
  AppStoreReleaseType,
  AppStoreReviewReadiness,
  AppStoreVersionMutation,
  AppStoreVersionSyncResult,
  DeliverIosAppStoreReleaseOptions,
  IosAppStoreDeliveryReceipt,
  IosArchiveValidationResult,
  IosBuildMonitoringResult,
  IosBundleValidation,
  IosDeliveryErrorCode,
  IosDeliveryMode,
  IosIpaValidationResult,
  IosProcessingTransition,
  MonitorIosBuildDeliveryOptions,
  SyncAppStoreVersionOptions,
} from './ios-appstore-delivery'

const API = 'https://api.appstoreconnect.apple.com'

export interface AppStoreConnectCredentials {
  keyId: string
  issuerId: string
  privateKey: string
}

/**
 * Where Apple's own tools (altool, xcodebuild, Transporter) look for
 * `AuthKey_<key id>.p8`, in their order. A key a Mac already keeps there needs
 * no copy in the project: the key id and issuer id are enough.
 */
export function appStoreConnectKeyLocations(keyId: string, env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): string[] {
  const home = env.HOME || homedir()
  const file = `AuthKey_${keyId}.p8`
  return [
    ...(env.API_PRIVATE_KEYS_DIR?.trim() ? [join(env.API_PRIVATE_KEYS_DIR.trim(), file)] : []),
    join(cwd, 'private_keys', file),
    join(home, 'private_keys', file),
    join(home, '.private_keys', file),
    join(home, '.appstoreconnect', 'private_keys', file),
  ]
}

const APP_STORE_CREDENTIAL_KEYS = [
  'APP_STORE_CONNECT_KEY_ID',
  'APP_STORE_CONNECT_API_KEY_ID',
  'APP_STORE_CONNECT_ISSUER_ID',
  'APP_STORE_CONNECT_API_ISSUER_ID',
  'APP_STORE_CONNECT_PRIVATE_KEY',
  'APP_STORE_CONNECT_API_KEY',
  'APP_STORE_CONNECT_PRIVATE_KEY_PATH',
  'APP_STORE_CONNECT_API_KEY_PATH',
] as const

/**
 * The .p8 file the configured key lives in, when it is a file at all:
 * `APP_STORE_CONNECT_PRIVATE_KEY_PATH` / `APP_STORE_CONNECT_API_KEY_PATH`,
 * else one of Apple's standard locations. Null when the key is only given as contents.
 */
export function appStoreConnectKeyPath(env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): string | null {
  const keyPath = env.APP_STORE_CONNECT_PRIVATE_KEY_PATH?.trim() || env.APP_STORE_CONNECT_API_KEY_PATH?.trim()
  if (keyPath)
    return existsSync(keyPath) ? keyPath : null
  if (env.APP_STORE_CONNECT_PRIVATE_KEY?.trim() || env.APP_STORE_CONNECT_API_KEY?.trim())
    return null

  const keyId = env.APP_STORE_CONNECT_KEY_ID?.trim() || env.APP_STORE_CONNECT_API_KEY_ID?.trim()
  // The id becomes a file name: refuse anything that could leave the directory.
  if (!keyId || !/^[A-Za-z0-9]+$/.test(keyId))
    return null

  return appStoreConnectKeyLocations(keyId, env, cwd).find(candidate => existsSync(candidate)) ?? null
}

/**
 * The API key from the environment, or null when one is not configured.
 *
 * Accepts both the `APP_STORE_CONNECT_*` and `APP_STORE_CONNECT_API_*`
 * spellings so encrypted `.env.production` values work identically across
 * `release:ios`, `release:desktop`, and `desktop:apple`. Fails loudly when
 * any credential variable still holds undecrypted dotenvx ciphertext.
 */
export function appStoreConnectCredentials(env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): AppStoreConnectCredentials | null {
  assertNoUndecryptedEnvValues(env, APP_STORE_CREDENTIAL_KEYS, { context: 'App Store Connect' })

  const keyId = env.APP_STORE_CONNECT_KEY_ID?.trim() || env.APP_STORE_CONNECT_API_KEY_ID?.trim()
  const issuerId = env.APP_STORE_CONNECT_ISSUER_ID?.trim() || env.APP_STORE_CONNECT_API_ISSUER_ID?.trim()
  let privateKey = env.APP_STORE_CONNECT_PRIVATE_KEY?.trim() || env.APP_STORE_CONNECT_API_KEY?.trim()

  if (!privateKey) {
    const keyPath = appStoreConnectKeyPath(env, cwd)
    if (keyPath)
      privateKey = readFileSync(keyPath, 'utf8').trim()
  }

  if (!keyId || !issuerId || !privateKey)
    return null
  // An env file keeps a multi-line key on one line with literal \n.
  const normalizedKey = privateKey.replace(/\\n/g, '\n')
  if (!normalizedKey.includes('-----BEGIN PRIVATE KEY-----'))
    throw new Error('App Store Connect private key must hold the PEM text of the .p8 key.')

  return { keyId, issuerId, privateKey: normalizedKey }
}

function base64url(bytes: Uint8Array | string): string {
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes) : Buffer.from(bytes)
  return buffer.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
}

/**
 * A token for the API: an ES256 JWT, valid for 20 minutes (Apple's limit),
 * signed with the key's private half.
 */
export async function appStoreConnectToken(credentials: AppStoreConnectCredentials, now: number = Date.now()): Promise<string> {
  const pem = credentials.privateKey.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '')
  const key = await crypto.subtle.importKey('pkcs8', Buffer.from(pem, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const iat = Math.floor(now / 1000)
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: credentials.keyId, typ: 'JWT' }))
  const payload = base64url(JSON.stringify({ iss: credentials.issuerId, iat, exp: iat + 20 * 60, aud: 'appstoreconnect-v1' }))
  // WebCrypto signs ECDSA as raw r||s, which is the form a JWT carries.
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(`${header}.${payload}`))
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export interface TestFlightBuild {
  id: string
  /** The build number TestFlight shows, `(10)`. */
  number: number
  uploadedDate: string
  processingState: string
  expired: boolean
}

export interface TestFlightGroup {
  id: string
  name: string
  isInternalGroup: boolean
  /** Apple distributes builds automatically; actual membership may appear later. */
  hasAccessToAllBuilds?: boolean
}

/** An App Store provisioning profile, as App Store Connect hands it out. */
export interface ProvisioningProfile {
  id: string
  name: string
  uuid: string
  /** The `.mobileprovision` file, base64. */
  content: string
  bundleId: string
  /** Made by this call, as opposed to found. */
  created: boolean
  /** The bundle id itself was registered by this call: an extension the app gained since its last release. */
  registeredBundleId?: boolean
}

/** The name of the App Store profile `buddy release:ios` keeps for a bundle id. */
export function managedProfileName(bundleIdentifier: string): string {
  return `Stacks App Store ${bundleIdentifier}`
}

/** What happened to one address in one group when testers were synced. */
export interface TesterSync {
  email: string
  group: string
  /**
   * `member`: already a tester of the group. `added`: made one now. `would-add`:
   * a dry run that found nothing in the way. `not-on-team`: not an App Store
   * Connect user, which an internal group requires. `invitation-pending`: invited
   * to the team but has not accepted. `failed`: Apple refused, see `detail`.
   */
  outcome: 'member' | 'added' | 'would-add' | 'not-on-team' | 'invitation-pending' | 'failed'
  /** The team user could not see the app, so its visibility was granted (or would be). */
  grantedAppAccess?: boolean
  /** The group did not exist and was created (or would be). */
  createdGroup?: boolean
  detail?: string
}

export interface TesterSyncOptions {
  /** Read and report only: no group, visibility or tester is written. */
  dryRun?: boolean
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/

/**
 * The role a person invited only to test is given.
 *
 * An internal TestFlight group takes any team user who can see the app, so the
 * invitation asks for the role that can do least: it reads customer reviews
 * and nothing about money, signing or other people.
 */
export const TESTER_TEAM_ROLE = 'CUSTOMER_SUPPORT'

/** The roles App Store Connect lets an invitation carry. The account holder is never one of them. */
const INVITABLE_ROLES = new Set(['ADMIN', 'FINANCE', 'SALES', 'MARKETING', 'APP_MANAGER', 'DEVELOPER', 'ACCESS_TO_REPORTS', 'CUSTOMER_SUPPORT'])

export interface TeamTesterInvitation {
  email: string
  firstName: string
  lastName: string
  /** Default `CUSTOMER_SUPPORT`, see TESTER_TEAM_ROLE. */
  role?: string
  /** Read and report only: no invitation is sent. */
  dryRun?: boolean
}

export interface TeamTesterInvite {
  email: string
  /**
   * `invited`: the invitation was sent. `would-invite`: a dry run that found
   * nothing in the way. `on-team`: already a team user, so there is nobody to
   * invite. `invitation-pending`: already invited and has not accepted.
   */
  outcome: 'invited' | 'would-invite' | 'on-team' | 'invitation-pending'
  role: string
}

/** One line a person can act on for a team invitation. */
export function describeTeamTesterInvite(result: TeamTesterInvite): string {
  switch (result.outcome) {
    case 'invited': return `${result.email} was invited to the App Store Connect team as ${result.role}, with access to this app only. Apple emails them the invitation; once they accept, run \`buddy release:testers\` to add them to the TestFlight group.`
    case 'would-invite': return `${result.email} would be invited to the App Store Connect team as ${result.role}, with access to this app only`
    case 'on-team': return `${result.email} is already on the App Store Connect team; \`buddy release:testers\` adds them to the TestFlight group`
    default: return `${result.email} has already been invited to the App Store Connect team and has not accepted yet`
  }
}

/** The addresses as written once each, trimmed, or an error naming the first that is not one. */
export function testerAddresses(emails: readonly unknown[]): string[] {
  if (!Array.isArray(emails))
    throw new Error('ios.testFlightTesters must be an array of email addresses')

  const seen = new Map<string, string>()

  for (const value of emails) {
    const email = typeof value === 'string' ? value.trim() : ''
    if (!EMAIL.test(email))
      throw new Error(`ios.testFlightTesters must contain email addresses, not ${JSON.stringify(value)}`)

    if (!seen.has(email.toLowerCase()))
      seen.set(email.toLowerCase(), email)
  }

  return [...seen.values()]
}

/** One line per address and group, in words a person can act on. */
export function describeTesterSync(results: readonly TesterSync[]): string[] {
  return results.map((result) => {
    const access = result.grantedAppAccess
      ? (result.outcome === 'would-add' ? ', after granting their team account access to this app' : ', and their team account can now see this app')
      : ''
    const group = `${JSON.stringify(result.group)}${result.createdGroup ? (result.outcome === 'would-add' ? ' (the group would be created)' : ' (created)') : ''}`

    switch (result.outcome) {
      case 'member': return `${result.email} is already a tester in ${group}`
      case 'added': return `${result.email} is now a tester in ${group}${access}`
      case 'would-add': return `${result.email} would be added to ${group}${access}`
      case 'invitation-pending': return `${result.email} has been invited to the App Store Connect team but has not accepted yet. ${group} is an internal group, so they can join it once they accept; run \`buddy release:testers\` again then.`
      case 'not-on-team': return `${result.email} is not on the App Store Connect team, and ${group} is an internal group, which only takes team users. Either invite them to the team with access to this app only (\`buddy release:testers --invite ${result.email} --first-name <name> --last-name <name>\`) and run \`buddy release:testers\` again once they accept, or test with them through an external group, which needs Beta App Review. Nothing was sent to them.`
      default: return `${result.email} could not be added to ${group}: ${result.detail ?? 'App Store Connect refused'}`
    }
  })
}

export class AppStoreConnect {
  private tokenProvider?: () => Promise<{ token: string, renewAt: number }>
  private renewAt = Number.POSITIVE_INFINITY
  private renewing?: Promise<void>

  constructor(private token: string, private readonly fetchImpl: Fetch = fetch) {}

  static async connect(credentials: AppStoreConnectCredentials, fetchImpl?: Fetch): Promise<AppStoreConnect> {
    const { keyId, issuerId, privateKey } = credentials
    const issue = async () => {
      const now = Date.now()
      return { token: await appStoreConnectToken({ keyId, issuerId, privateKey }, now), renewAt: now + 15 * 60_000 }
    }
    const issued = await issue()
    const api = new AppStoreConnect(issued.token, fetchImpl)
    api.tokenProvider = issue
    api.renewAt = issued.renewAt
    return api
  }

  private async authorization(): Promise<string> {
    // Release waits can exceed Apple's 20-minute JWT lifetime. Renew with a
    // margin before expiry; simultaneous readers share the same signing work.
    // The explicit-token constructor remains caller-managed.
    if (this.tokenProvider && Date.now() >= this.renewAt) {
      if (!this.renewing) {
        this.renewing = this.tokenProvider().then((issued) => {
          this.token = issued.token
          this.renewAt = issued.renewAt
        }).finally(() => { this.renewing = undefined })
      }

      await this.renewing
    }

    return `Bearer ${this.token}`
  }

  private async request<T = AscResponse>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${API}${path}`, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(30_000),
      headers: { 'Authorization': await this.authorization(), 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`App Store Connect ${init.method ?? 'GET'} ${path} answered ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}`)
    }

    return (response.status === 204 ? null : await response.json()) as T
  }

  private async pages(path: string, signal?: AbortSignal): Promise<AscResource[]> {
    const rows: AscResource[] = []
    const visited = new Set<string>()

    while (path) {
      if (visited.has(path)) throw new Error('App Store Connect repeated a pagination link')

      visited.add(path)
      const page = await this.request<AscResponse<AscResource[]>>(path, signal ? { signal } : {})
      rows.push(...(page?.data ?? []))
      if (!page?.links?.next) break

      const next = new URL(page.links.next, API)
      if (next.origin !== API || !next.pathname.startsWith('/v1/') || next.username || next.password)
        throw new Error('App Store Connect returned an unsafe pagination link')

      path = next.pathname + next.search
    }

    return rows
  }

  /**
   * Inspect and idempotently reconcile Apple bundle IDs, capabilities,
   * distribution certificates, provisioning profiles, and app prerequisites
   * in `plan` (read-only) or `apply` mode.
   */
  async reconcileSigningResources(options: ReconcileAppleResourcesOptions): Promise<ReconcileAppleResourcesResult> {
    return reconcileAppleSigningResources({
      request: (path, init) => this.request(path, init),
      pages: (path, signal) => this.pages(path, signal),
    }, options)
  }

  /**
   * Idempotently synchronize an App Store version, attached processed build,
   * and localized store metadata in `plan` or `apply` mode.
   */
  async syncAppStoreVersion(options: SyncAppStoreVersionOptions): Promise<AppStoreVersionSyncResult> {
    return syncAppStoreVersionAndMetadata({
      request: (path, init) => this.request(path, init),
      pages: (path, signal) => this.pages(path, signal),
    }, options)
  }

  /** Resolve every configured group before any build is distributed. */
  async internalTestFlightGroups(appId: string, names: readonly string[]): Promise<TestFlightGroup[]> {
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.trim()))
      throw new Error('ios.testFlightGroups must contain nonempty internal group names')
    if (!names.length) return []

    const groups: TestFlightGroup[] = (await this.pages(`/v1/apps/${encodeURIComponent(appId)}/betaGroups?limit=200&fields[betaGroups]=name,isInternalGroup,hasAccessToAllBuilds`))
      .map(row => ({ id: String(row.id), name: String(row.attributes?.name ?? ''), isInternalGroup: row.attributes?.isInternalGroup === true, hasAccessToAllBuilds: row.attributes?.hasAccessToAllBuilds === true }))
    return [...new Set(names.map(name => name.trim()))].map(name => {
      const matching = groups.filter(group => group.name === name)
      if (matching.length !== 1 || !matching[0]!.isInternalGroup)
        throw new Error(`TestFlight group ${JSON.stringify(name)} must name one existing internal group for this app`)

      return matching[0]!
    })
  }

  /** Add only this build to existing internal groups; never create testers or public links. */
  async assignBuildToInternalGroups(appId: string, build: TestFlightBuild, names: readonly string[]): Promise<TestFlightGroup[]> {
    if (build.processingState !== 'VALID' || build.expired)
      throw new Error('Only a processed, unexpired build can be distributed to TestFlight')

    const groups = await this.internalTestFlightGroups(appId, names)
    if (!groups.length) return groups

    const assigned = new Set((await this.buildTestFlightGroups(build.id)).map(group => group.id))

    for (const group of groups) {
      // Apple rejects manual assignment to an automatic internal group. Let its
      // assignment propagate; delivery still requires observed membership and
      // IN_BETA_TESTING rather than treating this setting as proof of access.
      if (assigned.has(group.id) || group.hasAccessToAllBuilds) continue

      await this.request(`/v1/betaGroups/${encodeURIComponent(group.id)}/relationships/builds`, {
        method: 'POST',
        body: JSON.stringify({ data: [{ type: 'builds', id: build.id }] }),
      })
    }

    return groups
  }

  private async buildTestFlightGroups(buildId: string): Promise<AscResource[]> {
    // Apple exposes membership through the filtered collection. A build's
    // betaGroups relationship supports writes, but rejects GET_RELATED.
    return this.pages(`/v1/betaGroups?filter[builds]=${encodeURIComponent(buildId)}&limit=200&fields[betaGroups]=name,isInternalGroup`)
  }

  async testFlightStatus(buildId: string): Promise<{ internalBuildState: string, groupIds: string[] }> {
    const [detail, groups] = await Promise.all([
      this.request<AscResponse<AscResource>>(`/v1/builds/${encodeURIComponent(buildId)}/buildBetaDetail`),
      this.buildTestFlightGroups(buildId),
    ])
    return { internalBuildState: String(detail?.data?.attributes?.internalBuildState ?? ''), groupIds: groups.map(group => String(group.id)) }
  }

  /** Confirm real tester availability before retiring any older release. */
  async deliverBuild(appId: string, version: string, number: number, options: TestFlightDeliveryOptions): Promise<TestFlightBuild | null> {
    const interval = options.intervalMs ?? 30_000
    const keep = options.keepBuilds ?? 1
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0 || !Number.isFinite(interval) || interval <= 0 || !Number.isSafeInteger(keep) || keep < 0)
      throw new Error('TestFlight delivery needs a nonnegative wait/retention count and a positive polling interval')

    const now = options.now ?? Date.now
    const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    const start = now()
    const groups = await this.internalTestFlightGroups(appId, options.groups ?? [])
    let appliedBuild: string | undefined

    for (;;) {
      if (options.signal?.aborted) {
        const error = new Error('TestFlight delivery was cancelled')
        error.name = 'AbortError'
        throw error
      }

      const build = await this.build(appId, version, number)
      if (build?.expired || build && ['FAILED', 'INVALID'].includes(build.processingState))
        throw new Error(`TestFlight build ${number} is ${build.expired ? 'expired' : build.processingState}`)

      if (build?.processingState === 'VALID') {
        if (appliedBuild !== build.id) {
          if (options.notes && Object.keys(options.notes).length) await this.setWhatToTest(build.id, options.notes)
          await this.assignBuildToInternalGroups(appId, build, options.groups ?? [])
          appliedBuild = build.id
        }

        const status = await this.testFlightStatus(build.id)

        if (status.internalBuildState === 'IN_BETA_TESTING' && groups.every(group => status.groupIds.includes(group.id))) {
          if (options.timeoutMs > 0 && now() - start > options.timeoutMs) return null
          // A concurrently released newer build is never this release's to expire.
          const older = (await this.builds(appId)).filter(candidate => candidate.number < number)
          for (const retiring of buildsToExpire(older, keep)) await this.expire(retiring.id)
          return build
        }
      }

      const elapsed = now() - start
      if (elapsed + interval > options.timeoutMs) return null

      options.onWait?.(elapsed)
      await sleep(interval)
    }
  }

  /**
   * The App Store distribution certificate both App Store Connect and this
   * keychain have: `localSha1` are the SHA-1 hashes of the signing identities
   * installed here (`security find-identity`). Null when none matches.
   */
  async distributionCertificate(localSha1: readonly string[]): Promise<{ id: string, sha1: string, name: string } | null> {
    const local = new Set(localSha1.map(hash => hash.toUpperCase()))
    const rows = await this.pages('/v1/certificates?filter[certificateType]=DISTRIBUTION,IOS_DISTRIBUTION&limit=200&fields[certificates]=certificateContent,displayName,name,expirationDate')
    for (const row of rows) {
      const content = row.attributes?.certificateContent
      if (typeof content !== 'string' || !content) continue

      const expires = Date.parse(String(row.attributes?.expirationDate ?? ''))
      if (Number.isFinite(expires) && expires <= Date.now()) continue

      const sha1 = new Bun.CryptoHasher('sha1').update(Buffer.from(content, 'base64')).digest('hex').toUpperCase()
      if (local.has(sha1))
        return { id: String(row.id), sha1, name: String(row.attributes?.name ?? row.attributes?.displayName ?? 'Apple Distribution') }
    }
    return null
  }

  /**
   * Register the bundle id of an app's own extension.
   *
   * An app that gains a widget or a Live Activity ships a second bundle,
   * `<app>.<extension>`, which Apple must know before it can be signed. Only
   * that case is registered here: the identifier has to sit under an app
   * identifier this team already has. An app's own identifier is never made
   * by a release, since that would name a new app nobody asked for.
   */
  private async registerExtensionBundleId(bundleIdentifier: string, appIdentifier: string | undefined): Promise<{ id: string }> {
    const unknown = `App Store Connect has no bundle id ${bundleIdentifier}.`
    if (!appIdentifier || !bundleIdentifier.startsWith(`${appIdentifier}.`))
      throw new Error(`${unknown} Register it under Certificates, Identifiers & Profiles: a release only registers the extensions of an app Apple already knows.`)
    const apps = await this.pages(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(appIdentifier)}&limit=200&fields[bundleIds]=identifier,platform`)
    const app = apps.find(row => row.attributes?.identifier === appIdentifier)
    if (!app)
      throw new Error(`${unknown} Its app, ${appIdentifier}, is not registered either: register the app under Certificates, Identifiers & Profiles first.`)
    const created = await this.request('/v1/bundleIds', {
      method: 'POST',
      body: JSON.stringify({
        data: {
          type: 'bundleIds',
          // Named the way Xcode names the ones it registers, so the list reads as one hand's.
          attributes: { identifier: bundleIdentifier, name: `XC ${bundleIdentifier.replace(/[^A-Za-z0-9]+/g, ' ').trim()}`, platform: String(app.attributes?.platform ?? 'IOS') },
        },
      }),
    })
    if (!created?.data?.id)
      throw new Error(`App Store Connect did not register ${bundleIdentifier}`)
    return { id: String(created.data.id) }
  }

  /**
   * An active App Store provisioning profile for `bundleIdentifier` that
   * signs with `certificateId`: one that exists already, whoever made it, else
   * a new one named for the bundle id. A profile this method made earlier that
   * Apple has since invalidated (a capability changed) is replaced; nobody
   * else's profile is ever removed.
   */
  async appStoreProfile(bundleIdentifier: string, certificateId: string, options: { extensionOf?: string } = {}): Promise<ProvisioningProfile> {
    const identifiers = await this.pages(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(bundleIdentifier)}&limit=200&fields[bundleIds]=identifier,platform`)
    // The filter matches prefixes too (`org.example.app` finds `org.example.app.widget`).
    let bundle = identifiers.find(row => row.attributes?.identifier === bundleIdentifier)
    let registeredBundleId = false

    if (!bundle) {
      bundle = await this.registerExtensionBundleId(bundleIdentifier, options.extensionOf)
      registeredBundleId = true
    }

    const managedName = managedProfileName(bundleIdentifier)
    const profiles = await this.pages(`/v1/bundleIds/${encodeURIComponent(bundle.id)}/profiles?limit=200&fields[profiles]=name,profileType,profileState,uuid,expirationDate,profileContent`)
    const stale: string[] = []

    for (const profile of profiles) {
      const attributes = profile.attributes ?? {}
      if (attributes.profileType !== 'IOS_APP_STORE') continue

      const expires = Date.parse(String(attributes.expirationDate ?? ''))
      const usable = attributes.profileState === 'ACTIVE' && typeof attributes.profileContent === 'string' && (!Number.isFinite(expires) || expires > Date.now())

      if (usable) {
        const certificates = await this.pages(`/v1/profiles/${encodeURIComponent(profile.id)}/certificates?limit=200&fields[certificates]=serialNumber`)
        if (certificates.some(certificate => String(certificate.id) === certificateId))
          return { id: String(profile.id), name: String(attributes.name), uuid: String(attributes.uuid), content: String(attributes.profileContent), bundleId: bundleIdentifier, created: false, ...(registeredBundleId ? { registeredBundleId } : {}) }
      }

      if (attributes.name === managedName) stale.push(String(profile.id))
    }
    // A profile name is unique in a team, so ours has to go before its successor.
    for (const id of stale)
      await this.request(`/v1/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' })
    const created = await this.request('/v1/profiles', {
      method: 'POST',
      body: JSON.stringify({
        data: {
          type: 'profiles',
          attributes: { name: managedName, profileType: 'IOS_APP_STORE' },
          relationships: {
            bundleId: { data: { type: 'bundleIds', id: String(bundle.id) } },
            certificates: { data: [{ type: 'certificates', id: certificateId }] },
          },
        },
      }),
    })
    const attributes = created?.data?.attributes ?? {}
    if (!created?.data?.id || typeof attributes.profileContent !== 'string' || !attributes.uuid)
      throw new Error(`App Store Connect created no usable App Store profile for ${bundleIdentifier}`)

    return { id: String(created.data.id), name: String(attributes.name ?? managedName), uuid: String(attributes.uuid), content: attributes.profileContent, bundleId: bundleIdentifier, created: true, ...(registeredBundleId ? { registeredBundleId } : {}) }
  }

  /**
   * Invite one person to the App Store Connect team so an internal TestFlight
   * group can take them: one role, and this one app and no other.
   *
   * Never part of a release or of `syncTesters`. Joining a developer team is
   * decided by a person, for a named person, so it is its own call and names
   * who is invited. An address already on the team, or already invited, is
   * reported and nothing is sent.
   */
  async inviteTeamTester(appId: string, invitation: TeamTesterInvitation): Promise<TeamTesterInvite> {
    const [email] = testerAddresses([invitation.email])
    const firstName = typeof invitation.firstName === 'string' ? invitation.firstName.trim() : ''
    const lastName = typeof invitation.lastName === 'string' ? invitation.lastName.trim() : ''
    if (!firstName || !lastName)
      throw new Error('A team invitation names the person: give --first-name and --last-name')

    const role = (invitation.role ?? TESTER_TEAM_ROLE).trim().toUpperCase()
    if (!INVITABLE_ROLES.has(role))
      throw new Error(`${JSON.stringify(invitation.role)} is not a role an invitation can carry (${[...INVITABLE_ROLES].join(', ')})`)

    const lower = email!.toLowerCase()
    const user = (await this.request<AscResponse<AscResource[]>>(`/v1/users?filter[username]=${encodeURIComponent(email!)}&limit=10&fields[users]=username`))
      ?.data?.find(row => String(row.attributes?.username ?? '').toLowerCase() === lower)
    if (user) return { email: email!, outcome: 'on-team', role }

    const invited = (await this.request<AscResponse<AscResource[]>>(`/v1/userInvitations?filter[email]=${encodeURIComponent(email!)}&limit=10&fields[userInvitations]=email`))
      ?.data?.some(row => String(row.attributes?.email ?? '').toLowerCase() === lower)
    if (invited) return { email: email!, outcome: 'invitation-pending', role }
    if (invitation.dryRun) return { email: email!, outcome: 'would-invite', role }

    try {
      await this.request('/v1/userInvitations', {
        method: 'POST',
        body: JSON.stringify({
          data: {
            type: 'userInvitations',
            // Nothing beyond the one app: no other apps, and no access to
            // certificates, identifiers or profiles.
            attributes: { email, firstName, lastName, roles: [role], allAppsVisible: false, provisioningAllowed: false },
            relationships: { visibleApps: { data: [{ type: 'apps', id: appId }] } },
          },
        }),
      })
    }
    catch (error) {
      // Who may be given which role depends on the API key's own role, and
      // Apple's answer names neither the key nor a way forward.
      if (error instanceof Error && error.message.includes('ROLES_NOT_ALLOWED')) {
        throw new Error(
          `This App Store Connect API key may not invite someone as ${role}: only an Admin key can grant every role. `
          + `Invite ${email} yourself in App Store Connect under Users and Access (role ${role}, access to this app only), `
          + 'or use a key with the Admin role. Nothing was sent.',
          { cause: error },
        )
      }

      throw error
    }

    return { email: email!, outcome: 'invited', role }
  }

  /**
   * Make every address a tester of every named internal group.
   *
   * An internal group only takes App Store Connect users who can see the app.
   * A team user who cannot is given this one app's visibility. An address that
   * is not a team user is reported and left alone: joining a developer team is
   * not something a release decides for anyone. The first group is created as
   * an internal group when the app has none by that name; a later name must
   * already exist. One address failing never stops the others.
   */
  async syncTesters(appId: string, groupNames: readonly string[], emails: readonly unknown[], options: TesterSyncOptions = {}): Promise<TesterSync[]> {
    const addresses = testerAddresses(emails)
    if (!addresses.length) return []

    const names = [...new Set((Array.isArray(groupNames) ? groupNames : []).map(name => typeof name === 'string' ? name.trim() : ''))]
    if (!names.length || names.some(name => !name))
      throw new Error('ios.testFlightTesters needs ios.testFlightGroups to name the internal group they join')

    const dryRun = options.dryRun === true
    const existing: TestFlightGroup[] = (await this.pages(`/v1/apps/${encodeURIComponent(appId)}/betaGroups?limit=200&fields[betaGroups]=name,isInternalGroup,hasAccessToAllBuilds`))
      .map(row => ({ id: String(row.id), name: String(row.attributes?.name ?? ''), isInternalGroup: row.attributes?.isInternalGroup === true, hasAccessToAllBuilds: row.attributes?.hasAccessToAllBuilds === true }))
    const groups: Array<{ group: TestFlightGroup | null, name: string, created: boolean }> = []

    for (const [index, name] of names.entries()) {
      const matching = existing.filter(group => group.name === name)
      if (matching.length > 1 || matching[0] && !matching[0].isInternalGroup)
        throw new Error(`TestFlight group ${JSON.stringify(name)} must name one internal group for this app`)

      if (matching[0]) {
        groups.push({ group: matching[0], name, created: false })
        continue
      }

      if (index > 0)
        throw new Error(`TestFlight group ${JSON.stringify(name)} does not exist for this app; only the first ios.testFlightGroups name is created`)

      if (dryRun) {
        groups.push({ group: null, name, created: true })
        continue
      }
      // Automatic distribution: every processed build reaches the team's own
      // testers without a per-build assignment.
      const created = await this.request<AscResponse<AscResource>>('/v1/betaGroups', {
        method: 'POST',
        body: JSON.stringify({ data: { type: 'betaGroups', attributes: { name, isInternalGroup: true, hasAccessToAllBuilds: true }, relationships: { app: { data: { type: 'apps', id: appId } } } } }),
      })
      groups.push({ group: { id: String(created?.data?.id), name, isInternalGroup: true, hasAccessToAllBuilds: true }, name, created: true })
    }

    const members = new Map<string, Set<string>>()

    for (const { group } of groups) {
      if (!group) continue

      const rows = await this.pages(`/v1/betaGroups/${encodeURIComponent(group.id)}/betaTesters?limit=200&fields[betaTesters]=email`)
      members.set(group.id, new Set(rows.map(row => String(row.attributes?.email ?? '').toLowerCase())))
    }

    const results: TesterSync[] = []

    for (const email of addresses) {
      const lower = email.toLowerCase()
      const pending = groups.filter(({ group }) => !group || !members.get(group.id)!.has(lower))

      for (const { group, name } of groups) {
        if (group && members.get(group.id)!.has(lower))
          results.push({ email, group: name, outcome: 'member' })
      }

      if (!pending.length) continue

      const report = (outcome: TesterSync['outcome'], extra: Partial<TesterSync> = {}) => {
        for (const { name, created } of pending)
          results.push({ email, group: name, outcome, ...(created ? { createdGroup: true } : {}), ...extra })
      }

      try {
        const user = (await this.request<AscResponse<AscResource[]>>(`/v1/users?filter[username]=${encodeURIComponent(email)}&limit=10&fields[users]=username,firstName,lastName,allAppsVisible`))
          ?.data?.find(row => String(row.attributes?.username ?? '').toLowerCase() === lower)

        if (!user) {
          const invited = (await this.request<AscResponse<AscResource[]>>(`/v1/userInvitations?filter[email]=${encodeURIComponent(email)}&limit=10&fields[userInvitations]=email`))
            ?.data?.some(row => String(row.attributes?.email ?? '').toLowerCase() === lower)
          report(invited ? 'invitation-pending' : 'not-on-team')
          continue
        }

        let grantedAppAccess = false

        if (user.attributes?.allAppsVisible !== true) {
          const visible = await this.pages(`/v1/users/${encodeURIComponent(user.id)}/visibleApps?limit=200&fields[apps]=bundleId`)

          if (!visible.some(app => String(app.id) === appId)) {
            grantedAppAccess = true

            if (!dryRun) {
              await this.request(`/v1/users/${encodeURIComponent(user.id)}/relationships/visibleApps`, {
                method: 'POST',
                body: JSON.stringify({ data: [{ type: 'apps', id: appId }] }),
              })
            }
          }
        }

        if (dryRun) {
          report('would-add', grantedAppAccess ? { grantedAppAccess } : {})
          continue
        }
        // A tester record belongs to one app. The same address tests other
        // apps under other records, and Apple refuses one of those in this
        // app's group ("Tester(s) cannot be assigned"), so only this app's counts.
        const tester = (await this.request<AscResponse<AscResource[]>>(`/v1/betaTesters?filter[email]=${encodeURIComponent(email)}&filter[apps]=${encodeURIComponent(appId)}&limit=10&fields[betaTesters]=email`))
          ?.data?.find(row => String(row.attributes?.email ?? '').toLowerCase() === lower)
        let testerId: string | null = tester ? String(tester.id) : null

        for (const entry of pending) {
          const group = entry.group!

          try {
            if (testerId) {
              await this.request(`/v1/betaGroups/${encodeURIComponent(group.id)}/relationships/betaTesters`, {
                method: 'POST',
                body: JSON.stringify({ data: [{ type: 'betaTesters', id: testerId }] }),
              })
            }
            else {
              const created = await this.request<AscResponse<AscResource>>('/v1/betaTesters', {
                method: 'POST',
                body: JSON.stringify({
                  data: {
                    type: 'betaTesters',
                    attributes: { email, firstName: user.attributes?.firstName ?? undefined, lastName: user.attributes?.lastName ?? undefined },
                    relationships: { betaGroups: { data: [{ type: 'betaGroups', id: group.id }] } },
                  },
                }),
              })
              // The record just made joins any further group, instead of being made twice.
              testerId = created?.data?.id ? String(created.data.id) : null
            }

            members.get(group.id)?.add(lower)
            results.push({ email, group: entry.name, outcome: 'added', ...(entry.created ? { createdGroup: true } : {}), ...(grantedAppAccess ? { grantedAppAccess } : {}) })
          }
          catch (error) {
            results.push({ email, group: entry.name, outcome: 'failed', ...(grantedAppAccess ? { grantedAppAccess } : {}), detail: error instanceof Error ? error.message : String(error) })
          }
        }
      }
      catch (error) {
        report('failed', { detail: error instanceof Error ? error.message : String(error) })
      }
    }

    return results
  }

  /** The app's App Store Connect id, from its bundle id. */
  async appId(bundleId: string): Promise<string> {
    const body = await this.request<AscResponse<AscResource[]>>(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=1`)
    const id = body?.data?.[0]?.id
    if (!id)
      throw new Error(`App Store Connect has no app with the bundle id ${bundleId}`)

    return id
  }

  /**
   * The number of the newest Xcode Cloud run for the app, or null when it has
   * no Xcode Cloud product. Every run takes one, finished or not.
   */
  async latestXcodeCloudRun(appId: string): Promise<number | null> {
    const products = await this.request<AscResponse<AscResource[]>>(`/v1/ciProducts?filter[app]=${appId}&limit=1`)
    const productId = products?.data?.[0]?.id
    if (!productId)
      return null

    const runs = await this.request<AscResponse<AscResource[]>>(`/v1/ciProducts/${productId}/buildRuns?sort=-number&limit=1&fields[ciBuildRuns]=number`)
    const number = Number(runs?.data?.[0]?.attributes?.number)
    return Number.isSafeInteger(number) && number >= 0 ? number : null
  }

  /** The app's TestFlight builds, newest first; only those of one marketing version when `version` is given. */
  async builds(appId: string, version?: string): Promise<TestFlightBuild[]> {
    const rows = await this.pages(`/v1/builds?filter[app]=${encodeURIComponent(appId)}${version ? `&filter[preReleaseVersion.version]=${encodeURIComponent(version)}` : ''}&sort=-uploadedDate&limit=200&fields[builds]=version,uploadedDate,processingState,expired`)
    return rows.map(build => ({
      id: build.id,
      number: Number(build.attributes?.version),
      uploadedDate: String(build.attributes?.uploadedDate ?? ''),
      processingState: String(build.attributes?.processingState ?? ''),
      expired: Boolean(build.attributes?.expired),
    }))
  }

  /** The build `number` of `version`, once App Store Connect lists it, else null. */
  async build(appId: string, version: string, number: number): Promise<TestFlightBuild | null> {
    const query = `filter[app]=${appId}&filter[version]=${encodeURIComponent(String(number))}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}&limit=1&fields[builds]=version,uploadedDate,processingState,expired`
    const build = (await this.request<AscResponse<AscResource[]>>(`/v1/builds?${query}`))?.data?.[0]
    return build
      ? { id: build.id, number: Number(build.attributes?.version), uploadedDate: String(build.attributes?.uploadedDate ?? ''), processingState: String(build.attributes?.processingState ?? ''), expired: Boolean(build.attributes?.expired) }
      : null
  }

  /**
   * Set a build's "What to Test", one text per locale: the localization is
   * updated where the build has one and created where it does not.
   */
  async setWhatToTest(buildId: string, notes: Record<string, string>): Promise<void> {
    const existing = await this.request<AscResponse<AscResource[]>>(`/v1/builds/${buildId}/betaBuildLocalizations?limit=50&fields[betaBuildLocalizations]=locale,whatsNew`)
    const byLocale = new Map<string, string>((existing?.data ?? []).map(row => [String(row.attributes?.locale), String(row.id)]))

    for (const [locale, whatsNew] of Object.entries(notes)) {
      const id = byLocale.get(locale)

      if (id) {
        await this.request(`/v1/betaBuildLocalizations/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ data: { type: 'betaBuildLocalizations', id, attributes: { whatsNew } } }),
        })
      }
      else {
        await this.request('/v1/betaBuildLocalizations', {
          method: 'POST',
          body: JSON.stringify({
            data: {
              type: 'betaBuildLocalizations',
              attributes: { locale, whatsNew },
              relationships: { build: { data: { type: 'builds', id: buildId } } },
            },
          }),
        })
      }
    }
  }

  async expire(buildId: string): Promise<void> {
    await this.request(`/v1/builds/${buildId}`, {
      method: 'PATCH',
      body: JSON.stringify({ data: { type: 'builds', id: buildId, attributes: { expired: true } } }),
    })
  }
}

/**
 * The builds a release retires: every unexpired build but the newest `keep`
 * that finished processing. A build still processing is never touched, and
 * neither is anything newer than the newest kept one.
 */
export function buildsToExpire(builds: TestFlightBuild[], keep = 1): TestFlightBuild[] {
  const live = builds
    .filter(build => !build.expired && build.processingState === 'VALID')
    .sort((a, b) => b.number - a.number)
  return live.slice(Math.max(0, keep))
}

/** The tag for the build Xcode Cloud is about to number, given its newest run. */
export function tagForXcodeCloudRun(version: string, latestRun: number): string {
  return `v${version}-build.${nextBuildNumber(latestRun)}`
}

export interface WaitForBuildOptions {
  /** How long to wait for the build to appear. */
  timeoutMs: number
  /** Between looks. Default 30 seconds. */
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Told about each look, e.g. to log progress. */
  onWait?: (elapsedMs: number) => void
  /** Optional cancellation signal for long-running polls. */
  signal?: AbortSignal
}

export interface TestFlightDeliveryOptions extends WaitForBuildOptions {
  groups?: readonly string[]
  notes?: Record<string, string>
  /** Older processed builds retained besides the newly available build. */
  keepBuilds?: number
}

/**
 * The build once App Store Connect lists it: Xcode Cloud uploads it some
 * minutes after the tag is pushed. Null when it has not appeared in time.
 */
export async function waitForBuild(api: Pick<AppStoreConnect, 'build'>, appId: string, version: string, number: number, options: WaitForBuildOptions): Promise<TestFlightBuild | null> {
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const interval = options.intervalMs ?? 30_000
  const start = now()

  for (;;) {
    if (options.signal?.aborted) {
      const error = new Error('Waiting for build was cancelled')
      error.name = 'AbortError'
      throw error
    }

    const build = await api.build(appId, version, number)
    if (build)
      return build

    const elapsed = now() - start
    if (elapsed + interval > options.timeoutMs)
      return null

    options.onWait?.(elapsed)
    await sleep(interval)
  }
}
