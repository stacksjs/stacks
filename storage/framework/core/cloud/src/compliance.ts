/**
 * What a compliance profile changes in the AWS stack a deploy builds
 * (stacksjs/stacks#3623).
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

/**
 * The config with the profile's defaults filled in: under `hipaa`, every
 * Postgres and MySQL database runs Multi-AZ, with a standby in a second
 * availability zone, unless its entry sets `multiAZ` itself. That covers the
 * databases an environment declares under `environments.<name>.infrastructure`
 * too, because those replace the shared entries of the same name.
 *
 * The config passed in is never changed. What comes back is a copy where
 * something changed, and the config itself where nothing did.
 */
export function withComplianceDefaults<T extends CloudConfig>(config: T, profile: ComplianceProfile = complianceProfile()): T {
  if (!config || !complianceDefault('multiAzDatabases', undefined, false, profile))
    return config

  let result: T = config
  const databases = withMultiAz(config.infrastructure?.databases)
  if (databases)
    result = { ...result, infrastructure: { ...result.infrastructure, databases } }

  for (const [name, environment] of Object.entries(config.environments ?? {})) {
    const overrides = withMultiAz(environment?.infrastructure?.databases)
    if (overrides) {
      result = {
        ...result,
        environments: { ...result.environments, [name]: { ...environment, infrastructure: { ...environment.infrastructure, databases: overrides } } },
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
