/**
 * The compliance profile resolver (stacksjs/stacks#3599).
 *
 * `config/compliance.ts` names the standard an app is held to. Packages read
 * every setting the profile touches through `complianceDefault()`, which
 * keeps one rule everywhere: a setting the app wrote explicitly wins, one it
 * left unset takes the profile's value, and with no profile it is exactly
 * what it was before profiles existed.
 *
 * Each slice of stacksjs/stacks#3595 adds its setting to `ComplianceDefaults`
 * and its values to the profiles below, so this file is also the list of what
 * a profile changes.
 */
import type { ComplianceProfile } from '@stacksjs/types'
import process from 'node:process'
// The runtime entry, not `./config`: that one also re-exports `defineEvents`,
// which would load @stacksjs/events into the router and views server.
import { config } from './runtime'

export type { ComplianceProfile }

/** A profile other than `false`. */
export type ComplianceStandard = Exclude<ComplianceProfile, false>

/** Every setting a profile supplies a default for. */
export interface ComplianceDefaults {
  /**
   * Days audit and security-event records are kept before they may be pruned.
   * SOC 2 auditors sample a year of evidence; HIPAA (45 CFR 164.316(b)(2))
   * keeps required documentation for six years.
   */
  auditRetentionDays: number
  /**
   * Days `activities` rows, the `useActivityLog` feed of who changed what,
   * are kept before the daily retention run deletes them. A profile keeps
   * them as long as the audit trail they help reconstruct.
   */
  activityRetentionDays: number
  /**
   * Days `requests` rows (`server.captureRequests`) are kept before the daily
   * retention run deletes them. They are the access log an auditor samples
   * (SOC 2 CC7.2, HIPAA 164.312(b)), so a profile keeps them as long as the
   * audit trail.
   */
  requestRetentionDays: number
  /**
   * Every database dump is encrypted with the backup key, and `db:backup`
   * fails without one rather than write plaintext. SOC 2 CC6.1 and HIPAA
   * 164.312(a)(2)(iv) protect data at rest, and a dump is all of it.
   */
  encryptedBackups: boolean
  /**
   * In production, `db:backup` fails without an offsite destination. SOC 2
   * A1.2 and HIPAA 164.308(a)(7)(ii)(A) ask for copies that survive losing
   * the system they were taken from.
   */
  offsiteBackups: boolean
  /** A backup is taken every day by the scheduler (SOC 2 A1.2, HIPAA 164.308(a)(7)(ii)(A)). */
  scheduledBackups: boolean
  /**
   * The newest backup is restored into a scratch database every month and its
   * row counts checked, with a dated receipt. SOC 2 A1.3 and HIPAA
   * 164.308(a)(7)(ii)(D) ask for recovery that has been tested.
   */
  restoreTests: boolean
  /**
   * A value of an `encrypted` model attribute that does not decrypt fails the
   * read with an `EncryptedAttributeError`, rather than reading as `null`
   * (stacksjs/stacks#3615). A replaced key or a changed value is then a
   * failure someone sees, not data that quietly reads as empty (SOC 2 CC6.1,
   * HIPAA 164.312(c)(1)).
   */
  throwOnDecryptFailure: boolean
  /**
   * Milliseconds a signed-in session may go unused before it stops working
   * (`auth.idleTimeout`), refresh included. HIPAA 164.312(a)(2)(iii) asks for
   * automatic logoff after a period of inactivity; SOC 2 CC6.1 for access
   * that ends. Neither names a number: 15 minutes is the inactivity limit
   * NIST SP 800-63B-4 gives its highest assurance level (section 2.3.3).
   */
  idleTimeout: number
  /**
   * Milliseconds a session may last from sign-in, however often it is
   * refreshed (`auth.sessionLifetime`). Without it a browser that keeps
   * refreshing stays signed in for good. 12 hours is the overall limit
   * NIST SP 800-63B-4 gives its highest assurance level (section 2.3.3).
   */
  sessionLifetime: number
  /**
   * Whether a remember-me cookie may sign a person back in (`auth.rememberMe`).
   * It does so without a password, after the idle timeout or the session
   * lifetime has ended the session, so a profile turns it off.
   */
  rememberMe: boolean
  /**
   * The page Content-Security-Policy when `server.security.csp` is unset
   * (stacksjs/stacks#3616). A profile sends it report-only: the browser
   * reports what the policy would block and blocks nothing, because an
   * enforced policy stops stx pages that compile their bindings in the
   * browser. `csp: true` enforces it once the reports are quiet.
   */
  pageCsp: boolean | 'report-only'
  /**
   * The Content-Security-Policy on JSON API responses when neither
   * `STACKS_CSP` nor `STACKS_CSP_REPORT_ONLY` is set. A browser never runs
   * JSON, so the strictest policy breaks nothing, and it stops a response
   * opened as a page from loading anything or being framed.
   */
  apiCsp: string | false
  /**
   * Whether a Postgres or MySQL database in `config/cloud.ts` runs Multi-AZ
   * when its entry leaves `multiAZ` unset (stacksjs/stacks#3623): a standby
   * in a second availability zone that RDS fails over to. HIPAA asks for a
   * contingency plan that keeps PHI available in an emergency
   * (164.308(a)(7)(ii)(C)); SOC 2 leaves availability to the criteria an
   * audit takes on, so its profile does not pay for a standby.
   */
  multiAzDatabases: boolean
  /**
   * Whether sign-ins, failed sign-ins, sign-outs, password, MFA, role,
   * permission, token and API key changes are written to `security_events`
   * (`auth.securityEvents`, stacksjs/stacks#3608). SOC 2 CC7.2 asks for
   * monitoring that detects anomalies, and HIPAA for audit controls
   * (164.312(b)) and for monitoring log-in attempts (164.308(a)(5)(ii)(C)).
   */
  securityEvents: boolean
  /** Whether built-in identity changes require a model audit in the same transaction. */
  identityAudit: boolean
  /**
   * Who must have a second factor (`auth.mfa.required`, stacksjs/stacks#3601):
   * `true` for every account, or `{ roles: [...] }` for some. SOC 2 CC6.1
   * asks for strong authentication and HIPAA 164.312(d) for person or entity
   * authentication; a compliance platform flags every account without a
   * second factor. A profile requires one of everyone.
   */
  mfaRequired: boolean | { roles: string[] }
  /**
   * The fewest characters a new password may have (`auth.passwordPolicy.minLength`,
   * stacksjs/stacks#3604). SOC 2 CC6.1 and HIPAA 164.308(a)(5)(ii)(D) ask
   * for password management, and the password policies auditors are handed
   * ask for 12 characters or more.
   */
  passwordMinLength: number
  /**
   * Whether a new password is refused when it has appeared in a data breach
   * (`auth.passwordPolicy.breached`, stacksjs/stacks#3604). The range service
   * is sent the first five characters of the password's SHA-1 hash and
   * nothing else. NIST SP 800-63B asks a verifier to refuse passwords found
   * in breach corpuses.
   */
  breachedPasswords: boolean
  /**
   * How many of an account's latest passwords, the current one included, a
   * new password may not repeat (`auth.passwordPolicy.history`,
   * stacksjs/stacks#3604).
   */
  passwordHistory: number
  /**
   * Milliseconds an API key may live from when it is made
   * (`auth.apiKeys.maxLifetime`, stacksjs/stacks#3607). A key made without
   * an expiry is given one that far ahead, and no key may be made or changed
   * to outlive it. SOC 2 CC6.1 and HIPAA 164.312(a)(1) ask for access that
   * ends; 90 days is the rotation period the CIS AWS Foundations Benchmark
   * sets for access keys.
   */
  apiKeyMaxLifetime: number
  /**
   * Whether the AWS stack generated from `config/cloud.ts` includes a
   * multi-region, log-validated, KMS-encrypted CloudTrail trail delivering to
   * CloudWatch Logs with the 14 CIS AWS Foundations metric filters and alarms
   * (`infrastructure.security.cloudtrail`, stacksjs/stacks#3619). Off without
   * a profile; on under `soc2` and `hipaa` unless the app explicitly disables it.
   */
  cloudTrail: boolean
  /**
   * Days CloudTrail events delivered to CloudWatch Logs are kept
   * (`infrastructure.security.cloudtrail.logRetentionDays`,
   * stacksjs/stacks#3619). Uses values CloudWatch Logs accepts: 365 days
   * (1 year) under `soc2` and 2192 days (6 years) under `hipaa`.
   */
  cloudTrailLogRetentionDays: number
  /**
   * Whether the AWS stack generated from `config/cloud.ts` enables an AWS
   * GuardDuty detector and routes findings to security alerts
   * (`infrastructure.security.guardDuty`, stacksjs/stacks#3620). Off without a
   * profile; on under `soc2` and `hipaa` unless the app explicitly disables it.
   */
  guardDuty: boolean
  /**
   * Whether the AWS stack generated from `config/cloud.ts` enables an AWS
   * Config recorder and hardened delivery channel with non-compliant finding
   * alerts (`infrastructure.security.awsConfig`, stacksjs/stacks#3620). Off
   * without a profile; on under `soc2` and `hipaa` unless the app explicitly
   * disables it.
   */
  awsConfig: boolean
  /**
   * Whether the AWS stack generated from `config/cloud.ts` enables VPC Flow
   * Logs delivering to KMS-encrypted CloudWatch Logs
   * (`infrastructure.network.flowLogs`, stacksjs/stacks#3621). Off without a
   * profile; on under `soc2` and `hipaa` unless the app explicitly disables it.
   */
  vpcFlowLogs: boolean
  /**
   * Days VPC Flow Logs are kept in CloudWatch Logs
   * (`infrastructure.network.flowLogs.logRetentionDays`, stacksjs/stacks#3621):
   * 365 days under `soc2` and 2192 days (6 years) under `hipaa`.
   */
  vpcFlowLogRetentionDays: number
  /**
   * Whether the AWS stack generated from `config/cloud.ts` places the app tier
   * (ECS Fargate services, realtime, cache, EFS) and databases in private
   * subnets without public IPs (`infrastructure.network.privateSubnets`,
   * stacksjs/stacks#3621). Off without a profile; on under `soc2` and `hipaa`
   * unless the app explicitly sets `privateSubnets: false`.
   */
  privateAppSubnets: boolean
  /**
   * Whether an Application Load Balancer generated from `config/cloud.ts` gets
   * a regional AWS WAFv2 Web ACL with `AWSManagedRulesCommonRuleSet`
   * (`infrastructure.loadBalancer.waf`, stacksjs/stacks#3622). Off without a
   * profile; on under `soc2` and `hipaa` unless explicitly disabled.
   */
  albWaf: boolean
  /**
   * Whether an Application Load Balancer generated from `config/cloud.ts`
   * delivers access logs to an SSE-S3 logs bucket
   * (`infrastructure.loadBalancer.accessLogs`, stacksjs/stacks#3622). Off
   * without a profile; on under `soc2` and `hipaa` unless explicitly disabled.
   */
  albAccessLogs: boolean
  /**
   * Whether an Application Load Balancer generated from `config/cloud.ts`
   * enables deletion protection (`infrastructure.loadBalancer.deletionProtection`,
   * stacksjs/stacks#3622). Off without a profile; on under `soc2` and `hipaa`
   * unless explicitly disabled.
   */
  albDeletionProtection: boolean
}

// 366 covers a leap year, so "at least one year" holds on any date.
const ONE_YEAR = 366
// Six years plus the two leap days they can contain.
const SIX_YEARS = 6 * 365 + 2
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const SOC2: Readonly<ComplianceDefaults> = Object.freeze({
  auditRetentionDays: ONE_YEAR,
  activityRetentionDays: ONE_YEAR,
  requestRetentionDays: ONE_YEAR,
  encryptedBackups: true,
  offsiteBackups: true,
  scheduledBackups: true,
  restoreTests: true,
  throwOnDecryptFailure: true,
  idleTimeout: 15 * MINUTE,
  sessionLifetime: 12 * HOUR,
  rememberMe: false,
  pageCsp: 'report-only',
  apiCsp: "default-src 'none'; frame-ancestors 'none'",
  multiAzDatabases: false,
  securityEvents: true,
  identityAudit: true,
  mfaRequired: true,
  passwordMinLength: 12,
  breachedPasswords: true,
  passwordHistory: 5,
  apiKeyMaxLifetime: 90 * DAY,
  cloudTrail: true,
  cloudTrailLogRetentionDays: 365,
  guardDuty: true,
  awsConfig: true,
  vpcFlowLogs: true,
  vpcFlowLogRetentionDays: 365,
  privateAppSubnets: true,
  albWaf: true,
  albAccessLogs: true,
  albDeletionProtection: true,
})

const HIPAA: Readonly<ComplianceDefaults> = Object.freeze({
  // Everything SOC 2 sets, then HIPAA's own values.
  ...SOC2,
  auditRetentionDays: SIX_YEARS,
  activityRetentionDays: SIX_YEARS,
  requestRetentionDays: SIX_YEARS,
  multiAzDatabases: true,
  cloudTrailLogRetentionDays: SIX_YEARS,
  vpcFlowLogRetentionDays: SIX_YEARS,
})

const GDPR: Readonly<ComplianceDefaults> = Object.freeze({
  // Everything SOC 2 sets for Art. 32 security and bounded 1-year retention
  // (Art. 5(1)(e) storage limitation, Art. 5(2) accountability).
  ...SOC2,
})

/** What each profile sets. `hipaa` and `gdpr` include every key `soc2` has. */
export const COMPLIANCE_PROFILES: Readonly<Record<ComplianceStandard, Readonly<ComplianceDefaults>>> = Object.freeze({
  soc2: SOC2,
  hipaa: HIPAA,
  gdpr: GDPR,
})

/**
 * The app's profile. A misspelled one throws: an app that asked for HIPAA
 * or GDPR must never quietly run with no profile at all.
 */
export function complianceProfile(): ComplianceProfile {
  const profile = (config as { compliance?: { profile?: unknown } }).compliance?.profile ?? false
  if (profile === false || profile === 'soc2' || profile === 'hipaa' || profile === 'gdpr')
    return profile

  throw new Error(`[config] compliance.profile must be false, 'soc2', 'hipaa' or 'gdpr', got ${JSON.stringify(profile)}.`)
}

/**
 * The value to use for a setting a profile can supply.
 *
 * `explicit` is what the app's own config says, `undefined` when it says
 * nothing; any other value, `false` and `0` included, wins. `fallback` is the
 * framework's default without a profile.
 */
export function complianceDefault<K extends keyof ComplianceDefaults>(
  key: K,
  explicit: ComplianceDefaults[K] | undefined,
  fallback: ComplianceDefaults[K],
  profile: ComplianceProfile = complianceProfile(),
): ComplianceDefaults[K] {
  if (explicit !== undefined)
    return explicit

  return profile === false ? fallback : COMPLIANCE_PROFILES[profile][key]
}

/** Built-in identity records require a transactional model audit under a profile. */
export function identityAuditEnabled(): boolean {
  return complianceDefault('identityAudit', config.auth?.identityAudit, false)
}

/** A host only a developer's machine answers to: loopback, `*.localhost` or a `.test` name. */
function isDevelopmentHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host.endsWith('.localhost') || host.endsWith('.test') || isLocalHost(host)
}

/**
 * Is this where an app is deployed? Not a developer's machine, where
 * `buddy dev` runs, and not a test.
 *
 * The rule the dashboard gate and the auth cookie policy follow
 * (stacksjs/stacks#2275), because `.env.example` ships
 * `APP_ENV=development` and an app deployed from it keeps that name:
 *
 * - `production`, `prod`, `staging` and `stage` are deployed;
 * - otherwise an `APP_URL` decides: deployed unless its host is this machine
 *   (loopback, `*.localhost` or a `.test` name);
 * - without one, `local`, `dev`, `development`, `test`, `testing` and an
 *   unset `APP_ENV` are not deployed, and any other name is.
 */
export function isDeployedEnvironment(appEnv: string | undefined, appUrl?: string): boolean {
  const env = (appEnv ?? '').trim().toLowerCase()
  if (['production', 'prod', 'staging', 'stage'].includes(env))
    return true

  const url = (appUrl ?? '').trim()

  if (url) {
    try {
      return !isDevelopmentHost(new URL(url.includes('://') ? url : `https://${url}`).hostname)
    }
    catch {
      // Unreadable: the name decides.
    }
  }

  return !['', 'local', 'dev', 'development', 'test', 'testing'].includes(env)
}

/**
 * The profile whose production rules apply here: the app's profile where the
 * app is deployed, `false` anywhere else (stacksjs/stacks#3616).
 *
 * A profile's defaults apply everywhere. Its production rules are the ones
 * that refuse or override something an app asked for, so they wait for a
 * deployed environment: a remote MySQL or Postgres connection always uses
 * TLS, and `STACKS_SECURITY_HEADERS_DISABLE` is ignored. On a developer's
 * machine a database container without TLS still works, and so does a local
 * proxy that sets its own headers.
 */
export function deployedComplianceProfile(env: Record<string, string | undefined> = process.env, profile: ComplianceProfile = complianceProfile()): ComplianceProfile {
  return profile !== false && isDeployedEnvironment(env.APP_ENV, env.APP_URL) ? profile : false
}

/**
 * A host on this machine: loopback, or a Unix socket path. A connection to
 * one never crosses a network, so the profile does not ask it for TLS. Any
 * other name is another host, a container's name included: nothing in a
 * hostname says where it runs.
 */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return false
  if (host.startsWith('/') && !host.startsWith('//')) return true

  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (bare === 'localhost' || bare === '::1') return true

  const parts = bare.split('.')
  if (parts.length === 4 && parts[0] === '127') {
    return parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)
  }

  return false
}

/**
 * Whether `STACKS_SECURITY_HEADERS_DISABLE=true` turns the security headers
 * off. It does on a developer's machine and with no profile. Where a
 * profile's production rules apply it is ignored (stacksjs/stacks#3616): the
 * headers are part of what the profile promises an auditor.
 */
export function securityHeadersDisabled(env: Record<string, string | undefined> = process.env, profile?: ComplianceProfile): boolean {
  if (env.STACKS_SECURITY_HEADERS_DISABLE !== 'true')
    return false

  return deployedComplianceProfile(env, profile) === false
}
