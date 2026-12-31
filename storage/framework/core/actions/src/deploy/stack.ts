/**
 * ts-cloud deployment functions
 * Creates real AWS infrastructure for Stacks deployments
 */
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { withDeployedEnvironmentNames } from '@stacksjs/env/environment-names'
import { path } from '@stacksjs/path'
import { getErrorMessage } from '@stacksjs/utils'
import type { CloudConfig } from '@stacksjs/ts-cloud'
import { useContainerImage } from './container-image'
import { findStack, settledStack } from './stack-state'
import { CLOUDFORMATION_INLINE_TEMPLATE_BYTES, ensureTemplateBucket, templateBucketName } from './template-bucket'

// Load cloud config lazily to avoid import issues
async function getCloudConfig(): Promise<CloudConfig | null> {
  try {
    const cloudConfig = await import(path.projectPath('config/cloud'))
    return withDeployedEnvironmentNames(cloudConfig.tsCloud) || null
  }
  catch {
    return null
  }
}

// Load cloud config lazily to avoid import issues
async function getProjectConfig(): Promise<{ name: string, region: string }> {
  const config = await getCloudConfig()
  return {
    name: config?.project?.name || 'stacks',
    region: config?.project?.region || 'us-east-1',
  }
}

/**
 * Get AWS account ID for the current credentials
 */
async function getAwsAccountId(region: string): Promise<string> {
  try {
    const { AWSClient } = await import('@stacksjs/ts-cloud')
    const client = new AWSClient()

    const params = new URLSearchParams({
      Action: 'GetCallerIdentity',
      Version: '2011-06-15',
    })

    const result = await client.request({
      service: 'sts',
      region,
      method: 'POST',
      path: '/',
      body: params.toString(),
    })

    // Parse the XML response to get Account ID
    const accountMatch = String(result).match(/<Account>(\d+)<\/Account>/)
    if (accountMatch && accountMatch[1]) {
      return accountMatch[1]
    }

    // Fallback: use environment variable if STS fails
    return process.env.AWS_ACCOUNT_ID || ''
  } catch (error) {
    // Fallback to environment variable
    return process.env.AWS_ACCOUNT_ID || ''
  }
}

interface DeployStackOptions {
  environment: string
  region: string
  /** The container image this deploy pushed, for the stack's services to run. */
  image?: string
  waitForCompletion?: boolean
  verbose?: boolean
}

interface DeployFrontendOptions {
  environment: string
  region: string
  buildDir: string
}

/**
 * Generate CloudFormation template using InfrastructureGenerator
 * Supports both server and serverless modes based on config
 */
async function generateTemplate(options: {
  environment: string
  projectName: string
  image?: string
}): Promise<string> {

  const { environment, image } = options
  const cloudConfig = await getCloudConfig()
  if (!cloudConfig) {
    throw new Error('Cloud configuration not found. Ensure config/cloud.ts exports tsCloud.')
  }

  const [{ InfrastructureGenerator }, { withComplianceDefaults }] = await Promise.all([
    import('@stacksjs/ts-cloud'),
    import('@stacksjs/cloud'),
  ])

  // The compliance profile's defaults, such as Multi-AZ databases under hipaa.
  const generator = new InfrastructureGenerator({
    config: withComplianceDefaults(cloudConfig) as ConstructorParameters<typeof InfrastructureGenerator>[0]['config'],
    environment: environment as 'production' | 'staging' | 'development',
  })

  // Use compact JSON to stay under CloudFormation 51200 byte inline limit
  const template = generator.generate().getBuilder().build()
  return JSON.stringify(image ? useContainerImage(template as Parameters<typeof useContainerImage>[0], cloudConfig.project.slug, image) : template)
}

/**
 * Format resource status with color for CDK-style output
 */
function formatResourceStatus(status: string): string {
  // Use ANSI color codes for terminal output
  const colors = {
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    red: '\x1b[31m',
    cyan: '\x1b[36m',
    gray: '\x1b[90m',
    reset: '\x1b[0m',
  }

  if (status.includes('COMPLETE') && !status.includes('ROLLBACK')) {
    return `${colors.green}${status}${colors.reset}`
  }

  if (status.includes('IN_PROGRESS')) {
    return `${colors.yellow}${status}${colors.reset}`
  }

  if (status.includes('FAILED') || status.includes('ROLLBACK')) {
    return `${colors.red}${status}${colors.reset}`
  }

  if (status.includes('DELETE')) {
    return `${colors.gray}${status}${colors.reset}`
  }

  return status
}

/**
 * Setup SSL certificate after deployment
 * Note: DNS records are already set by CloudFormation to point to CloudFront
 */
async function setupDnsAndSsl(options: {
  region: string
  domain: string
  sslDomains: string[]
  hostedZoneId: string
  albDnsName: string
  stackName: string
}): Promise<void> {

  const { region, domain, sslDomains, hostedZoneId, albDnsName, stackName } = options

  console.log('')
  console.log('Setting up SSL certificate...')

  try {
    const { Route53Client, ACMClient, AWSClient } = await import('@stacksjs/ts-cloud')
    const r53 = new Route53Client(region)
    const acm = new ACMClient(region)
    const client = new AWSClient()

    // Note: DNS records pointing to CloudFront are already created by CloudFormation
    // We only need to request and validate SSL certificate here

    // 1. Request SSL certificate
    console.log(`  Requesting SSL certificate for ${domain}...`)
    const certResult = await acm.requestCertificate({
      DomainName: sslDomains[0] ?? domain,
      SubjectAlternativeNames: sslDomains.length > 1 ? sslDomains.slice(1) : undefined,
      ValidationMethod: 'DNS',
    })
    console.log(`  Certificate ARN: ${certResult.CertificateArn}`)

    // 3. Wait for validation options
    await new Promise(r => setTimeout(r, 5000))
    const cert = await acm.describeCertificate({ CertificateArn: certResult.CertificateArn })

    // 4. Add DNS validation records
    console.log('  Adding DNS validation records...')

    for (const opt of cert.DomainValidationOptions || []) {
      if (opt.ResourceRecord) {
        await r53.changeResourceRecordSets({
          HostedZoneId: hostedZoneId,
          ChangeBatch: {
            Changes: [{
              Action: 'UPSERT',
              ResourceRecordSet: {
                Name: opt.ResourceRecord.Name,
                Type: 'CNAME',
                TTL: 300,
                ResourceRecords: [{ Value: opt.ResourceRecord.Value }],
              },
            }],
          },
        })
      }
    }

    console.log('✓ Validation records added')

    // 5. Wait for certificate validation
    console.log('  Waiting for certificate validation (this may take 1-5 minutes)...')

    for (let i = 0; i < 30; i++) {
      const c = await acm.describeCertificate({ CertificateArn: certResult.CertificateArn })

      if (c.Status === 'ISSUED') {
        console.log('✓ Certificate issued!')

        // 6. Get ALB and Target Group ARN from stack
        const { AWSCloudFormationClient } = await import('@stacksjs/ts-cloud')
        const cf = new AWSCloudFormationClient(region)
        const resources = await cf.listStackResources(stackName)
        const albArn = resources.StackResourceSummaries.find(r => r.LogicalResourceId === 'ApplicationLoadBalancer')?.PhysicalResourceId
        // Support both serverless (ECSTargetGroup) and server (WebTargetGroup) modes
        const tgArn = resources.StackResourceSummaries.find(r => r.LogicalResourceId === 'ECSTargetGroup')?.PhysicalResourceId
          || resources.StackResourceSummaries.find(r => r.LogicalResourceId === 'WebTargetGroup')?.PhysicalResourceId

        if (albArn && tgArn) {
          // 7. Create HTTPS listener
          console.log('  Creating HTTPS listener...')
          const createParams = new URLSearchParams({
            Action: 'CreateListener',
            LoadBalancerArn: albArn,
            Protocol: 'HTTPS',
            Port: '443',
            'Certificates.member.1.CertificateArn': certResult.CertificateArn!,
            'DefaultActions.member.1.Type': 'forward',
            'DefaultActions.member.1.TargetGroupArn': tgArn,
            Version: '2015-12-01',
          })

          await client.request({
            service: 'elasticloadbalancing',
            region,
            method: 'POST',
            path: '/',
            body: createParams.toString(),
          })
          console.log('✓ HTTPS listener created!')

          // 8. Update HTTP to HTTPS redirect...
          console.log('  Configuring HTTP to HTTPS redirect...')
          const listParams = new URLSearchParams({
            Action: 'DescribeListeners',
            LoadBalancerArn: albArn,
            Version: '2015-12-01',
          })

          const listResult = await client.request({
            service: 'elasticloadbalancing',
            region,
            method: 'POST',
            path: '/',
            body: listParams.toString(),
          })

          const listeners = listResult?.DescribeListenersResponse?.DescribeListenersResult?.Listeners?.member
            || listResult?.DescribeListenersResult?.Listeners?.member
          const listenerList = (Array.isArray(listeners) ? listeners : listeners ? [listeners] : []) as Array<{ Port?: string | number, ListenerArn?: string }>
          const httpListener = listenerList.find(l => l.Port === '80' || l.Port === 80)

          if (httpListener?.ListenerArn) {
            const modifyParams = new URLSearchParams({
              Action: 'ModifyListener',
              ListenerArn: httpListener.ListenerArn,
              'DefaultActions.member.1.Type': 'redirect',
              'DefaultActions.member.1.RedirectConfig.Protocol': 'HTTPS',
              'DefaultActions.member.1.RedirectConfig.Port': '443',
              'DefaultActions.member.1.RedirectConfig.StatusCode': 'HTTP_301',
              Version: '2015-12-01',
            })

            await client.request({
              service: 'elasticloadbalancing',
              region,
              method: 'POST',
              path: '/',
              body: modifyParams.toString(),
            })
            console.log('✓ HTTP to HTTPS redirect configured!')
          }
        }

        // 9. Update CloudFront distribution with SSL certificate and domain aliases
        const cfDistId = resources.StackResourceSummaries.find(r => r.LogicalResourceId === 'CloudFrontDistribution')?.PhysicalResourceId

        if (cfDistId) {
          console.log('  Updating CloudFront distribution with SSL certificate...')

          // Get current distribution config
          const getDistResult = await client.request({
            service: 'cloudfront',
            region: 'us-east-1', // CloudFront is always us-east-1
            method: 'GET',
            path: `/2020-05-31/distribution/${cfDistId}/config`,
          })

          // Get ETag for conditional update
          const etag = getDistResult._headers?.etag || getDistResult._headers?.ETag

          // Parse the distribution config
          const distConfig = getDistResult.DistributionConfig

          if (distConfig && etag) {
            // Update the config with aliases and SSL certificate
            distConfig.Aliases = {
              Quantity: sslDomains.length,
              Items: sslDomains,
            }
            distConfig.ViewerCertificate = {
              ACMCertificateArn: certResult.CertificateArn,
              SSLSupportMethod: 'sni-only',
              MinimumProtocolVersion: 'TLSv1.2_2021',
              CloudFrontDefaultCertificate: false,
            }

            // Convert config to XML for CloudFront API
            const xmlConfig = `<?xml version="1.0" encoding="UTF-8"?>
<DistributionConfig xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>${distConfig.CallerReference}</CallerReference>
  <Aliases>
    <Quantity>${sslDomains.length}</Quantity>
    <Items>
${sslDomains.map(d => `      <CNAME>${d}</CNAME>`).join('\n')}
    </Items>
  </Aliases>
  <DefaultRootObject>${distConfig.DefaultRootObject || 'index.html'}</DefaultRootObject>
  <Origins>
    <Quantity>${distConfig.Origins?.Quantity || 0}</Quantity>
    <Items>
${((distConfig.Origins?.Items || []) as Array<{
  Id?: string
  DomainName?: string
  OriginPath?: string
  S3OriginConfig?: { OriginAccessIdentity?: string }
  CustomOriginConfig?: { HTTPPort?: number, HTTPSPort?: number, OriginProtocolPolicy?: string, OriginSslProtocols?: { Quantity?: number, Items?: string[] } }
  OriginAccessControlId?: string
  ConnectionAttempts?: number
  ConnectionTimeout?: number
}>).map(o => `      <Origin>
        <Id>${o.Id}</Id>
        <DomainName>${o.DomainName}</DomainName>
        ${o.OriginPath ? `<OriginPath>${o.OriginPath}</OriginPath>` : '<OriginPath></OriginPath>'}
        ${o.S3OriginConfig ? `<S3OriginConfig><OriginAccessIdentity>${o.S3OriginConfig.OriginAccessIdentity || ''}</OriginAccessIdentity></S3OriginConfig>` : ''}
        ${o.CustomOriginConfig ? `<CustomOriginConfig>
          <HTTPPort>${o.CustomOriginConfig.HTTPPort}</HTTPPort>
          <HTTPSPort>${o.CustomOriginConfig.HTTPSPort}</HTTPSPort>
          <OriginProtocolPolicy>${o.CustomOriginConfig.OriginProtocolPolicy}</OriginProtocolPolicy>
          <OriginSslProtocols><Quantity>${o.CustomOriginConfig.OriginSslProtocols?.Quantity || 1}</Quantity><Items>${(o.CustomOriginConfig.OriginSslProtocols?.Items || ['TLSv1.2']).map((p: string) => `<SslProtocol>${p}</SslProtocol>`).join('')}</Items></OriginSslProtocols>
        </CustomOriginConfig>` : ''}
        ${o.OriginAccessControlId ? `<OriginAccessControlId>${o.OriginAccessControlId}</OriginAccessControlId>` : ''}
        <ConnectionAttempts>${o.ConnectionAttempts || 3}</ConnectionAttempts>
        <ConnectionTimeout>${o.ConnectionTimeout || 10}</ConnectionTimeout>
      </Origin>`).join('\n')}
    </Items>
  </Origins>
  <DefaultCacheBehavior>
    <TargetOriginId>${distConfig.DefaultCacheBehavior?.TargetOriginId}</TargetOriginId>
    <ViewerProtocolPolicy>${distConfig.DefaultCacheBehavior?.ViewerProtocolPolicy || 'redirect-to-https'}</ViewerProtocolPolicy>
    <AllowedMethods>
      <Quantity>${distConfig.DefaultCacheBehavior?.AllowedMethods?.Quantity || 3}</Quantity>
      <Items>${(distConfig.DefaultCacheBehavior?.AllowedMethods?.Items || ['GET', 'HEAD', 'OPTIONS']).map((m: string) => `<Method>${m}</Method>`).join('')}</Items>
      <CachedMethods>
        <Quantity>${distConfig.DefaultCacheBehavior?.AllowedMethods?.CachedMethods?.Quantity || 2}</Quantity>
        <Items>${(distConfig.DefaultCacheBehavior?.AllowedMethods?.CachedMethods?.Items || ['GET', 'HEAD']).map((m: string) => `<Method>${m}</Method>`).join('')}</Items>
      </CachedMethods>
    </AllowedMethods>
    <Compress>${distConfig.DefaultCacheBehavior?.Compress !== false}</Compress>
    <CachePolicyId>${distConfig.DefaultCacheBehavior?.CachePolicyId || '658327ea-f89d-4fab-a63d-7e88639e58f6'}</CachePolicyId>
    ${distConfig.DefaultCacheBehavior?.OriginRequestPolicyId ? `<OriginRequestPolicyId>${distConfig.DefaultCacheBehavior.OriginRequestPolicyId}</OriginRequestPolicyId>` : ''}
  </DefaultCacheBehavior>
  <CacheBehaviors>
    <Quantity>${distConfig.CacheBehaviors?.Quantity || 0}</Quantity>
    ${distConfig.CacheBehaviors?.Quantity > 0 ? `<Items>
${((distConfig.CacheBehaviors?.Items || []) as Array<{
  PathPattern?: string
  TargetOriginId?: string
  ViewerProtocolPolicy?: string
  AllowedMethods?: { Quantity?: number, Items?: string[], CachedMethods?: { Quantity?: number, Items?: string[] } }
  Compress?: boolean
  CachePolicyId?: string
  OriginRequestPolicyId?: string
}>).map(cb => `      <CacheBehavior>
        <PathPattern>${cb.PathPattern}</PathPattern>
        <TargetOriginId>${cb.TargetOriginId}</TargetOriginId>
        <ViewerProtocolPolicy>${cb.ViewerProtocolPolicy}</ViewerProtocolPolicy>
        <AllowedMethods>
          <Quantity>${cb.AllowedMethods?.Quantity || 3}</Quantity>
          <Items>${(cb.AllowedMethods?.Items || ['GET', 'HEAD', 'OPTIONS']).map((m: string) => `<Method>${m}</Method>`).join('')}</Items>
          <CachedMethods>
            <Quantity>${cb.AllowedMethods?.CachedMethods?.Quantity || 2}</Quantity>
            <Items>${(cb.AllowedMethods?.CachedMethods?.Items || ['GET', 'HEAD']).map((m: string) => `<Method>${m}</Method>`).join('')}</Items>
          </CachedMethods>
        </AllowedMethods>
        <Compress>${cb.Compress !== false}</Compress>
        <CachePolicyId>${cb.CachePolicyId}</CachePolicyId>
        ${cb.OriginRequestPolicyId ? `<OriginRequestPolicyId>${cb.OriginRequestPolicyId}</OriginRequestPolicyId>` : ''}
      </CacheBehavior>`).join('\n')}
    </Items>` : ''}
  </CacheBehaviors>
  <CustomErrorResponses>
    <Quantity>${distConfig.CustomErrorResponses?.Quantity || 0}</Quantity>
    ${distConfig.CustomErrorResponses?.Quantity > 0 ? `<Items>
${((distConfig.CustomErrorResponses?.Items || []) as Array<{
  ErrorCode?: number
  ResponsePagePath?: string
  ResponseCode?: number
  ErrorCachingMinTTL?: number
}>).map(e => `      <CustomErrorResponse>
        <ErrorCode>${e.ErrorCode}</ErrorCode>
        <ResponsePagePath>${e.ResponsePagePath}</ResponsePagePath>
        <ResponseCode>${e.ResponseCode}</ResponseCode>
        <ErrorCachingMinTTL>${e.ErrorCachingMinTTL}</ErrorCachingMinTTL>
      </CustomErrorResponse>`).join('\n')}
    </Items>` : ''}
  </CustomErrorResponses>
  <Comment>${distConfig.Comment || ''}</Comment>
  <PriceClass>${distConfig.PriceClass || 'PriceClass_100'}</PriceClass>
  <Enabled>${distConfig.Enabled !== false}</Enabled>
  <ViewerCertificate>
    <ACMCertificateArn>${certResult.CertificateArn}</ACMCertificateArn>
    <SSLSupportMethod>sni-only</SSLSupportMethod>
    <MinimumProtocolVersion>TLSv1.2_2021</MinimumProtocolVersion>
  </ViewerCertificate>
  <HttpVersion>${distConfig.HttpVersion || 'http2and3'}</HttpVersion>
  <IsIPV6Enabled>${distConfig.IsIPV6Enabled !== false}</IsIPV6Enabled>
</DistributionConfig>`

            await client.request({
              service: 'cloudfront',
              region: 'us-east-1',
              method: 'PUT',
              path: `/2020-05-31/distribution/${cfDistId}/config`,
              headers: {
                'Content-Type': 'application/xml',
                'If-Match': etag,
              },
              body: xmlConfig,
            })
            console.log('✓ CloudFront distribution updated with SSL certificate!')
          }
        }

        console.log('')
        console.log(`✓ SSL setup complete! https://${domain} should be accessible shortly.`)
        console.log('')
        return
      }

      if (c.Status === 'FAILED') {
        console.log('✗ Certificate validation failed!')
        return
      }

      await new Promise(r => setTimeout(r, 10000))
    }

    console.log('⚠ Certificate validation timed out. Please check AWS Console.')
  }
  catch (error: unknown) {
    console.log(`✗ DNS/SSL setup failed: ${getErrorMessage(error)}`)
    console.log('  You can manually set up DNS and SSL using ./buddy cloud:ssl')
  }
}

/**
 * Deploy the infrastructure stack using ts-cloud
 */
export async function deployStack(options: DeployStackOptions): Promise<void> {
  const { environment, region, image, waitForCompletion = true, verbose = false } = options

  const projectConfig = await getProjectConfig()
  const projectName = projectConfig.name
  // The name @stacksjs/cloud looks the stack up by - its jump box, its
  // deployment state - so the two cannot drift apart again.
  const { deployedStackName } = await import('@stacksjs/cloud')
  const { AWSCloudFormationClient } = await import('@stacksjs/ts-cloud')
  const cf = new AWSCloudFormationClient(region)
  const stackName = await deployedStackName(cf, undefined, environment)

  if (verbose) console.log(`Deploying ${stackName} to ${region}...`)

  try {
    // Check deployment mode from cloud config
    const cloudConfig = await getCloudConfig()
    const deploymentMode = cloudConfig?.infrastructure?.compute?.mode || cloudConfig?.mode || 'server'

    // Generate the template using InfrastructureGenerator
    if (verbose) console.log(`Generating CloudFormation template (${deploymentMode} mode)...`)

    const templateBody = await generateTemplate({
      environment,
      projectName,
      image,
    })

    // Cross-region failover replicas (`infrastructure.storage.<name>.failover`,
    // stacksjs/stacks#1159) live outside the stack: a stack can only create
    // buckets in its own region. The template lists them; create each before
    // the stack, whose replication rule S3 rejects without a versioned
    // destination, and grant the distribution read access once it exists.
    const {
      ensureFailoverReplicaBuckets,
      grantFailoverReplicaAccess,
      seedFailoverReplicas,
      storageFailoverReplicasFromTemplate,
    } = await import('@stacksjs/ts-cloud')
    const failoverReplicas = storageFailoverReplicasFromTemplate(templateBody)

    if (failoverReplicas.length > 0) {
      console.log(`Ensuring ${failoverReplicas.length} failover replica bucket(s)...`)
      await ensureFailoverReplicaBuckets(failoverReplicas, message => console.log(`  ${message}`))
    }

    // A template over CloudFormation's inline limit is read from S3 instead.
    let templateUrl: string | undefined

    if (Buffer.byteLength(templateBody, 'utf-8') > CLOUDFORMATION_INLINE_TEMPLATE_BYTES) {
      if (verbose) console.log(`Template exceeds inline limit (${Buffer.byteLength(templateBody, 'utf-8')} bytes), uploading to S3...`)
      const { S3Client: S3 } = await import('@stacksjs/ts-cloud')
      const s3 = new S3(region)
      const templateBucket = templateBucketName(projectName, region)

      // There, and refusing plain HTTP, before the template goes into it.
      await ensureTemplateBucket(s3, templateBucket)

      const templateKey = `${stackName}/template-${Date.now()}.json`
      await s3.putObject({
        bucket: templateBucket,
        key: templateKey,
        body: templateBody,
        contentType: 'application/json',
      })

      templateUrl = `https://${templateBucket}.s3.${region}.amazonaws.com/${templateKey}`
      if (verbose) console.log(`Template uploaded to: ${templateUrl}`)
    }

    // Helper to get the right template parameter for CF API calls
    const _templateParam = templateUrl
      ? { templateUrl }
      : { templateBody }

    const stack = await settledStack(cf, stackName)
    let stackExists = stack !== undefined

    if (stack) {
      if (verbose) console.log(`Current status: ${formatResourceStatus(stack.StackStatus!)}`)

      // UPDATE_ROLLBACK_COMPLETE means a previous update failed but the stack
      // rolled back successfully -- it is safe to run another update.
      if (stack.StackStatus === 'UPDATE_ROLLBACK_COMPLETE') {
        console.log('Stack rolled back from a previous update. Re-deploying...')
      }
      // ROLLBACK_COMPLETE / CREATE_FAILED / ROLLBACK_FAILED mean the initial
      // creation failed. The only option is to delete and recreate.
      else if (['ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'CREATE_FAILED'].includes(stack.StackStatus!)) {
        console.log(`Stack is in ${stack.StackStatus} state. Deleting before recreating...`)
        await cf.deleteStack(stackName)
        await cf.waitForStack(stackName, 'stack-delete-complete')
        stackExists = false
      }
    }

    if (stackExists) {
      // Update existing stack
      console.log('Updating stack...')
      console.log('')

      try {
        // ts-cloud-core uses templateURL (not templateUrl)
        const updateParam = templateUrl
          ? { templateURL: templateUrl }
          : { templateBody }
        await cf.updateStack({
          stackName,
          ...updateParam,
          capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM'],
          tags: [
            { Key: 'Environment', Value: environment },
            { Key: 'Project', Value: projectName },
            { Key: 'ManagedBy', Value: 'stacks' },
          ],
        })

        if (waitForCompletion) {
          // Print header for resource status table
          console.log(`  ${'Resource'.padEnd(35)} ${'Type'.padEnd(30)} Status`)
          console.log('  ' + '─'.repeat(85))

          await cf.waitForStack(stackName, 'stack-update-complete')
          console.log('')
        }
      }
      catch (error: unknown) {
        if (getErrorMessage(error)?.includes('No updates are to be performed')) {
          console.log('✓ Stack is up to date (no changes)')
        }
        else {
          throw error
        }
      }
    }
    else {
      // A bucket an earlier stack retained is not touched. A deploy used to empty
      // and delete the assets and frontend buckets here, without asking, whenever
      // it found no stack; a retained bucket is retained because it holds files.
      // When one is in the way CloudFormation says which, and `buddy cloud:cleanup`
      // removes it on request.
      // Create new stack
      console.log('Creating stack...')
      console.log('')
      // ts-cloud-core uses templateURL (not templateUrl)
      const createParam = templateUrl
        ? { templateURL: templateUrl }
        : { templateBody }
      const stackId = await cf.createStack({
        stackName,
        ...createParam,
        capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM'],
        tags: [
          { Key: 'Environment', Value: environment },
          { Key: 'Project', Value: projectName },
          { Key: 'ManagedBy', Value: 'stacks' },
        ],
        onFailure: 'ROLLBACK',
        timeoutInMinutes: 30,
      })
      if (verbose) console.log(`Stack ID: ${stackId}`)

      if (waitForCompletion) {
        // Print header for resource status table
        console.log(`  ${'Resource'.padEnd(35)} ${'Type'.padEnd(30)} Status`)
        console.log('  ' + '─'.repeat(85))

        await cf.waitForStack(stackName, 'stack-create-complete')
        console.log('')
      }
    }

    if (failoverReplicas.length > 0) {
      const failoverOutputs: Record<string, string> = {}

      for (const output of (await cf.describeStacks({ stackName })).Stacks?.[0]?.Outputs || []) {
        if (output.OutputKey && output.OutputValue)
          failoverOutputs[output.OutputKey] = output.OutputValue
      }

      await grantFailoverReplicaAccess(failoverReplicas, failoverOutputs, message => console.log(`  ${message}`))
      // S3 replication only copies writes made after it was configured.
      await seedFailoverReplicas(failoverReplicas, message => console.log(`  ${message}`))
    }

    // Get cloud config for domain info (reuse cloudConfig from above)
    const siteDomain = cloudConfig?.infrastructure?.dns?.domain
    const sslConfig = cloudConfig?.infrastructure?.ssl || { enabled: true, domains: [] }
    const sslDomains = sslConfig.domains?.length ? sslConfig.domains : siteDomain ? [siteDomain, `www.${siteDomain}`] : []

    // Get stack outputs
    try {
      const stack = (await cf.describeStacks({ stackName })).Stacks?.[0]

      if (stack && stack.StackStatus) {
        // Parse outputs from stack description
        const outputs: Record<string, string> = {}

        for (const output of stack.Outputs || []) {
          if (output.OutputKey && output.OutputValue) {
            outputs[output.OutputKey] = output.OutputValue
          }
        }

        console.log('═══════════════════════════════════════════════════════════════════════════════════════')
        console.log('')
        console.log('  ✓ Infrastructure deployed successfully')
        console.log('')
        console.log(`    Stack:       ${stackName}`)
        console.log(`    Status:      ${stack.StackStatus}`)
        if (siteDomain)
          console.log(`    Domain:      https://${siteDomain}`)

        if (outputs.LoadBalancerDNS) {
          console.log(`    Load Balancer: ${outputs.LoadBalancerDNS}`)
        }

        if (outputs.WebServerPublicIP) {
          console.log(`    Server IP:   ${outputs.WebServerPublicIP}`)
        }

        if (outputs.AssetsBucketName && verbose) {
          console.log(`    Assets:      ${outputs.AssetsBucketName}`)
        }

        console.log('')
        console.log('═══════════════════════════════════════════════════════════════════════════════════════')
        console.log('')

        // Auto-setup DNS and SSL if configured
        if (sslConfig.enabled && siteDomain && cloudConfig?.infrastructure?.dns?.hostedZoneId && outputs.LoadBalancerDNS) {
          await setupDnsAndSsl({
            region,
            domain: siteDomain,
            sslDomains,
            hostedZoneId: cloudConfig.infrastructure.dns.hostedZoneId,
            albDnsName: outputs.LoadBalancerDNS,
            stackName,
          })
        }
        else if (!sslConfig.certificateArn && verbose) {
          console.log('  Next steps:')
          console.log('  1. DNS records need to be updated to point to the ALB')
          console.log('  2. SSL certificate needs to be requested and attached')
          console.log(`     Run: ./buddy cloud:ssl to set up SSL${siteDomain ? ` for ${siteDomain}` : ''}`)
          console.log('')
        }
      }
    }
    catch {
      // Outputs might not be available yet
    }
  }
  catch (error: unknown) {
    console.error(`Stack deployment failed: ${getErrorMessage(error)}`)
    throw error
  }
}

/**
 * Deploy frontend assets to S3
 */
export async function deployFrontend(options: DeployFrontendOptions): Promise<void> {
  const { environment, region, buildDir } = options

  log.info(`Deploying frontend from ${buildDir} to ${environment} in ${region}...`)

  try {
    const { S3Client, AWSCloudFormationClient } = await import('@stacksjs/ts-cloud')

    const s3 = new S3Client(region)
    const cf = new AWSCloudFormationClient(region)

    // Get bucket name from stack outputs
    const { deployedStackName } = await import('@stacksjs/cloud')
    const stackName = await deployedStackName(cf, undefined, environment)
    const stack = (await cf.describeStacks({ stackName })).Stacks?.[0]
    const bucketName = stack?.Outputs?.find((o: { OutputKey: string }) => o.OutputKey === 'AssetsBucketName')?.OutputValue

    if (!bucketName) {
      throw new Error('Assets bucket not found in stack outputs')
    }

    // Sync files to S3
    log.info(`Syncing ${buildDir} to s3://${bucketName}/...`)
    await s3.sync({
      source: buildDir,
      bucket: bucketName,
      delete: true,
      cacheControl: 'max-age=31536000',
    })

    log.success('Frontend deployment completed!')
  }
  catch (error: unknown) {
    log.error(`Frontend deployment failed: ${getErrorMessage(error)}`)
    throw error
  }
}

/**
 * Get deployment status and outputs
 */
export async function getDeploymentStatus(_options: { environment: string, region: string }): Promise<{
  status: string
  outputs: Record<string, string>
}> {
  const { environment, region } = _options
  const { deployedStackName } = await import('@stacksjs/cloud')
  const { AWSCloudFormationClient } = await import('@stacksjs/ts-cloud')
  const cf = new AWSCloudFormationClient(region)

  const stack = await findStack(cf, await deployedStackName(cf, undefined, environment))
  const outputs: Record<string, string> = {}
  for (const output of stack?.Outputs || []) {
    if (output.OutputKey && output.OutputValue)
      outputs[output.OutputKey] = output.OutputValue
  }

  return { status: stack?.StackStatus ?? 'NOT_FOUND', outputs }
}

interface UndeployStackOptions {
  environment: string
  region: string
  verbose?: boolean
}

/**
 * Undeploy the infrastructure stack using ts-cloud with CDK-style status updates
 */
export async function undeployStack(options: UndeployStackOptions): Promise<void> {
  const { environment, region, verbose } = options

  const projectConfig = await getProjectConfig()
  // The name `deployStack()` created it under, and @stacksjs/cloud reads.
  const { deployedStackName } = await import('@stacksjs/cloud')
  const { AWSCloudFormationClient, AWSClient } = await import('@stacksjs/ts-cloud')
  const cf = new AWSCloudFormationClient(region)
  const stackName = await deployedStackName(cf, undefined, environment)

  console.log(`Undeploying ${stackName} from ${region}...`)
  console.log('')

  try {
    // Check if stack exists, once whatever is running on it has finished
    const stack = await settledStack(cf, stackName)
    if (stack)
      console.log(`Current status: ${formatResourceStatus(stack.StackStatus!)}`)
    else {
      console.log(`Stack ${stackName} does not exist. Nothing to undeploy.`)
      return
    }

    // Clean up any HTTPS listeners before deletion to avoid DELETE_FAILED
    if (verbose) console.log('Checking for resources to clean up before deletion...')

    try {
      const client = new AWSClient()

      // Get ALB from stack resources using AWSCloudFormationClient
      const { AWSCloudFormationClient: AwsCfn } = await import('@stacksjs/ts-cloud')
      const awsCfn = new AwsCfn(region)
      const resourcesResult = await awsCfn.listStackResources(stackName)
      const resources = resourcesResult.StackResourceSummaries || []

      const albResource = resources.find(r => r.LogicalResourceId === 'ApplicationLoadBalancer')

      if (albResource?.PhysicalResourceId) {
        const albArn = albResource.PhysicalResourceId

        // Get all listeners
        const listParams: Record<string, string> = {
          Action: 'DescribeListeners',
          LoadBalancerArn: albArn,
          Version: '2015-12-01',
        }

        const listResult = await client.request({
          service: 'elasticloadbalancing',
          region,
          method: 'POST',
          path: '/',
          body: new URLSearchParams(listParams).toString(),
        })

        const listeners = listResult?.DescribeListenersResult?.Listeners?.member
          || listResult?.DescribeListenersResponse?.DescribeListenersResult?.Listeners?.member
        const listenerList = (Array.isArray(listeners) ? listeners : listeners ? [listeners] : []) as Array<{ Protocol?: string, Port?: string | number, ListenerArn?: string }>

        // Delete any HTTPS listeners (manually added, not part of stack)
        let deletedListeners = 0

        for (const listener of listenerList) {
          if (listener.Protocol === 'HTTPS') {
            if (verbose) console.log(`  Removing HTTPS listener on port ${listener.Port}...`)
            const deleteParams: Record<string, string> = {
              Action: 'DeleteListener',
              ListenerArn: String(listener.ListenerArn ?? ''),
              Version: '2015-12-01',
            }

            await client.request({
              service: 'elasticloadbalancing',
              region,
              method: 'POST',
              path: '/',
              body: new URLSearchParams(deleteParams).toString(),
            })
            deletedListeners++
          }
        }

        if (deletedListeners > 0 && verbose) {
          console.log(`✓ Cleaned up ${deletedListeners} HTTPS listener(s)`)
          await new Promise(resolve => setTimeout(resolve, 2000))
        }
      }
    }
    catch (cleanupError: unknown) {
      if (verbose) {
        console.log(`Warning: ${getErrorMessage(cleanupError)}`)
      }
    }

    // Initiate stack deletion
    console.log('Deleting stack...')
    console.log('')

    await cf.deleteStack(stackName)

    // Print header for resource status table
    console.log(`  ${'Resource'.padEnd(35)} ${'Type'.padEnd(30)} Status`)
    console.log('  ' + '─'.repeat(85))

    // Wait for deletion with progress callback - only show DELETE events
    await cf.waitForStack(stackName, 'stack-delete-complete')

    // Clean up any retained resources (S3 buckets with DeletionPolicy: Retain)
    try {
      const { S3Client } = await import('@stacksjs/ts-cloud')
      const s3 = new S3Client(region)

      // Calculate the bucket names that would have been created
      const accountId = await getAwsAccountId(region)
      const assetsBucketName = `${projectConfig.name}-${environment}-assets-${accountId}`
      const frontendBucketName = `${projectConfig.name}-${environment}-frontend-${accountId}`

      console.log(`Cleaning up retained buckets...`)

      // Try to delete the assets bucket if it exists
      try {
        await s3.emptyAndDeleteBucket(assetsBucketName)
        console.log(`✓ Assets bucket deleted successfully`)
      } catch (bucketError: unknown) {
        const msg = getErrorMessage(bucketError)
        // Bucket might not exist, which is fine
        if (!msg.includes('NoSuchBucket') && !msg.includes('does not exist')) {
          console.log(`⚠ Could not delete assets bucket: ${msg}`)
        } else {
          console.log(`✓ No retained assets bucket to clean up`)
        }
      }

      // Try to delete the frontend bucket if it exists
      try {
        await s3.emptyAndDeleteBucket(frontendBucketName)
        console.log(`✓ Frontend bucket deleted successfully`)
      } catch (bucketError: unknown) {
        const msg = getErrorMessage(bucketError)
        // Bucket might not exist, which is fine
        if (!msg.includes('NoSuchBucket') && !msg.includes('does not exist')) {
          console.log(`⚠ Could not delete frontend bucket: ${msg}`)
        } else {
          console.log(`✓ No retained frontend bucket to clean up`)
        }
      }
    } catch (cleanupError: unknown) {
      console.log(`⚠ Cleanup error: ${getErrorMessage(cleanupError)}`)
    }

    console.log('')
    console.log('═══════════════════════════════════════════════════════════════════════════════════════')
    console.log('')
    console.log('  ✓ Infrastructure removed successfully')
    console.log('')
    console.log(`    Stack:       ${stackName}`)
    console.log(`    Environment: ${environment}`)
    console.log(`    Region:      ${region}`)
    console.log('')
    console.log('═══════════════════════════════════════════════════════════════════════════════════════')
    console.log('')
  }
  catch (error: unknown) {
    const errorStr = String(getErrorMessage(error) || error)

    // Handle stack doesn't exist
    if (errorStr.includes('does not exist')) {
      console.log('')
      console.log('✓ Stack already deleted or does not exist.')
      return
    }

    // Handle DELETE_FAILED - need to retain some resources
    if ((error as { code?: string }).code === 'DELETE_FAILED' || errorStr.includes('DELETE_FAILED')) {
      console.log('')
      console.log('Some resources could not be deleted automatically')
      console.log('Identifying resources to retain...')

      const { AWSCloudFormationClient: AwsCfnRetry } = await import('@stacksjs/ts-cloud')
      const awsCfnRetry = new AwsCfnRetry(region)

      try {
        const resourcesResult = await awsCfnRetry.listStackResources(stackName)
        const resources = resourcesResult.StackResourceSummaries || []
        const failedResources = resources
          .filter(r => r.ResourceStatus === 'DELETE_FAILED')
          .map(r => r.LogicalResourceId)

        if (failedResources.length > 0) {
          console.log(`Retaining ${failedResources.length} resource(s):`)
          failedResources.forEach((r: string) => console.log(`  - ${r}`))
          console.log('')

          // Retry with retained resources
          console.log('Retrying deletion with retained resources...')
          await awsCfnRetry.deleteStack(stackName, undefined, failedResources)
          const { AWSCloudFormationClient: CfRetry } = await import('@stacksjs/ts-cloud')
          const cfRetry = new CfRetry(region)
          await cfRetry.waitForStack(stackName, 'stack-delete-complete')

          console.log('')
          console.log('✓ Stack removed (with retained resources)')
          console.log('')
          console.log('Note: Some resources were retained and may need manual cleanup.')
          console.log('Run `./buddy cloud:cleanup` to clean up remaining resources.')
          return
        }
      }
      catch (retryError: unknown) {
        const retryErrorStr = String(getErrorMessage(retryError) || retryError)

        if (retryErrorStr.includes('does not exist')) {
          console.log('')
          console.log('✓ Stack deleted successfully!')
          return
        }

        throw retryError
      }
    }

    console.error(`Stack deletion failed: ${getErrorMessage(error)}`)
    throw error
  }
}
