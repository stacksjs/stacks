import type { DeploymentPreview } from '@stacksjs/types'
import { runBoundedBuddy } from '../dashboard-subprocess'

const previewPrefix = 'STACKS_DEPLOY_PREVIEW_JSON='

export function parseDeploymentPreview(output: string): DeploymentPreview {
  const line = output.split(/\r?\n/).find(entry => entry.startsWith(previewPrefix))
  if (!line)
    throw new Error('Buddy did not return a deployment preview contract.')

  const plan = JSON.parse(line.slice(previewPrefix.length)) as DeploymentPreview
  if (plan.version !== 1 || plan.dryRun !== true || !Array.isArray(plan.operations) || !Array.isArray(plan.sites))
    throw new Error('Buddy returned an invalid deployment preview contract.')
  return plan
}

export async function runDeploymentPreview(args: string[], timeoutMs = 30_000): Promise<DeploymentPreview> {
  const result = await runBoundedBuddy(args, { timeoutMs })
  if (result.timedOut)
    throw new Error(`Deployment preview timed out after ${timeoutMs}ms.`)
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || `buddy deploy preview exited with code ${result.exitCode}`)
  return parseDeploymentPreview(result.stdout)
}
