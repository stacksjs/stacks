/**
 * Stack Deployment Module
 *
 * Handles full infrastructure stack deployment using ts-cloud CloudFormation.
 * Generates and deploys infrastructure based on cloud.config.ts
 */

import type { CloudConfig, EnvironmentType } from '@stacksjs/ts-cloud'
import { AWSCloudFormationClient as CloudFormationClient, ensureFailoverReplicaBuckets, grantFailoverReplicaAccess, InfrastructureGenerator, Route53Client, seedFailoverReplicas, SESClient, storageFailoverReplicasFromTemplate } from '@stacksjs/ts-cloud'
import { withComplianceDefaults } from '@stacksjs/cloud'
import { getErrorMessage } from '@stacksjs/utils'

// Import tsCloud config from Stacks config system
import { tsCloud as config } from '~/config/cloud'

/**
 * Retry an async operation with exponential backoff and jitter
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number; label?: string } = {},
): Promise<T> {
  const { maxRetries = 3, baseDelayMs = 500, maxDelayMs = 10000, label = 'operation' } = options
  let lastError: Error | undefined

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    }
    catch (error: unknown) {
      lastError = error instanceof Error ? error : new Error(getErrorMessage(error))
      // Don't retry on non-transient errors. We expanded this list because
      // the previous shape silently retried 3× on errors that physically
      // cannot succeed without the user changing config (insufficient
      // permissions, malformed parameters, missing prerequisites). That
      // turned a 1s "fix your IAM policy" hint into a 30s wait + the
      // same hint, on every deploy.
      const message = getErrorMessage(error)
      const errObj = error && typeof error === 'object' ? error as { code?: unknown, name?: unknown } : undefined
      const code = String(errObj?.code || errObj?.name || '')
      const NON_TRANSIENT = [
        'ValidationError',
        'AccessDenied',
        'InvalidParameter',
        'InvalidParameterValue',
        'InvalidParameterCombination',
        'UnauthorizedOperation',
        'AuthFailure',
        'OptInRequired',
        'NotAuthorized',
        'AlreadyExistsException',
        'EntityAlreadyExists',
        'ResourceNotFoundException',
        'NoSuchBucket',
        'NoSuchKey',
        'MalformedPolicyDocument',
        'LimitExceeded',
      ]

      if (NON_TRANSIENT.some(needle => message.includes(needle) || code.includes(needle))) {
        throw error
      }

      if (attempt < maxRetries) {
        const delay = Math.min(baseDelayMs * 2 ** attempt + Math.random() * baseDelayMs, maxDelayMs)
        console.log(`   ⟳ Retrying ${label} (attempt ${attempt + 2}/${maxRetries + 1}) in ${Math.round(delay)}ms...`)
        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
  }

  throw lastError
}

export interface StackDeployOptions {
  environment: string
  region: string
  stackName?: string
  waitForCompletion?: boolean
  verbose?: boolean
  timeoutMinutes?: number
  /** Opt in to deleting unmanaged Route53 records that collide with template records. */
  cleanupOrphanedDns?: boolean
  /** Opt in to removing BOUNCE-only SES suppressions for configured mailboxes. */
  cleanupSesSuppressions?: boolean
}

/**
 * Deploy infrastructure stack using CloudFormation
 */
export async function deployStack(options: StackDeployOptions): Promise<void> {
  const {
    environment,
    region,
    stackName,
    waitForCompletion = true,
  } = options

  console.log('🏗️  Deploying infrastructure stack...')
  console.log(`   Environment: ${environment}`)
  console.log(`   Region: ${region}\n`)

  // Use bunfig-loaded config
  const cloudConfig = config as CloudConfig
  const envConfig = cloudConfig.environments?.[environment]

  if (!envConfig) {
    throw new Error(`Environment "${environment}" not found in cloud.config.ts`)
  }

  // Generate CloudFormation template
  console.log('📝 Generating CloudFormation template...')

  const generator = new InfrastructureGenerator({
    config: withComplianceDefaults(cloudConfig),
    environment: environment as EnvironmentType,
  })

  const template = generator.generate().toJSON()
  console.log(`   ✅ Template generated (${template.length} bytes)`)

  // Cross-region failover replicas (stacksjs/stacks#1159) live outside the
  // stack, which can only create buckets in its own region. Create them first:
  // S3 rejects the stack's replication rule without a versioned destination.
  const failoverReplicas = storageFailoverReplicasFromTemplate(template)

  if (failoverReplicas.length > 0) {
    console.log(`   Ensuring ${failoverReplicas.length} failover replica bucket(s)...`)
    await ensureFailoverReplicaBuckets(failoverReplicas, message => console.log(`   ${message}`))
  }

  // Initialize CloudFormation client
  const cfn = new CloudFormationClient(region)

  // Determine stack name
  const finalStackName = stackName || `${cloudConfig.project.slug}-cloud`

  console.log(`\n☁️  Deploying to CloudFormation...`)
  console.log(`   Stack: ${finalStackName}`)

  // Check if stack exists
  let stackExists = false

  try {
    const stacks = await withRetry(
      () => cfn.describeStacks({ stackName: finalStackName }),
      { label: 'describeStacks' },
    )
    stackExists = stacks.Stacks && stacks.Stacks.length > 0
  } catch (error: unknown) {
    const msg = getErrorMessage(error)
    // Only treat "does not exist" as stack-not-found
    if (msg.includes('does not exist') || msg.includes('Stack with id') || msg.includes('not found')) {
      stackExists = false
    } else {
      // Auth errors, rate limits, network issues — don't silently swallow
      throw error
    }
  }

  if (stackExists) {
    // Re-check current state before acting (handles race conditions)
    const stateCheck = await withRetry(
      () => cfn.describeStacks({ stackName: finalStackName }),
      { label: 'state check' },
    )
    let currentStatus = stateCheck.Stacks?.[0]?.StackStatus || ''

    // Wait for any in-progress operation to finish
    if (currentStatus.endsWith('_IN_PROGRESS')) {
      console.log(`   Stack is busy (${currentStatus}). Waiting...`)
      const waitType = currentStatus.startsWith('DELETE')
        ? 'DELETE_COMPLETE'
        : currentStatus.startsWith('UPDATE_ROLLBACK')
          ? 'UPDATE_ROLLBACK_COMPLETE'
          : currentStatus.startsWith('ROLLBACK')
            ? 'ROLLBACK_COMPLETE'
            : currentStatus.startsWith('CREATE')
              ? 'CREATE_COMPLETE'
              : 'UPDATE_COMPLETE'
      await waitForStackComplete(cfn, finalStackName, waitType, options.timeoutMinutes)
      // Re-check and refresh currentStatus after operation completes
      try {
        const refreshed = await cfn.describeStacks({ stackName: finalStackName })
        currentStatus = refreshed.Stacks?.[0]?.StackStatus || ''

        if (!refreshed.Stacks?.length || currentStatus === 'DELETE_COMPLETE') {
          stackExists = false
        }
      }
      catch (err: unknown) {
        const msg = getErrorMessage(err)

        if (msg.includes('does not exist') || msg.includes('not found')) {
          stackExists = false
          currentStatus = 'DELETE_COMPLETE'
        }
        else {
          throw err
        }
      }
    }

    // UPDATE_ROLLBACK_COMPLETE is safe -- previous update rolled back, ready for new update
    if (stackExists && currentStatus === 'UPDATE_ROLLBACK_COMPLETE') {
      console.log('   Stack rolled back from a previous update. Re-deploying...')
      // Fall through to update below
    }
    // Failed initial creation -- must delete and recreate
    else if (stackExists && (currentStatus === 'ROLLBACK_COMPLETE' || currentStatus === 'ROLLBACK_FAILED' || currentStatus === 'CREATE_FAILED')) {
      console.log(`   Stack is in ${currentStatus} state. Deleting before recreating...`)
      await cfn.deleteStack(finalStackName)
      await waitForStackDelete(cfn, finalStackName, options.timeoutMinutes)
      stackExists = false
    }
    // Fully deleted -- treat as non-existent
    else if (currentStatus === 'DELETE_COMPLETE') {
      stackExists = false
    }
  }

  // Opt-in pre-deploy cleanups (never run destructively by default)
  if (options.cleanupOrphanedDns) {
    await cleanupOrphanedRoute53Records(template, cfn, finalStackName, region)
  }

  if (options.cleanupSesSuppressions) {
    await cleanupSesSuppressionList(cloudConfig, region)
  }

  if (stackExists) {
    console.log('   📦 Stack exists, updating...')

    try {
      const result = await cfn.updateStack({
        stackName: finalStackName,
        templateBody: template,
        capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM'],
        tags: [
          { Key: 'Environment', Value: environment },
          { Key: 'Project', Value: cloudConfig.project.name },
          { Key: 'ManagedBy', Value: 'stacks' },
        ],
      })

      console.log(`   ✅ Stack update initiated`)
      console.log(`   Stack ID: ${result.StackId}`)

      if (waitForCompletion) {
        await waitForStackComplete(cfn, finalStackName, 'UPDATE_COMPLETE', options.timeoutMinutes)
      }
    } catch (error: unknown) {
      if (getErrorMessage(error)?.includes('No updates are to be performed')) {
        console.log('   ℹ️  No changes detected - stack is up to date')
      } else {
        throw error
      }
    }
  } else {
    console.log('   🆕 Creating new stack...')

    const result = await cfn.createStack({
      stackName: finalStackName,
      templateBody: template,
      capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM'],
      tags: [
        { Key: 'Environment', Value: environment },
        { Key: 'Project', Value: cloudConfig.project.name },
        { Key: 'ManagedBy', Value: 'stacks' },
      ],
      onFailure: 'ROLLBACK',
    })

    console.log(`   ✅ Stack creation initiated`)
    console.log(`   Stack ID: ${result.StackId}`)

    if (waitForCompletion) {
      await waitForStackComplete(cfn, finalStackName, 'CREATE_COMPLETE', options.timeoutMinutes)
    }
  }

  // Get stack outputs
  if (waitForCompletion) {
    const outputsResult = await cfn.describeStacks({ stackName: finalStackName })
    const stack = outputsResult.Stacks?.[0]

    if (failoverReplicas.length > 0) {
      const outputs: Record<string, string> = {}

      for (const output of stack?.Outputs || []) {
        if (output.OutputKey && output.OutputValue)
          outputs[output.OutputKey] = output.OutputValue
      }

      await grantFailoverReplicaAccess(failoverReplicas, outputs, message => console.log(`   ${message}`))
      await seedFailoverReplicas(failoverReplicas, message => console.log(`   ${message}`))
    }

    if (stack?.Outputs && stack.Outputs.length > 0) {
      console.log('\n📋 Stack Outputs:')

      for (const output of stack.Outputs) {
        console.log(`   ${output.OutputKey}: ${output.OutputValue}`)
      }
    }
  }

  console.log('\n✅ Stack deployment completed!')
}

/**
 * Wait for stack operation to complete
 */
async function waitForStackComplete(
  cfn: CloudFormationClient,
  stackName: string,
  targetStatus: string,
  timeoutMinutes = 20,
): Promise<void> {
  console.log(`\n⏳ Waiting for stack to reach ${targetStatus} (timeout: ${timeoutMinutes}m)...`)

  const startTime = Date.now()
  const timeoutMs = timeoutMinutes * 60 * 1000
  let pollInterval = 5000 // start at 5s
  const maxPollInterval = 15000 // cap at 15s
  let lastDisplayedEvent: string | null = null

  while (Date.now() - startTime < timeoutMs) {
    const pollResult = await withRetry(
      () => cfn.describeStacks({ stackName }),
      { label: 'poll describeStacks' },
    )
    const stack = pollResult.Stacks?.[0]

    if (!stack) {
      throw new Error(`Stack ${stackName} not found`)
    }

    // Show recent events
    try {
      const eventsResult = await cfn.describeStackEvents(stackName)
      const recentEvent = eventsResult.StackEvents?.[0]

      if (recentEvent && recentEvent.Timestamp !== lastDisplayedEvent) {
        const status = recentEvent.ResourceStatus
        const resource = recentEvent.LogicalResourceId
        const reason = recentEvent.ResourceStatusReason || ''

        console.log(`   [${status}] ${resource} ${reason}`)
        lastDisplayedEvent = recentEvent.Timestamp
      }
    } catch {
      // Ignore event fetch errors - non-critical
    }

    // Check if complete
    if (stack.StackStatus === targetStatus) {
      console.log(`   ✅ Stack ${targetStatus}`)
      return
    }

    // Check for failure states
    if (
      stack.StackStatus.includes('FAILED') ||
      stack.StackStatus.includes('ROLLBACK_COMPLETE')
    ) {
      throw new Error(`Stack operation failed: ${stack.StackStatus}`)
    }

    // Wait with increasing interval (exponential backoff capped at 15s)
    await new Promise(resolve => setTimeout(resolve, pollInterval))
    pollInterval = Math.min(pollInterval * 1.2, maxPollInterval)
  }

  const elapsedMin = Math.round((Date.now() - startTime) / 60000)
  throw new Error(`Timeout after ${elapsedMin}m waiting for stack to reach ${targetStatus}`)
}

/**
 * Delete infrastructure stack
 */
export async function deleteStack(options: {
  stackName: string
  region: string
  waitForCompletion?: boolean
}): Promise<void> {

  const { stackName, region, waitForCompletion = true } = options

  console.log('🗑️  Deleting infrastructure stack...')
  console.log(`   Stack: ${stackName}`)
  console.log(`   Region: ${region}\n`)

  const cfn = new CloudFormationClient(region)

  await cfn.deleteStack(stackName)
  console.log('   ✅ Stack deletion initiated')

  if (waitForCompletion) {
    await waitForStackDelete(cfn, stackName)
  }

  console.log('\n✅ Stack deleted successfully!')
}

/**
 * Wait for stack deletion to complete
 */
async function waitForStackDelete(
  cfn: CloudFormationClient,
  stackName: string,
  timeoutMinutes = 30,
): Promise<void> {
  console.log(`\n⏳ Waiting for stack deletion (timeout: ${timeoutMinutes}m)...`)

  const startTime = Date.now()
  const timeoutMs = timeoutMinutes * 60 * 1000
  let pollInterval = 5000

  while (Date.now() - startTime < timeoutMs) {
    try {
      const deleteResult = await withRetry(
        () => cfn.describeStacks({ stackName }),
        { label: 'poll delete describeStacks' },
      )
      const stack = deleteResult.Stacks?.[0]

      if (!stack) {
        console.log('   ✅ Stack deleted')
        return
      }

      if (stack.StackStatus === 'DELETE_FAILED') {
        throw new Error('Stack deletion failed')
      }

      console.log(`   [${stack.StackStatus}] Deleting...`)
    } catch (error: unknown) {
      if (getErrorMessage(error)?.includes('does not exist')) {
        console.log('   ✅ Stack deleted')
        return
      }

      throw error
    }

    await new Promise(resolve => setTimeout(resolve, pollInterval))
    pollInterval = Math.min(pollInterval * 1.2, 15000)
  }

  const elapsedMin = Math.round((Date.now() - startTime) / 60000)
  throw new Error(`Timeout after ${elapsedMin}m waiting for stack deletion`)
}

/**
 * Get stack status and outputs
 */
export async function getStackInfo(options: {
  stackName: string
  region: string
}): Promise<void> {

  const { stackName, region } = options

  console.log('📊 Stack Information\n')

  const cfn = new CloudFormationClient(region)
  const infoResult = await cfn.describeStacks({ stackName })
  const stack = infoResult.Stacks?.[0]

  if (!stack) {
    console.log('   ❌ Stack not found')
    return
  }

  console.log(`   Name: ${stack.StackName}`)
  console.log(`   Status: ${stack.StackStatus}`)
  console.log(`   Created: ${stack.CreationTime}`)

  if (stack.LastUpdatedTime) {
    console.log(`   Updated: ${stack.LastUpdatedTime}`)
  }

  if (stack.Outputs && stack.Outputs.length > 0) {
    console.log('\n   Outputs:')

    for (const output of stack.Outputs) {
      console.log(`   - ${output.OutputKey}: ${output.OutputValue}`)
    }
  }

  if (stack.Parameters && stack.Parameters.length > 0) {
    console.log('\n   Parameters:')

    for (const param of stack.Parameters) {
      console.log(`   - ${param.ParameterKey}: ${param.ParameterValue}`)
    }
  }
}

/**
 * Clean up orphaned Route53 records that would conflict with CloudFormation
 *
 * When a CF stack update fails and rolls back, Route53 records created during
 * the failed update may remain orphaned (not managed by the stack). Subsequent
 * deploys then fail with "already exists" errors. This function detects and
 * removes those orphaned records so CF can recreate them as managed resources.
 */
async function cleanupOrphanedRoute53Records(
  templateJson: string,
  cfn: CloudFormationClient,
  stackName: string,
  region: string,
): Promise<void> {
  try {
    const template = JSON.parse(templateJson)
    const resources = template.Resources || {}

    // Find all Route53 RecordSet resources in the template
    const route53Records: Array<{
      logicalId: string
      name: string
      type: string
      hostedZoneId: string
    }> = []

    for (const [logicalId, resource] of Object.entries(resources)) {
      const res = resource as any
      if (res.Type !== 'AWS::Route53::RecordSet') continue

      const props = res.Properties
      if (!props?.Name || !props?.Type || !props?.HostedZoneId) continue

      // Skip records with intrinsic function references (like DKIM records
      // that use Fn::GetAtt for the Name - those are dynamic)
      if (typeof props.Name !== 'string') continue
      if (typeof props.HostedZoneId !== 'string') continue

      route53Records.push({
        logicalId,
        name: props.Name.endsWith('.') ? props.Name : `${props.Name}.`,
        type: props.Type,
        hostedZoneId: props.HostedZoneId,
      })
    }

    if (route53Records.length === 0) return

    // Paginate ALL resources currently managed by the stack. If listing fails
    // for any reason other than stack-not-found, abort cleanup so we NEVER
    // accidentally treat managed production DNS records as orphaned.
    const managedResources = new Set<string>()

    try {
      let nextToken: string | undefined

      do {
        const stackResources = await (cfn as unknown as {
          listStackResources: (name: string, nextToken?: string) => Promise<{
            StackResourceSummaries?: Array<{ LogicalResourceId?: string }>
            NextToken?: string
          }>
        }).listStackResources(stackName, nextToken)
        const summaries = stackResources.StackResourceSummaries || []

        for (const r of summaries) {
          if (r.LogicalResourceId)
            managedResources.add(r.LogicalResourceId)
        }

        nextToken = stackResources.NextToken
      } while (nextToken)
    } catch (err: unknown) {
      const msg = getErrorMessage(err)

      if (!msg.includes('does not exist') && !msg.includes('not found')) {
        console.warn(`   ⚠ Aborting Route53 orphan cleanup because stack resources could not be listed: ${msg}`)
        return
      }
    }

    // Check each record: if it exists in Route53 but ISN'T managed by the stack, delete it
    const route53 = new Route53Client(region)

    for (const record of route53Records) {
      // If the stack already manages this resource, skip it
      if (managedResources.has(record.logicalId)) continue

      try {
        const existing = await route53.listResourceRecordSets({
          HostedZoneId: record.hostedZoneId,
          StartRecordName: record.name,
          StartRecordType: record.type,
          MaxItems: '1',
        })

        const recordSets = existing.ResourceRecordSets || []
        const match = recordSets.find(
          (rs: any) => rs.Name === record.name && rs.Type === record.type,
        )

        if (match) {
          console.log(`   🧹 Removing orphaned ${record.type} record: ${record.name}`)
          await route53.changeResourceRecordSets({
            HostedZoneId: record.hostedZoneId,
            ChangeBatch: {
              Comment: 'Remove orphaned record for CloudFormation re-creation',
              Changes: [{
                Action: 'DELETE',
                ResourceRecordSet: match,
              }],
            },
          })
        }
      } catch (error: unknown) {
        // Non-fatal: if we can't clean up, the deploy will fail with the original error
        console.log(`   ⚠ Could not check/clean record ${record.name}: ${getErrorMessage(error)}`)
      }
    }
  } catch {
    // Template parsing failed or other non-fatal error - proceed with deploy
  }
}

/**
 * Clean up SES suppression list for configured email recipients
 *
 * Email addresses may get added to the suppression list due to bounces
 * during initial setup (e.g., before MX records are properly configured).
 * This removes them so email delivery works after infrastructure is deployed.
 */
async function cleanupSesSuppressionList(
  cloudConfig: CloudConfig,
  region: string,
): Promise<void> {
  try {
    const emailConfig = cloudConfig.infrastructure?.email as any
    if (!emailConfig) return

    const domain = emailConfig.domain || cloudConfig.infrastructure?.dns?.domain
    if (!domain) return

    // Only inspect explicitly configured mailboxes (never hardcoded personal addresses)
    const mailboxes: string[] = Array.isArray(emailConfig.mailboxes)
      ? emailConfig.mailboxes.filter((m: unknown): m is string => typeof m === 'string' && m.includes('@'))
      : []
    if (mailboxes.length === 0) return

    const addresses = [...new Set(mailboxes)]

    const ses = new SESClient(region)

    for (const address of addresses) {
      try {
        const suppressed = await ses.getSuppressedDestination(address)
        // Only clear transient BOUNCE suppressions — NEVER remove COMPLAINT suppressions
        if (suppressed && suppressed.Reason === 'BOUNCE') {
          console.log(`   🧹 Removing ${address} from SES suppression list (was: ${suppressed.Reason})`)
          await ses.deleteSuppressedDestination(address)
        }
      } catch {
        // Non-fatal - address might not be suppressed
      }
    }
  } catch {
    // Non-fatal - suppression list cleanup is best-effort
  }
}
