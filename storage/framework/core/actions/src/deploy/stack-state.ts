import { isMissingStackError } from '@stacksjs/cloud'

export interface DeployedStack {
  StackStatus?: string
  Outputs?: Array<{ OutputKey?: string, OutputValue?: string }>
}

/** The CloudFormation calls that say what state a stack is in. */
export interface StackReader {
  describeStacks: (options: { stackName: string }) => Promise<{ Stacks?: DeployedStack[] }>
  waitForStack: (stackName: string, waitType: 'stack-create-complete' | 'stack-update-complete' | 'stack-delete-complete') => Promise<void>
}

/**
 * The stack, or undefined when there is none.
 *
 * Only CloudFormation saying so means there is none. Expired credentials and a
 * dropped connection used to read the same way, so a deploy set out to create a
 * stack that was already running, and `cloud:remove` reported that there was
 * nothing to remove.
 */
export async function findStack(cloudFormation: Pick<StackReader, 'describeStacks'>, stackName: string): Promise<DeployedStack | undefined> {
  try {
    const stack = (await cloudFormation.describeStacks({ stackName })).Stacks?.[0]
    return stack?.StackStatus && stack.StackStatus !== 'DELETE_COMPLETE' ? stack : undefined
  }
  catch (error) {
    if (isMissingStackError(error))
      return undefined

    throw error
  }
}

/** The stack once whatever is running on it has finished, or undefined when there is none by then. */
export async function settledStack(cloudFormation: StackReader, stackName: string): Promise<DeployedStack | undefined> {
  const stack = await findStack(cloudFormation, stackName)
  const status = stack?.StackStatus
  if (!status?.endsWith('_IN_PROGRESS'))
    return stack

  console.log(`Stack is busy (${status}). Waiting for the current operation to finish...`)

  try {
    await cloudFormation.waitForStack(stackName, status.startsWith('DELETE')
      ? 'stack-delete-complete'
      : status.startsWith('CREATE') ? 'stack-create-complete' : 'stack-update-complete')
  }
  catch {
    // An operation that ended in a rollback fails the wait. Where it ended is read below.
  }

  return findStack(cloudFormation, stackName)
}
