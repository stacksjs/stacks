import { describe, expect, test } from 'bun:test'
import {
  AwsShieldAdvancedClient,
  createAwsShieldAdvancedClient,
  ShieldSubscriptionRequiredError,
  validateProtectedResourceArn,
} from '../src/drivers/aws-shield'

describe('AWS Shield Advanced driver (#664)', () => {
  const credentials = { accessKeyId: 'TEST_SHIELD_ACCESS_KEY_ID', secretAccessKey: 'test-shield-secret-key-fixture' }
  const cfArn = 'arn:aws:cloudfront::123456789012:distribution/EDFDVBD632BHDS5'
  const albArn = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/web/50dc6c495c0c9188'
  const healthCheckArn = 'arn:aws:route53:::healthcheck/abc-123-def'

  test('fails loudly with ShieldSubscriptionRequiredError when account is not subscribed', async () => {
    const client = createAwsShieldAdvancedClient({
      credentials,
      fetch: async (_url, init) => {
        const headers = init?.headers as Record<string, string>
        expect(headers['X-Amz-Target']).toBe('AWSShield_20160616.DescribeSubscription')
        expect(headers.Authorization).toStartWith('AWS4-HMAC-SHA256 Credential=TEST_SHIELD_ACCESS_KEY_ID/')
        return new Response(JSON.stringify({
          __type: 'ResourceNotFoundException',
          message: 'The subscription does not exist.',
        }), { status: 400 })
      },
    })

    await expect(client.reconcile({
      protectedResources: [{ name: 'cdn', resourceArn: cfArn }],
    })).rejects.toBeInstanceOf(ShieldSubscriptionRequiredError)
  })

  test('idempotently reconciles protections, Route 53 health checks, protection groups, and DRT contacts', async () => {
    const calls: Array<{ target: string, body: Record<string, unknown> }> = []
    const client = new AwsShieldAdvancedClient({
      credentials,
      now: () => new Date('2026-12-28T00:00:00.000Z'),
      fetch: async (_url, init) => {
        const target = ((init?.headers as Record<string, string>)['X-Amz-Target'] ?? '').replace('AWSShield_20160616.', '')
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        calls.push({ target, body })

        if (target === 'DescribeSubscription')
          return Response.json({ Subscription: { SubscriptionArn: 'arn:aws:shield::123456789012:subscription/sub-1', AutoRenew: 'ENABLED' } })
        if (target === 'ListProtections')
          return Response.json({ Protections: [{ Id: 'prot-existing', Name: 'cdn', ResourceArn: cfArn }] })
        if (target === 'CreateProtection')
          return Response.json({ ProtectionId: 'prot-new' })
        if (target === 'CreateProtectionGroup')
          return new Response(JSON.stringify({ __type: 'ResourceAlreadyExistsException' }), { status: 400 })

        return Response.json({})
      },
    })

    const result = await client.reconcile({
      protectedResources: [
        { name: 'cdn', resourceArn: cfArn, healthCheckArn },
        { name: 'alb', resourceArn: albArn },
      ],
      protectionGroups: [
        { protectionGroupId: 'prod-edge', aggregation: 'SUM', pattern: 'ALL' },
      ],
      emergencyContacts: [
        { emailAddress: 'ops@stacksjs.com', phoneNumber: '+15550100' },
      ],
      drtLogBucket: 'stacks-drt-logs',
    })

    expect(result.subscriptionArn).toBe('arn:aws:shield::123456789012:subscription/sub-1')
    expect(result.reusedProtections).toEqual(['prot-existing'])
    expect(result.createdProtections).toEqual(['prot-new'])
    expect(result.associatedHealthChecks).toEqual([healthCheckArn])
    expect(result.reconciledGroups).toEqual(['prod-edge'])
    expect(result.emergencyContactsUpdated).toBe(true)
    expect(result.drtLogBucketAssociated).toBe('stacks-drt-logs')
    expect(calls.map(c => c.target)).toEqual([
      'DescribeSubscription',
      'ListProtections',
      'AssociateHealthCheck',
      'CreateProtection',
      'CreateProtectionGroup',
      'UpdateProtectionGroup',
      'UpdateEmergencyContactSettings',
      'AssociateDRTLogBucket',
    ])
  })

  test('validates protected resource ARNs and rejects invalid targets', () => {
    expect(() => validateProtectedResourceArn(cfArn)).not.toThrow()
    expect(() => validateProtectedResourceArn('arn:aws:s3:::my-bucket')).toThrow('Unsupported AWS Shield Advanced resource ARN')
  })
})
