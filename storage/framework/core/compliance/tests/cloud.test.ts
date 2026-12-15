/**
 * Pure CloudFormation template compliance checks for `buddy compliance:check --cloud`
 * (stacksjs/stacks#3619, stacksjs/stacks#3620, stacksjs/stacks#3621, stacksjs/stacks#3622).
 */
import type { ComplianceInputs } from '../src'
import { describe, expect, it } from 'bun:test'
import {
  CLOUD_COMPLIANCE_CHECKS,
  evaluateAlbAccessLogsTemplate,
  evaluateAlbDeletionProtectionTemplate,
  evaluateAlbWafTemplate,
  evaluateAwsConfigTemplate,
  evaluateCisAlarmsTemplate,
  evaluateCloudTrailTemplate,
  evaluateGuardDutyTemplate,
  evaluatePrivateSubnetsTemplate,
  evaluateSshRestrictedTemplate,
  evaluateVpcFlowLogsTemplate,
  REQUIRED_CIS_CLOUDTRAIL_CONTROLS,
  runComplianceChecks,
} from '../src'

/** Build a compliant CloudFormation template fixture that can be mutated one field at a time. */
function compliantTemplate(overrides: { retentionInDays?: number } = {}): Record<string, any> {
  const resources: Record<string, any> = {
    TrailKmsKey: {
      Type: 'AWS::KMS::Key',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: { EnableKeyRotation: true },
    },
    AccessLogsBucket: {
      Type: 'AWS::S3::Bucket',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'my-app-production-cloudtrail-access-logs',
        VersioningConfiguration: { Status: 'Enabled' },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
      },
    },
    AccessLogsBucketPolicy: {
      Type: 'AWS::S3::BucketPolicy',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Bucket: { Ref: 'AccessLogsBucket' },
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            { Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
          ],
        },
      },
    },
    TrailBucket: {
      Type: 'AWS::S3::Bucket',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'my-app-production-cloudtrail-logs',
        VersioningConfiguration: { Status: 'Enabled' },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: { 'Fn::GetAtt': ['TrailKmsKey', 'Arn'] } } }],
        },
        LoggingConfiguration: {
          DestinationBucketName: { Ref: 'AccessLogsBucket' },
          LogFilePrefix: 'cloudtrail-bucket-access/',
        },
      },
    },
    TrailBucketPolicy: {
      Type: 'AWS::S3::BucketPolicy',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Bucket: { Ref: 'TrailBucket' },
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            { Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
          ],
        },
      },
    },
    TrailLogGroup: {
      Type: 'AWS::Logs::LogGroup',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        LogGroupName: '/aws/cloudtrail/my-app-production',
        RetentionInDays: overrides.retentionInDays ?? 365,
        KmsKeyId: { 'Fn::GetAtt': ['TrailKmsKey', 'Arn'] },
      },
    },
    Trail: {
      Type: 'AWS::CloudTrail::Trail',
      Properties: {
        IsLogging: true,
        IsMultiRegionTrail: true,
        IncludeGlobalServiceEvents: true,
        EnableLogFileValidation: true,
        KMSKeyId: { 'Fn::GetAtt': ['TrailKmsKey', 'Arn'] },
        S3BucketName: { Ref: 'TrailBucket' },
        CloudWatchLogsLogGroupArn: { 'Fn::GetAtt': ['TrailLogGroup', 'Arn'] },
        CloudWatchLogsRoleArn: { 'Fn::GetAtt': ['TrailRole', 'Arn'] },
      },
    },
    AlertTopic: {
      Type: 'AWS::SNS::Topic',
      Properties: {
        TopicName: 'my-app-production-security-alarms',
        KmsMasterKeyId: { 'Fn::GetAtt': ['TrailKmsKey', 'Arn'] },
      },
    },
    AlertTopicPolicy: {
      Type: 'AWS::SNS::TopicPolicy',
      Properties: {
        Topics: [{ Ref: 'AlertTopic' }],
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'AllowEventBridgePublishSecurityFindings',
              Effect: 'Allow',
              Principal: { Service: 'events.amazonaws.com' },
              Action: 'sns:Publish',
              Resource: { Ref: 'AlertTopic' },
            },
          ],
        },
      },
    },
    GuardDutyDetector: {
      Type: 'AWS::GuardDuty::Detector',
      Properties: {
        Enable: true,
        FindingPublishingFrequency: 'FIFTEEN_MINUTES',
        Features: [
          { Name: 'S3_DATA_EVENTS', Status: 'ENABLED' },
          { Name: 'EBS_MALWARE_PROTECTION', Status: 'ENABLED' },
          { Name: 'RDS_LOGIN_EVENTS', Status: 'ENABLED' },
          { Name: 'LAMBDA_NETWORK_LOGS', Status: 'ENABLED' },
        ],
      },
    },
    GuardDutyFindingsRule: {
      Type: 'AWS::Events::Rule',
      Properties: {
        State: 'ENABLED',
        EventPattern: {
          source: ['aws.guardduty'],
          'detail-type': ['GuardDuty Finding'],
          detail: { severity: [{ numeric: ['>=', 4] }] },
        },
        Targets: [{ Id: 'GuardDutyFindingsToSns', Arn: { Ref: 'AlertTopic' } }],
      },
    },
    ConfigAccessLogsBucket: {
      Type: 'AWS::S3::Bucket',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'my-app-production-aws-config-access-logs',
        VersioningConfiguration: { Status: 'Enabled' },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
      },
    },
    ConfigAccessLogsBucketPolicy: {
      Type: 'AWS::S3::BucketPolicy',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Bucket: { Ref: 'ConfigAccessLogsBucket' },
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            { Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
          ],
        },
      },
    },
    ConfigBucket: {
      Type: 'AWS::S3::Bucket',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'my-app-production-aws-config-logs',
        VersioningConfiguration: { Status: 'Enabled' },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: { 'Fn::GetAtt': ['TrailKmsKey', 'Arn'] } } }],
        },
        LoggingConfiguration: {
          DestinationBucketName: { Ref: 'ConfigAccessLogsBucket' },
          LogFilePrefix: 'aws-config-access-logs/',
        },
      },
    },
    ConfigBucketPolicy: {
      Type: 'AWS::S3::BucketPolicy',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Bucket: { Ref: 'ConfigBucket' },
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            { Effect: 'Deny', Principal: '*', Action: 's3:*', Resource: '*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } },
          ],
        },
      },
    },
    ConfigRecorder: {
      Type: 'AWS::Config::ConfigurationRecorder',
      Properties: {
        Name: 'my-app-production-config-recorder',
        RoleARN: { 'Fn::GetAtt': ['ConfigRecorderRole', 'Arn'] },
        RecordingGroup: {
          AllSupported: true,
          IncludeGlobalResourceTypes: true,
        },
        RecordingMode: {
          RecordingFrequency: 'CONTINUOUS',
        },
      },
    },
    ConfigDeliveryChannel: {
      Type: 'AWS::Config::DeliveryChannel',
      Properties: {
        Name: 'my-app-production-config-delivery',
        S3BucketName: { Ref: 'ConfigBucket' },
        S3KmsKeyArn: { 'Fn::GetAtt': ['TrailKmsKey', 'Arn'] },
        ConfigSnapshotDeliveryProperties: { DeliveryFrequency: 'TwentyFour_Hours' },
      },
    },
    ConfigFindingsRule: {
      Type: 'AWS::Events::Rule',
      Properties: {
        State: 'ENABLED',
        EventPattern: {
          source: ['aws.config'],
          'detail-type': ['Config Rules Compliance Change'],
          detail: {
            messageType: ['ComplianceChangeNotification'],
            newEvaluationResult: { complianceType: ['NON_COMPLIANT'] },
          },
        },
        Targets: [{ Id: 'AwsConfigFindingsToSns', Arn: { Ref: 'AlertTopic' } }],
      },
    },
    VPC: {
      Type: 'AWS::EC2::VPC',
      Properties: { CidrBlock: '10.0.0.0/16' },
    },
    IGW: {
      Type: 'AWS::EC2::InternetGateway',
      Properties: {},
    },
    PublicRT: {
      Type: 'AWS::EC2::RouteTable',
      Properties: { VpcId: { Ref: 'VPC' } },
    },
    PublicRoute: {
      Type: 'AWS::EC2::Route',
      Properties: { RouteTableId: { Ref: 'PublicRT' }, DestinationCidrBlock: '0.0.0.0/0', GatewayId: { Ref: 'IGW' } },
    },
    PublicSubnet1: {
      Type: 'AWS::EC2::Subnet',
      Properties: { VpcId: { Ref: 'VPC' }, CidrBlock: '10.0.0.0/24', MapPublicIpOnLaunch: true },
    },
    PublicSubnet1RTAssoc: {
      Type: 'AWS::EC2::SubnetRouteTableAssociation',
      Properties: { SubnetId: { Ref: 'PublicSubnet1' }, RouteTableId: { Ref: 'PublicRT' } },
    },
    PrivateRT: {
      Type: 'AWS::EC2::RouteTable',
      Properties: { VpcId: { Ref: 'VPC' } },
    },
    PrivateSubnet1: {
      Type: 'AWS::EC2::Subnet',
      Properties: { VpcId: { Ref: 'VPC' }, CidrBlock: '10.0.10.0/24', MapPublicIpOnLaunch: false },
    },
    PrivateSubnet1RTAssoc: {
      Type: 'AWS::EC2::SubnetRouteTableAssociation',
      Properties: { SubnetId: { Ref: 'PrivateSubnet1' }, RouteTableId: { Ref: 'PrivateRT' } },
    },
    PrivateSubnet2: {
      Type: 'AWS::EC2::Subnet',
      Properties: { VpcId: { Ref: 'VPC' }, CidrBlock: '10.0.11.0/24', MapPublicIpOnLaunch: false },
    },
    PrivateSubnet2RTAssoc: {
      Type: 'AWS::EC2::SubnetRouteTableAssociation',
      Properties: { SubnetId: { Ref: 'PrivateSubnet2' }, RouteTableId: { Ref: 'PrivateRT' } },
    },
    VpcFlowLogGroup: {
      Type: 'AWS::Logs::LogGroup',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        LogGroupName: '/aws/vpc/flow-logs/my-app-production',
        RetentionInDays: overrides.retentionInDays ?? 365,
        KmsKeyId: { 'Fn::GetAtt': ['TrailKmsKey', 'Arn'] },
      },
    },
    VpcFlowLog: {
      Type: 'AWS::EC2::FlowLog',
      Properties: {
        ResourceId: { Ref: 'VPC' },
        ResourceType: 'VPC',
        TrafficType: 'ALL',
        LogDestinationType: 'cloud-watch-logs',
        LogGroupName: { Ref: 'VpcFlowLogGroup' },
        DeliverLogsPermissionArn: { 'Fn::GetAtt': ['VpcFlowLogRole', 'Arn'] },
      },
    },
    AppService: {
      Type: 'AWS::ECS::Service',
      Properties: {
        NetworkConfiguration: {
          AwsvpcConfiguration: {
            AssignPublicIp: 'DISABLED',
            Subnets: [{ Ref: 'PrivateSubnet1' }, { Ref: 'PrivateSubnet2' }],
          },
        },
      },
    },
    AppSecurityGroup: {
      Type: 'AWS::EC2::SecurityGroup',
      Properties: {
        VpcId: { Ref: 'VPC' },
        SecurityGroupIngress: [
          { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' },
        ],
      },
    },
    AlbLogsBucket: {
      Type: 'AWS::S3::Bucket',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'my-app-production-logs',
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      },
    },
    AlbLogsBucketPolicy: {
      Type: 'AWS::S3::BucketPolicy',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Bucket: { Ref: 'AlbLogsBucket' },
        PolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'AllowELBAccessLogs',
              Effect: 'Allow',
              Principal: { AWS: 'arn:aws:iam::127311923021:root' },
              Action: 's3:PutObject',
              Resource: 'arn:aws:s3:::my-app-production-logs/alb/AWSLogs/123456789012/*',
            },
            {
              Sid: 'DenyInsecureTransport',
              Effect: 'Deny',
              Principal: '*',
              Action: 's3:*',
              Resource: ['arn:aws:s3:::my-app-production-logs', 'arn:aws:s3:::my-app-production-logs/*'],
              Condition: { Bool: { 'aws:SecureTransport': 'false' } },
            },
          ],
        },
      },
    },
    AppALB: {
      Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
      Properties: {
        Type: 'application',
        LoadBalancerAttributes: [
          { Key: 'deletion_protection.enabled', Value: 'true' },
          { Key: 'access_logs.s3.enabled', Value: 'true' },
          { Key: 'access_logs.s3.bucket', Value: { Ref: 'AlbLogsBucket' } },
          { Key: 'access_logs.s3.prefix', Value: 'alb' },
        ],
      },
    },
    AlbWebACL: {
      Type: 'AWS::WAFv2::WebACL',
      Properties: {
        Name: 'my-app-alb-production-waf',
        Scope: 'REGIONAL',
        DefaultAction: { Allow: {} },
        Rules: [
          {
            Name: 'AWSCoreRuleSet',
            Priority: 10,
            OverrideAction: { None: {} },
            Statement: {
              ManagedRuleGroupStatement: {
                VendorName: 'AWS',
                Name: 'AWSManagedRulesCommonRuleSet',
              },
            },
            VisibilityConfig: {
              SampledRequestsEnabled: true,
              CloudWatchMetricsEnabled: true,
              MetricName: 'AWSCoreRuleSet-metric',
            },
          },
        ],
      },
    },
    AlbWebACLAssociation: {
      Type: 'AWS::WAFv2::WebACLAssociation',
      Properties: {
        ResourceArn: { Ref: 'AppALB' },
        WebACLArn: { 'Fn::GetAtt': ['AlbWebACL', 'Arn'] },
      },
    },
  }

  for (const control of REQUIRED_CIS_CLOUDTRAIL_CONTROLS) {
    resources[`Filter${control.metricName}`] = {
      Type: 'AWS::Logs::MetricFilter',
      Properties: {
        LogGroupName: { Ref: 'TrailLogGroup' },
        FilterPattern: '{ $.eventName = "Test" }',
        MetricTransformations: [{
          MetricNamespace: 'LogMetrics',
          MetricName: control.metricName,
          MetricValue: '1',
        }],
      },
    }
    resources[`Alarm${control.metricName}`] = {
      Type: 'AWS::CloudWatch::Alarm',
      Properties: {
        Namespace: 'LogMetrics',
        MetricName: control.metricName,
        Statistic: 'Sum',
        Period: 300,
        EvaluationPeriods: 1,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        AlarmActions: [{ Ref: 'AlertTopic' }],
      },
    }
  }

  return { AWSTemplateFormatVersion: '2010-09-09', Resources: resources }
}

function cleanAppInputs(cloud?: ComplianceInputs['cloud']): ComplianceInputs {
  const highEntropyKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 13) & 0xFF)).toString('base64')
  return {
    app: { key: `base64:${highEntropyKey}`, url: 'https://app.example.com' },
    headers: { hsts: 'max-age=31536000; includeSubDomains', hstsTurnedOff: false, crossOriginOpenerPolicy: 'same-origin-allow-popups', permissionsPolicy: 'usb=()', csp: 'enforced' },
    database: { driver: 'postgres', host: 'db.internal.example.com', ssl: true },
    auth: { idleTimeoutMs: 15 * 60_000, sessionLifetimeMs: 12 * 60 * 60_000, mfaRequired: true, passwordPolicy: { minLength: 12, breached: 'api.pwnedpasswords.com', history: 5 }, apiKeyMaxLifetimeMs: 90 * 86_400_000 },
    apiKeys: { live: 1, withoutExpiry: 0, lifetimesMs: [30 * 86_400_000] },
    identityModels: [{ name: 'User', audit: true, activityLog: false }],
    backup: {
      destination: 's3://backups/db',
      key: { id: '0123456789abcdef' },
      dir: '/var/www/app-shared/backups',
      last: { file: '2030-01-04T02-30-00-000.postgres.sql.gz.enc', createdAt: '2030-01-04T02:30:00.000Z', ageHours: 3, encrypted: true, tables: 12, rows: 3400 },
      lastRestoreTest: { file: '2030-01-01T05-00-00-000.json', testedAt: '2030-01-01T05:00:00.000Z', ageDays: 3, passed: true, problems: [] },
    },
    logRedaction: { enabled: true, keys: [], ignored: [] },
    logRetentionDays: 400,
    auditRetentionDays: 366,
    committedEnv: [{ file: '.env.production', plaintext: [] }],
    ...(cloud ? { cloud } : {}),
  }
}

describe('cloud compliance checks (stacksjs/stacks#3619, stacksjs/stacks#3620, stacksjs/stacks#3621, stacksjs/stacks#3622)', () => {
  it('catalogs all cloud checks with criteria and no dashes in titles', () => {
    expect(CLOUD_COMPLIANCE_CHECKS.map(check => check.id)).toEqual([
      'cloud-cloudtrail',
      'cloud-cis-alarms',
      'cloud-guardduty',
      'cloud-aws-config',
      'cloud-vpc-flow-logs',
      'cloud-private-subnets',
      'cloud-ssh-restricted',
      'cloud-alb-waf',
      'cloud-alb-access-logs',
      'cloud-alb-deletion-protection',
    ])
    for (const check of CLOUD_COMPLIANCE_CHECKS) {
      expect(check.soc2.length).toBeGreaterThan(0)
      expect(check.hipaa.length).toBeGreaterThan(0)
      expect(check.title).not.toMatch(/[–—]/)
    }
  })

  it('passes a fully compliant template under soc2 (365d) and hipaa (2192d)', () => {
    expect(evaluateCloudTrailTemplate(compliantTemplate({ retentionInDays: 365 }), 'soc2').status).toBe('pass')
    expect(evaluateCisAlarmsTemplate(compliantTemplate({ retentionInDays: 365 })).status).toBe('pass')
    expect(evaluateGuardDutyTemplate(compliantTemplate({ retentionInDays: 365 })).status).toBe('pass')
    expect(evaluateAwsConfigTemplate(compliantTemplate({ retentionInDays: 365 })).status).toBe('pass')
    expect(evaluateVpcFlowLogsTemplate(compliantTemplate({ retentionInDays: 365 }), 'soc2').status).toBe('pass')
    expect(evaluatePrivateSubnetsTemplate(compliantTemplate({ retentionInDays: 365 })).status).toBe('pass')
    expect(evaluateSshRestrictedTemplate(compliantTemplate({ retentionInDays: 365 })).status).toBe('pass')

    // 365 days fails HIPAA for both CloudTrail and VPC flow logs; 2192 days passes.
    const tooShortForHipaa = evaluateCloudTrailTemplate(compliantTemplate({ retentionInDays: 365 }), 'hipaa')
    expect(tooShortForHipaa.status).toBe('fail')
    expect(tooShortForHipaa.detail).toContain('2192')
    expect(evaluateCloudTrailTemplate(compliantTemplate({ retentionInDays: 2192 }), 'hipaa').status).toBe('pass')

    const flowTooShortForHipaa = evaluateVpcFlowLogsTemplate(compliantTemplate({ retentionInDays: 365 }), 'hipaa')
    expect(flowTooShortForHipaa.status).toBe('fail')
    expect(flowTooShortForHipaa.detail).toContain('2192')
    expect(evaluateVpcFlowLogsTemplate(compliantTemplate({ retentionInDays: 2192 }), 'hipaa').status).toBe('pass')
  })

  it('catches each CloudTrail, KMS, CloudWatch Logs, and S3 bucket gap', () => {
    expect(evaluateCloudTrailTemplate({ Resources: {} }, 'soc2').status).toBe('fail')

    const noValidation = compliantTemplate()
    noValidation.Resources.Trail.Properties.EnableLogFileValidation = false
    expect(evaluateCloudTrailTemplate(noValidation, 'soc2')).toMatchObject({ status: 'fail', detail: expect.stringContaining('log file validation') })

    const noRotation = compliantTemplate()
    noRotation.Resources.TrailKmsKey.Properties.EnableKeyRotation = false
    expect(evaluateCloudTrailTemplate(noRotation, 'soc2')).toMatchObject({ status: 'fail', detail: expect.stringContaining('key rotation') })

    const kmsOnAccessLogs = compliantTemplate()
    kmsOnAccessLogs.Resources.AccessLogsBucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm = 'aws:kms'
    expect(evaluateCloudTrailTemplate(kmsOnAccessLogs, 'soc2')).toMatchObject({ status: 'fail', detail: expect.stringContaining('AES256') })

    const noTlsPolicy = compliantTemplate()
    delete noTlsPolicy.Resources.TrailBucketPolicy
    expect(evaluateCloudTrailTemplate(noTlsPolicy, 'soc2')).toMatchObject({ status: 'fail', detail: expect.stringContaining('insecure HTTP') })

    const noRetain = compliantTemplate()
    delete noRetain.Resources.TrailBucket.DeletionPolicy
    expect(evaluateCloudTrailTemplate(noRetain, 'soc2')).toMatchObject({ status: 'fail', detail: expect.stringContaining('retained') })
  })

  it('catches missing CIS metric filters, missing alarms, and unencrypted SNS alert topics', () => {
    const missingOneFilter = compliantTemplate()
    delete missingOneFilter.Resources.FilterRootAccountUsage
    const resFilter = evaluateCisAlarmsTemplate(missingOneFilter)
    expect(resFilter.status).toBe('fail')
    expect(resFilter.detail).toContain('CloudWatch.1 (root-account-usage)')

    const missingOneAlarm = compliantTemplate()
    delete missingOneAlarm.Resources.AlarmVPCChanges
    const resAlarm = evaluateCisAlarmsTemplate(missingOneAlarm)
    expect(resAlarm.status).toBe('fail')
    expect(resAlarm.detail).toContain('CloudWatch.14 (vpc-changes)')

    const unencryptedTopic = compliantTemplate()
    delete unencryptedTopic.Resources.AlertTopic.Properties.KmsMasterKeyId
    const resTopic = evaluateCisAlarmsTemplate(unencryptedTopic)
    expect(resTopic.status).toBe('fail')
    expect(resTopic.detail).toContain('AlertTopic')
  })

  it('catches GuardDuty detector, EventBridge routing, and SNS alert topic gaps (stacksjs/stacks#3620)', () => {
    expect(evaluateGuardDutyTemplate({ Resources: {} }).status).toBe('fail')

    const disabledDetector = compliantTemplate()
    disabledDetector.Resources.GuardDutyDetector.Properties.Enable = false
    expect(evaluateGuardDutyTemplate(disabledDetector)).toMatchObject({ status: 'fail', detail: expect.stringContaining('Enable: true') })

    const noRule = compliantTemplate()
    delete noRule.Resources.GuardDutyFindingsRule
    expect(evaluateGuardDutyTemplate(noRule)).toMatchObject({ status: 'fail', detail: expect.stringContaining('EventBridge rule') })

    const disabledRule = compliantTemplate()
    disabledRule.Resources.GuardDutyFindingsRule.Properties.State = 'DISABLED'
    expect(evaluateGuardDutyTemplate(disabledRule)).toMatchObject({ status: 'fail', detail: expect.stringContaining('EventBridge rule') })

    const noTopicPolicy = compliantTemplate()
    delete noTopicPolicy.Resources.AlertTopicPolicy
    expect(evaluateGuardDutyTemplate(noTopicPolicy)).toMatchObject({ status: 'fail', detail: expect.stringContaining('TopicPolicy') })

    const unencryptedTopic = compliantTemplate()
    delete unencryptedTopic.Resources.AlertTopic.Properties.KmsMasterKeyId
    expect(evaluateGuardDutyTemplate(unencryptedTopic)).toMatchObject({ status: 'fail', detail: expect.stringContaining('KMS encryption') })
  })

  it('catches AWS Config recorder, delivery channel, S3 hardening, and finding alert gaps (stacksjs/stacks#3620)', () => {
    expect(evaluateAwsConfigTemplate({ Resources: {} }).status).toBe('fail')

    const noGlobal = compliantTemplate()
    noGlobal.Resources.ConfigRecorder.Properties.RecordingGroup.IncludeGlobalResourceTypes = false
    expect(evaluateAwsConfigTemplate(noGlobal)).toMatchObject({ status: 'fail', detail: expect.stringContaining('IncludeGlobalResourceTypes') })

    const noChannel = compliantTemplate()
    delete noChannel.Resources.ConfigDeliveryChannel
    expect(evaluateAwsConfigTemplate(noChannel)).toMatchObject({ status: 'fail', detail: expect.stringContaining('DeliveryChannel') })

    const noKmsDelivery = compliantTemplate()
    delete noKmsDelivery.Resources.ConfigDeliveryChannel.Properties.S3KmsKeyArn
    expect(evaluateAwsConfigTemplate(noKmsDelivery)).toMatchObject({ status: 'fail', detail: expect.stringContaining('S3KmsKeyArn') })

    const noTlsBucket = compliantTemplate()
    delete noTlsBucket.Resources.ConfigBucketPolicy
    expect(evaluateAwsConfigTemplate(noTlsBucket)).toMatchObject({ status: 'fail', detail: expect.stringContaining('insecure HTTP') })

    const kmsAccessLogs = compliantTemplate()
    kmsAccessLogs.Resources.ConfigAccessLogsBucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm = 'aws:kms'
    expect(evaluateAwsConfigTemplate(kmsAccessLogs)).toMatchObject({ status: 'fail', detail: expect.stringContaining('AES256') })

    const noFindingsRule = compliantTemplate()
    delete noFindingsRule.Resources.ConfigFindingsRule
    expect(evaluateAwsConfigTemplate(noFindingsRule)).toMatchObject({ status: 'fail', detail: expect.stringContaining('EventBridge rule') })
  })

  it('catches VPC flow log, private subnet, and open SSH gaps (stacksjs/stacks#3621)', () => {
    const noFlowLog = compliantTemplate()
    delete noFlowLog.Resources.VpcFlowLog
    expect(evaluateVpcFlowLogsTemplate(noFlowLog, 'soc2')).toMatchObject({ status: 'fail', detail: expect.stringContaining('AWS::EC2::FlowLog') })

    const unencryptedFlowGroup = compliantTemplate()
    delete unencryptedFlowGroup.Resources.VpcFlowLogGroup.Properties.KmsKeyId
    expect(evaluateVpcFlowLogsTemplate(unencryptedFlowGroup, 'soc2')).toMatchObject({ status: 'fail', detail: expect.stringContaining('KMS-encrypted') })

    const publicEcs = compliantTemplate()
    publicEcs.Resources.AppService.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp = 'ENABLED'
    publicEcs.Resources.AppService.Properties.NetworkConfiguration.AwsvpcConfiguration.Subnets = [{ Ref: 'PublicSubnet1' }]
    expect(evaluatePrivateSubnetsTemplate(publicEcs)).toMatchObject({ status: 'fail', detail: expect.stringContaining('AssignPublicIp') })

    const worldSsh = compliantTemplate()
    worldSsh.Resources.AppSecurityGroup.Properties.SecurityGroupIngress.push({ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' })
    expect(evaluateSshRestrictedTemplate(worldSsh)).toMatchObject({ status: 'fail', detail: expect.stringContaining('0.0.0.0/0') })

    const scopedSsh = compliantTemplate()
    scopedSsh.Resources.AppSecurityGroup.Properties.SecurityGroupIngress.push({ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '198.51.100.7/32' })
    expect(evaluateSshRestrictedTemplate(scopedSsh).status).toBe('pass')
  })

  it('catches ALB WAF, access log, and deletion protection gaps (stacksjs/stacks#3622)', () => {
    expect(evaluateAlbWafTemplate(compliantTemplate()).status).toBe('pass')
    expect(evaluateAlbAccessLogsTemplate(compliantTemplate()).status).toBe('pass')
    expect(evaluateAlbDeletionProtectionTemplate(compliantTemplate()).status).toBe('pass')

    // No ALB in template -> passes as not applicable.
    const noAlb = compliantTemplate()
    delete noAlb.Resources.AppALB
    expect(evaluateAlbWafTemplate(noAlb).status).toBe('pass')
    expect(evaluateAlbAccessLogsTemplate(noAlb).status).toBe('pass')
    expect(evaluateAlbDeletionProtectionTemplate(noAlb).status).toBe('pass')

    // Missing WebACLAssociation or wrong Scope or missing AWSManagedRulesCommonRuleSet.
    const noAssoc = compliantTemplate()
    delete noAssoc.Resources.AlbWebACLAssociation
    expect(evaluateAlbWafTemplate(noAssoc)).toMatchObject({ status: 'fail', detail: expect.stringContaining('WebACLAssociation') })

    const cfScope = compliantTemplate()
    cfScope.Resources.AlbWebACL.Properties.Scope = 'CLOUDFRONT'
    expect(evaluateAlbWafTemplate(cfScope)).toMatchObject({ status: 'fail', detail: expect.stringContaining('REGIONAL') })

    const noCoreRule = compliantTemplate()
    noCoreRule.Resources.AlbWebACL.Properties.Rules = []
    expect(evaluateAlbWafTemplate(noCoreRule)).toMatchObject({ status: 'fail', detail: expect.stringContaining('AWSManagedRulesCommonRuleSet') })

    // Access logs disabled, KMS bucket, missing ELB delivery policy, or missing retention.
    const noAccessLogs = compliantTemplate()
    noAccessLogs.Resources.AppALB.Properties.LoadBalancerAttributes = [{ Key: 'deletion_protection.enabled', Value: 'true' }]
    expect(evaluateAlbAccessLogsTemplate(noAccessLogs)).toMatchObject({ status: 'fail', detail: expect.stringContaining('access_logs.s3.enabled') })

    const kmsLogsBucket = compliantTemplate()
    kmsLogsBucket.Resources.AlbLogsBucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm = 'aws:kms'
    expect(evaluateAlbAccessLogsTemplate(kmsLogsBucket)).toMatchObject({ status: 'fail', detail: expect.stringContaining('AES256') })

    const noElbPolicy = compliantTemplate()
    noElbPolicy.Resources.AlbLogsBucketPolicy.Properties.PolicyDocument.Statement = [
      noElbPolicy.Resources.AlbLogsBucketPolicy.Properties.PolicyDocument.Statement[1],
    ]
    expect(evaluateAlbAccessLogsTemplate(noElbPolicy)).toMatchObject({ status: 'fail', detail: expect.stringContaining('s3:PutObject') })

    // Deletion protection missing or false.
    const noDeletionProtection = compliantTemplate()
    noDeletionProtection.Resources.AppALB.Properties.LoadBalancerAttributes = [
      { Key: 'access_logs.s3.enabled', Value: 'true' },
      { Key: 'access_logs.s3.bucket', Value: { Ref: 'AlbLogsBucket' } },
    ]
    expect(evaluateAlbDeletionProtectionTemplate(noDeletionProtection)).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('deletion_protection.enabled'),
    })
  })

  it('only appends cloud checks to runComplianceChecks when inputs.cloud is supplied', () => {
    const appOnly = runComplianceChecks(cleanAppInputs(), { profile: 'soc2' })
    expect(appOnly.checks.map(c => c.id)).not.toContain('cloud-cloudtrail')
    expect(appOnly.checks.map(c => c.id)).not.toContain('cloud-guardduty')
    expect(appOnly.checks.map(c => c.id)).not.toContain('cloud-aws-config')
    expect(appOnly.checks.map(c => c.id)).not.toContain('cloud-vpc-flow-logs')
    expect(appOnly.checks.map(c => c.id)).not.toContain('cloud-alb-waf')

    const withCloud = runComplianceChecks(cleanAppInputs({ environment: 'production', template: compliantTemplate() }), { profile: 'soc2' })
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-vpc-flow-logs')
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-private-subnets')
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-ssh-restricted')
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-alb-waf')
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-alb-access-logs')
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-alb-deletion-protection')
    expect(withCloud.summary.fail).toBe(0)

    const withError = runComplianceChecks(cleanAppInputs({ environment: 'production', synthesisError: 'missing tsCloud' }), { profile: 'soc2' })
    expect(withError.checks.filter(c => c.status === 'fail').map(c => c.id)).toEqual([
      'cloud-cloudtrail',
      'cloud-cis-alarms',
      'cloud-guardduty',
      'cloud-aws-config',
      'cloud-vpc-flow-logs',
      'cloud-private-subnets',
      'cloud-ssh-restricted',
      'cloud-alb-waf',
      'cloud-alb-access-logs',
      'cloud-alb-deletion-protection',
    ])
  })
})
