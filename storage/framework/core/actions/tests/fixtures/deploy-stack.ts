// Runs deployStack() or undeployStack() against a fake AWS account and prints
// what they called, for deploy-stack-state.test.ts. A process of its own: the
// module mock and the project it runs in would otherwise leak between files.
import { mock } from 'bun:test'
import process from 'node:process'

const [action, answer] = process.argv.slice(2)
const calls: string[] = []
let template = ''
let exists = answer === 'running'

class CloudFormation {
  async describeStacks({ stackName }: { stackName: string }) {
    if (answer === 'expired')
      throw new Error('ExpiredToken: The security token included in the request is expired')
    if (!exists)
      throw new Error(`ValidationError: Stack with id ${stackName} does not exist`)
    return { Stacks: [{ StackStatus: 'CREATE_COMPLETE', Outputs: [] }] }
  }

  async createStack(options: { stackName: string, templateBody: string }) {
    calls.push(`create ${options.stackName}`)
    template = options.templateBody
    exists = true
  }

  async updateStack(options: { stackName: string }) { calls.push(`update ${options.stackName}`) }
  async deleteStack(name: string) { calls.push(`delete ${name}`) }
  async waitForStack() {}
  async listStackResources() { return { StackResourceSummaries: [] } }
}

const real = { ...await import('@stacksjs/ts-cloud') }
await mock.module('@stacksjs/ts-cloud', () => ({
  ...real,
  AWSCloudFormationClient: CloudFormation,
  CloudFormationClient: CloudFormation,
  AWSClient: class { async request() { return '<Account>123456789012</Account>' } },
  S3Client: class { async emptyAndDeleteBucket(name: string) { calls.push(`wipe ${name}`) } },
}))

const { deployStack, undeployStack } = await import('../../src/deploy/stack')
let error: string | undefined
try {
  if (action === 'deploy')
    await deployStack({ environment: 'staging', region: 'us-east-1', image: 'registry/acme-staging-api:t1' })
  else
    await undeployStack({ environment: 'staging', region: 'us-east-1' })
}
catch (thrown) {
  error = thrown instanceof Error ? thrown.message : String(thrown)
}
console.log(JSON.stringify({ calls, error, runsImage: template.includes('registry/acme-staging-api:t1') }))
process.exit(0)
