/**
 * Pure CloudFormation template compliance checks for `buddy compliance:check --cloud`
 * (stacksjs/stacks#3619).
 */
import type { ComplianceInputs } from '../src'
import { describe, expect, it } from 'bun:test'
import {
  CLOUD_COMPLIANCE_CHECKS,
  evaluateCisAlarmsTemplate,
  evaluateCloudTrailTemplate,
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

describe('cloud compliance checks (stacksjs/stacks#3619)', () => {
  it('catalogs cloud-cloudtrail and cloud-cis-alarms with criteria and no dashes in titles', () => {
    expect(CLOUD_COMPLIANCE_CHECKS.map(check => check.id)).toEqual(['cloud-cloudtrail', 'cloud-cis-alarms'])
    for (const check of CLOUD_COMPLIANCE_CHECKS) {
      expect(check.soc2.length).toBeGreaterThan(0)
      expect(check.hipaa.length).toBeGreaterThan(0)
      expect(check.title).not.toMatch(/[–—]/)
    }
  })

  it('passes a fully compliant template under soc2 (365d) and hipaa (2192d)', () => {
    expect(evaluateCloudTrailTemplate(compliantTemplate({ retentionInDays: 365 }), 'soc2').status).toBe('pass')
    expect(evaluateCisAlarmsTemplate(compliantTemplate({ retentionInDays: 365 })).status).toBe('pass')

    // 365 days fails HIPAA (which asks for 2192 days / 6 years); 2192 days passes.
    const tooShortForHipaa = evaluateCloudTrailTemplate(compliantTemplate({ retentionInDays: 365 }), 'hipaa')
    expect(tooShortForHipaa.status).toBe('fail')
    expect(tooShortForHipaa.detail).toContain('2192')
    expect(evaluateCloudTrailTemplate(compliantTemplate({ retentionInDays: 2192 }), 'hipaa').status).toBe('pass')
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

  it('only appends cloud checks to runComplianceChecks when inputs.cloud is supplied', () => {
    const appOnly = runComplianceChecks(cleanAppInputs(), { profile: 'soc2' })
    expect(appOnly.checks.map(c => c.id)).not.toContain('cloud-cloudtrail')

    const withCloud = runComplianceChecks(cleanAppInputs({ environment: 'production', template: compliantTemplate() }), { profile: 'soc2' })
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-cloudtrail')
    expect(withCloud.checks.map(c => c.id)).toContain('cloud-cis-alarms')
    expect(withCloud.summary.fail).toBe(0)

    const withError = runComplianceChecks(cleanAppInputs({ environment: 'production', synthesisError: 'missing tsCloud' }), { profile: 'soc2' })
    expect(withError.checks.filter(c => c.status === 'fail').map(c => c.id)).toEqual(['cloud-cloudtrail', 'cloud-cis-alarms'])
  })
})
