/**
 * What a compliance profile changes in the AWS stack a deploy builds
 * (stacksjs/stacks#3623, stacksjs/stacks#3619, stacksjs/stacks#3620,
 * stacksjs/stacks#3621, stacksjs/stacks#3622).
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
type Network = NonNullable<NonNullable<CloudConfig['infrastructure']>['network']>
type Compute = NonNullable<NonNullable<CloudConfig['infrastructure']>['compute']>
type LoadBalancer = NonNullable<NonNullable<CloudConfig['infrastructure']>['loadBalancer']>

interface SecurityProfileDefaults {
  wantCloudTrail: boolean
  retentionDays: number
  wantGuardDuty: boolean
  wantAwsConfig: boolean
}

interface NetworkProfileDefaults {
  wantFlowLogs: boolean
  flowLogRetentionDays: number
  wantPrivateSubnets: boolean
}

interface LoadBalancerProfileDefaults {
  wantWaf: boolean
  wantAccessLogs: boolean
  wantDeletionProtection: boolean
}

/**
 * The config with the profile's defaults filled in:
 * - under `soc2` and `hipaa`, `infrastructure.security.cloudtrail` is turned
 *   on with CloudWatch Logs retention matching the profile (365 days under
 *   `soc2`, 2192 days under `hipaa`) unless the app sets `cloudtrail: false`
 *   or `{ enabled: false }`;
 * - under `soc2` and `hipaa`, `infrastructure.security.guardDuty` and
 *   `infrastructure.security.awsConfig` are turned on unless the app sets
 *   them to `false` or `{ enabled: false }`;
 * - under `soc2` and `hipaa`, `infrastructure.network.flowLogs` (with profile
 *   retention) and `infrastructure.network.privateSubnets` are turned on
 *   unless explicitly disabled; on Hetzner, SSH stays closed unless `sshCidrs`
 *   or explicit `allowSsh` is set;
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
  const wantGuardDuty = complianceDefault('guardDuty', undefined, false, profile)
  const wantAwsConfig = complianceDefault('awsConfig', undefined, false, profile)
  const wantFlowLogs = complianceDefault('vpcFlowLogs', undefined, false, profile)
  const wantPrivateSubnets = complianceDefault('privateAppSubnets', undefined, false, profile)
  const wantAlbWaf = complianceDefault('albWaf', undefined, false, profile)
  const wantAlbAccessLogs = complianceDefault('albAccessLogs', undefined, false, profile)
  const wantAlbDeletionProtection = complianceDefault('albDeletionProtection', undefined, false, profile)
  if (!wantMultiAz && !wantCloudTrail && !wantGuardDuty && !wantAwsConfig && !wantFlowLogs && !wantPrivateSubnets && !wantAlbWaf && !wantAlbAccessLogs && !wantAlbDeletionProtection)
    return config

  const securityDefaults: SecurityProfileDefaults = {
    wantCloudTrail,
    retentionDays: complianceDefault('cloudTrailLogRetentionDays', undefined, 365, profile),
    wantGuardDuty,
    wantAwsConfig,
  }
  const networkDefaults: NetworkProfileDefaults = {
    wantFlowLogs,
    flowLogRetentionDays: complianceDefault('vpcFlowLogRetentionDays', undefined, 365, profile),
    wantPrivateSubnets,
  }
  const lbDefaults: LoadBalancerProfileDefaults = {
    wantWaf: wantAlbWaf,
    wantAccessLogs: wantAlbAccessLogs,
    wantDeletionProtection: wantAlbDeletionProtection,
  }
  const wantSecurity = wantCloudTrail || wantGuardDuty || wantAwsConfig
  const wantNetwork = wantFlowLogs || wantPrivateSubnets
  const wantLoadBalancer = wantAlbWaf || wantAlbAccessLogs || wantAlbDeletionProtection
  const isHetzner = (config as { cloud?: { provider?: string } }).cloud?.provider === 'hetzner'

  let result: T = config

  if (wantMultiAz) {
    const databases = withMultiAz(config.infrastructure?.databases)
    if (databases)
      result = { ...result, infrastructure: { ...result.infrastructure, databases } }
  }

  if (wantSecurity) {
    const security = withSecurityDefaults(result.infrastructure?.security, securityDefaults, false)
    if (security)
      result = { ...result, infrastructure: { ...result.infrastructure, security } }
  }

  if (wantNetwork) {
    const network = withNetworkDefaults(result.infrastructure?.network, networkDefaults, false)
    if (network)
      result = { ...result, infrastructure: { ...result.infrastructure, network } }
  }

  if (wantLoadBalancer) {
    const loadBalancer = withLoadBalancerDefaults(
      result.infrastructure?.loadBalancer,
      lbDefaults,
      false,
      result.infrastructure?.security?.waf?.enabled === false,
    )
    if (loadBalancer)
      result = { ...result, infrastructure: { ...result.infrastructure, loadBalancer } }
  }

  if (isHetzner && profile !== false) {
    const compute = withHetznerSshDefault(result.infrastructure?.compute)
    if (compute)
      result = { ...result, infrastructure: { ...result.infrastructure, compute } }
  }

  for (const [name, environment] of Object.entries(config.environments ?? {})) {
    const dbOverrides = wantMultiAz ? withMultiAz(environment?.infrastructure?.databases) : undefined
    const secOverrides = wantSecurity ? withSecurityDefaults(environment?.infrastructure?.security, securityDefaults, true) : undefined
    const netOverrides = wantNetwork ? withNetworkDefaults(environment?.infrastructure?.network, networkDefaults, true) : undefined
    const lbOverrides = wantLoadBalancer
      ? withLoadBalancerDefaults(environment?.infrastructure?.loadBalancer, lbDefaults, true, false)
      : undefined

    if (dbOverrides || secOverrides || netOverrides || lbOverrides) {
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
              ...(netOverrides ? { network: netOverrides } : {}),
              ...(lbOverrides ? { loadBalancer: lbOverrides } : {}),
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

/** Fill a boolean-or-object security toggle (`guardDuty` / `awsConfig`) when unset or partial. */
function resolveToggleDefault<T extends { enabled?: boolean }>(
  configured: boolean | T | undefined,
  envOnly: boolean,
): { changed: true, value: T } | { changed: false } {
  if (envOnly && configured === undefined)
    return { changed: false }
  if (configured === false || configured === true)
    return { changed: false }
  if (configured === undefined)
    return { changed: true, value: { enabled: true } as T }
  if (typeof configured === 'object' && configured !== null) {
    if (configured.enabled !== undefined)
      return { changed: false }

    return { changed: true, value: { ...configured, enabled: true } }
  }
  return { changed: false }
}

/** Security config with CloudTrail, GuardDuty, and AWS Config defaults filled in, or `undefined` when unchanged. */
function withSecurityDefaults(
  security: Security | undefined,
  defaults: SecurityProfileDefaults,
  envOnly: boolean,
): Security | undefined {
  let next: Security | undefined

  if (defaults.wantCloudTrail) {
    const configured = security?.cloudtrail

    if (!(envOnly && configured === undefined)) {
      if (configured === undefined || configured === true) {
        next = { ...(next ?? security), cloudtrail: { enabled: true, logRetentionDays: defaults.retentionDays } }
      }
      else if (typeof configured === 'object' && configured !== null && configured.enabled !== false) {
        if (configured.enabled === undefined || configured.logRetentionDays === undefined) {
          next = {
            ...(next ?? security),
            cloudtrail: {
              ...configured,
              enabled: configured.enabled ?? true,
              logRetentionDays: configured.logRetentionDays ?? defaults.retentionDays,
            },
          }
        }
      }
    }
  }

  if (defaults.wantGuardDuty) {
    const resolved = resolveToggleDefault(security?.guardDuty, envOnly)
    if (resolved.changed)
      next = { ...(next ?? security), guardDuty: resolved.value }
  }

  if (defaults.wantAwsConfig) {
    const resolved = resolveToggleDefault(security?.awsConfig, envOnly)
    if (resolved.changed)
      next = { ...(next ?? security), awsConfig: resolved.value }
  }

  return next
}

/** Network config with VPC Flow Logs and private app subnets filled in, or `undefined` when unchanged. */
function withNetworkDefaults(
  network: Network | undefined,
  defaults: NetworkProfileDefaults,
  envOnly: boolean,
): Network | undefined {
  let next: Network | undefined

  if (defaults.wantFlowLogs) {
    const configured = (network as (Network & { flowLogs?: boolean | { enabled?: boolean, logRetentionDays?: number } }) | undefined)?.flowLogs

    if (!(envOnly && configured === undefined)) {
      if (configured === undefined || configured === true) {
        next = { ...(next ?? network), flowLogs: { enabled: true, logRetentionDays: defaults.flowLogRetentionDays } } as Network
      }
      else if (typeof configured === 'object' && configured !== null && configured.enabled !== false) {
        if (configured.enabled === undefined || configured.logRetentionDays === undefined) {
          next = {
            ...(next ?? network),
            flowLogs: {
              ...configured,
              enabled: configured.enabled ?? true,
              logRetentionDays: configured.logRetentionDays ?? defaults.flowLogRetentionDays,
            },
          } as Network
        }
      }
    }
  }

  if (defaults.wantPrivateSubnets) {
    const configured = (network as (Network & { privateSubnets?: boolean }) | undefined)?.privateSubnets

    if (!envOnly && configured === undefined) {
      next = { ...(next ?? network), privateSubnets: true } as Network
    }
  }

  return next
}

/** Load balancer config with WAF, access logs, and deletion protection filled in, or `undefined` when unchanged. */
function withLoadBalancerDefaults(
  loadBalancer: LoadBalancer | undefined,
  defaults: LoadBalancerProfileDefaults,
  envOnly: boolean,
  securityWafDisabled: boolean,
): LoadBalancer | undefined {
  if (loadBalancer?.enabled === false)
    return undefined
  if (envOnly && !loadBalancer)
    return undefined

  const extended = loadBalancer as (LoadBalancer & {
    waf?: boolean | { enabled?: boolean }
    accessLogs?: boolean | { enabled?: boolean, bucket?: string, prefix?: string, retain?: boolean }
    deletionProtection?: boolean
  }) | undefined
  let next: LoadBalancer | undefined

  if (defaults.wantWaf && !securityWafDisabled) {
    const resolved = resolveToggleDefault(extended?.waf, envOnly)
    if (resolved.changed)
      next = { ...(next ?? loadBalancer), waf: resolved.value } as LoadBalancer
  }

  if (defaults.wantAccessLogs) {
    const resolved = resolveToggleDefault(extended?.accessLogs, envOnly)
    if (resolved.changed)
      next = { ...(next ?? loadBalancer), accessLogs: resolved.value } as LoadBalancer
  }

  if (defaults.wantDeletionProtection) {
    if (!envOnly && extended?.deletionProtection === undefined)
      next = { ...(next ?? loadBalancer), deletionProtection: true } as LoadBalancer
  }

  return next
}

/** On Hetzner under a compliance profile, close SSH by default unless `sshCidrs` or explicit `allowSsh` is set. */
function withHetznerSshDefault(compute: Compute | undefined): Compute | undefined {
  if (!compute)
    return undefined

  const extended = compute as Compute & { sshCidrs?: string[] }
  if (compute.allowSsh !== undefined || extended.sshCidrs !== undefined)
    return undefined

  return { ...compute, allowSsh: false }
}
