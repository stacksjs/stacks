/**
 * What a compliance profile changes in the AWS stack a deploy builds
 * (stacksjs/stacks#3623, stacksjs/stacks#3619).
 *
 * ts-cloud builds the stack from `config/cloud.ts` and knows nothing of the
 * profile in `config/compliance.ts`, so every place that hands the config to
 * its `InfrastructureGenerator` passes it through here first. A test holds
 * each of them to that.
 */
import type { CloudConfig } from '@stacksjs/ts-cloud'
import type { ComplianceProfile } from '@stacksjs/types'
import { complianceDefault, complianceProfile } from '@stacksjs/config'

type Databases = NonNullable<NonNullable<CloudConfig['infrastructure']>['databases']>
type Security = NonNullable<NonNullable<CloudConfig['infrastructure']>['security']>

/**
 * The config with the profile's defaults filled in:
 * - under `soc2` and `hipaa`, `infrastructure.security.cloudtrail` is turned
 *   on with CloudWatch Logs retention matching the profile (365 days under
 *   `soc2`, 2192 days under `hipaa`) unless the app sets `cloudtrail: false`
 *   or `{ enabled: false }`;
 * - under `hipaa`, every Postgres and MySQL database runs Multi-AZ, with a
 *   standby in a second availability zone, unless its entry sets `multiAZ`
 *   itself.
 *
 * Environment entries under `environments.<name>.infrastructure` are covered
 * too, because those override the shared entries.
 *
 * The config passed in is never changed. What comes back is a copy where
 * something changed, and the config itself where nothing did.
 */
export function withComplianceDefaults<T extends CloudConfig>(config: T, profile: ComplianceProfile = complianceProfile()): T {
  if (!config)
    return config

  const wantMultiAz = complianceDefault('multiAzDatabases', undefined, false, profile)
  const wantCloudTrail = complianceDefault('cloudTrail', undefined, false, profile)
  if (!wantMultiAz && !wantCloudTrail)
    return config

  const retentionDays = complianceDefault('cloudTrailLogRetentionDays', undefined, 365, profile)

  let result: T = config
  if (wantMultiAz) {
    const databases = withMultiAz(config.infrastructure?.databases)
    if (databases)
      result = { ...result, infrastructure: { ...result.infrastructure, databases } }
  }

  if (wantCloudTrail) {
    const security = withCloudTrail(result.infrastructure?.security, retentionDays)
    if (security)
      result = { ...result, infrastructure: { ...result.infrastructure, security } }
  }

  for (const [name, environment] of Object.entries(config.environments ?? {})) {
    const dbOverrides = wantMultiAz ? withMultiAz(environment?.infrastructure?.databases) : undefined
    const secOverrides = wantCloudTrail ? withEnvironmentCloudTrail(environment?.infrastructure?.security, retentionDays) : undefined
    if (dbOverrides || secOverrides) {
      result = {
        ...result,
        environments: {
          ...result.environments,
          [name]: {
            ...environment,
            infrastructure: {
              ...environment.infrastructure,
              ...(dbOverrides ? { databases: dbOverrides } : {}),
              ...(secOverrides ? { security: secOverrides } : {}),
            },
          },
        },
      }
    }
  }

  return result
}

/** The databases with Multi-AZ on where an entry left it unset, or `undefined` when none did. */
function withMultiAz(databases: Databases | undefined): Databases | undefined {
  if (!databases)
    return undefined

  let changed = false
  const result: Databases = {}
  for (const [name, database] of Object.entries(databases)) {
    const relational = database?.engine === 'postgres' || database?.engine === 'mysql'
    if (relational && database.multiAZ === undefined) {
      result[name] = { ...database, multiAZ: true }
      changed = true
    }
    else {
      result[name] = database
    }
  }
  return changed ? result : undefined
}

/** Security config with CloudTrail filled in from the profile, or `undefined` when unchanged. */
function withCloudTrail(security: Security | undefined, retentionDays: number): Security | undefined {
  const configured = security?.cloudtrail
  if (configured === false)
    return undefined
  if (typeof configured === 'object' && configured !== null && configured.enabled === false)
    return undefined
  if (configured === undefined || configured === true)
    return { ...security, cloudtrail: { enabled: true, logRetentionDays: retentionDays } }
  if (configured.enabled !== undefined && configured.logRetentionDays !== undefined)
    return undefined
  return {
    ...security,
    cloudtrail: {
      ...configured,
      enabled: configured.enabled ?? true,
      logRetentionDays: configured.logRetentionDays ?? retentionDays,
    },
  }
}

/** Fill profile defaults into an environment's own `cloudtrail` override without shadowing the base one. */
function withEnvironmentCloudTrail(security: Security | undefined, retentionDays: number): Security | undefined {
  if (security?.cloudtrail === undefined)
    return undefined
  return withCloudTrail(security, retentionDays)
}
