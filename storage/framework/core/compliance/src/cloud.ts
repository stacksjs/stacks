/**
 * CloudFormation template compliance checks for `buddy compliance:check --cloud`
 * (stacksjs/stacks#3619, stacksjs/stacks#3620, stacksjs/stacks#3621, stacksjs/stacks#3622).
 *
 * Inspects a synthesized AWS CloudFormation template (plain JSON) rather than
 * re-reading `config/cloud.ts`, so the check proves what CloudFormation will
 * actually create: multi-region log-validated KMS-encrypted CloudTrail
 * delivered to CloudWatch Logs, retained/versioned/logged S3 storage, an
 * SSE-S3 access-logs bucket, TLS-only bucket policies, all 14 CIS AWS
 * Foundations metric filters and alarms, GuardDuty threat detection with
 * alert routing, and AWS Config recording with a hardened delivery channel.
 */
import type { ComplianceCheck, ComplianceFinding, ComplianceStandard } from './types'
import { COMPLIANCE_PROFILES } from '@stacksjs/config'
import { STANDARD_NAMES } from './checks'

interface CfPolicyStatement {
  Effect?: unknown
  Action?: unknown
  Principal?: { Service?: unknown, AWS?: unknown }
  Condition?: { Bool?: Record<string, unknown> }
}

interface CfIngressRule {
  IpProtocol?: unknown
  FromPort?: unknown
  ToPort?: unknown
  CidrIp?: unknown
  CidrIpv6?: unknown
}

interface CfLoadBalancerAttribute {
  Key?: unknown
  Value?: unknown
}

interface CfWafRule {
  Statement?: {
    ManagedRuleGroupStatement?: {
      VendorName?: unknown
      Name?: unknown
    }
  }
  OverrideAction?: unknown
}

interface CfProperties {
  BucketName?: unknown
  PublicAccessBlockConfiguration?: {
    BlockPublicAcls?: unknown
    BlockPublicPolicy?: unknown
    IgnorePublicAcls?: unknown
    RestrictPublicBuckets?: unknown
  }
  BucketEncryption?: {
    ServerSideEncryptionConfiguration?: Array<{
      ServerSideEncryptionByDefault?: { SSEAlgorithm?: unknown }
    }>
  }
  Bucket?: unknown
  PolicyDocument?: { Statement?: CfPolicyStatement[] }
  IsLogging?: unknown
  IsMultiRegionTrail?: unknown
  IncludeGlobalServiceEvents?: unknown
  EnableLogFileValidation?: unknown
  KMSKeyId?: unknown
  EnableKeyRotation?: unknown
  CloudWatchLogsLogGroupArn?: unknown
  CloudWatchLogsRoleArn?: unknown
  KmsKeyId?: unknown
  RetentionInDays?: unknown
  S3BucketName?: unknown
  VersioningConfiguration?: { Status?: unknown }
  LoggingConfiguration?: { DestinationBucketName?: unknown }
  LogGroupName?: unknown
  MetricTransformations?: Array<{ MetricName?: unknown, MetricNamespace?: unknown }>
  AlarmActions?: unknown[]
  MetricName?: unknown
  Namespace?: unknown
  KmsMasterKeyId?: unknown
  Topics?: unknown[]
  Enable?: unknown
  FindingPublishingFrequency?: unknown
  State?: unknown
  EventPattern?: { source?: unknown, 'detail-type'?: unknown }
  Targets?: unknown
  RoleARN?: unknown
  RecordingGroup?: { AllSupported?: unknown, IncludeGlobalResourceTypes?: unknown }
  S3KmsKeyArn?: unknown
  ResourceType?: unknown
  ResourceId?: unknown
  TrafficType?: unknown
  LogDestinationType?: unknown
  DeliverLogsPermissionArn?: unknown
  GatewayId?: unknown
  RouteTableId?: unknown
  SubnetId?: unknown
  MapPublicIpOnLaunch?: unknown
  NetworkConfiguration?: {
    AwsvpcConfiguration?: {
      AssignPublicIp?: unknown
      Subnets?: unknown[]
    }
  }
  SubnetIds?: unknown[]
  PubliclyAccessible?: unknown
  SecurityGroupIngress?: CfIngressRule[]
  IpProtocol?: unknown
  FromPort?: unknown
  ToPort?: unknown
  CidrIp?: unknown
  CidrIpv6?: unknown
  Type?: unknown
  LoadBalancerAttributes?: CfLoadBalancerAttribute[]
  ResourceArn?: unknown
  WebACLArn?: unknown
  Scope?: unknown
  Rules?: CfWafRule[]
  [key: string]: unknown
}

/** Plain CloudFormation resource entry inside a synthesized template. */
interface CfResource {
  Type?: string
  DeletionPolicy?: string
  UpdateReplacePolicy?: string
  Properties?: CfProperties
}

interface CfTemplate {
  Resources?: Record<string, CfResource>
}

/**
 * The 14 canonical CIS AWS Foundations Benchmark / AWS Security Hub
 * CloudWatch.1 through CloudWatch.14 alarms expected on the CloudTrail log group.
 */
export const REQUIRED_CIS_CLOUDTRAIL_CONTROLS: readonly {
  readonly id: string
  readonly cis: string
  readonly metricName: string
  readonly title: string
}[] = [
  { id: 'root-account-usage', cis: 'CloudWatch.1', metricName: 'RootAccountUsage', title: 'Root account usage' },
  { id: 'unauthorized-api-calls', cis: 'CloudWatch.2', metricName: 'UnauthorizedAPICalls', title: 'Unauthorized API calls' },
  { id: 'console-signin-without-mfa', cis: 'CloudWatch.3', metricName: 'ConsoleSignInWithoutMFA', title: 'Console sign-in without MFA' },
  { id: 'iam-policy-changes', cis: 'CloudWatch.4', metricName: 'IAMPolicyChanges', title: 'IAM policy changes' },
  { id: 'cloudtrail-config-changes', cis: 'CloudWatch.5', metricName: 'CloudTrailChanges', title: 'CloudTrail configuration changes' },
  { id: 'console-auth-failures', cis: 'CloudWatch.6', metricName: 'ConsoleAuthenticationFailures', title: 'Console authentication failures' },
  { id: 'kms-key-disable-or-delete', cis: 'CloudWatch.7', metricName: 'DisablingOrScheduledDeletionOfCMK', title: 'CMK disabled or scheduled for deletion' },
  { id: 's3-bucket-policy-changes', cis: 'CloudWatch.8', metricName: 'S3BucketPolicyChanges', title: 'S3 bucket policy changes' },
  { id: 'aws-config-changes', cis: 'CloudWatch.9', metricName: 'AWSConfigChanges', title: 'AWS Config changes' },
  { id: 'security-group-changes', cis: 'CloudWatch.10', metricName: 'SecurityGroupChanges', title: 'Security group changes' },
  { id: 'nacl-changes', cis: 'CloudWatch.11', metricName: 'NetworkACLChanges', title: 'Network ACL changes' },
  { id: 'network-gateway-changes', cis: 'CloudWatch.12', metricName: 'NetworkGatewayChanges', title: 'Network gateway changes' },
  { id: 'route-table-changes', cis: 'CloudWatch.13', metricName: 'RouteTableChanges', title: 'Route table changes' },
  { id: 'vpc-changes', cis: 'CloudWatch.14', metricName: 'VPCChanges', title: 'VPC changes' },
]

function pass(detail: string): ComplianceFinding {
  return { status: 'pass', detail, fix: null }
}

function fail(detail: string, fix: string): ComplianceFinding {
  return { status: 'fail', detail, fix }
}

function resourcesOf(template: CfTemplate | undefined, type: string): Array<[string, CfResource]> {
  const resources = template?.Resources
  if (!resources || typeof resources !== 'object')
    return []

  return Object.entries(resources).filter(([, res]) => res?.Type === type)
}

/** Extract a referenced logical ID from `{ Ref: id }` or `{ 'Fn::GetAtt': [id, attr] }`. */
function referencedLogicalId(value: unknown): string | null {
  if (!value || typeof value !== 'object')
    return null

  const record = value as Record<string, unknown>
  if (typeof record.Ref === 'string')
    return record.Ref
  if (Array.isArray(record['Fn::GetAtt']) && typeof record['Fn::GetAtt'][0] === 'string')
    return record['Fn::GetAtt'][0]
  if (typeof record['Fn::GetAtt'] === 'string')
    return record['Fn::GetAtt'].split('.')[0] ?? null

  return null
}

function findBucket(template: CfTemplate, refValue: unknown): [string, CfResource] | null {
  const buckets = resourcesOf(template, 'AWS::S3::Bucket')
  const logicalId = referencedLogicalId(refValue)

  if (logicalId) {
    const found = buckets.find(([id]) => id === logicalId)
    if (found) return found
  }

  if (typeof refValue === 'string') {
    const found = buckets.find(([, res]) => res.Properties?.BucketName === refValue)
    if (found) return found
  }

  return null
}

function findLogGroup(template: CfTemplate, arnValue: unknown): [string, CfResource] | null {
  const groups = resourcesOf(template, 'AWS::Logs::LogGroup')
  const logicalId = referencedLogicalId(arnValue)

  if (logicalId) {
    const found = groups.find(([id]) => id === logicalId)
    if (found) return found
  }

  return null
}

function hasAllPublicAccessBlocked(bucket: CfResource): boolean {
  const block = bucket.Properties?.PublicAccessBlockConfiguration
  return Boolean(
    block
    && block.BlockPublicAcls === true
    && block.BlockPublicPolicy === true
    && block.IgnorePublicAcls === true
    && block.RestrictPublicBuckets === true,
  )
}

function bucketSseAlgorithm(bucket: CfResource): string | null {
  const rules = bucket.Properties?.BucketEncryption?.ServerSideEncryptionConfiguration
  if (!Array.isArray(rules) || rules.length === 0)
    return null

  const alg = rules[0]?.ServerSideEncryptionByDefault?.SSEAlgorithm
  return typeof alg === 'string' ? alg : null
}

function hasTlsOnlyBucketPolicy(template: CfTemplate, bucketId: string, bucketName: unknown): boolean {
  const policies = resourcesOf(template, 'AWS::S3::BucketPolicy')

  for (const [, policy] of policies) {
    const target = policy.Properties?.Bucket
    const targetId = referencedLogicalId(target)
    const matchesBucket = targetId === bucketId || (typeof target === 'string' && typeof bucketName === 'string' && target === bucketName)
    if (!matchesBucket) continue

    const statements = policy.Properties?.PolicyDocument?.Statement
    if (!Array.isArray(statements)) continue

    for (const stmt of statements) {
      if (stmt?.Effect !== 'Deny') continue

      const secureTransport = stmt?.Condition?.Bool?.['aws:SecureTransport']
      if (secureTransport === 'false' || secureTransport === false)
        return true
    }
  }

  return false
}

function isRetained(resource: CfResource): boolean {
  return resource.DeletionPolicy === 'Retain' && resource.UpdateReplacePolicy === 'Retain'
}

/** Check CloudTrail trail, KMS encryption, CloudWatch Logs delivery, and S3 bucket hardening. */
export function evaluateCloudTrailTemplate(template: CfTemplate | undefined, profile: ComplianceStandard): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.security.cloudtrail: true` in config/cloud.ts.'
  const trails = resourcesOf(template, 'AWS::CloudTrail::Trail')
  if (!template || trails.length === 0) {
    return fail('The synthesized CloudFormation stack has no AWS::CloudTrail::Trail resource.', enableFix)
  }

  const [, trail] = trails[0]!
  const props = trail.Properties ?? {}
  const problems: string[] = []

  if (props.IsLogging !== true)
    problems.push('trail does not set IsLogging: true')
  if (props.IsMultiRegionTrail !== true)
    problems.push('trail is not multi-region (IsMultiRegionTrail)')
  if (props.IncludeGlobalServiceEvents !== true)
    problems.push('trail does not record global service events (IncludeGlobalServiceEvents)')
  if (props.EnableLogFileValidation !== true)
    problems.push('trail does not enable log file validation (EnableLogFileValidation)')

  if (!props.KMSKeyId) {
    problems.push('trail is not encrypted with a KMS key (KMSKeyId)')
  }
  else {
    const kmsId = referencedLogicalId(props.KMSKeyId)

    if (kmsId) {
      const kmsKey = template.Resources?.[kmsId]
      if (kmsKey?.Type === 'AWS::KMS::Key' && kmsKey.Properties?.EnableKeyRotation !== true)
        problems.push('trail KMS key does not enable annual key rotation (EnableKeyRotation)')
    }
  }

  const minimumRetention = COMPLIANCE_PROFILES[profile].cloudTrailLogRetentionDays
  let retentionNote = 'kept indefinitely'

  if (!props.CloudWatchLogsLogGroupArn || !props.CloudWatchLogsRoleArn) {
    problems.push('trail does not deliver to CloudWatch Logs (CloudWatchLogsLogGroupArn / CloudWatchLogsRoleArn)')
  }
  else {
    const logGroupEntry = findLogGroup(template, props.CloudWatchLogsLogGroupArn)

    if (!logGroupEntry) {
      problems.push('trail CloudWatch Logs group resource is missing from the template')
    }
    else {
      const [, logGroup] = logGroupEntry
      if (!logGroup.Properties?.KmsKeyId)
        problems.push('CloudTrail log group is not KMS-encrypted')
      if (logGroup.DeletionPolicy !== 'Retain')
        problems.push('CloudTrail log group is not retained on stack delete')
      const retention = logGroup.Properties?.RetentionInDays

      if (retention !== undefined) {
        if (typeof retention !== 'number' || retention < minimumRetention)
          problems.push(`CloudTrail log group retains logs for ${retention} days; ${STANDARD_NAMES[profile]} asks for at least ${minimumRetention}`)
        else
          retentionNote = `retained ${retention} days`
      }
    }
  }

  const trailBucketEntry = findBucket(template, props.S3BucketName)

  if (!trailBucketEntry) {
    problems.push('trail S3 bucket resource is missing from the template')
  }
  else {
    const [trailBucketId, trailBucket] = trailBucketEntry
    if (trailBucket.Properties?.VersioningConfiguration?.Status !== 'Enabled')
      problems.push('trail S3 bucket does not enable versioning')
    if (!isRetained(trailBucket))
      problems.push('trail S3 bucket is not retained on stack delete and replace')
    if (!hasAllPublicAccessBlocked(trailBucket))
      problems.push('trail S3 bucket does not block all public access')
    if (bucketSseAlgorithm(trailBucket) !== 'aws:kms')
      problems.push('trail S3 bucket does not use KMS encryption (aws:kms)')
    if (!hasTlsOnlyBucketPolicy(template, trailBucketId, trailBucket.Properties?.BucketName))
      problems.push('trail S3 bucket policy does not deny insecure HTTP transport')

    const destination = trailBucket.Properties?.LoggingConfiguration?.DestinationBucketName

    if (!destination) {
      problems.push('trail S3 bucket does not enable server access logging')
    }
    else {
      const accessBucketEntry = findBucket(template, destination)

      if (!accessBucketEntry) {
        problems.push('trail server access-logs bucket resource is missing from the template')
      }
      else {
        const [accessBucketId, accessBucket] = accessBucketEntry
        if (bucketSseAlgorithm(accessBucket) !== 'AES256')
          problems.push('trail access-logs bucket must use SSE-S3 (AES256) so S3 server access logs can be delivered')
        if (!isRetained(accessBucket))
          problems.push('trail access-logs bucket is not retained on stack delete and replace')
        if (!hasAllPublicAccessBlocked(accessBucket))
          problems.push('trail access-logs bucket does not block all public access')
        if (!hasTlsOnlyBucketPolicy(template, accessBucketId, accessBucket.Properties?.BucketName))
          problems.push('trail access-logs bucket policy does not deny insecure HTTP transport')
      }
    }
  }

  if (problems.length > 0) {
    return fail(
      `CloudTrail stack gaps: ${problems.join('; ')}.`,
      'Use `infrastructure.security.cloudtrail` (enabled automatically by a compliance profile) with a CloudWatch Logs retention of at least ' + `${minimumRetention} days.`,
    )
  }

  return pass(`Multi-region, log-validated, KMS-encrypted CloudTrail delivers to KMS-encrypted CloudWatch Logs (${retentionNote}), backed by a retained, versioned, KMS-encrypted, TLS-only trail bucket with server access logging to a retained SSE-S3 bucket.`)
}

/** Check all 14 CIS AWS Foundations metric filters and alarms on the CloudTrail log group. */
export function evaluateCisAlarmsTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.security.cloudtrail: true` in config/cloud.ts.'
  const trails = resourcesOf(template, 'AWS::CloudTrail::Trail')
  if (!template || trails.length === 0) {
    return fail('No CloudTrail trail is present in the synthesized template, so none of the 14 CIS alarms can fire.', enableFix)
  }

  const [, trail] = trails[0]!
  const logGroupEntry = findLogGroup(template, trail.Properties?.CloudWatchLogsLogGroupArn)
  if (!logGroupEntry) {
    return fail('CloudTrail does not deliver to a CloudWatch Logs group in the synthesized template, so none of the 14 CIS metric filters can watch it.', enableFix)
  }

  const [logGroupId, logGroup] = logGroupEntry
  const logGroupName = logGroup.Properties?.LogGroupName

  // Collect metric filters bound to the trail's log group.
  const metricFilters = resourcesOf(template, 'AWS::Logs::MetricFilter').filter(([, res]) => {
    const target = res.Properties?.LogGroupName
    return referencedLogicalId(target) === logGroupId || (typeof target === 'string' && typeof logGroupName === 'string' && target === logGroupName)
  })

  const filteredMetrics = new Set<string>()

  for (const [, filter] of metricFilters) {
    const transforms = filter.Properties?.MetricTransformations
    if (!Array.isArray(transforms)) continue

    for (const t of transforms) {
      if (typeof t?.MetricName === 'string' && typeof t?.MetricNamespace === 'string')
        filteredMetrics.add(`${t.MetricNamespace}/${t.MetricName}`)
    }
  }

  // Collect CloudWatch alarms with at least one AlarmAction, and check in-stack SNS topics for KMS encryption.
  const alarms = resourcesOf(template, 'AWS::CloudWatch::Alarm')
  const alarmedMetrics = new Set<string>()
  const unencryptedTopics = new Set<string>()

  for (const [, alarm] of alarms) {
    const actions = alarm.Properties?.AlarmActions
    if (!Array.isArray(actions) || actions.length === 0) continue

    const metricName = alarm.Properties?.MetricName
    const namespace = alarm.Properties?.Namespace
    if (typeof metricName === 'string' && typeof namespace === 'string')
      alarmedMetrics.add(`${namespace}/${metricName}`)

    for (const action of actions) {
      const topicId = referencedLogicalId(action)

      if (topicId) {
        const topic = template.Resources?.[topicId]
        if (topic?.Type === 'AWS::SNS::Topic' && !topic.Properties?.KmsMasterKeyId)
          unencryptedTopics.add(topicId)
      }
    }
  }

  const missingFilters: string[] = []
  const missingAlarms: string[] = []

  for (const control of REQUIRED_CIS_CLOUDTRAIL_CONTROLS) {
    const hasFilter = [...filteredMetrics].some(key => key.endsWith(`/${control.metricName}`))
    const hasAlarm = [...alarmedMetrics].some(key => key.endsWith(`/${control.metricName}`))
    if (!hasFilter) missingFilters.push(`${control.cis} (${control.id})`)
    if (!hasAlarm) missingAlarms.push(`${control.cis} (${control.id})`)
  }

  const problems: string[] = []
  if (missingFilters.length > 0)
    problems.push(`missing metric filters on the CloudTrail log group: ${missingFilters.join(', ')}`)
  if (missingAlarms.length > 0)
    problems.push(`missing CloudWatch alarms with alert actions: ${missingAlarms.join(', ')}`)
  if (unencryptedTopics.size > 0)
    problems.push(`alert SNS topic(s) lack KMS encryption: ${[...unencryptedTopics].join(', ')}`)

  if (problems.length > 0) {
    return fail(
      `CIS CloudTrail alarm gaps: ${problems.join('; ')}.`,
      enableFix,
    )
  }

  return pass('All 14 CIS AWS Foundations metric filters and alarms (CloudWatch.1 through CloudWatch.14) watch the CloudTrail log group and notify an alert channel.')
}

function hasEventBridgePublishTopicPolicy(template: CfTemplate, topicId: string): boolean {
  const policies = resourcesOf(template, 'AWS::SNS::TopicPolicy')

  for (const [, policy] of policies) {
    const topics = policy.Properties?.Topics
    if (!Array.isArray(topics)) continue

    const matchesTopic = topics.some(target => referencedLogicalId(target) === topicId)
    if (!matchesTopic) continue

    const statements = policy.Properties?.PolicyDocument?.Statement
    if (!Array.isArray(statements)) continue

    for (const stmt of statements) {
      if (stmt?.Effect !== 'Allow') continue

      const service = stmt?.Principal?.Service
      const allowsEvents = service === 'events.amazonaws.com'
        || (Array.isArray(service) && service.includes('events.amazonaws.com'))
      const action = stmt?.Action
      const allowsPublish = action === 'sns:Publish'
        || (Array.isArray(action) && action.includes('sns:Publish'))
      if (allowsEvents && allowsPublish)
        return true
    }
  }

  return false
}

function checkAlertTargets(template: CfTemplate, targets: unknown, label: string, problems: string[]): void {
  if (!Array.isArray(targets) || targets.length === 0) {
    problems.push(`${label} EventBridge rule has no alert targets`)
    return
  }

  for (const target of targets) {
    const arn = (target as Record<string, unknown> | null)?.Arn
    const topicId = referencedLogicalId(arn)
    if (!topicId) continue

    const topic = template.Resources?.[topicId]
    if (topic?.Type !== 'AWS::SNS::Topic') continue

    if (!topic.Properties?.KmsMasterKeyId)
      problems.push(`alert SNS topic ${topicId} lacks KMS encryption`)
    if (!hasEventBridgePublishTopicPolicy(template, topicId))
      problems.push(`alert SNS topic ${topicId} lacks an AWS::SNS::TopicPolicy allowing events.amazonaws.com to publish`)
  }
}

/** Check GuardDuty detector and EventBridge finding alert routing. */
export function evaluateGuardDutyTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.security.guardDuty: true` in config/cloud.ts.'
  const detectors = resourcesOf(template, 'AWS::GuardDuty::Detector')
  if (!template || detectors.length === 0) {
    return fail('The synthesized CloudFormation stack has no AWS::GuardDuty::Detector resource.', enableFix)
  }

  const [, detector] = detectors[0]!
  const props = detector.Properties ?? {}
  const problems: string[] = []

  if (props.Enable !== true)
    problems.push('GuardDuty detector does not set Enable: true')

  const validFrequencies = new Set(['FIFTEEN_MINUTES', 'ONE_HOUR', 'SIX_HOURS'])
  if (props.FindingPublishingFrequency !== undefined && (typeof props.FindingPublishingFrequency !== 'string' || !validFrequencies.has(props.FindingPublishingFrequency)))
    problems.push(`GuardDuty detector has an unexpected FindingPublishingFrequency (${props.FindingPublishingFrequency})`)

  const rules = resourcesOf(template, 'AWS::Events::Rule').filter(([, rule]) => {
    if (rule.Properties?.State === 'DISABLED') return false

    const pattern = rule.Properties?.EventPattern
    const sources = pattern?.source
    const detailTypes = pattern?.['detail-type']
    const matchesSource = Array.isArray(sources) && sources.includes('aws.guardduty')
    const matchesDetail = !detailTypes || (Array.isArray(detailTypes) && detailTypes.includes('GuardDuty Finding'))
    return matchesSource && matchesDetail
  })

  if (rules.length === 0) {
    problems.push('no enabled EventBridge rule routes aws.guardduty findings to an alert channel')
  }
  else {
    checkAlertTargets(template, rules[0]![1].Properties?.Targets, 'GuardDuty', problems)
  }

  if (problems.length > 0) {
    return fail(`GuardDuty stack gaps: ${problems.join('; ')}.`, enableFix)
  }

  const freq = typeof props.FindingPublishingFrequency === 'string' ? props.FindingPublishingFrequency : 'default cadence'
  return pass(`GuardDuty detector is enabled (${freq}) with findings routed via EventBridge to a KMS-encrypted alert channel.`)
}

/** Check AWS Config recorder, hardened delivery channel, and NON_COMPLIANT finding alert routing. */
export function evaluateAwsConfigTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.security.awsConfig: true` in config/cloud.ts.'
  const recorders = resourcesOf(template, 'AWS::Config::ConfigurationRecorder')
  if (!template || recorders.length === 0) {
    return fail('The synthesized CloudFormation stack has no AWS::Config::ConfigurationRecorder resource.', enableFix)
  }

  const [, recorder] = recorders[0]!
  const recorderProps = recorder.Properties ?? {}
  const problems: string[] = []

  if (!recorderProps.RoleARN)
    problems.push('AWS Config recorder has no RoleARN')
  if (recorderProps.RecordingGroup?.AllSupported !== true)
    problems.push('AWS Config recorder does not record all supported resource types (AllSupported)')
  if (recorderProps.RecordingGroup?.IncludeGlobalResourceTypes !== true)
    problems.push('AWS Config recorder does not record global resource types (IncludeGlobalResourceTypes)')

  const channels = resourcesOf(template, 'AWS::Config::DeliveryChannel')

  if (channels.length === 0) {
    problems.push('the synthesized template has no AWS::Config::DeliveryChannel resource')
  }
  else {
    const [, channel] = channels[0]!
    const channelProps = channel.Properties ?? {}
    if (!channelProps.S3KmsKeyArn)
      problems.push('AWS Config delivery channel does not encrypt deliveries with KMS (S3KmsKeyArn)')

    const configBucketEntry = findBucket(template, channelProps.S3BucketName)

    if (!configBucketEntry) {
      problems.push('AWS Config delivery S3 bucket resource is missing from the template')
    }
    else {
      const [configBucketId, configBucket] = configBucketEntry
      if (configBucket.Properties?.VersioningConfiguration?.Status !== 'Enabled')
        problems.push('AWS Config delivery bucket does not enable versioning')
      if (!isRetained(configBucket))
        problems.push('AWS Config delivery bucket is not retained on stack delete and replace')
      if (!hasAllPublicAccessBlocked(configBucket))
        problems.push('AWS Config delivery bucket does not block all public access')
      if (bucketSseAlgorithm(configBucket) !== 'aws:kms')
        problems.push('AWS Config delivery bucket does not use KMS encryption (aws:kms)')
      if (!hasTlsOnlyBucketPolicy(template, configBucketId, configBucket.Properties?.BucketName))
        problems.push('AWS Config delivery bucket policy does not deny insecure HTTP transport')

      const destination = configBucket.Properties?.LoggingConfiguration?.DestinationBucketName

      if (!destination) {
        problems.push('AWS Config delivery bucket does not enable server access logging')
      }
      else {
        const accessBucketEntry = findBucket(template, destination)

        if (!accessBucketEntry) {
          problems.push('AWS Config server access-logs bucket resource is missing from the template')
        }
        else {
          const [accessBucketId, accessBucket] = accessBucketEntry
          if (bucketSseAlgorithm(accessBucket) !== 'AES256')
            problems.push('AWS Config access-logs bucket must use SSE-S3 (AES256) so S3 server access logs can be delivered')
          if (!isRetained(accessBucket))
            problems.push('AWS Config access-logs bucket is not retained on stack delete and replace')
          if (!hasAllPublicAccessBlocked(accessBucket))
            problems.push('AWS Config access-logs bucket does not block all public access')
          if (!hasTlsOnlyBucketPolicy(template, accessBucketId, accessBucket.Properties?.BucketName))
            problems.push('AWS Config access-logs bucket policy does not deny insecure HTTP transport')
        }
      }
    }
  }

  const rules = resourcesOf(template, 'AWS::Events::Rule').filter(([, rule]) => {
    if (rule.Properties?.State === 'DISABLED') return false

    const pattern = rule.Properties?.EventPattern
    const sources = pattern?.source
    return Array.isArray(sources) && sources.includes('aws.config')
  })

  if (rules.length === 0) {
    problems.push('no enabled EventBridge rule routes aws.config findings to an alert channel')
  }
  else {
    checkAlertTargets(template, rules[0]![1].Properties?.Targets, 'AWS Config', problems)
  }

  if (problems.length > 0) {
    return fail(`AWS Config stack gaps: ${problems.join('; ')}.`, enableFix)
  }

  return pass('AWS Config records all supported and global resources to a retained, versioned, KMS-encrypted, TLS-only, access-logged S3 delivery channel and routes NON_COMPLIANT findings to an alert channel.')
}

/** Check VPC Flow Logs to KMS-encrypted, retained CloudWatch Logs. */
export function evaluateVpcFlowLogsTemplate(template: CfTemplate | undefined, profile: ComplianceStandard): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.network.flowLogs: true` in config/cloud.ts.'
  const vpcs = resourcesOf(template, 'AWS::EC2::VPC')
  if (!template || vpcs.length === 0) {
    return pass('The synthesized CloudFormation stack defines no VPC, so VPC flow logs do not apply.')
  }

  const vpcIds = new Set(vpcs.map(([id]) => id))
  const flowLogs = resourcesOf(template, 'AWS::EC2::FlowLog').filter(([, fl]) => {
    if (fl.Properties?.ResourceType !== 'VPC') return false

    const refId = referencedLogicalId(fl.Properties?.ResourceId)
    return refId !== null && vpcIds.has(refId)
  })

  if (flowLogs.length === 0) {
    return fail('The synthesized CloudFormation stack defines a VPC with no AWS::EC2::FlowLog resource.', enableFix)
  }

  const [, flowLog] = flowLogs[0]!
  const props = flowLog.Properties ?? {}
  const problems: string[] = []
  const minimumRetention = COMPLIANCE_PROFILES[profile].vpcFlowLogRetentionDays
  let retentionNote = 'kept indefinitely'

  if (props.TrafficType !== 'ALL' && props.TrafficType !== 'REJECT')
    problems.push(`VPC flow log TrafficType must be ALL or REJECT (got ${JSON.stringify(props.TrafficType)})`)

  if (props.LogDestinationType === 'cloud-watch-logs' || !props.LogDestinationType) {
    if (!props.DeliverLogsPermissionArn)
      problems.push('VPC flow log has no DeliverLogsPermissionArn IAM role')
    const logGroupEntry = findLogGroup(template, props.LogGroupName)

    if (!logGroupEntry) {
      problems.push('VPC flow log CloudWatch Logs group resource is missing from the template')
    }
    else {
      const [, logGroup] = logGroupEntry
      if (!logGroup.Properties?.KmsKeyId)
        problems.push('VPC flow log CloudWatch Logs group is not KMS-encrypted')
      if (logGroup.DeletionPolicy !== 'Retain')
        problems.push('VPC flow log CloudWatch Logs group is not retained on stack delete')
      const retention = logGroup.Properties?.RetentionInDays

      if (retention !== undefined) {
        if (typeof retention !== 'number' || retention < minimumRetention)
          problems.push(`VPC flow log group retains logs for ${retention} days; ${STANDARD_NAMES[profile]} asks for at least ${minimumRetention}`)
        else
          retentionNote = `retained ${retention} days`
      }
    }
  }

  if (problems.length > 0) {
    return fail(`VPC flow log stack gaps: ${problems.join('; ')}.`, enableFix)
  }

  return pass(`VPC flow logs capture ${props.TrafficType} traffic to KMS-encrypted, retained CloudWatch Logs (${retentionNote}).`)
}

/** Identify private subnets (MapPublicIpOnLaunch !== true and no default route to an InternetGateway). */
function privateSubnetIds(template: CfTemplate): Set<string> {
  const igwIds = new Set(resourcesOf(template, 'AWS::EC2::InternetGateway').map(([id]) => id))
  const publicRouteTables = new Set<string>()

  for (const [, route] of resourcesOf(template, 'AWS::EC2::Route')) {
    const gwId = referencedLogicalId(route.Properties?.GatewayId)
    const rtId = referencedLogicalId(route.Properties?.RouteTableId)

    if (gwId && igwIds.has(gwId) && rtId) {
      publicRouteTables.add(rtId)
    }
  }

  const publicSubnets = new Set<string>()

  for (const [, assoc] of resourcesOf(template, 'AWS::EC2::SubnetRouteTableAssociation')) {
    const subnetId = referencedLogicalId(assoc.Properties?.SubnetId)
    const rtId = referencedLogicalId(assoc.Properties?.RouteTableId)

    if (subnetId && rtId && publicRouteTables.has(rtId)) {
      publicSubnets.add(subnetId)
    }
  }

  const privates = new Set<string>()

  for (const [id, subnet] of resourcesOf(template, 'AWS::EC2::Subnet')) {
    if (subnet.Properties?.MapPublicIpOnLaunch === true) continue
    if (publicSubnets.has(id)) continue

    privates.add(id)
  }

  return privates
}

/** Check private subnets for databases and app-tier workloads (ECS, RDS, ElastiCache). */
export function evaluatePrivateSubnetsTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.network.privateSubnets: true` in config/cloud.ts.'
  const vpcs = resourcesOf(template, 'AWS::EC2::VPC')
  if (!template || vpcs.length === 0) {
    return pass('The synthesized CloudFormation stack defines no VPC, so private subnet placement does not apply.')
  }

  const privates = privateSubnetIds(template)
  const problems: string[] = []

  if (privates.size < 2) {
    problems.push(`stack has ${privates.size} private subnet(s); at least 2 across availability zones are required`)
  }

  for (const [serviceId, service] of resourcesOf(template, 'AWS::ECS::Service')) {
    const awsvpc = service.Properties?.NetworkConfiguration?.AwsvpcConfiguration
    if (!awsvpc) continue

    if (awsvpc.AssignPublicIp !== 'DISABLED')
      problems.push(`ECS service ${serviceId} sets AssignPublicIp to ${JSON.stringify(awsvpc.AssignPublicIp ?? 'ENABLED')} instead of DISABLED`)
    const subnets = Array.isArray(awsvpc.Subnets) ? awsvpc.Subnets : []

    for (const subnet of subnets) {
      const refId = referencedLogicalId(subnet)
      if (refId && !privates.has(refId))
        problems.push(`ECS service ${serviceId} launches in non-private subnet ${refId}`)
    }
  }

  for (const [groupId, group] of resourcesOf(template, 'AWS::RDS::DBSubnetGroup')) {
    const subnets = Array.isArray(group.Properties?.SubnetIds) ? group.Properties.SubnetIds : []

    for (const subnet of subnets) {
      const refId = referencedLogicalId(subnet)
      if (refId && !privates.has(refId))
        problems.push(`RDS subnet group ${groupId} includes non-private subnet ${refId}`)
    }
  }

  for (const [dbId, db] of resourcesOf(template, 'AWS::RDS::DBInstance')) {
    if (db.Properties?.PubliclyAccessible === true)
      problems.push(`RDS database ${dbId} sets PubliclyAccessible: true`)
  }

  for (const [groupId, group] of resourcesOf(template, 'AWS::ElastiCache::SubnetGroup')) {
    const subnets = Array.isArray(group.Properties?.SubnetIds) ? group.Properties.SubnetIds : []

    for (const subnet of subnets) {
      const refId = referencedLogicalId(subnet)
      if (refId && !privates.has(refId))
        problems.push(`ElastiCache subnet group ${groupId} includes non-private subnet ${refId}`)
    }
  }

  if (problems.length > 0) {
    return fail(`Private subnet gaps: ${problems.join('; ')}.`, enableFix)
  }

  return pass(`VPC defines ${privates.size} private subnets and places all ECS services (AssignPublicIp: DISABLED), RDS databases, and cache clusters in private subnets.`)
}

/** Check that no security group opens SSH port 22 to 0.0.0.0/0 or ::/0. */
export function evaluateSshRestrictedTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const fix = 'Leave `allowSsh` unset (use SSM Session Manager) or set `infrastructure.compute.sshCidrs` to specific operator/CI CIDRs instead of 0.0.0.0/0.'

  if (!template) {
    return fail('No synthesized CloudFormation template was provided.', fix)
  }

  const worldOpen: string[] = []
  let scopedSshCount = 0

  const inspectRule = (owner: string, rule: CfIngressRule | undefined): void => {
    if (!rule || typeof rule !== 'object') return

    const proto = String(rule.IpProtocol ?? '').toLowerCase()
    const from = typeof rule.FromPort === 'number' ? rule.FromPort : undefined
    const to = typeof rule.ToPort === 'number' ? rule.ToPort : undefined
    const coversSsh = proto === '-1' || (proto === 'tcp' && from !== undefined && to !== undefined && from <= 22 && to >= 22)
    if (!coversSsh) return

    const cidr = typeof rule.CidrIp === 'string' ? rule.CidrIp : (typeof rule.CidrIpv6 === 'string' ? rule.CidrIpv6 : undefined)

    if (cidr === '0.0.0.0/0' || cidr === '::/0') {
      worldOpen.push(`${owner} (${cidr})`)
    }
    else if (cidr) {
      scopedSshCount += 1
    }
  }

  for (const [sgId, sg] of resourcesOf(template, 'AWS::EC2::SecurityGroup')) {
    const ingress = sg.Properties?.SecurityGroupIngress

    if (Array.isArray(ingress)) {
      for (const rule of ingress) inspectRule(sgId, rule)
    }
  }

  for (const [ruleId, rule] of resourcesOf(template, 'AWS::EC2::SecurityGroupIngress')) {
    inspectRule(ruleId, rule.Properties)
  }

  if (worldOpen.length > 0) {
    return fail(`SSH port 22 is open to the public internet in: ${worldOpen.join(', ')}.`, fix)
  }

  return pass(
    scopedSshCount > 0
      ? `No security group opens SSH port 22 to the public internet (${scopedSshCount} CIDR-restricted rule(s)).`
      : 'SSH port 22 is closed in every security group in the synthesized template (use SSM Session Manager).',
  )
}

function applicationLoadBalancers(template: CfTemplate | undefined): Array<[string, CfResource]> {
  return resourcesOf(template, 'AWS::ElasticLoadBalancingV2::LoadBalancer').filter(([, lb]) => {
    const type = lb.Properties?.Type
    return type === undefined || type === 'application'
  })
}

function albAttribute(lb: CfResource, key: string): unknown {
  const attrs = lb.Properties?.LoadBalancerAttributes
  if (!Array.isArray(attrs)) return undefined

  const found = attrs.find(entry => entry?.Key === key)
  return found?.Value
}

function hasElbAccessLogDeliveryPolicy(template: CfTemplate, bucketId: string, bucketName: unknown): boolean {
  const policies = resourcesOf(template, 'AWS::S3::BucketPolicy')

  for (const [, policy] of policies) {
    const target = policy.Properties?.Bucket
    const targetId = referencedLogicalId(target)
    const matchesBucket = targetId === bucketId || (typeof target === 'string' && typeof bucketName === 'string' && target === bucketName)
    if (!matchesBucket) continue

    const statements = policy.Properties?.PolicyDocument?.Statement
    if (!Array.isArray(statements)) continue

    for (const stmt of statements) {
      if (stmt?.Effect !== 'Allow') continue

      const action = stmt?.Action
      const allowsPut = action === 's3:PutObject' || (Array.isArray(action) && action.includes('s3:PutObject'))
      if (!allowsPut) continue

      const service = stmt?.Principal?.Service
      const allowsService = service === 'logdelivery.elasticloadbalancing.amazonaws.com'
        || (Array.isArray(service) && service.includes('logdelivery.elasticloadbalancing.amazonaws.com'))
      const awsPrincipal = stmt?.Principal?.AWS
      const awsPrincipals = Array.isArray(awsPrincipal) ? awsPrincipal : (typeof awsPrincipal === 'string' ? [awsPrincipal] : [])
      const allowsElbAccount = awsPrincipals.some(p => typeof p === 'string' && /^arn:aws(?:-us-gov|-cn)?:iam::\d{12}:root$/.test(p))
      if (allowsService || allowsElbAccount)
        return true
    }
  }

  return false
}

/** Check that every Application Load Balancer has a regional WAFv2 Web ACL with AWSManagedRulesCommonRuleSet. */
export function evaluateAlbWafTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.loadBalancer.waf: true` in config/cloud.ts.'

  if (!template) {
    return fail('No synthesized CloudFormation template was provided.', enableFix)
  }

  const albs = applicationLoadBalancers(template)
  if (albs.length === 0) {
    return pass('The synthesized CloudFormation stack defines no Application Load Balancer, so ALB WAF does not apply.')
  }

  const associations = resourcesOf(template, 'AWS::WAFv2::WebACLAssociation')
  const problems: string[] = []

  for (const [albId] of albs) {
    const assoc = associations.find(([, a]) => referencedLogicalId(a.Properties?.ResourceArn) === albId)

    if (!assoc) {
      problems.push(`ALB ${albId} has no AWS::WAFv2::WebACLAssociation`)
      continue
    }

    const webAclId = referencedLogicalId(assoc[1].Properties?.WebACLArn)

    if (!webAclId) {
      problems.push(`ALB ${albId} WebACLAssociation does not reference a WebACL ARN`)
      continue
    }

    const webAcl = template.Resources?.[webAclId]

    if (!webAcl || webAcl.Type !== 'AWS::WAFv2::WebACL') {
      problems.push(`ALB ${albId} WebACL resource ${webAclId} is missing from the template`)
      continue
    }

    if (webAcl.Properties?.Scope !== 'REGIONAL') {
      problems.push(`WAFv2 Web ACL ${webAclId} must use Scope: REGIONAL for an ALB (got ${JSON.stringify(webAcl.Properties?.Scope)})`)
    }

    const rules = Array.isArray(webAcl.Properties?.Rules) ? webAcl.Properties.Rules : []
    const coreRule = rules.find(r =>
      r?.Statement?.ManagedRuleGroupStatement?.VendorName === 'AWS'
      && r?.Statement?.ManagedRuleGroupStatement?.Name === 'AWSManagedRulesCommonRuleSet',
    )

    if (!coreRule) {
      problems.push(`WAFv2 Web ACL ${webAclId} does not include AWSManagedRulesCommonRuleSet`)
    }
    else if (!coreRule.OverrideAction) {
      problems.push(`WAFv2 Web ACL ${webAclId} AWSManagedRulesCommonRuleSet rule is missing OverrideAction`)
    }
  }

  if (problems.length > 0) {
    return fail(`ALB WAF gaps: ${problems.join('; ')}.`, enableFix)
  }

  return pass('Every Application Load Balancer is protected by a regional AWS WAFv2 Web ACL with AWSManagedRulesCommonRuleSet.')
}

/** Check that every Application Load Balancer delivers access logs to an SSE-S3, retained, TLS-only logs bucket. */
export function evaluateAlbAccessLogsTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.loadBalancer.accessLogs: true` in config/cloud.ts.'

  if (!template) {
    return fail('No synthesized CloudFormation template was provided.', enableFix)
  }

  const albs = applicationLoadBalancers(template)
  if (albs.length === 0) {
    return pass('The synthesized CloudFormation stack defines no Application Load Balancer, so ALB access logs do not apply.')
  }

  const problems: string[] = []

  for (const [albId, alb] of albs) {
    const enabled = albAttribute(alb, 'access_logs.s3.enabled')
    const bucketVal = albAttribute(alb, 'access_logs.s3.bucket')

    if (enabled !== 'true') {
      problems.push(`ALB ${albId} does not enable access_logs.s3.enabled`)
      continue
    }

    if (!bucketVal) {
      problems.push(`ALB ${albId} does not specify access_logs.s3.bucket`)
      continue
    }

    const bucketEntry = findBucket(template, bucketVal)

    if (bucketEntry) {
      const [bucketId, bucket] = bucketEntry
      if (bucketSseAlgorithm(bucket) !== 'AES256')
        problems.push(`ALB access-logs bucket ${bucketId} must use SSE-S3 (AES256) so Elastic Load Balancing can deliver logs`)
      if (!isRetained(bucket))
        problems.push(`ALB access-logs bucket ${bucketId} is not retained on stack delete and replace`)
      if (!hasAllPublicAccessBlocked(bucket))
        problems.push(`ALB access-logs bucket ${bucketId} does not block all public access`)
      if (!hasTlsOnlyBucketPolicy(template, bucketId, bucket.Properties?.BucketName))
        problems.push(`ALB access-logs bucket ${bucketId} policy does not deny insecure HTTP transport`)
      if (!hasElbAccessLogDeliveryPolicy(template, bucketId, bucket.Properties?.BucketName))
        problems.push(`ALB access-logs bucket ${bucketId} policy does not allow Elastic Load Balancing s3:PutObject delivery`)
    }
  }

  if (problems.length > 0) {
    return fail(`ALB access log gaps: ${problems.join('; ')}.`, enableFix)
  }

  return pass('Every Application Load Balancer delivers access logs to an SSE-S3, retained, TLS-only logs bucket.')
}

/** Check that deletion protection is enabled on every Application Load Balancer. */
export function evaluateAlbDeletionProtectionTemplate(template: CfTemplate | undefined): ComplianceFinding {
  const enableFix = 'Set `profile: \'soc2\'`, `profile: \'hipaa\'` or `profile: \'gdpr\'` in config/compliance.ts, or set `infrastructure.loadBalancer.deletionProtection: true` in config/cloud.ts.'

  if (!template) {
    return fail('No synthesized CloudFormation template was provided.', enableFix)
  }

  const albs = applicationLoadBalancers(template)
  if (albs.length === 0) {
    return pass('The synthesized CloudFormation stack defines no Application Load Balancer, so ALB deletion protection does not apply.')
  }

  const problems: string[] = []

  for (const [albId, alb] of albs) {
    if (albAttribute(alb, 'deletion_protection.enabled') !== 'true') {
      problems.push(`ALB ${albId} does not set deletion_protection.enabled to "true"`)
    }
  }

  if (problems.length > 0) {
    return fail(`ALB deletion protection gaps: ${problems.join('; ')}.`, enableFix)
  }

  return pass('Deletion protection (deletion_protection.enabled) is enabled on every Application Load Balancer.')
}

/** Checks run when `buddy compliance:check --cloud` synthesizes the AWS CloudFormation stack. */
export const CLOUD_COMPLIANCE_CHECKS: readonly ComplianceCheck[] = [
  {
    id: 'cloud-cloudtrail',
    title: 'CloudTrail records every region to CloudWatch Logs with KMS encryption and retained, logged storage',
    soc2: ['CC7.2'],
    hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 5(2)', 'Art. 32(1)(b)', 'Art. 33(1)'],
    run: ({ cloud }, profile) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateCloudTrailTemplate(cloud.template as CfTemplate | undefined, profile)
    },
  },
  {
    id: 'cloud-cis-alarms',
    title: 'All 14 CIS AWS Foundations metric filters and alarms watch the CloudTrail log group',
    soc2: ['CC7.2', 'CC7.3'],
    hipaa: ['164.308(a)(1)(ii)(D)', '164.312(b)'],
    gdpr: ['Art. 32(1)(b)', 'Art. 33(1)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateCisAlarmsTemplate(cloud.template as CfTemplate | undefined)
    },
  },
  {
    id: 'cloud-guardduty',
    title: 'GuardDuty threat detection is enabled and routes findings to an alert channel',
    soc2: ['CC7.2', 'CC7.3'],
    hipaa: ['164.308(a)(1)(ii)(D)', '164.312(b)'],
    gdpr: ['Art. 32(1)(b)', 'Art. 33(1)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateGuardDutyTemplate(cloud.template as CfTemplate | undefined)
    },
  },
  {
    id: 'cloud-aws-config',
    title: 'AWS Config records all supported resources to hardened storage and routes non-compliant findings to alerts',
    soc2: ['CC7.1', 'CC7.2'],
    hipaa: ['164.308(a)(1)(ii)(D)', '164.312(b)'],
    gdpr: ['Art. 5(2)', 'Art. 32(1)(d)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateAwsConfigTemplate(cloud.template as CfTemplate | undefined)
    },
  },
  {
    id: 'cloud-vpc-flow-logs',
    title: 'VPC flow logs record network traffic to KMS-encrypted retained CloudWatch Logs',
    soc2: ['CC6.6', 'CC7.2'],
    hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 32(1)(b)', 'Art. 33(1)'],
    run: ({ cloud }, profile) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateVpcFlowLogsTemplate(cloud.template as CfTemplate | undefined, profile)
    },
  },
  {
    id: 'cloud-private-subnets',
    title: 'Databases and app-tier workloads run in private subnets without public IP addresses',
    soc2: ['CC6.6'],
    hipaa: ['164.312(a)(1)', '164.312(e)(1)'],
    gdpr: ['Art. 25(1)', 'Art. 32(1)(b)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluatePrivateSubnetsTemplate(cloud.template as CfTemplate | undefined)
    },
  },
  {
    id: 'cloud-ssh-restricted',
    title: 'SSH port 22 is closed to the public internet in every security group',
    soc2: ['CC6.1', 'CC6.6'],
    hipaa: ['164.312(a)(1)'],
    gdpr: ['Art. 32(1)(b)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateSshRestrictedTemplate(cloud.template as CfTemplate | undefined)
    },
  },
  {
    id: 'cloud-alb-waf',
    title: 'Application Load Balancers are protected by a regional AWS WAFv2 Web ACL with AWSManagedRulesCommonRuleSet',
    soc2: ['CC6.6'],
    hipaa: ['164.312(a)(1)', '164.312(e)(1)'],
    gdpr: ['Art. 32(1)(b)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateAlbWafTemplate(cloud.template as CfTemplate | undefined)
    },
  },
  {
    id: 'cloud-alb-access-logs',
    title: 'Application Load Balancers deliver access logs to an SSE-S3, retained, TLS-only logs bucket',
    soc2: ['CC7.2'],
    hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
    gdpr: ['Art. 5(2)', 'Art. 32(1)(b)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateAlbAccessLogsTemplate(cloud.template as CfTemplate | undefined)
    },
  },
  {
    id: 'cloud-alb-deletion-protection',
    title: 'Application Load Balancers enable deletion protection',
    soc2: ['A1.2', 'CC6.1'],
    hipaa: ['164.308(a)(7)(ii)(C)'],
    gdpr: ['Art. 32(1)(b)', 'Art. 32(1)(c)'],
    run: ({ cloud }) => {
      if (!cloud)
        return fail('No synthesized CloudFormation template was provided.', 'Run `buddy compliance:check --cloud`.')
      if (cloud.synthesisError)
        return fail(`Could not synthesize the AWS stack for ${cloud.environment}: ${cloud.synthesisError}`, 'Ensure `config/cloud.ts` exports a valid `tsCloud` configuration.')

      return evaluateAlbDeletionProtectionTemplate(cloud.template as CfTemplate | undefined)
    },
  },
]
