/**
 * What a compliance profile changes in the AWS stack a deploy builds
 * (stacksjs/stacks#3623, stacksjs/stacks#3619, stacksjs/stacks#3620):
 * - under `soc2` and `hipaa`, CloudTrail delivers to CloudWatch Logs with
 *   the 14 CIS alarms, GuardDuty detects threats, and AWS Config records
 *   resources unless `infrastructure.security` turns any of them off;
 * - under `hipaa`, a Postgres or MySQL database runs Multi-AZ unless its
 *   entry says otherwise.
 * ts-cloud builds the stack and knows nothing of the profile, so every place
 * Stacks hands it the config has to pass the config through
 * `withComplianceDefaults()`.
 */
import type { CloudConfig } from '@stacksjs/ts-cloud'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { InfrastructureGenerator } from '@stacksjs/ts-cloud'
import { withComplianceDefaults } from '../src/compliance'

const app = (
  databases: Record<string, unknown>,
  environmentDatabases?: Record<string, unknown>,
  security?: Record<string, unknown>,
  environmentSecurity?: Record<string, unknown>,
  network?: Record<string, unknown>,
  environmentNetwork?: Record<string, unknown>,
  loadBalancer?: Record<string, unknown>,
  environmentLoadBalancer?: Record<string, unknown>,
): CloudConfig => ({
  project: { name: 'My App', slug: 'my-app', region: 'us-east-1' },
  mode: 'serverless',
  environments: {
    production: {
      type: 'production',
      ...(environmentDatabases || environmentSecurity || environmentNetwork || environmentLoadBalancer
        ? {
            infrastructure: {
              ...(environmentDatabases ? { databases: environmentDatabases } : {}),
              ...(environmentSecurity ? { security: environmentSecurity } : {}),
              ...(environmentNetwork ? { network: environmentNetwork } : {}),
              ...(environmentLoadBalancer ? { loadBalancer: environmentLoadBalancer } : {}),
            },
          }
        : {}),
    },
    staging: { type: 'staging' },
  },
  infrastructure: {
    containers: { api: { port: 3000 } },
    databases,
    ...(security ? { security } : {}),
    ...(network ? { network } : {}),
    ...(loadBalancer ? { loadBalancer } : {}),
  },
}) as CloudConfig

function frozen<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) frozen(child)
    Object.freeze(value)
  }
  return value
}

describe('withComplianceDefaults', () => {
  test('hipaa runs every Postgres and MySQL database Multi-AZ that does not say otherwise', () => {
    const config = frozen(app({
      main: { engine: 'postgres' },
      reports: { engine: 'mysql' },
      archive: { engine: 'postgres', multiAZ: false },
      sessions: { engine: 'dynamodb' },
    }))
    const databases = withComplianceDefaults(config, 'hipaa').infrastructure!.databases!

    expect(databases.main).toEqual({ engine: 'postgres', multiAZ: true })
    expect(databases.reports).toEqual({ engine: 'mysql', multiAZ: true })
    // The app's own answer wins, as with every profile default.
    expect(databases.archive).toEqual({ engine: 'postgres', multiAZ: false })
    // DynamoDB has no instances to put in two zones.
    expect(databases.sessions).toEqual({ engine: 'dynamodb' })
  })

  test('a database an environment declares is covered too', () => {
    const config = frozen(app({ main: { engine: 'postgres' } }, { main: { engine: 'postgres', instanceClass: 'db.t3.large' } }))
    const result = withComplianceDefaults(config, 'hipaa')
    expect(result.environments.production.infrastructure?.databases?.main).toEqual({ engine: 'postgres', instanceClass: 'db.t3.large', multiAZ: true })
    expect(result.environments.staging).toBe(config.environments.staging)
  })

  test('soc2 and hipaa turn CloudTrail on with profile retention unless the app opts out (stacksjs/stacks#3619)', () => {
    const base = frozen(app({ main: { engine: 'postgres' } }))
    expect(withComplianceDefaults(base, 'soc2').infrastructure?.security?.cloudtrail).toEqual({ enabled: true, logRetentionDays: 365 })
    expect(withComplianceDefaults(base, 'hipaa').infrastructure?.security?.cloudtrail).toEqual({ enabled: true, logRetentionDays: 2192 })
    // Off by default without a profile.
    expect(withComplianceDefaults(base, false).infrastructure?.security?.cloudtrail).toBeUndefined()

    // Explicit opt-out wins.
    const disabledBool = frozen(app({ main: { engine: 'postgres' } }, undefined, { cloudtrail: false }))
    expect(withComplianceDefaults(disabledBool, 'soc2').infrastructure?.security?.cloudtrail).toBe(false)
    expect(withComplianceDefaults(disabledBool, 'hipaa').infrastructure?.security?.cloudtrail).toBe(false)

    const disabledObj = frozen(app({ main: { engine: 'postgres' } }, undefined, { cloudtrail: { enabled: false } }))
    expect(withComplianceDefaults(disabledObj, 'soc2').infrastructure?.security?.cloudtrail).toEqual({ enabled: false })

    // Partial user config keeps user fields and fills missing profile defaults.
    const partial = frozen(app({ main: { engine: 'postgres' } }, undefined, { cloudtrail: { alarmEmails: ['sec@example.com'] } }))
    expect(withComplianceDefaults(partial, 'hipaa').infrastructure?.security?.cloudtrail).toEqual({
      alarmEmails: ['sec@example.com'],
      enabled: true,
      logRetentionDays: 2192,
    })

    // Shorthand `true` still receives the profile's retention (2192 under HIPAA).
    const shorthand = frozen(app({ main: { engine: 'postgres' } }, undefined, { cloudtrail: true }))
    expect(withComplianceDefaults(shorthand, 'hipaa').infrastructure?.security?.cloudtrail).toEqual({
      enabled: true,
      logRetentionDays: 2192,
    })

    // Environment-level override fills retention without touching sibling environments.
    const envOverride = frozen(app({ main: { engine: 'postgres' } }, undefined, undefined, { cloudtrail: { alarmEmails: ['prod@example.com'] } }))
    const resolved = withComplianceDefaults(envOverride, 'hipaa')
    expect(resolved.environments.production.infrastructure?.security?.cloudtrail).toEqual({
      alarmEmails: ['prod@example.com'],
      enabled: true,
      logRetentionDays: 2192,
    })
    expect(resolved.environments.staging).toBe(envOverride.environments.staging)
  })

  test('soc2 and hipaa turn GuardDuty and AWS Config on unless the app opts out (stacksjs/stacks#3620)', () => {
    const base = frozen(app({ main: { engine: 'postgres' } }))
    for (const profile of ['soc2', 'hipaa'] as const) {
      const security = withComplianceDefaults(base, profile).infrastructure?.security
      expect(security?.guardDuty).toEqual({ enabled: true })
      expect(security?.awsConfig).toEqual({ enabled: true })
    }
    expect(withComplianceDefaults(base, false).infrastructure?.security).toBeUndefined()

    // Explicit opt-out wins.
    const disabledBool = frozen(app({ main: { engine: 'postgres' } }, undefined, { guardDuty: false, awsConfig: false }))
    expect(withComplianceDefaults(disabledBool, 'soc2').infrastructure?.security?.guardDuty).toBe(false)
    expect(withComplianceDefaults(disabledBool, 'hipaa').infrastructure?.security?.awsConfig).toBe(false)

    const disabledObj = frozen(app({ main: { engine: 'postgres' } }, undefined, { guardDuty: { enabled: false }, awsConfig: { enabled: false } }))
    expect(withComplianceDefaults(disabledObj, 'soc2').infrastructure?.security?.guardDuty).toEqual({ enabled: false })
    expect(withComplianceDefaults(disabledObj, 'soc2').infrastructure?.security?.awsConfig).toEqual({ enabled: false })

    // Partial user config preserves options and sets enabled: true.
    const partial = frozen(app({ main: { engine: 'postgres' } }, undefined, {
      guardDuty: { minSeverity: 7 },
      awsConfig: { deliveryFrequency: 'Six_Hours' },
    }))
    const resolvedPartial = withComplianceDefaults(partial, 'soc2').infrastructure?.security
    expect(resolvedPartial?.guardDuty).toEqual({ minSeverity: 7, enabled: true })
    expect(resolvedPartial?.awsConfig).toEqual({ deliveryFrequency: 'Six_Hours', enabled: true })

    // Environment-level override fills enabled without touching sibling environments.
    const envOverride = frozen(app({ main: { engine: 'postgres' } }, undefined, undefined, {
      guardDuty: { alarmEmails: ['soc@example.com'] },
      awsConfig: false,
    }))
    const resolvedEnv = withComplianceDefaults(envOverride, 'soc2')
    expect(resolvedEnv.environments.production.infrastructure?.security?.guardDuty).toEqual({
      alarmEmails: ['soc@example.com'],
      enabled: true,
    })
    expect(resolvedEnv.environments.production.infrastructure?.security?.awsConfig).toBe(false)
    expect(resolvedEnv.environments.staging).toBe(envOverride.environments.staging)
  })

  test('soc2 and hipaa turn VPC flow logs and private app subnets on, and keep Hetzner SSH closed unless sshCidrs or allowSsh is set (stacksjs/stacks#3621)', () => {
    const base = frozen(app({ main: { engine: 'postgres' } }))
    expect(withComplianceDefaults(base, 'soc2').infrastructure?.network).toEqual({
      flowLogs: { enabled: true, logRetentionDays: 365 },
      privateSubnets: true,
    })
    expect(withComplianceDefaults(base, 'hipaa').infrastructure?.network).toEqual({
      flowLogs: { enabled: true, logRetentionDays: 2192 },
      privateSubnets: true,
    })
    expect(withComplianceDefaults(base, false).infrastructure?.network).toBeUndefined()

    // Explicit opt-out wins.
    const optOut = frozen(app({ main: { engine: 'postgres' } }, undefined, undefined, undefined, { flowLogs: false, privateSubnets: false }))
    expect(withComplianceDefaults(optOut, 'soc2').infrastructure?.network).toEqual({ flowLogs: false, privateSubnets: false })

    // Partial flowLogs preserves options and fills retention.
    const partial = frozen(app({ main: { engine: 'postgres' } }, undefined, undefined, undefined, { flowLogs: { trafficType: 'REJECT' } }))
    expect(withComplianceDefaults(partial, 'hipaa').infrastructure?.network).toEqual({
      flowLogs: { trafficType: 'REJECT', enabled: true, logRetentionDays: 2192 },
      privateSubnets: true,
    })

    // Hetzner under a compliance profile closes SSH unless sshCidrs or explicit allowSsh is set.
    const hetznerBase = frozen({
      project: { name: 'My App', slug: 'my-app' },
      cloud: { provider: 'hetzner' },
      environments: { production: { type: 'production' } },
      infrastructure: { compute: { size: 'small', runtime: 'bun' } },
    } as CloudConfig)
    expect(withComplianceDefaults(hetznerBase, 'soc2').infrastructure?.compute?.allowSsh).toBe(false)
    expect(withComplianceDefaults(hetznerBase, false).infrastructure?.compute?.allowSsh).toBeUndefined()

    const hetznerWithCidrs = frozen({
      ...hetznerBase,
      infrastructure: { compute: { size: 'small', runtime: 'bun', sshCidrs: ['198.51.100.7/32'] } },
    } as CloudConfig)
    expect(withComplianceDefaults(hetznerWithCidrs, 'soc2').infrastructure?.compute?.allowSsh).toBeUndefined()
  })

  test('soc2 and hipaa turn ALB WAF, access logs, and deletion protection on unless opted out (stacksjs/stacks#3622)', () => {
    const base = frozen(app({ main: { engine: 'postgres' } }))
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(withComplianceDefaults(base, profile).infrastructure?.loadBalancer).toEqual({
        waf: { enabled: true },
        accessLogs: { enabled: true },
        deletionProtection: true,
      })
    }
    expect(withComplianceDefaults(base, false).infrastructure?.loadBalancer).toBeUndefined()

    // Explicit opt-outs win.
    const optedOut = frozen(app(
      { main: { engine: 'postgres' } },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { waf: false, accessLogs: false, deletionProtection: false },
    ))
    expect(withComplianceDefaults(optedOut, 'soc2').infrastructure?.loadBalancer).toEqual({
      waf: false,
      accessLogs: false,
      deletionProtection: false,
    })

    // Disabled load balancer is left untouched.
    const disabledLb = frozen(app(
      { main: { engine: 'postgres' } },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { enabled: false },
    ))
    expect(withComplianceDefaults(disabledLb, 'soc2').infrastructure?.loadBalancer).toEqual({ enabled: false })

    // Security-level waf: { enabled: false } opts out of ALB WAF default while still enabling access logs and deletion protection.
    const securityWafOff = frozen(app({ main: { engine: 'postgres' } }, undefined, { waf: { enabled: false } }))
    expect(withComplianceDefaults(securityWafOff, 'soc2').infrastructure?.loadBalancer).toEqual({
      accessLogs: { enabled: true },
      deletionProtection: true,
    })

    // Partial accessLogs and waf preserve custom fields and fill enabled: true.
    const partial = frozen(app(
      { main: { engine: 'postgres' } },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { waf: { mode: 'count' }, accessLogs: { prefix: 'web' } },
    ))
    expect(withComplianceDefaults(partial, 'soc2').infrastructure?.loadBalancer).toEqual({
      waf: { mode: 'count', enabled: true },
      accessLogs: { prefix: 'web', enabled: true },
      deletionProtection: true,
    })
  })

  test('no profile or nothing to change returns the config itself', () => {
    const config = frozen(app({ main: { engine: 'postgres' } }))
    expect(withComplianceDefaults(config, false)).toBe(config)

    const settledSoc2 = frozen(app(
      { main: { engine: 'postgres' } },
      undefined,
      { cloudtrail: false, guardDuty: false, awsConfig: false },
      undefined,
      { flowLogs: false, privateSubnets: false },
      undefined,
      { waf: false, accessLogs: false, deletionProtection: false },
    ))
    expect(withComplianceDefaults(settledSoc2, 'soc2')).toBe(settledSoc2)

    const settledHipaa = frozen(app(
      { main: { engine: 'postgres', multiAZ: false }, sessions: { engine: 'dynamodb' } },
      undefined,
      {
        cloudtrail: { enabled: true, logRetentionDays: 2192 },
        guardDuty: { enabled: true },
        awsConfig: { enabled: true },
      },
      undefined,
      {
        flowLogs: { enabled: true, logRetentionDays: 2192 },
        privateSubnets: true,
      },
      undefined,
      {
        waf: { enabled: true },
        accessLogs: { enabled: true },
        deletionProtection: true,
      },
    ))
    expect(withComplianceDefaults(settledHipaa, 'hipaa')).toBe(settledHipaa)
  })

  test('the stack ts-cloud builds from it has Multi-AZ under hipaa and CloudTrail, GuardDuty, AWS Config, VPC flow logs, and private subnets under soc2/hipaa', () => {
    const synth = (config: CloudConfig) =>
      JSON.parse(new InfrastructureGenerator({ config, environment: 'production' }).generate().toJSON())

    const rdsMultiAz = (template: any) => {
      const instances = Object.values(template.Resources).filter((resource: any) => resource.Type === 'AWS::RDS::DBInstance') as any[]
      expect(instances).toHaveLength(1)
      return instances[0].Properties.MultiAZ
    }
    const countType = (template: any, type: string) =>
      Object.values(template.Resources).filter((resource: any) => resource.Type === type).length

    const noProfile = synth(withComplianceDefaults(app({ main: { engine: 'postgres' } }), false))
    expect(rdsMultiAz(noProfile)).toBe(false)
    expect(countType(noProfile, 'AWS::CloudTrail::Trail')).toBe(0)
    expect(countType(noProfile, 'AWS::CloudWatch::Alarm')).toBe(0)
    expect(countType(noProfile, 'AWS::GuardDuty::Detector')).toBe(0)
    expect(countType(noProfile, 'AWS::Config::ConfigurationRecorder')).toBe(0)
    expect(countType(noProfile, 'AWS::Config::DeliveryChannel')).toBe(0)
    expect(countType(noProfile, 'AWS::EC2::FlowLog')).toBe(0)
    expect(countType(noProfile, 'AWS::EC2::NatGateway')).toBe(0)
    expect(countType(noProfile, 'AWS::WAFv2::WebACL')).toBe(0)
    expect(countType(noProfile, 'AWS::WAFv2::WebACLAssociation')).toBe(0)

    const soc2 = synth(withComplianceDefaults(app({ main: { engine: 'postgres' } }), 'soc2'))
    expect(rdsMultiAz(soc2)).toBe(false)
    expect(countType(soc2, 'AWS::CloudTrail::Trail')).toBe(1)
    expect(countType(soc2, 'AWS::Logs::MetricFilter')).toBe(14)
    expect(countType(soc2, 'AWS::CloudWatch::Alarm')).toBe(14)
    expect(countType(soc2, 'AWS::GuardDuty::Detector')).toBe(1)
    expect(countType(soc2, 'AWS::Config::ConfigurationRecorder')).toBe(1)
    expect(countType(soc2, 'AWS::Config::DeliveryChannel')).toBe(1)
    expect(countType(soc2, 'AWS::EC2::FlowLog')).toBe(1)
    expect(countType(soc2, 'AWS::EC2::NatGateway')).toBe(1)
    expect(countType(soc2, 'AWS::WAFv2::WebACL')).toBe(1)
    expect(countType(soc2, 'AWS::WAFv2::WebACLAssociation')).toBe(1)
    expect(countType(soc2, 'AWS::Events::Rule')).toBe(2)
    expect(countType(soc2, 'AWS::KMS::Key')).toBe(1)
    expect(countType(soc2, 'AWS::SNS::Topic')).toBe(1)
    const soc2Ecs = Object.values(soc2.Resources).find((r: any) => r.Type === 'AWS::ECS::Service') as any
    expect(soc2Ecs?.Properties?.NetworkConfiguration?.AwsvpcConfiguration?.AssignPublicIp).toBe('DISABLED')
    const soc2Alb = Object.values(soc2.Resources).find((r: any) => r.Type === 'AWS::ElasticLoadBalancingV2::LoadBalancer') as any
    const soc2AlbAttrs: Array<{ Key: string, Value: unknown }> = soc2Alb?.Properties?.LoadBalancerAttributes ?? []
    expect(soc2AlbAttrs.find(a => a.Key === 'deletion_protection.enabled')?.Value).toBe('true')
    expect(soc2AlbAttrs.find(a => a.Key === 'access_logs.s3.enabled')?.Value).toBe('true')

    const hipaa = synth(withComplianceDefaults(app({ main: { engine: 'postgres' } }), 'hipaa'))
    expect(rdsMultiAz(hipaa)).toBe(true)
    expect(countType(hipaa, 'AWS::CloudTrail::Trail')).toBe(1)
    expect(countType(hipaa, 'AWS::GuardDuty::Detector')).toBe(1)
    expect(countType(hipaa, 'AWS::Config::ConfigurationRecorder')).toBe(1)
    expect(countType(hipaa, 'AWS::Config::DeliveryChannel')).toBe(1)
    expect(countType(hipaa, 'AWS::EC2::FlowLog')).toBe(1)
    expect(countType(hipaa, 'AWS::WAFv2::WebACL')).toBe(1)
    expect(countType(hipaa, 'AWS::WAFv2::WebACLAssociation')).toBe(1)
    const logGroups = Object.values(hipaa.Resources).filter((resource: any) => resource.Type === 'AWS::Logs::LogGroup') as any[]
    const trailLogGroup = logGroups.find(group => String(group.Properties?.LogGroupName ?? '').includes('cloudtrail'))
    const flowLogGroup = logGroups.find(group => String(group.Properties?.LogGroupName ?? '').includes('flow-logs'))
    expect(trailLogGroup?.Properties?.RetentionInDays).toBe(2192)
    expect(flowLogGroup?.Properties?.RetentionInDays).toBe(2192)
  })
})

describe('every place Stacks builds a stack applies the profile', () => {
  test('each file that constructs an InfrastructureGenerator passes its config through withComplianceDefaults', () => {
    const root = resolve(import.meta.dir, '../../../../..')
    const grep = Bun.spawnSync({ cmd: ['git', 'grep', '-l', 'new InfrastructureGenerator(', '--', '*.ts'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    expect(grep.exitCode, grep.stderr.toString()).toBe(0)

    const sites = grep.stdout.toString().trim().split('\n').filter(file => !/(^|\/)(tests?|dist)\//.test(file) && !file.endsWith('.test.ts'))
    // The deploy action, `buddy cloud --diff`, the Cloud class, and the older
    // deploy entry points. Fewer means the search no longer finds them.
    expect(sites.length).toBeGreaterThanOrEqual(6)

    for (const file of sites) {
      const source = readFileSync(resolve(root, file), 'utf8')
      const constructed = source.match(/new InfrastructureGenerator\(/g)?.length ?? 0
      const applied = source.match(/new InfrastructureGenerator\(\{\s*config: withComplianceDefaults\(/g)?.length ?? 0
      expect([file, applied]).toEqual([file, constructed])
    }
  })
})
