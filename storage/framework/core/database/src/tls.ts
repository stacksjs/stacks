/**
 * TLS to a MySQL or Postgres server (stacksjs/stacks#3616).
 *
 * One answer for every connection the framework opens to one: the app's own,
 * its read replicas, the migration runner's, the maintenance connection that
 * creates the database, and the dump tools a backup runs. When they decided
 * separately, the replicas never asked for TLS at all, even with `DB_SSL` on.
 */
import type { ComplianceProfile } from '@stacksjs/types'
import process from 'node:process'

type ComplianceModule = typeof import('@stacksjs/config/compliance')
let cachedComplianceModule: ComplianceModule | undefined

function loadComplianceModule(): ComplianceModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedComplianceModule ??= require('@stacksjs/config/compliance') as ComplianceModule
}

/** Drivers that reach their server over the network: Postgres, and the MySQL wire protocol. */
const NETWORK_DRIVERS = new Set(['postgres', 'mysql', 'singlestore', 'vitess'])

const STANDARD_NAMES = { soc2: 'SOC 2', hipaa: 'HIPAA', gdpr: 'GDPR' } as const

export interface DatabaseTls {
  /** Whether the connection asks the server for TLS. */
  ssl: boolean
  /**
   * Why the connection may not be opened, or `null`. Set when `DB_SSL` turns
   * TLS off where a compliance profile requires it. `ssl` is still `true`
   * then, so a path that never checks this does not fall back to plaintext.
   */
  refusal: string | null
}

export interface DatabaseTlsOptions {
  /** `DB_SSL` as written, `undefined` when unset. Defaults to the environment's. */
  ssl?: string
  /** `APP_ENV`. Defaults to the environment's. */
  appEnv?: string
  /** `APP_URL`, which decides for an `APP_ENV` that names no deployment. Defaults to the environment's. */
  appUrl?: string
  /** The compliance profile. Defaults to the app's. */
  profile?: ComplianceProfile
}

/**
 * Whether a connection to `target` uses TLS.
 *
 * `DB_SSL` of `true` or `1` turns it on, read exactly as bun-query-builder
 * reads it. Under a compliance profile, where the app is deployed, a server
 * on another host gets TLS with `DB_SSL` unset, and any other `DB_SSL` value
 * is refused rather than quietly overruled, so the app's setting and what the
 * connection does never disagree unseen. A server on this machine (loopback
 * or a Unix socket) is never asked for it by the profile: nothing crosses a
 * network.
 */
export function resolveDatabaseTls(target: { driver: string, host?: string }, options: DatabaseTlsOptions = {}): DatabaseTls {
  if (!NETWORK_DRIVERS.has(target.driver))
    return { ssl: false, refusal: null }

  const raw = 'ssl' in options ? options.ssl : process.env.DB_SSL
  if (raw === 'true' || raw === '1')
    return { ssl: true, refusal: null }

  const appEnv = 'appEnv' in options ? options.appEnv : process.env.APP_ENV
  const appUrl = 'appUrl' in options ? options.appUrl : process.env.APP_URL
  const { deployedComplianceProfile, isDeployedEnvironment, isLocalHost } = loadComplianceModule()
  const standard = deployedComplianceProfile({ APP_ENV: appEnv, APP_URL: appUrl }, options.profile)
  if (standard === false || isLocalHost(target.host))
    return { ssl: false, refusal: null }

  if (raw === undefined || raw.trim() === '')
    return { ssl: true, refusal: null }

  // What made this a deployment: its name, or for any other name its public URL.
  const where = isDeployedEnvironment(appEnv) ? `APP_ENV=${appEnv}` : `APP_ENV=${appEnv ?? ''}, APP_URL=${appUrl}`
  return {
    ssl: true,
    refusal: `[database] DB_SSL=${raw} turns TLS off for the ${target.driver} connection to ${target.host ?? 'its server'}, `
      + `and the ${STANDARD_NAMES[standard]} compliance profile requires TLS to a database on another host wherever the app is deployed (${where}). `
      + 'Remove DB_SSL, or set it to true.',
  }
}
