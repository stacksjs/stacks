import type { ComplianceStandard } from '@stacksjs/config'
import type { ComplianceProfile } from '@stacksjs/types'

export type { ComplianceStandard }

/**
 * `pass` and `fail` are what the app's own settings show. `manual` is a
 * control a person has to confirm, because nothing in the app can show it
 * yet. Only `fail` makes `buddy compliance:check` exit non-zero.
 */
export type ComplianceStatus = 'pass' | 'fail' | 'manual'

export type ComplianceCspMode = 'off' | 'report-only' | 'enforced'

export type ComplianceDatabaseDriver =
  | 'sqlite'
  | 'postgres'
  | 'mysql'
  | 'mariadb'
  | 'singlestore'
  | 'turso'
  | 'dynamodb'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

/**
 * Everything the checks read, gathered once from the app's config, env and
 * files. Plain data, so each check is a pure function of it and a test can
 * write one out by hand. Secret values never appear here: `app.key` is read
 * for its shape and never printed, and committed env files carry key names.
 */
export interface ComplianceInputs {
  app: {
    /** `config.app.key`. */
    key: string
    /** `config.app.url`. */
    url: string
  }
  /** The page security headers as the views server resolves them at boot. */
  headers: {
    /** The `Strict-Transport-Security` value it sends, or null when it sends none. */
    hsts: string | null
    /** Whether `server.security.hsts` is `false`. */
    hstsTurnedOff: boolean
    crossOriginOpenerPolicy: string | null
    permissionsPolicy: string | null
    csp: ComplianceCspMode
    /**
     * The policy header JSON responses carry, as the router resolves it:
     * `STACKS_CSP`, `STACKS_CSP_REPORT_ONLY`, or the compliance profile's
     * strict policy (stacksjs/stacks#3616). Null when they carry none.
     */
    apiCsp?: { header: string, value: string } | null
    /** `STACKS_SECURITY_HEADERS_DISABLE` turns every security header off. */
    disabled?: boolean
    /** `STACKS_SECURITY_HEADERS_DISABLE` is set, and the compliance profile ignores it where the app is deployed. */
    disableIgnored?: boolean
  }
  /** The default connection. */
  database: {
    driver: ComplianceDatabaseDriver
    /** The server host, or a socket path. */
    host?: string
    /** Turso's database URL, or DynamoDB's endpoint. */
    url?: string
    /**
     * Whether the connection asks the server for TLS: `DB_SSL`, or the
     * compliance profile where the app is deployed (stacksjs/stacks#3616).
     */
    ssl: boolean
    /** Whether the compliance profile holds this connection to TLS where the app is deployed. */
    tlsRequired?: boolean
    /** Why the app refuses to open a connection: `DB_SSL` turns TLS off where its profile requires TLS. */
    tlsRefusal?: string
  }
  /** What the running app enforces: config/auth.ts, else the compliance profile's default. */
  auth: {
    /** The idle timeout: `auth.idleTimeout`, 15 minutes under a profile; 0 means none. */
    idleTimeoutMs: number
    /** How long a session lasts from sign-in: `auth.sessionLifetime`, 12 hours under a profile; 0 means no limit. */
    sessionLifetimeMs: number
    /** Who must have a second factor: `auth.mfa.required`, every account under a profile, nobody without one. */
    mfaRequired: boolean | { roles: readonly string[] }
    /** Why `auth.mfa.required` cannot be read, when it cannot. */
    mfaInvalid?: string
    /**
     * What a new password must meet: `auth.passwordPolicy`, else the
     * profile's (stacksjs/stacks#3604). `breached` is the host the breach
     * check asks, or `false` when no check runs.
     */
    passwordPolicy: { minLength: number, breached: string | false, history: number }
    /** Why `auth.passwordPolicy` cannot be read, when it cannot. */
    passwordPolicyInvalid?: string
    /**
     * The most an API key may live from when it is made:
     * `auth.apiKeys.maxLifetime`, 90 days under a profile
     * (stacksjs/stacks#3607). 0 means no maximum.
     */
    apiKeyMaxLifetimeMs: number
    /** Why `auth.apiKeys.maxLifetime` cannot be read, when it cannot. */
    apiKeyMaxLifetimeInvalid?: string
  }
  /**
   * The API keys in the app's database that are still in use: neither revoked
   * nor past their expiry (stacksjs/stacks#3607). How many never expire, and
   * how long each of the rest lives from when it was made. `unreadable` says
   * why they could not be counted, where they could not.
   */
  apiKeys: { live: number, withoutExpiry: number, lifetimesMs: number[] } | { unreadable: string }
  /** Each loaded model with the `useAuth` trait, and its audit traits. */
  identityModels: Array<{ name: string, audit: boolean, activityLog: boolean }>
  backup: {
    /** `DB_BACKUP_DESTINATION`, then `database.backups.destination`. */
    destination: string | null
    /** Why the destination cannot be used, when it cannot. */
    invalid?: string
    /** The backup key's id, which names it without revealing it, or null when none is set. */
    key: { id: string } | null
    /** Why the backup key cannot be used, when it cannot. */
    keyInvalid?: string
    /** Where dumps are kept on this machine. */
    dir: string
    /** The newest dump there with a manifest, and how old it is. */
    last: { file: string, createdAt: string, ageHours: number, encrypted: boolean, tables: number, rows: number } | null
    /** The newest restore-test receipt there, and how old it is. */
    lastRestoreTest: { file: string, testedAt: string, ageDays: number, passed: boolean, problems: string[] } | null
  }
  /**
   * `scrub` in config/logging.ts, as the logger applies it
   * (stacksjs/stacks#3612): whether redaction is on, the keys the app adds,
   * and what it lists that the logger cannot use.
   */
  logRedaction: { enabled: boolean, keys: string[], ignored: string[] }
  /** Declared sensitive attributes and the controls the running app applies to them. */
  sensitiveFields?: Array<{
    model: string
    field: string
    encrypted: boolean
    hidden: boolean
    personal: boolean
    readAudited: boolean
    searchExcluded: boolean
    logRedacted: boolean
  }>
  /** Days of daily log files kept; 0 keeps every file. */
  logRetentionDays: number
  /** Days audit rows are kept before the daily prune deletes them; 0 keeps every row. */
  auditRetentionDays: number
  /**
   * Each env file committed to git, with the secret-shaped keys it holds in
   * plaintext. Null when the project is not a git repository.
   */
  committedEnv: Array<{ file: string, plaintext: string[] }> | null
  /**
   * Personal-data model declarations and Article 30 processing register state
   * gathered via `@stacksjs/orm` (`resolveGdprPlan()` and `buddy gdpr:register`).
   */
  gdpr?: ComplianceGdprInputs
  /**
   * Optional synthesized AWS CloudFormation template inspected when
   * `buddy compliance:check --cloud` runs (stacksjs/stacks#3619).
   */
  cloud?: CloudComplianceInputs
}

/** GDPR personal-data declarations and Article 30 processing register inputs. */
export interface ComplianceGdprInputs {
  /** Loaded models declaring `personal` attributes or a `traits.gdpr` policy. */
  models: number
  /** Declaration problems that stop `buddy gdpr:export` / `gdpr:erase` / `gdpr:register`. */
  problems: Array<{ model: string, message: string }>
  /** Models holding personal data without a declared lawful `basis` or `purpose` (Art. 6 / Art. 30). */
  withoutLawfulBasis: string[]
  /** Loaded models declaring a `retention` policy (Art. 5(1)(e)). */
  withRetention: number
  /** State of the committed Article 30 processing register (`database/processing-register.md` or `.json`). */
  register: {
    file: string | null
    fresh: boolean
    error?: string
  }
}

/** Inputs for the `--cloud` CloudFormation template compliance checks. */
export interface CloudComplianceInputs {
  /** Stack environment that was synthesized (e.g. `production`). */
  environment: string
  /** Synthesized CloudFormation template JSON object. */
  template?: Record<string, unknown>
  /** Why the stack could not be synthesized, when it could not. */
  synthesisError?: string
}

/** What one check found. */
export type ComplianceFinding =
  | {
    status: 'pass'
    /** What the check saw, in a sentence or two. */
    detail: string
    /** Always null on a pass. */
    fix: null
  }
  | {
    status: 'fail' | 'manual'
    /** What the check saw, in a sentence or two. */
    detail: string
    /** What to change. */
    fix: string | null
  }

/** One check: its rule and the criteria it gives evidence for. */
export interface ComplianceCheck {
  /** Stable; reports, `--json` consumers and later evidence files key on it. */
  id: string
  /** What a passing app does, as a statement. */
  title: string
  /** SOC 2 Trust Services Criteria. */
  soc2: readonly string[]
  /** HIPAA Security Rule sections of 45 CFR. */
  hipaa: readonly string[]
  /** GDPR Articles of Regulation (EU) 2016/679. */
  gdpr: readonly string[]
  run: (inputs: ComplianceInputs, profile: ComplianceStandard) => ComplianceFinding
}

/** One line of a report. The key order is part of the `--json` shape. */
export type ComplianceCheckResult = ComplianceFinding & {
  id: string
  title: string
  soc2: string[]
  hipaa: string[]
  gdpr: string[]
}

/** A full report. The key order is part of the `--json` shape. */
export interface ComplianceReport {
  /** Bumped only when a field changes meaning or goes away. */
  version: 1
  /** The standard the checks were held to. */
  profile: ComplianceStandard
  /** What `config/compliance.ts` sets, which may differ from `profile`. */
  configured: ComplianceProfile
  generatedAt: string
  summary: Record<ComplianceStatus, number>
  checks: ComplianceCheckResult[]
}
