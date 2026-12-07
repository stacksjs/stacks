/**
 * The standard an app is held to (stacksjs/stacks#3599).
 *
 * `false` changes nothing. `'soc2'` turns on the defaults a SOC 2 audit looks
 * for, and `'hipaa'` sets everything `'soc2'` does plus what the HIPAA
 * Security Rule adds, for an app that stores protected health information.
 */
export type ComplianceProfile = false | 'soc2' | 'hipaa'

export interface ComplianceConfig {
  /**
   * The profile. A setting you write explicitly anywhere in `config/` always
   * wins; the profile only fills in the ones you leave unset.
   *
   * @default false
   */
  profile: ComplianceProfile

  /**
   * Sending the accounts and evidence to Secureframe with
   * `buddy compliance:sync secureframe` (stacksjs/stacks#3627). Nothing is
   * sent until the API key and secret are set, and the sync is a dry run
   * until a connection or a test is mapped. See docs/compliance/secureframe.md.
   */
  secureframe?: SecureframeConfig
}

/** The files of an evidence bundle, by id (`buddy compliance:evidence`). */
export type ComplianceEvidenceId = 'compliance-check' | 'authentication' | 'transport' | 'access-review' | 'backups' | 'audit-log' | 'retention'

export interface SecureframeConfig {
  /** An API key from Secureframe's Company settings, API keys. Read it from the environment, never write it here. */
  apiKey?: string
  /** The secret shown once beside that key. */
  apiSecret?: string
  /**
   * Where the Secureframe account is hosted.
   *
   * @default 'us'
   */
  region?: 'us' | 'uk'
  /** The API's address instead of the region's, for a proxy or a local test double. HTTPS, unless on this machine. */
  apiUrl?: string
  /**
   * The custom connection the accounts are pushed to, which feeds User Access
   * Reviews and the terminated-personnel check. Unset: accounts are not sent.
   * Custom connections need Secureframe's Complete plan and early access.
   */
  connectionId?: string
  /**
   * The schema the accounts are sent under, which Secureframe creates on the
   * first push and asks you to define as Personnel accounts.
   *
   * @default 'stacks_users'
   */
  schemaSlug?: string
  /**
   * The vendor name the connection is set up with in Secureframe. With it,
   * an account removed from the app is deactivated there too; without it,
   * Secureframe keeps showing the account as active.
   */
  vendorName?: string
  /** The Secureframe test each evidence file is attached to, by the test's key or id. */
  tests?: Partial<Record<ComplianceEvidenceId, string>>
  /**
   * Sync every day where the app is deployed, once the key and secret are set.
   *
   * @default true
   */
  schedule?: boolean
}
