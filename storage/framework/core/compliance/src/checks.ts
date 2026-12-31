/**
 * The checks `buddy compliance:check` runs (stacksjs/stacks#3600).
 *
 * Each one reads {@link ComplianceInputs} and nothing else, says what it saw,
 * and names the SOC 2 criteria and HIPAA sections it gives evidence for. A
 * later slice of stacksjs/stacks#3595 adds its own check here, and its row to
 * `docs/guide/buddy/compliance.md`.
 */
import type { ComplianceCheck, ComplianceFinding, ComplianceInputs, ComplianceStandard } from './types'
import { COMPLIANCE_PROFILES, isLocalHost } from '@stacksjs/config'

const PLACEHOLDER_KEYS = new Set(['changeme', 'secret', 'your-app-key', 'base64:'])

const STANDARD_NAMES = { soc2: 'SOC 2', hipaa: 'HIPAA', gdpr: 'GDPR' } as const

function pass(detail: string): ComplianceFinding {
  return { status: 'pass', detail, fix: null }
}

function fail(detail: string, fix: string): ComplianceFinding {
  return { status: 'fail', detail, fix }
}

function manual(detail: string, fix: string): ComplianceFinding {
  return { status: 'manual', detail, fix }
}

/** A daily backup, with two hours for a slow dump or a late check. */
const BACKUP_MAX_AGE_HOURS = 26

/** A monthly restore test, with a day to spare for the longest month. */
const RESTORE_TEST_MAX_AGE_DAYS = 32

/** Maximum acceptable idle session timeout per compliance standard. */
const MAX_IDLE_TIMEOUT_MS: Record<ComplianceStandard, number> = {
  hipaa: 30 * 60_000,
  soc2: 60 * 60_000,
  gdpr: 60 * 60_000,
}

/**
 * The longest a session may last from sign-in, however it is refreshed. NIST
 * SP 800-63B-4 says an AAL2 session SHOULD end within 24 hours (section
 * 2.2.3); the compliance profile's 12 hours is the AAL3 limit (2.3.3).
 */
const MAX_SESSION_LIFETIME_MS = 24 * 60 * 60_000

/** Minimum distinct byte/character count required for a non-trivial encryption key. */
const MIN_KEY_UNIQUE_BYTES = 8

function hasSufficientEntropy(bytes: Uint8Array): boolean {
  const unique = new Set<number>()

  for (const byte of bytes) {
    unique.add(byte)
    if (unique.size >= MIN_KEY_UNIQUE_BYTES) return true
  }

  return false
}

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

/** Preserve small overruns in the same units as the reported limit. */
function duration(ms: number, largest: number): string {
  const parts: string[] = []

  for (const [size, unit] of [[DAY_MS, 'day'], [HOUR_MS, 'hour'], [60_000, 'minute'], [1000, 'second']] as const) {
    if (size > largest) continue

    const count = unit === 'second' ? ms / size : Math.floor(ms / size)
    if (count) parts.push(`${count} ${unit}${count === 1 ? '' : 's'}`)
    ms %= size
  }

  return clauses(parts)
}

const minutes = (ms: number): string => duration(ms, 60_000)
const hours = (ms: number): string => duration(ms, HOUR_MS)
const days = (ms: number): string => duration(ms, DAY_MS)

/** A duration as config/auth.ts would write it: `90 * 24 * 60 * 60_000`. */
function durationExpression(ms: number): string {
  return ms % DAY_MS === 0 ? `${ms / DAY_MS} * 24 * 60 * 60_000` : String(ms)
}

/**
 * A key's lifetime is its expiry less its creation, both kept to the second,
 * so a key made with exactly the maximum can read up to a second over it.
 */
const API_KEY_LIFETIME_SLACK_MS = 1000

/** The keys in use as the inputs report them, or null when they report something else. */
function reportedApiKeys(value: unknown): { live: number, withoutExpiry: number, lifetimesMs: number[] } | null {
  if (typeof value !== 'object' || value === null)
    return null

  const { live, withoutExpiry, lifetimesMs } = value as Record<string, unknown>
  if (!Number.isInteger(live) || !Number.isInteger(withoutExpiry) || !Array.isArray(lifetimesMs))
    return null

  for (const ms of lifetimesMs) {
    if (!Number.isFinite(ms))
      return null
  }

  return { live: live as number, withoutExpiry: withoutExpiry as number, lifetimesMs: lifetimesMs as number[] }
}

/** `a`, `a and b`, `a, b, and c`: clauses long enough to want the last comma. */
function clauses(parts: string[]): string {
  return parts.length < 3 ? parts.join(' and ') : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`
}

/** The password policy as the inputs report it, or null when they report something else. */
function reportedPasswordPolicy(value: unknown): ComplianceInputs['auth']['passwordPolicy'] | null {
  if (typeof value !== 'object' || value === null)
    return null

  const { minLength, breached, history } = value as Record<string, unknown>
  if (!Number.isInteger(minLength) || !Number.isInteger(history))
    return null
  if (breached !== false && (typeof breached !== 'string' || breached === ''))
    return null

  return { minLength: minLength as number, breached, history: history as number }
}

function databaseTls(database: ComplianceInputs['database']): ComplianceFinding {
  const fix = 'Set DB_SSL=true in the production env, so the connection uses TLS.'
  const driver = (database.driver ?? '').trim().toLowerCase()

  switch (driver) {
    case 'sqlite':
      return pass('SQLite is a file on this host, so no connection crosses the network.')
    case 'postgres':
    case 'mysql':
    case 'singlestore':
    case 'vitess':
      if (database.tlsRefusal) return fail(database.tlsRefusal.replace(/^\[database\]\s*/, ''), 'Remove DB_SSL from the production env, or set it to true: until then the app refuses to start.')
      if (database.ssl && database.tlsRequired) return pass(`The ${driver} connection to ${database.host ?? 'its host'} uses TLS: the compliance profile requires it wherever the app is deployed, and the app does not start with DB_SSL turning it off.`)
      if (database.ssl) return pass(`The ${driver} connection uses TLS (DB_SSL).`)
      if (isLocalHost(database.host)) return pass(`The ${driver} server is on this host (${database.host}), so the connection does not cross the network.`)

      return fail(`The ${driver} connection to ${database.host ?? 'its host'} does not use TLS: DB_SSL is not set.`, fix)
    case 'turso':
    case 'dynamodb': {
      const url = database.url ?? ''
      const name = driver === 'turso' ? 'Turso' : 'DynamoDB'
      if (driver === 'dynamodb' && !url) return pass('DynamoDB is reached over the AWS SDK, which uses HTTPS.')
      let parsed: URL | undefined
      try { parsed = new URL(url) }
      catch { parsed = undefined }
      const scheme = parsed?.protocol.replace(/:$/, '').toLowerCase()
      if (parsed && parsed.hostname && (scheme === 'https' || scheme === 'wss' || scheme === 'libsql')) return pass(`${name} is reached over TLS (${scheme}://).`)
      if (isLocalHost(parsed?.hostname)) return pass(`${name} is on this host (${url}), so the connection does not cross the network.`)
      return fail(`${name} is reached at ${url || 'an unset address'}, which is not TLS.`, `Point ${driver === 'turso' ? 'TURSO_DATABASE_URL' : 'the DynamoDB endpoint'} at an https:// (or libsql://) address.`)
    }
    default:
      return manual(`compliance:check does not know how the ${database.driver} driver connects.`, 'Confirm the connection uses TLS and keep the evidence.')
  }
}

/** Every check, in report order. */
export const COMPLIANCE_CHECKS: readonly ComplianceCheck[] = [
  {
    id: 'app-key',
    title: 'The application encryption key is set',
    soc2: ['CC6.1'],
    hipaa: ['164.312(a)(2)(iv)'],
    gdpr: ['Art. 32(1)(a)'],
    run: ({ app }) => {
      const key = app.key.trim()
      const isBase64 = /^base64:/i.test(key)
      const body = isBase64 ? key.slice(7).trim() : key
      const fix = 'Run `buddy key:generate` and set APP_KEY in the production env.'
      // The key is never quoted: this output goes to terminals and CI logs.
      if (!key) return fail('APP_KEY is not set, so encryption, sealed secrets and signed cookies have no key.', fix)
      if (PLACEHOLDER_KEYS.has(key.toLowerCase()) || PLACEHOLDER_KEYS.has(body.toLowerCase()))
        return fail('APP_KEY is a placeholder value.', fix)

      let rawBytes: Uint8Array

      if (isBase64) {
        if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 !== 0)
          return fail('APP_KEY has a base64: prefix but is not valid base64.', fix)

        rawBytes = Buffer.from(body, 'base64')
        if (rawBytes.length < 32)
          return fail('APP_KEY decodes to fewer than 32 bytes.', fix)
      }
      else {
        rawBytes = Buffer.from(body, 'utf8')
        if (rawBytes.length < 32)
          return fail('APP_KEY is a placeholder or shorter than 32 bytes.', fix)
      }

      if (!hasSufficientEntropy(rawBytes))
        return fail('APP_KEY has insufficient entropy (repeated or constant bytes).', fix)

      return pass('APP_KEY is set and provides at least 32 bytes of key material.')
    },
  },
  {
    id: 'env-encrypted',
    title: 'Committed env files hold no plaintext secrets',
    soc2: ['CC6.1'],
    hipaa: ['164.312(a)(2)(iv)'],
    gdpr: ['Art. 32(1)(a)', 'Art. 32(1)(b)'],
    run: ({ committedEnv }) => {
      if (committedEnv === null) return manual('This project is not a git repository, so which env files are committed cannot be told.', 'Run the check in the repository, or confirm no committed env file holds a plaintext secret.')

      const leaking = committedEnv.filter(file => file.plaintext.length > 0)
      if (leaking.length === 0) {
        return pass(committedEnv.length === 0
          ? 'No env file is committed.'
          : `No plaintext secrets in ${committedEnv.map(file => file.file).join(', ')}.`)
      }

      return fail(
        `Plaintext secrets in committed env files: ${leaking.map(file => `${file.file}: ${file.plaintext.join(', ')}`).join('; ')}.`,
        'Run `buddy env:encrypt`, then rotate those secrets: they are in git history.',
      )
    },
  },
  {
    id: 'security-headers',
    title: 'Pages carry the browser security headers',
    soc2: ['CC6.6'],
    hipaa: ['164.312(c)(1)'],
    gdpr: ['Art. 25(1)', 'Art. 32(1)(b)'],
    run: ({ headers }) => {
      if (headers.disabled) return fail('STACKS_SECURITY_HEADERS_DISABLE=true turns every security header off, on pages and API responses alike.', 'Remove STACKS_SECURITY_HEADERS_DISABLE from the production env. Under a compliance profile it is ignored wherever the app is deployed.')

      const off = (['crossOriginOpenerPolicy', 'permissionsPolicy'] as const).filter(name => headers[name] === null)
      const csp = headers.csp === 'off' ? 'Content-Security-Policy is off' : headers.csp === 'report-only' ? 'Content-Security-Policy only reports' : 'Content-Security-Policy is enforced'
      if (off.length) return fail(`${off.join(' and ')} ${off.length === 1 ? 'is' : 'are'} turned off. ${csp}.`, `Remove \`${off.join(': false` and `')}: false\` from \`server.security\`.`)
      // Report-only passes, and has to: it is what the profile itself sends
      // when `csp` is unset, so failing it would fail every app on its defaults.
      if (headers.csp === 'off') return fail('Content-Security-Policy is turned off, leaving pages without script and framing restrictions.', 'Set `security: { csp: true }` in `config/server.ts`, or `csp: \'report-only\'` while you tune it.')

      const api = headers.apiCsp === undefined ? '' : headers.apiCsp ? ` JSON responses carry ${headers.apiCsp.header}: ${headers.apiCsp.value}.` : ' JSON responses carry no Content-Security-Policy.'
      const ignored = headers.disableIgnored ? ' STACKS_SECURITY_HEADERS_DISABLE is set and ignored: the compliance profile keeps the headers on.' : ''
      return pass(`X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Cross-Origin-Opener-Policy and Permissions-Policy are sent. ${csp}.${api}${ignored}`)
    },
  },
  {
    id: 'hsts',
    title: 'HTTPS is enforced with Strict-Transport-Security',
    soc2: ['CC6.7'],
    hipaa: ['164.312(e)(1)', '164.312(e)(2)(ii)'],
    gdpr: ['Art. 32(1)(a)'],
    run: ({ app, headers }) => {
      if (headers.hsts) return pass(`Pages send Strict-Transport-Security: ${headers.hsts}.`)
      if (headers.hstsTurnedOff) return fail('`server.security.hsts` is false, so no Strict-Transport-Security header is sent.', 'Remove `hsts: false` from `server.security`.')

      return fail(`APP_URL is ${app.url || 'not set'}, which is not https on a public host, so no Strict-Transport-Security header is sent.`, 'Set APP_URL to the https:// production address, and run this check with the production env.')
    },
  },
  {
    id: 'database-tls',
    title: 'The database connection is encrypted in transit',
    soc2: ['CC6.7'],
    hipaa: ['164.312(e)(1)', '164.312(e)(2)(ii)'],
    gdpr: ['Art. 32(1)(a)'],
    run: ({ database }) => databaseTls(database),
  },
  {
    id: 'idle-timeout',
    title: 'Idle sessions sign out automatically',
    soc2: ['CC6.1'],
    hipaa: ['164.312(a)(2)(iii)'],
    gdpr: ['Art. 32(1)(b)'],
    run: ({ auth }, profile) => {
      if (!Number.isFinite(auth.idleTimeoutMs) || auth.idleTimeoutMs <= 0)
        return fail('No idle timeout applies, so a session left open stays signed in until it expires.', 'Set `idleTimeout` in config/auth.ts, in milliseconds (`15 * 60_000` is 15 minutes), or leave it unset under a compliance profile, which uses 15 minutes.')

      const maxMs = MAX_IDLE_TIMEOUT_MS[profile]
      if (auth.idleTimeoutMs > maxMs)
        return fail(`Idle session timeout is ${minutes(auth.idleTimeoutMs)}; ${STANDARD_NAMES[profile]} requires ${minutes(maxMs)} or less.`, `Lower \`idleTimeout\` in config/auth.ts to ${minutes(maxMs)} (${maxMs} ms) or less.`)

      return pass(`A session unused for ${minutes(auth.idleTimeoutMs)} stops working.`)
    },
  },
  {
    id: 'session-lifetime',
    title: 'Sessions end a fixed time after sign-in',
    soc2: ['CC6.1'],
    hipaa: ['164.312(a)(2)(iii)'],
    gdpr: ['Art. 32(1)(b)'],
    run: ({ auth }) => {
      if (!Number.isFinite(auth.sessionLifetimeMs) || auth.sessionLifetimeMs <= 0)
        return fail('No session lifetime applies, so a session that keeps refreshing never has to sign in again.', 'Set `sessionLifetime` in config/auth.ts, in milliseconds (`12 * 60 * 60_000` is 12 hours), or leave it unset under a compliance profile, which uses 12 hours.')
      if (auth.sessionLifetimeMs > MAX_SESSION_LIFETIME_MS)
        return fail(`A session lasts ${hours(auth.sessionLifetimeMs)} from sign-in; NIST SP 800-63B-4 says 24 hours or less.`, `Lower \`sessionLifetime\` in config/auth.ts to 24 hours (${MAX_SESSION_LIFETIME_MS} ms) or less.`)

      return pass(`A session ends ${hours(auth.sessionLifetimeMs)} after sign-in, however often it is refreshed.`)
    },
  },
  {
    id: 'mfa',
    title: 'Multi-factor authentication is required',
    soc2: ['CC6.1'],
    hipaa: ['164.312(d)'],
    gdpr: ['Art. 32(1)(b)'],
    // `auth.mfa.required` (stacksjs/stacks#3601): an account that must have
    // a second factor and has none reaches only the page that sets one up.
    run: ({ auth }) => {
      const fix = 'Set `mfa: { required: true }` in config/auth.ts, or leave it unset under a compliance profile, which requires it of every account.'
      if (auth.mfaInvalid)
        return fail(auth.mfaInvalid, fix)
      if (auth.mfaRequired === true)
        return pass('Every account must have a second factor, an authenticator app or a passkey, before it can use the app.')
      // Anything but a list of roles requires it of nobody.
      const required: unknown = auth.mfaRequired
      const roles = typeof required === 'object' && required !== null && Array.isArray((required as { roles?: unknown }).roles)
        ? (required as { roles: unknown[] }).roles.filter((role): role is string => typeof role === 'string' && role !== '')
        : []
      if (roles.length === 0)
        return fail('Nothing requires a second factor: each account chooses whether to set one up.', fix)

      const named = roles.length === 1 ? roles[0] : `${roles.slice(0, -1).join(', ')} or ${roles.at(-1)}`
      return manual(
        `Accounts with the ${named} role must have a second factor. Every other account chooses.`,
        'Confirm with `buddy access:review` that every account that can reach protected data holds one of those roles, and keep the list as evidence. `mfa: { required: true }` in config/auth.ts covers every account instead.',
      )
    },
  },
  {
    id: 'password-policy',
    title: 'New passwords meet a password policy',
    soc2: ['CC6.1'],
    hipaa: ['164.308(a)(5)(ii)(D)'],
    gdpr: ['Art. 32(1)(b)'],
    // `auth.passwordPolicy` (stacksjs/stacks#3604), which sign-up, a reset
    // link and a change of password are each held to.
    run: ({ auth }, profile) => {
      const wanted = COMPLIANCE_PROFILES[profile]
      const standard = `the ${STANDARD_NAMES[profile]} profile`
      if (auth.passwordPolicyInvalid)
        return fail(auth.passwordPolicyInvalid, 'Correct `passwordPolicy` in config/auth.ts as the message says, or remove it to follow the compliance profile.')

      const policy = reportedPasswordPolicy(auth.passwordPolicy)
      const settings = `\`passwordPolicy: { minLength: ${wanted.passwordMinLength}, breached: ${wanted.breachedPasswords}, history: ${wanted.passwordHistory} }\``
      if (!policy)
        return fail('No password policy was reported, so nothing shows what a new password must meet.', `Set ${settings} in config/auth.ts, or leave it unset under a compliance profile, which asks for that.`)

      const gaps: string[] = []
      const fixes: string[] = []

      if (policy.minLength < wanted.passwordMinLength) {
        gaps.push(`A new password needs ${policy.minLength} characters; ${standard} asks for ${wanted.passwordMinLength}.`)
        fixes.push(`set \`minLength\` to ${wanted.passwordMinLength} or more`)
      }

      if (wanted.breachedPasswords && policy.breached === false) {
        gaps.push('No breach check runs, so a password from a known data breach is accepted.')
        fixes.push('set `breached` to true')
      }

      if (policy.history < wanted.passwordHistory) {
        const compared = policy.history === 0 ? 'is not compared with any earlier one' : policy.history === 1 ? 'is compared with the current one only' : `is compared with the last ${policy.history} only`
        gaps.push(`A new password ${compared}; ${standard} asks for the last ${wanted.passwordHistory}.`)
        fixes.push(`set \`history\` to ${wanted.passwordHistory} or more`)
      }

      if (gaps.length > 0)
        return fail(gaps.join(' '), `In \`passwordPolicy\` in config/auth.ts, ${clauses(fixes)}. Or leave a setting unset under a compliance profile, which asks for those.`)

      const meets = [`needs at least ${policy.minLength} characters`]
      if (policy.breached !== false)
        meets.push(`is checked against known data breaches at ${policy.breached}`)
      if (policy.history > 0)
        meets.push(`may not repeat ${policy.history === 1 ? 'the account\'s current password' : `the account's last ${policy.history} passwords`}`)
      return pass(`At sign-up, a reset and a change, a new password ${clauses(meets)}.`)
    },
  },
  {
    id: 'api-key-lifetime',
    title: 'API keys expire within a maximum lifetime',
    soc2: ['CC6.1', 'CC6.2'],
    hipaa: ['164.312(a)(1)'],
    gdpr: ['Art. 25(2)', 'Art. 32(1)(b)'],
    // `auth.apiKeys.maxLifetime` (stacksjs/stacks#3607): a key made without an
    // expiry is given one, and the keys already made are counted in the
    // database, since a key made before the maximum keeps working.
    run: ({ auth, apiKeys }, profile) => {
      const wanted = COMPLIANCE_PROFILES[profile].apiKeyMaxLifetime
      if (auth.apiKeyMaxLifetimeInvalid)
        return fail(auth.apiKeyMaxLifetimeInvalid, 'Correct `apiKeys.maxLifetime` in config/auth.ts as the message says, or remove it to follow the compliance profile.')

      const max = auth.apiKeyMaxLifetimeMs
      if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0)
        return fail('No maximum lifetime applies, so an API key made without an expiry works until someone revokes it.', `Set \`apiKeys: { maxLifetime: ${durationExpression(wanted)} }\` (${days(wanted)}) in config/auth.ts, or leave it unset under a compliance profile, which uses ${days(wanted)}.`)
      if (max > wanted)
        return fail(`An API key may live ${days(max)}; the ${STANDARD_NAMES[profile]} profile asks for ${days(wanted)} or less.`, `Lower \`apiKeys.maxLifetime\` in config/auth.ts to ${days(wanted)} (\`${durationExpression(wanted)}\`) or less.`)

      const newKeys = `A new API key expires within ${days(max)} of being made`
      const keys = reportedApiKeys(apiKeys)

      if (!keys) {
        const why = typeof apiKeys === 'object' && apiKeys !== null && typeof (apiKeys as { unreadable?: unknown }).unreadable === 'string'
          ? (apiKeys as { unreadable: string }).unreadable
          : 'nothing reported them.'
        return manual(`${newKeys}. The API keys already made could not be counted: ${why}`, `Run \`buddy compliance:check\` where it can reach the app's database, or confirm by hand that every API key in use expires within ${days(max)}.`)
      }

      const outliving = keys.lifetimesMs.filter(ms => ms > max + API_KEY_LIFETIME_SLACK_MS).length

      if (keys.withoutExpiry > 0 || outliving > 0) {
        const gaps: string[] = []
        if (keys.withoutExpiry > 0)
          gaps.push(keys.withoutExpiry === 1 ? '1 API key in use never expires' : `${keys.withoutExpiry} API keys in use never expire`)

        if (outliving > 0) {
          const subject = keys.withoutExpiry > 0 ? `${outliving}` : outliving === 1 ? '1 API key in use' : `${outliving} API keys in use`
          gaps.push(`${subject} ${outliving === 1 ? 'lives' : 'live'} longer than ${days(max)}`)
        }

        return fail(`${gaps.join(', and ')}. A key made before the maximum applied keeps the expiry it was made with.`, 'Rotate each with `rotateApiKey(id)`, with `overlapSeconds` if its clients need time to move: the replacement expires within the maximum. Revoke any key nothing uses.')
      }

      if (keys.withoutExpiry < 0 || keys.live !== keys.withoutExpiry + keys.lifetimesMs.length || keys.lifetimesMs.some(ms => ms < 0))
        return manual(`${newKeys}. The reported counts and lifetimes for existing API keys are inconsistent.`, 'Verify the API key creation and expiry dates and repeat the count.')
      if (keys.live === 0)
        return pass(`${newKeys}, and no API key is in use.`)

      return pass(`${newKeys}, and ${keys.live === 1 ? 'the API key in use expires' : `each of the ${keys.live} API keys in use expires`} within that.`)
    },
  },
  {
    id: 'access-review',
    title: 'Someone reviews who has access',
    soc2: ['CC6.2', 'CC6.3'],
    hipaa: ['164.308(a)(4)(ii)(C)'],
    gdpr: ['Art. 25(2)', 'Art. 32(4)'],
    run: () => manual(
      'An access review is a person checking every account, at least each quarter. `buddy access:review` lists each one with its roles, direct permissions, second factors and last sign-in.',
      'Run `buddy access:review --csv` each quarter, remove access nobody needs, and keep the file and the sign-off as evidence.',
    ),
  },
  {
    id: 'audit-trail',
    title: 'Changes to user accounts leave an audit trail',
    soc2: ['CC6.2', 'CC7.2'],
    hipaa: ['164.312(b)'],
    gdpr: ['Art. 5(2)', 'Art. 32(1)(b)'],
    run: ({ identityModels }) => {
      if (identityModels.length === 0) return manual('No loaded model has the `useAuth` trait.', 'Confirm where accounts live and that changes to them are recorded.')

      const missing = identityModels.filter(model => !model.audit && !model.activityLog).map(model => model.name)
      if (missing.length) return fail(`${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} neither \`useAudit\` nor \`useActivityLog\`, so changes to ${missing.length === 1 ? 'its' : 'their'} rows are not recorded.`, `Add \`useAudit: true\` to the traits of ${missing.join(', ')}.`)

      return pass(`${identityModels.map(model => model.name).join(', ')} ${identityModels.length === 1 ? 'records' : 'record'} every change.`)
    },
  },
  {
    id: 'sensitive-fields',
    title: 'Sensitive model attributes have data protection controls',
    soc2: ['CC6.1'],
    hipaa: ['164.312(a)(2)(iv)', '164.312(b)'],
    gdpr: ['Art. 5(1)(c)', 'Art. 25(1)', 'Art. 32(1)(a)'],
    run: ({ sensitiveFields = [] }, profile) => {
      if (!sensitiveFields.length)
        return pass('No loaded model declares sensitive attributes.')

      const detail = sensitiveFields.map(field => {
        const state = [
          field.encrypted ? 'encrypted' : 'unencrypted',
          field.hidden ? 'hidden by default' : 'visible by default',
          field.personal ? 'personal' : 'unclassified for GDPR',
          field.readAudited ? 'read-audited' : 'no read audit',
          field.searchExcluded ? 'excluded from search' : 'searchable',
          field.logRedacted ? 'log-redacted' : 'no log redaction',
        ]
        return `${field.model}.${field.field} (${state.join(', ')})`
      }).join('. ')

      const unsafe = sensitiveFields.some(field => !field.encrypted || !field.hidden || !field.personal || !field.searchExcluded || !field.logRedacted || (profile === 'hipaa' && !field.readAudited))
      return unsafe
        ? fail(`${detail}.`, 'Define sensitive attributes with `defineModel()`, enable log scrubbing, and enable read auditing for HIPAA.')
        : pass(`${detail}.`)
    },
  },
  {
    id: 'backups',
    title: 'Database backups are copied offsite',
    soc2: ['A1.2'],
    hipaa: ['164.308(a)(7)(ii)(A)'],
    gdpr: ['Art. 32(1)(c)'],
    run: ({ backup }) => {
      const fix = 'Set `backups.destination` in config/database.ts (or DB_BACKUP_DESTINATION), for example `disk://backups`.'
      if (backup.invalid) return fail(`The backup destination cannot be used: ${backup.invalid}`, fix)
      if (!backup.destination) return fail('No backup destination is set, so `buddy db:backup` dumps stay on the same disk as the database.', fix)

      return pass(`\`buddy db:backup\` copies each dump to ${backup.destination}.`)
    },
  },
  {
    id: 'backup-encryption',
    title: 'Database dumps are encrypted before they are written',
    soc2: ['CC6.1', 'CC6.7'],
    hipaa: ['164.312(a)(2)(iv)', '164.312(e)(2)(ii)'],
    gdpr: ['Art. 32(1)(a)', 'Art. 32(1)(c)'],
    run: ({ backup }) => {
      const fix = 'Make a key with `buddy db:backup-key`, keep a copy somewhere other than the backups, and set it as DB_BACKUP_KEY wherever backups are taken.'
      if (backup.keyInvalid) return fail(`The backup key cannot be used: ${backup.keyInvalid}`, fix)
      if (!backup.key) return fail('No backup key is set, so a dump is written, and copied offsite, as plaintext.', fix)

      return pass(`Each dump is encrypted with backup key ${backup.key.id} before it is written or copied offsite.`)
    },
  },
  {
    id: 'backup-recent',
    title: 'A database backup was taken in the last day',
    soc2: ['A1.2'],
    hipaa: ['164.308(a)(7)(ii)(A)'],
    gdpr: ['Art. 32(1)(c)'],
    run: ({ backup }) => {
      const last = backup.last
      if (!last) {
        return manual(
          `No dump with a manifest is in ${backup.dir}.`,
          'Run this check on the server that takes the backups, or confirm the newest copy at the offsite destination. A compliance profile schedules `buddy db:backup` daily.',
        )
      }

      const what = `${last.file}, ${last.tables} tables and ${last.rows} rows${last.encrypted ? ', encrypted' : ''}`

      if (!Number.isFinite(last.ageHours) || last.ageHours < 0) {
        return fail(
          `The newest dump has an invalid age: ${what}.`,
          'Check server clocks and the backup manifest, then take a fresh dump with `buddy db:backup`.',
        )
      }

      if (last.ageHours > BACKUP_MAX_AGE_HOURS) {
        const totalHours = Math.round(last.ageHours)
        const days = Math.floor(totalHours / 24)
        const remHours = totalHours % 24
        return fail(
          `The newest dump is ${days} days and ${remHours} hours old: ${what}.`,
          'Check that the scheduler runs on this server, and take one now with `buddy db:backup`.',
        )
      }

      return pass(`The newest dump was taken ${Math.round(last.ageHours)} hours ago: ${what}.`)
    },
  },
  {
    id: 'restore-test',
    title: 'A backup was restored and checked in the last month',
    soc2: ['A1.3'],
    hipaa: ['164.308(a)(7)(ii)(D)'],
    gdpr: ['Art. 32(1)(c)', 'Art. 32(1)(d)'],
    run: ({ backup }) => {
      const test = backup.lastRestoreTest
      const fix = 'Run `buddy db:restore-test` on the server that keeps the backups. A compliance profile schedules it monthly.'
      if (!test) return manual(`No restore-test receipt is in ${backup.dir}/receipts.`, fix)
      if (!Number.isFinite(test.ageDays) || test.ageDays < 0)
        return fail('The last restore test has an invalid age.', fix)
      if (!test.passed)
        return fail(`The last restore test, ${test.ageDays} days ago, failed: ${test.problems[0] ?? 'see its receipt'}`, `Read receipts/${test.file}, fix what it names, and run \`buddy db:restore-test\` again.`)
      if (test.ageDays > RESTORE_TEST_MAX_AGE_DAYS)
        return fail(`The last restore test passed ${test.ageDays} days ago, more than a month.`, fix)

      return pass(`The last restore test, ${test.ageDays} days ago, restored a backup into a scratch database and matched every table's row count.`)
    },
  },
  {
    id: 'log-redaction',
    title: 'Secrets are redacted before anything is logged',
    soc2: ['CC6.1'],
    hipaa: ['164.308(a)(5)(ii)(D)', '164.312(a)(1)'],
    gdpr: ['Art. 5(1)(c)', 'Art. 25(1)', 'Art. 32(1)(b)'],
    run: ({ logRedaction }) => {
      if (!logRedaction.enabled) {
        return fail(
          '`scrub.enabled` is false in config/logging.ts, so a password, token or other secret passed to the logger is written to the log file and sent to every transport as it is.',
          'Remove `enabled: false` from `scrub` in config/logging.ts.',
        )
      }

      if (logRedaction.ignored.length > 0) {
        return fail(
          `\`scrub.keys\` in config/logging.ts lists what the logger cannot use, so a value under it is written as it is: ${logRedaction.ignored.join(', ')}.`,
          'List each key as a string, which matches any key that contains it, or a RegExp tested against the key.',
        )
      }

      const count = logRedaction.keys.length
      const added = count === 0 ? '' : `, ${count === 1 ? 'the key' : `the ${count} keys`} config/logging.ts adds (${logRedaction.keys.join(', ')})`
      return pass(`Values under passwords, tokens, secrets, authorization headers, cookies, API keys, one-time codes and similar keys${added}, and under each attribute a model declares \`encrypted: true\`, are replaced with [REDACTED] in every log line, transport record and error report.`)
    },
  },
  {
    id: 'log-retention',
    title: 'Logs are kept long enough to audit',
    soc2: ['CC7.2'],
    hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 5(1)(e)', 'Art. 5(2)'],
    run: ({ logRetentionDays }, profile) => {
      const minimum = COMPLIANCE_PROFILES[profile].auditRetentionDays
      if (!Number.isSafeInteger(logRetentionDays) || logRetentionDays < 0)
        return fail('The log retention period is invalid.', `Set \`retentionDays\` in config/logging.ts to a whole number of at least ${minimum} days.`)

      if (logRetentionDays === 0) {
        if (profile === 'gdpr') {
          return fail(
            'Daily log files are never pruned; GDPR Art. 5(1)(e) requires a storage limit on logs that can hold personal data.',
            `Set \`retentionDays\` in config/logging.ts (or LOG_RETENTION_DAYS) to a finite limit of at least ${minimum} days.`,
          )
        }

        return pass('Daily log files are never pruned.')
      }

      if (logRetentionDays >= minimum) return pass(`Daily log files are kept ${logRetentionDays} days; ${STANDARD_NAMES[profile]} asks for at least ${minimum}.`)

      return fail(
        `Daily log files are kept ${logRetentionDays} days; ${STANDARD_NAMES[profile]} asks for at least ${minimum}.`,
        profile === 'gdpr'
          ? `Set \`retentionDays\` in config/logging.ts (or LOG_RETENTION_DAYS) to a finite limit of at least ${minimum} days.`
          : `Set \`retentionDays\` in config/logging.ts (or LOG_RETENTION_DAYS) to at least ${minimum}, or 0 to keep every file.`,
      )
    },
  },
  {
    id: 'audit-retention',
    title: 'Audit records are kept long enough to audit',
    soc2: ['CC7.2'],
    hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 5(1)(e)', 'Art. 5(2)'],
    run: ({ auditRetentionDays }, profile) => {
      const minimum = COMPLIANCE_PROFILES[profile].auditRetentionDays
      const verify = '`buddy audit-log:verify` checks that none was edited or deleted.'
      if (!Number.isSafeInteger(auditRetentionDays) || auditRetentionDays < 0)
        return fail('The audit retention period is invalid.', `Set \`auditRetentionDays\` in config/logging.ts to a whole number of at least ${minimum} days.`)

      if (auditRetentionDays === 0) {
        if (profile === 'gdpr') {
          return fail(
            'Audit rows are never pruned; GDPR Art. 5(1)(e) requires a storage limit on records that reference personal data.',
            `Set \`auditRetentionDays\` in config/logging.ts (or AUDIT_RETENTION_DAYS) to a finite limit of at least ${minimum} days, or leave it unset under the gdpr profile, which keeps ${minimum} days.`,
          )
        }

        return pass(`Audit rows are never pruned. ${verify}`)
      }

      if (auditRetentionDays >= minimum) return pass(`Audit rows are kept ${auditRetentionDays} days, then pruned daily; ${STANDARD_NAMES[profile]} asks for at least ${minimum}. ${verify}`)

      return fail(
        `Audit rows are kept ${auditRetentionDays} days; ${STANDARD_NAMES[profile]} asks for at least ${minimum}.`,
        profile === 'gdpr'
          ? `Set \`auditRetentionDays\` in config/logging.ts (or AUDIT_RETENTION_DAYS) to a finite limit of at least ${minimum} days, or leave it unset under the gdpr profile.`
          : `Set \`auditRetentionDays\` in config/logging.ts (or AUDIT_RETENTION_DAYS) to at least ${minimum}, or 0 to keep every row.`,
      )
    },
  },
  {
    id: 'gdpr-declarations',
    title: 'Personal data declarations can be honoured for access, erasure and retention',
    soc2: ['P4.2', 'P5.1'],
    hipaa: [],
    gdpr: ['Art. 5(1)(e)', 'Art. 6(1)', 'Art. 15', 'Art. 17', 'Art. 20'],
    run: ({ gdpr }, profile) => {
      if (!gdpr) {
        return profile === 'gdpr'
          ? manual('No personal-data model declarations were gathered.', 'Run `buddy gdpr:register --stdout` to inspect personal data models and confirm access, erasure and retention policies.')
          : pass('No personal-data declaration issues were reported.')
      }

      if (gdpr.problems.length > 0) {
        const list = gdpr.problems.map(problem => `${problem.model}: ${problem.message}`).join('; ')
        return fail(
          `GDPR model declarations have problems that stop data-subject requests: ${list}.`,
          'Fix each model\'s `personal` attributes and `traits.gdpr` declaration, then verify with `buddy gdpr:register --stdout`.',
        )
      }

      if (gdpr.models === 0) {
        return profile === 'gdpr'
          ? manual('No loaded model declares `personal` attributes or a `gdpr` trait.', 'Mark personal attributes with `personal: true` and declare `traits.gdpr` on each model that holds personal data, or confirm the app stores none.')
          : pass('No loaded model declares personal data.')
      }

      if (profile === 'gdpr' && gdpr.withoutLawfulBasis.length > 0) {
        const list = gdpr.withoutLawfulBasis.join(', ')
        return fail(
          `Models holding personal data without a declared lawful basis and purpose (Art. 6 / Art. 30): ${list}.`,
          `Add \`traits.gdpr: { basis, purpose }\` to ${list}, then refresh the register with \`buddy gdpr:register\`.`,
        )
      }

      const retentionNote = gdpr.withRetention > 0
        ? `, and ${gdpr.withRetention} ${gdpr.withRetention === 1 ? 'declares' : 'declare'} a retention policy`
        : ''
      return pass(`${gdpr.models} ${gdpr.models === 1 ? 'model declares' : 'models declare'} valid personal-data rules for \`buddy gdpr:export\` and \`buddy gdpr:erase\`${retentionNote}.`)
    },
  },
  {
    id: 'processing-register',
    title: 'The Article 30 processing register is generated and current',
    soc2: ['P1.1'],
    hipaa: [],
    gdpr: ['Art. 30'],
    run: ({ gdpr }, profile) => {
      const register = gdpr?.register

      if (!register) {
        return profile === 'gdpr'
          ? fail('No Article 30 processing register status was gathered.', 'Run `buddy gdpr:register` and commit `database/processing-register.md` (or `.json`).')
          : pass(`No GDPR processing register is committed; not required under ${STANDARD_NAMES[profile]}.`)
      }

      if (register.error) {
        return fail(`Could not verify the Article 30 processing register: ${register.error}`, 'Fix the GDPR model declarations and regenerate with `buddy gdpr:register`.')
      }

      if (register.file) {
        if (register.fresh)
          return pass(`The Article 30 processing register at ${register.file} matches the current model declarations.`)

        return fail(
          `The Article 30 processing register at ${register.file} is out of date with the app's model declarations.`,
          'Run `buddy gdpr:register` and commit the updated file (or run `buddy gdpr:register --check` in CI).',
        )
      }

      if (profile === 'gdpr') {
        return fail(
          'No Article 30 processing register is committed at database/processing-register.md or database/processing-register.json.',
          'Run `buddy gdpr:register` and commit the generated processing register.',
        )
      }

      return pass(`No GDPR processing register is committed; not required under ${STANDARD_NAMES[profile]}.`)
    },
  },
]

export { STANDARD_NAMES }
