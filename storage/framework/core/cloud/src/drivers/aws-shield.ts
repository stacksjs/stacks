/**
 * AWS Shield Advanced Driver (stacksjs/stacks#664)
 *
 * Manages AWS Shield Advanced resource protections, Route 53 health-based
 * detection associations, protection groups, and DDoS Response Team (DRT)
 * contacts over the `AWSShield_20160616` JSON-RPC API (`us-east-1`).
 *
 * Note: AWS Shield Standard is enabled automatically at no charge on
 * CloudFront, Route 53, ALB, and Elastic IP resources. AWS Shield Advanced
 * requires an active account/organization subscription; every reconciliation
 * calls `DescribeSubscription` first and fails loudly with an actionable
 * subscription error when unsubscribed.
 */

import { createHash, createHmac } from 'node:crypto'

export interface AwsShieldCredentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
}

export interface AwsShieldClientOptions {
  readonly credentials?: AwsShieldCredentials
  readonly region?: string
  readonly endpoint?: string
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly signal?: AbortSignal
  readonly now?: () => Date
}

export interface ShieldSubscription {
  readonly startTime?: number
  readonly endTime?: number
  readonly timeCommitmentInSeconds?: number
  readonly autoRenew?: 'ENABLED' | 'DISABLED'
  readonly subscriptionArn?: string
}

export interface ShieldProtection {
  readonly id: string
  readonly name: string
  readonly resourceArn: string
  readonly healthCheckIds?: readonly string[]
  readonly protectionArn?: string
}

export type ShieldProtectionGroupAggregation = 'SUM' | 'MEAN' | 'MAX'
export type ShieldProtectionGroupPattern = 'ALL' | 'ARBITRARY' | 'BY_RESOURCE_TYPE'

export interface ShieldProtectionGroupConfig {
  readonly protectionGroupId: string
  readonly aggregation: ShieldProtectionGroupAggregation
  readonly pattern: ShieldProtectionGroupPattern
  readonly resourceType?: 'CLOUDFRONT_DISTRIBUTION' | 'ROUTE_53_HOSTED_ZONE' | 'ELASTIC_IP_ALLOCATION' | 'CLASSIC_LOAD_BALANCER' | 'APPLICATION_LOAD_BALANCER' | 'GLOBAL_ACCELERATOR'
  readonly members?: readonly string[]
}

export interface ShieldEmergencyContact {
  readonly emailAddress: string
  readonly phoneNumber?: string
  readonly contactNotes?: string
}

export interface ShieldReconcileConfig {
  readonly protectedResources: ReadonlyArray<{
    readonly name: string
    readonly resourceArn: string
    readonly healthCheckArn?: string
  }>
  readonly protectionGroups?: readonly ShieldProtectionGroupConfig[]
  readonly emergencyContacts?: readonly ShieldEmergencyContact[]
  readonly drtLogBucket?: string
}

export interface ShieldReconcileResult {
  readonly subscriptionArn?: string
  readonly createdProtections: readonly string[]
  readonly reusedProtections: readonly string[]
  readonly associatedHealthChecks: readonly string[]
  readonly reconciledGroups: readonly string[]
  readonly emergencyContactsUpdated: boolean
  readonly drtLogBucketAssociated?: string
}

export class ShieldSubscriptionRequiredError extends Error {
  readonly code = 'SHIELD_ADVANCED_SUBSCRIPTION_REQUIRED'
  constructor(message = 'AWS Shield Advanced is not enabled on this AWS account. Subscribe to AWS Shield Advanced (or rely on automatic AWS Shield Standard) before associating protections.') {
    super(message)
    this.name = 'ShieldSubscriptionRequiredError'
  }
}

const SUPPORTED_RESOURCE_ARN_RE = /^arn:aws[a-z-]*:(?:cloudfront|elasticloadbalancing|ec2|route53|globalaccelerator):[a-z0-9-]*:\d{12}:.+$/
const ROUTE53_HEALTH_CHECK_ARN_RE = /^arn:aws[a-z-]*:route53:::healthcheck\/[A-Za-z0-9-]+$/

export function validateProtectedResourceArn(arn: string): void {
  if (!SUPPORTED_RESOURCE_ARN_RE.test(arn)) {
    throw new Error(
      `Unsupported AWS Shield Advanced resource ARN "${arn}". Expected a CloudFront, ALB/ELB, Route 53, EC2 EIP, or Global Accelerator ARN.`,
    )
  }
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function formatAmzDates(date: Date): { amzDate: string, dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

function signAwsJsonRequest(params: {
  endpoint: string
  region: string
  service: string
  target: string
  body: string
  credentials: AwsShieldCredentials
  now: Date
}): Record<string, string> {

  const url = new URL(params.endpoint)
  const { amzDate, dateStamp } = formatAmzDates(params.now)
  const payloadHash = sha256Hex(params.body)

  const headerMap: Record<string, string> = {
    'content-type': 'application/x-amz-json-1.1',
    'host': url.host,
    'x-amz-date': amzDate,
    'x-amz-target': params.target,
    ...(params.credentials.sessionToken ? { 'x-amz-security-token': params.credentials.sessionToken } : {}),
  }
  const signedKeys = Object.keys(headerMap).sort()
  const canonicalHeaders = signedKeys.map(k => `${k}:${headerMap[k]}\n`).join('')
  const signedHeaders = signedKeys.join(';')
  const canonicalRequest = [
    'POST',
    url.pathname || '/',
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const kDate = hmacSha256(`AWS4${params.credentials.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, params.region)
  const kService = hmacSha256(kRegion, params.service)
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  return {
    'Content-Type': 'application/x-amz-json-1.1',
    'X-Amz-Date': amzDate,
    'X-Amz-Target': params.target,
    ...(params.credentials.sessionToken ? { 'X-Amz-Security-Token': params.credentials.sessionToken } : {}),
    'Authorization': `AWS4-HMAC-SHA256 Credential=${params.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

export class AwsShieldAdvancedClient {
  private readonly credentials: AwsShieldCredentials
  private readonly region: string
  private readonly endpoint: string
  private readonly fetcher: (url: string, init?: RequestInit) => Promise<Response>
  private readonly signal?: AbortSignal
  private readonly now: () => Date

  constructor(options: AwsShieldClientOptions = {}) {
    const accessKeyId = options.credentials?.accessKeyId ?? process.env.AWS_ACCESS_KEY_ID ?? ''
    const secretAccessKey = options.credentials?.secretAccessKey ?? process.env.AWS_SECRET_ACCESS_KEY ?? ''
    const sessionToken = options.credentials?.sessionToken ?? process.env.AWS_SESSION_TOKEN
    if (!accessKeyId || !secretAccessKey)
      throw new Error('AWS Shield Advanced requires AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY credentials')

    this.credentials = { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }
    // AWS Shield Advanced control plane is global and served from us-east-1.
    this.region = options.region ?? 'us-east-1'
    this.endpoint = options.endpoint ?? `https://shield.${this.region}.amazonaws.com/`
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init))
    this.signal = options.signal
    this.now = options.now ?? (() => new Date())
  }

  private async rpc<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
    this.signal?.throwIfAborted()
    const body = JSON.stringify(payload)
    const headers = signAwsJsonRequest({
      endpoint: this.endpoint,
      region: this.region,
      service: 'shield',
      target: `AWSShield_20160616.${action}`,
      body,
      credentials: this.credentials,
      now: this.now(),
    })

    const response = await this.fetcher(this.endpoint, {
      method: 'POST',
      headers,
      body,
      signal: this.signal,
    })

    const text = await response.text()
    let parsed: Record<string, unknown> = {}

    if (text) {
      try { parsed = JSON.parse(text) as Record<string, unknown> }
      catch { parsed = { message: text } }
    }

    if (!response.ok) {
      const errorType = String(parsed.__type ?? parsed.code ?? `HTTP_${response.status}`)
      const errorMessage = String(parsed.message ?? parsed.Message ?? `AWS Shield ${action} failed (HTTP ${response.status})`)
      const err = new Error(`AWS Shield ${action} failed (${errorType}): ${errorMessage}`) as Error & { awsErrorType?: string, statusCode?: number }
      err.awsErrorType = errorType
      err.statusCode = response.status
      throw err
    }

    return parsed as T
  }

  /** Verify an active AWS Shield Advanced subscription, failing loudly when unsubscribed. */
  async describeSubscription(): Promise<ShieldSubscription> {
    try {
      const res = await this.rpc<{ Subscription?: Record<string, unknown> }>('DescribeSubscription')
      const sub = res.Subscription
      if (!sub)
        throw new ShieldSubscriptionRequiredError()

      return {
        startTime: typeof sub.StartTime === 'number' ? sub.StartTime : undefined,
        endTime: typeof sub.EndTime === 'number' ? sub.EndTime : undefined,
        timeCommitmentInSeconds: typeof sub.TimeCommitmentInSeconds === 'number' ? sub.TimeCommitmentInSeconds : undefined,
        autoRenew: sub.AutoRenew === 'ENABLED' || sub.AutoRenew === 'DISABLED' ? sub.AutoRenew : undefined,
        subscriptionArn: typeof sub.SubscriptionArn === 'string' ? sub.SubscriptionArn : undefined,
      }
    }
    catch (error) {
      if (error instanceof ShieldSubscriptionRequiredError) throw error

      const awsType = (error as { awsErrorType?: string })?.awsErrorType ?? ''
      if (awsType.includes('ResourceNotFoundException'))
        throw new ShieldSubscriptionRequiredError()

      throw error
    }
  }

  async listProtections(): Promise<ShieldProtection[]> {
    const protections: ShieldProtection[] = []
    let nextToken: string | undefined

    for (let page = 0; page < 50; page++) {
      const res = await this.rpc<{ Protections?: Array<Record<string, unknown>>, NextToken?: string }>(
        'ListProtections',
        nextToken ? { NextToken: nextToken } : {},
      )

      for (const item of res.Protections ?? []) {
        protections.push({
          id: String(item.Id ?? ''),
          name: String(item.Name ?? ''),
          resourceArn: String(item.ResourceArn ?? ''),
          healthCheckIds: Array.isArray(item.HealthCheckIds) ? item.HealthCheckIds.map(String) : undefined,
          protectionArn: typeof item.ProtectionArn === 'string' ? item.ProtectionArn : undefined,
        })
      }

      if (!res.NextToken) break

      nextToken = res.NextToken
    }

    return protections
  }

  async createProtection(name: string, resourceArn: string): Promise<{ protectionId: string }> {
    if (!name.trim()) throw new Error('Shield protection name is required')
    validateProtectedResourceArn(resourceArn)
    const res = await this.rpc<{ ProtectionId?: string }>('CreateProtection', {
      Name: name.trim(),
      ResourceArn: resourceArn,
    })
    return { protectionId: String(res.ProtectionId ?? '') }
  }

  async deleteProtection(protectionId: string): Promise<void> {
    if (!protectionId.trim()) throw new Error('protectionId is required')

    await this.rpc('DeleteProtection', { ProtectionId: protectionId })
  }

  async associateHealthCheck(protectionId: string, healthCheckArn: string): Promise<void> {
    if (!protectionId.trim()) throw new Error('protectionId is required')
    if (!ROUTE53_HEALTH_CHECK_ARN_RE.test(healthCheckArn))
      throw new Error(`Invalid Route 53 health check ARN "${healthCheckArn}"`)

    await this.rpc('AssociateHealthCheck', {
      ProtectionId: protectionId,
      HealthCheckArn: healthCheckArn,
    })
  }

  async disassociateHealthCheck(protectionId: string, healthCheckArn: string): Promise<void> {
    if (!protectionId.trim()) throw new Error('protectionId is required')

    await this.rpc('DisassociateHealthCheck', {
      ProtectionId: protectionId,
      HealthCheckArn: healthCheckArn,
    })
  }

  async createProtectionGroup(group: ShieldProtectionGroupConfig): Promise<void> {
    if (!group.protectionGroupId.trim()) throw new Error('protectionGroupId is required')
    if (group.pattern === 'ARBITRARY' && (!group.members || group.members.length === 0))
      throw new Error('ARBITRARY protection group requires at least one member resource ARN')
    if (group.pattern === 'BY_RESOURCE_TYPE' && !group.resourceType)
      throw new Error('BY_RESOURCE_TYPE protection group requires resourceType')

    await this.rpc('CreateProtectionGroup', {
      ProtectionGroupId: group.protectionGroupId,
      Aggregation: group.aggregation,
      Pattern: group.pattern,
      ...(group.resourceType ? { ResourceType: group.resourceType } : {}),
      ...(group.members?.length ? { Members: [...group.members] } : {}),
    })
  }

  async updateProtectionGroup(group: ShieldProtectionGroupConfig): Promise<void> {
    if (!group.protectionGroupId.trim()) throw new Error('protectionGroupId is required')

    await this.rpc('UpdateProtectionGroup', {
      ProtectionGroupId: group.protectionGroupId,
      Aggregation: group.aggregation,
      Pattern: group.pattern,
      ...(group.resourceType ? { ResourceType: group.resourceType } : {}),
      ...(group.members?.length ? { Members: [...group.members] } : {}),
    })
  }

  async updateEmergencyContactSettings(contacts: readonly ShieldEmergencyContact[]): Promise<void> {
    if (contacts.length === 0 || contacts.length > 10)
      throw new Error('AWS Shield Advanced supports between 1 and 10 emergency contacts')

    await this.rpc('UpdateEmergencyContactSettings', {
      EmergencyContactList: contacts.map(c => ({
        EmailAddress: c.emailAddress,
        ...(c.phoneNumber ? { PhoneNumber: c.phoneNumber } : {}),
        ...(c.contactNotes ? { ContactNotes: c.contactNotes } : {}),
      })),
    })
  }

  async associateDrtLogBucket(logBucket: string): Promise<void> {
    if (!logBucket.trim()) throw new Error('logBucket is required')

    await this.rpc('AssociateDRTLogBucket', { LogBucket: logBucket.trim() })
  }

  /**
   * Idempotently reconcile AWS Shield Advanced protections, Route 53 health
   * checks, protection groups, and DRT contacts after verifying the account
   * subscription via `DescribeSubscription`.
   */
  async reconcile(config: ShieldReconcileConfig): Promise<ShieldReconcileResult> {
    const subscription = await this.describeSubscription()
    const existing = await this.listProtections()
    const byArn = new Map(existing.map(p => [p.resourceArn, p]))

    const createdProtections: string[] = []
    const reusedProtections: string[] = []
    const associatedHealthChecks: string[] = []

    for (const resource of config.protectedResources) {
      validateProtectedResourceArn(resource.resourceArn)
      const current = byArn.get(resource.resourceArn)
      let protectionId: string

      if (current) {
        protectionId = current.id
        reusedProtections.push(protectionId)
      }
      else {
        const created = await this.createProtection(resource.name, resource.resourceArn)
        protectionId = created.protectionId
        createdProtections.push(protectionId)
      }

      if (resource.healthCheckArn) {
        await this.associateHealthCheck(protectionId, resource.healthCheckArn)
        associatedHealthChecks.push(resource.healthCheckArn)
      }
    }

    const reconciledGroups: string[] = []

    for (const group of config.protectionGroups ?? []) {
      try {
        await this.createProtectionGroup(group)
      }
      catch (error) {
        const awsType = (error as { awsErrorType?: string })?.awsErrorType ?? ''
        if (awsType.includes('ResourceAlreadyExistsException'))
          await this.updateProtectionGroup(group)
        else
          throw error
      }

      reconciledGroups.push(group.protectionGroupId)
    }

    let emergencyContactsUpdated = false

    if (config.emergencyContacts?.length) {
      await this.updateEmergencyContactSettings(config.emergencyContacts)
      emergencyContactsUpdated = true
    }

    let drtLogBucketAssociated: string | undefined

    if (config.drtLogBucket) {
      await this.associateDrtLogBucket(config.drtLogBucket)
      drtLogBucketAssociated = config.drtLogBucket
    }

    return {
      subscriptionArn: subscription.subscriptionArn,
      createdProtections,
      reusedProtections,
      associatedHealthChecks,
      reconciledGroups,
      emergencyContactsUpdated,
      ...(drtLogBucketAssociated ? { drtLogBucketAssociated } : {}),
    }
  }
}

export function createAwsShieldAdvancedClient(options: AwsShieldClientOptions = {}): AwsShieldAdvancedClient {
  return new AwsShieldAdvancedClient(options)
}
