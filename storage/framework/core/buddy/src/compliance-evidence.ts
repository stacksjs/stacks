/**
 * What `buddy compliance:evidence` collects (stacksjs/stacks#3626): one file
 * for each test a compliance platform keeps manual, so the upload it asks for
 * on an interval is one command.
 *
 * Like `compliance:check`, each value comes from the code that acts on it
 * rather than a second reading of config: the session policy auth resolves,
 * the cookie auth would set, the hash the user model's own hook produces, what
 * the live URL actually answers, the access review and audit-chain check the
 * `access:review` and `audit-log:verify` commands run, and the retention the
 * daily prunes use.
 */
import type { PasswordPolicy } from '@stacksjs/auth/password-policy'
import type { ComplianceInputs, ComplianceStandard, EvidenceContext, EvidenceFile, EvidenceId } from '@stacksjs/compliance'
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { connect } from 'node:tls'

import type { ComplianceSettings } from './compliance-inputs'

type Loose = Record<string, unknown>

export interface EvidenceOptions {
  /** The standard the bundle is collected against. */
  profile: ComplianceStandard
  /** The app's own profile, which the retention it reports follows. */
  configured: ComplianceStandard | false
  /** The address the transport probe asks. Defaults to the app's URL. */
  url?: string
  now?: Date
}

export interface EvidenceBundle {
  context: EvidenceContext
  files: EvidenceFile[]
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const PROBE_TIMEOUT_MS = 10_000

/** A setting in minutes, or null for none: a non-positive or unreadable value. */
function minutes(milliseconds: unknown): number | null {
  const value = Number(milliseconds)
  return Number.isFinite(value) && value > 0 ? value / 60_000 : null
}

/** The attributes of a `Set-Cookie` value, without its value. */
export function cookieAttributes(setCookie: string): Record<string, string | number | boolean | null> {
  const [pair = '', ...parts] = setCookie.split(';').map(part => part.trim())
  const attributes: Record<string, string | undefined> = {}

  for (const part of parts) {
    const [key = '', ...rest] = part.split('=')
    attributes[key.toLowerCase()] = rest.length ? rest.join('=') : ''
  }

  return {
    name: pair.split('=')[0] ?? '',
    httpOnly: 'httponly' in attributes,
    secure: 'secure' in attributes,
    sameSite: attributes.samesite ?? null,
    path: attributes.path ?? null,
    domain: attributes.domain ?? null,
    maxAgeSeconds: attributes['max-age'] === undefined ? null : Number(attributes['max-age']),
  }
}

/** The algorithm and work factor a password hash was made with, read from the hash itself. */
export function hashSettings(hash: string): Record<string, string | number> {
  const bcrypt = /^\$(2[abxy]?)\$(\d{2})\$/.exec(hash)
  if (bcrypt) return { algorithm: 'bcrypt', cost: Number(bcrypt[2]) }
  // eslint-disable-next-line pickier/no-unused-vars -- pickier misreads `,t=` and `,p=` inside the regex literal
  const argon = /^\$(argon2(?:id|i|d))\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(hash)
  if (argon) return { algorithm: argon[1]!, version: Number(argon[2]), memoryKiB: Number(argon[3]), iterations: Number(argon[4]), parallelism: Number(argon[5]) }

  return { algorithm: 'unrecognised', prefix: hash.slice(0, 7) }
}

/** The length rule and hashing of each identity model's password, from the model itself. */
async function passwordPolicies(root: string): Promise<Loose[]> {
  const { loadIdentityModels } = await import('./compliance-inputs')
  const policies: Loose[] = []

  for (const model of await loadIdentityModels(root)) {
    const rules = model.attributes?.password?.validation?.rule?.rules ?? []
    const param = (name: string): number | null => {
      const value = rules.find(rule => rule?.name === name)?.params?.[name]
      return typeof value === 'number' ? value : null
    }
    // The model's own hook hashes a throwaway value, so this is the hash a
    // real password gets, not what config says it should be.
    const hook = model.set?.password
    let hashing: Loose | null = null

    if (typeof hook === 'function') {
      const hash = await hook({ password: 'compliance-evidence-probe' })
      hashing = typeof hash === 'string' ? hashSettings(hash) : { algorithm: 'unrecognised' }
    }

    policies.push({
      model: String(model.name),
      minLength: param('min'),
      maxLength: param('max'),
      hashing,
      ...(hashing ? {} : { note: 'The model has no `set.password` hook, so this does not show how its passwords are hashed.' }),
    })
  }

  return policies
}

/**
 * Who must have a second factor, in words, from `mfaRequirement()`
 * (stacksjs/stacks#3601). A requirement that cannot be read says why, rather
 * than reading as optional.
 */
export function secondFactorPolicy(read: () => boolean | { roles: string[] }): string {
  try {
    const required = read()
    if (required === true)
      return 'required of every account'
    if (required === false || required.roles.length === 0)
      return 'optional, per user'

    return `required of the ${required.roles.join(', ')} role${required.roles.length === 1 ? '' : 's'}, optional for others`
  }
  catch (error) {
    return `unreadable: ${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * What a new password must meet, from `passwordPolicy()` (stacksjs/stacks#3604):
 * its length, the breach check and what that check sends, and how many of the
 * account's passwords it may not repeat. A policy that cannot be read says
 * why, rather than reading as no policy.
 */
export function newPasswordPolicy(read: () => PasswordPolicy): Loose {
  try {
    const policy = read()
    return {
      appliesTo: ['registration', 'password reset', 'password change'],
      minLength: policy.minLength,
      maxLength: policy.maxLength,
      // Null: no check, so a password from a known data breach is accepted.
      breachCheck: policy.breached === false
        ? null
        : {
            endpoint: policy.breached.endpoint,
            sends: 'The first 5 characters of the password\'s SHA-1 hash, asking for a padded answer. Never the password, the rest of its hash or the account.',
            timeoutMs: policy.breached.timeoutMs,
            whenUnavailable: 'The password is accepted, and a warning is logged.',
          },
      // How many of the account's latest passwords, the current one included, a new one may not repeat.
      history: policy.history,
    }
  }
  catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) }
  }
}

const DAY_MS = 86_400_000

/**
 * The longest an API key may live, from `apiKeyMaxLifetimeMs()`
 * (stacksjs/stacks#3607), and the keys in use as `compliance:check` counted
 * them. A maximum that cannot be read says why, rather than reading as none.
 */
export function apiKeyLifetime(read: () => number, inUse: ComplianceInputs['apiKeys']): Loose {
  let policy: Loose

  try {
    const max = read()
    policy = max > 0
      ? { maxLifetimeDays: max / DAY_MS, madeWithoutExpiry: 'Given one: it expires the maximum lifetime after it is made. A later expiry is refused.' }
      // Null: no maximum, so a key made without an expiry works until someone revokes it.
      : { maxLifetimeDays: null, madeWithoutExpiry: 'Never expires.' }
  }
  catch (error) {
    policy = { unreadable: error instanceof Error ? error.message : String(error) }
  }

  if ('unreadable' in inUse)
    return { ...policy, inUse: { unreadable: inUse.unreadable } }

  const longest = inUse.lifetimesMs.reduce<number | null>((most, ms) => most === null || ms > most ? ms : most, null)
  return {
    ...policy,
    // The keys neither revoked nor expired, those of them that never expire, and the longest any of the rest lives.
    inUse: { live: inUse.live, withoutExpiry: inUse.withoutExpiry, longestLifetimeDays: longest === null ? null : Math.round(longest / DAY_MS * 100) / 100 },
  }
}

async function authentication(settings: ComplianceSettings, root: string, inputs: ComplianceInputs): Promise<Loose> {
  const auth = settings.auth ?? {}
  const { apiKeyMaxLifetimeMs, authCookie, idleTimeoutMs, mfaRequirement, passwordPolicy, rememberMeAllowed, resolveBrowserSessionPolicy, sessionLifetimeMs } = await import('@stacksjs/auth')
  const browser = resolveBrowserSessionPolicy(false, auth as never)
  const remembered = resolveBrowserSessionPolicy(true, auth as never)
  return {
    // What the app enforces: config/auth.ts, else its compliance profile (stacksjs/stacks#3602).
    sessions: {
      // Null: no idle limit, so a session left open works for its whole lifetime.
      idleTimeoutMinutes: minutes(idleTimeoutMs(auth as Parameters<typeof idleTimeoutMs>[0])),
      // Null: no limit, so a session that keeps refreshing never has to sign in again.
      sessionLifetimeMinutes: minutes(sessionLifetimeMs(auth as Parameters<typeof sessionLifetimeMs>[0])),
      browserSessionMinutes: browser.lifetimeMs / 60_000,
      rememberedBrowserSessionMinutes: remembered.lifetimeMs / 60_000,
      // Whether a remember-me cookie can sign a person back in once their session ends.
      rememberMe: rememberMeAllowed(auth as Parameters<typeof rememberMeAllowed>[0]),
      refreshTokens: browser.withRefreshToken,
      accessTokenMinutes: minutes(auth.tokenExpiry ?? 3_600_000),
      refreshTokenDays: Number(auth.refreshTokenExpiry ?? 30 * 86_400_000) / 86_400_000,
    },
    sessionCookie: cookieAttributes(authCookie('evidence')),
    signIn: {
      password: true,
      // Who must have a second factor, an authenticator app or a passkey: config/auth.ts, else the profile (stacksjs/stacks#3601).
      twoFactor: secondFactorPolicy(mfaRequirement),
      passkeys: Boolean(auth.passkeys?.enabled),
      magicLink: auth.magicLink?.enabled ? { linkExpiresMinutes: Number(auth.magicLink.expire ?? 15) } : false,
    },
    passwordReset: {
      linkExpiresMinutes: Number(auth.passwordReset?.expire ?? 60),
      secondsBetweenRequests: Number(auth.passwordReset?.throttle ?? 60),
    },
    // What a new password must meet: config/auth.ts, else the profile (stacksjs/stacks#3604).
    passwordPolicy: newPasswordPolicy(() => passwordPolicy(auth as Parameters<typeof passwordPolicy>[0])),
    passwords: await passwordPolicies(root),
    // The longest an API key may live: config/auth.ts, else the profile (stacksjs/stacks#3607).
    apiKeys: apiKeyLifetime(() => apiKeyMaxLifetimeMs(auth as Parameters<typeof apiKeyMaxLifetimeMs>[0]), inputs.apiKeys),
  }
}

/** The security headers a response is checked for, in the order they are reported. */
export const SECURITY_HEADERS = [
  'strict-transport-security',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'cross-origin-opener-policy',
  'permissions-policy',
] as const

function probeUrl(raw: string): URL {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('There is no URL to check. Set APP_URL, or pass --url.')

  try {
    // APP_URL is often a bare host, which is served over HTTPS when deployed.
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
  }
  catch {
    throw new Error(`"${trimmed}" is not a URL. Set APP_URL, or pass --url.`)
  }
}

/** How Node and Bun name a certificate that does not validate, as against a host that cannot be reached. */
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|VERIFY|ALTNAME|ISSUER/

function certificateError(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && CERTIFICATE_ERROR.test(code) ? code : null
}

/**
 * The TLS session and certificate the host presents. Verification stays on,
 * as it is for every client of the app: a certificate that does not validate
 * ends the handshake, and the reason it gave is what gets recorded.
 */
function tlsSession(url: URL, now: Date): Promise<Loose> {
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: url.hostname,
      port: Number(url.port || 443),
      servername: isIP(url.hostname) ? undefined : url.hostname,
      timeout: PROBE_TIMEOUT_MS,
    }, () => {
      const certificate = socket.getPeerCertificate()
      const validTo = certificate?.valid_to ? new Date(certificate.valid_to) : null
      resolve({
        protocol: socket.getProtocol(),
        cipher: socket.getCipher()?.name ?? null,
        authorized: socket.authorized,
        authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
        certificate: certificate && Object.keys(certificate).length
          ? {
              subject: certificate.subject?.CN ?? null,
              altNames: certificate.subjectaltname ?? null,
              issuer: certificate.issuer?.O ?? certificate.issuer?.CN ?? null,
              validFrom: certificate.valid_from ? new Date(certificate.valid_from).toISOString() : null,
              validTo: validTo?.toISOString() ?? null,
              daysLeft: validTo ? Math.floor((validTo.getTime() - now.getTime()) / 86_400_000) : null,
              sha256Fingerprint: certificate.fingerprint256 ?? null,
            }
          : null,
      })
      socket.end()
    })
    socket.on('timeout', () => {
      socket.destroy()
      reject(new Error(`the TLS handshake took longer than ${PROBE_TIMEOUT_MS / 1000} seconds`))
    })
    socket.on('error', (error) => {
      // A certificate that does not validate is evidence, not a failure to collect it.
      const reason = certificateError(error)
      if (reason) resolve({ protocol: null, cipher: null, authorized: false, authorizationError: reason, certificate: null })
      else reject(error)
    })
  })
}

async function ask(url: string): Promise<Response> {
  return await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
}

async function transport(settings: ComplianceSettings, options: EvidenceOptions, now: Date): Promise<Loose> {
  const url = probeUrl(options.url ?? String(settings.app?.url ?? ''))
  const encrypted = url.protocol === 'https:'
  let tls: Loose | null = null

  if (encrypted) {
    try {
      tls = await tlsSession(url, now)
    }
    catch (error) {
      throw new Error(`Could not reach ${url.href}: ${message(error)}`)
    }
  }

  // Behind a certificate that does not validate, the answer could have come
  // from anyone in between, so it is not read: the certificate is the finding.
  let response: Loose | null = null
  let headers: Record<string, string | null> | null = null

  if (tls?.authorized !== false) {
    let answer: Response

    try {
      answer = await ask(url.href)
    }
    catch (error) {
      throw new Error(`Could not reach ${url.href}: ${message(error)}`)
    }

    response = { status: answer.status, location: answer.headers.get('location') }
    headers = {}
    for (const name of SECURITY_HEADERS) headers[name] = answer.headers.get(name)
  }

  let plainHttp: Loose | null = null
  // Only where plain HTTP would land on the default port: on another port
  // there is no plain-HTTP twin to ask.
  if (encrypted && !url.port) {
    const insecure = `http://${url.host}${url.pathname}`

    try {
      const answer = await ask(insecure)
      const location = answer.headers.get('location')
      plainHttp = { url: insecure, status: answer.status, location, redirectsToHttps: Boolean(location?.startsWith(`https://${url.host}`)) }
    }
    catch (error) {
      plainHttp = { url: insecure, status: null, refused: message(error), redirectsToHttps: false }
    }
  }

  return {
    url: url.href,
    encrypted,
    response,
    headers,
    tls,
    plainHttp,
  }
}

async function accessReviewExport(): Promise<Loose> {
  const { accessReview } = await import('@stacksjs/auth')
  const { accessReviewFindings } = await import('./commands/access-review')
  let review

  try {
    review = await accessReview()
  }
  catch (error) {
    throw new Error(`Could not read the accounts: ${message(error)}`)
  }

  return { ...review, findings: accessReviewFindings(review) }
}

async function backups(settings: ComplianceSettings, root: string, inputs: ComplianceInputs): Promise<Loose> {
  const { newestBackupRecords } = await import('./compliance-inputs')
  const { dump, receipt } = await newestBackupRecords(settings, root)
  const backup = inputs.backup
  return {
    destination: backup.destination,
    ...(backup.invalid ? { destinationInvalid: backup.invalid } : {}),
    // The key's id only: the key itself never leaves the server's env.
    encryptionKey: backup.key,
    ...(backup.keyInvalid ? { keyInvalid: backup.keyInvalid } : {}),
    directory: backup.dir,
    newestDump: dump,
    newestRestoreTest: receipt ? { file: receipt.file, ...receipt.body } : null,
  }
}

async function auditLog(): Promise<Loose> {
  const { verifyAuditChains } = await import('@stacksjs/database')
  const { auditVerifyFailed } = await import('./commands/audit-log')
  let chains

  try {
    chains = await verifyAuditChains()
  }
  catch (error) {
    throw new Error(`Could not read the audit tables: ${message(error)}`)
  }

  if (chains.every(chain => chain.status === 'absent'))
    throw new Error(`None of the audit tables (${chains.map(chain => chain.chain).join(', ')}) is in this database. Run \`buddy migrate\`.`)

  return { intact: !auditVerifyFailed(chains), chains }
}

async function retention(settings: ComplianceSettings, profile: ComplianceStandard | false): Promise<Loose> {
  const { resolveProfileRetentionDays, resolveRetentionDays } = await import('@stacksjs/logging/retention')
  const logging: Record<string, unknown> = settings.logging ?? {}
  const whole = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 0
  const source = (envName: string, key: string, profiled: boolean): string => {
    const fromEnv = process.env[envName]
    if (fromEnv !== undefined && /^\d+$/.test(fromEnv.trim())) return `env ${envName}`
    if (whole(logging[key])) return `${key} in config/logging.ts`
    if (profiled && profile) return `the ${profile} compliance profile`

    return 'the default'
  }
  const profiled = async (setting: 'auditRetentionDays' | 'activityRetentionDays' | 'requestRetentionDays', envName: string) => ({
    days: await resolveProfileRetentionDays(setting, { env: process.env[envName], cfg: logging[setting] as number | undefined, profile }),
    source: source(envName, setting, true),
  })
  return {
    note: 'Days each kind of record is kept before it is deleted; 0 keeps it forever.',
    logFiles: { days: resolveRetentionDays({ env: process.env.LOG_RETENTION_DAYS, cfg: logging.retentionDays as number | undefined }), source: source('LOG_RETENTION_DAYS', 'retentionDays', false) },
    auditRows: await profiled('auditRetentionDays', 'AUDIT_RETENTION_DAYS'),
    activityFeed: await profiled('activityRetentionDays', 'ACTIVITY_RETENTION_DAYS'),
    requestLog: await profiled('requestRetentionDays', 'REQUEST_RETENTION_DAYS'),
  }
}

async function processingRegister(): Promise<unknown> {
  const { buildProcessingRegister, gdprRetentionDefaults, loadGdprModels, resolveGdprPlan } = await import('@stacksjs/orm')
  const plan = resolveGdprPlan(await loadGdprModels(), { retentionDefaults: await gdprRetentionDefaults() })
  if (plan.problems.length > 0) {
    throw new Error(`GDPR declarations cannot be honoured: ${plan.problems.map(p => `${p.model}: ${p.message}`).join('; ')}`)
  }

  return buildProcessingRegister(plan)
}

/** Collect every file in the bundle from the project at `root`. A file that cannot be collected says why. */
export async function collectEvidence(root: string, options: EvidenceOptions): Promise<EvidenceBundle> {
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady
  const settings = config as unknown as ComplianceSettings
  const { EVIDENCE_ITEMS, evidenceFile, runComplianceChecks } = await import('@stacksjs/compliance')
  const { gatherComplianceInputs } = await import('./compliance-inputs')
  const now = options.now ?? new Date()

  const context: EvidenceContext = {
    collectedAt: now.toISOString(),
    app: { name: String(settings.app?.name ?? ''), url: String(settings.app?.url ?? ''), env: String(settings.app?.env ?? process.env.APP_ENV ?? '') },
    profile: options.profile,
  }
  const inputs = await gatherComplianceInputs(root)

  const collectors: Record<EvidenceId, () => Promise<unknown>> = {
    'compliance-check': async () => runComplianceChecks(inputs, { profile: options.profile, configured: options.configured }),
    'authentication': () => authentication(settings, root, inputs),
    'transport': () => transport(settings, options, now),
    'access-review': () => accessReviewExport(),
    'backups': () => backups(settings, root, inputs),
    'audit-log': () => auditLog(),
    'retention': () => retention(settings, options.configured),
    'processing-register': () => processingRegister(),
  }

  const files: EvidenceFile[] = []

  for (const item of EVIDENCE_ITEMS) {
    try {
      files.push(evidenceFile(item, context, { data: await collectors[item.id]() }))
    }
    catch (error) {
      files.push(evidenceFile(item, context, { reason: message(error) }))
    }
  }

  return { context, files }
}

/** A directory name for a bundle collected at `now`: its UTC time, with no colons to trip a file system. */
export function evidenceDirectoryName(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-')
}

/** Where a bundle goes when no `--out` is given: a new dated directory, never an existing one. */
export function defaultEvidenceDirectory(root: string, now: Date): string {
  const base = join(root, 'storage/compliance/evidence', evidenceDirectoryName(now))
  let directory = base
  for (let suffix = 2; existsSync(directory); suffix++) directory = `${base}-${suffix}`
  return directory
}

/**
 * Write the bundle: a JSON file per item and a README, readable by the owner
 * only, since the access review lists every account's email address. Refuses
 * a directory that already holds files rather than mixing two bundles.
 */
export async function writeEvidenceBundle(directory: string, bundle: EvidenceBundle): Promise<string[]> {
  if (existsSync(directory) && readdirSync(directory).length > 0)
    throw new Error(`${directory} already holds files. Choose an empty or new directory, so two bundles are never mixed.`)

  const { EVIDENCE_ITEMS, evidenceReadme } = await import('@stacksjs/compliance')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const write = (file: string, body: string): string => {
    const target = join(directory, file)
    writeFileSync(target, body, { mode: 0o600 })
    chmodSync(target, 0o600)
    return file
  }
  const written = bundle.files.map(file => write(EVIDENCE_ITEMS.find(item => item.id === file.evidence.id)!.file, `${JSON.stringify(file, null, 2)}\n`))
  written.push(write('README.md', evidenceReadme(bundle.context, bundle.files)))
  return written
}
