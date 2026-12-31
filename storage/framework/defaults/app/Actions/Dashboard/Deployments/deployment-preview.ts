import type { DeploymentPreview } from '@stacksjs/types'
import { runBoundedBuddy } from '../dashboard-subprocess'

const previewPrefix = 'STACKS_DEPLOY_PREVIEW_JSON='

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string'
}

function validPlan(plan: DeploymentPreview): boolean {
  return plan?.version === 1 && plan.dryRun === true
    && [plan.environment, plan.provider, plan.region, plan.mode, plan.project?.name, plan.project?.slug]
      .every(value => typeof value === 'string' && value.trim() !== '')
    && ['box', 'cloudformation', 'fly'].includes(plan.pipeline)
    && nullableString(plan.target?.site) && nullableString(plan.target?.domain) && nullableString(plan.target?.attachTo)
    && strings(plan.warnings) && strings(plan.services)
    && Array.isArray(plan.operations) && plan.operations.every(operation =>
      typeof operation?.phase === 'string' && typeof operation.label === 'string'
      && typeof operation.detail === 'string' && strings(operation.sites))
    && Array.isArray(plan.sites) && plan.sites.every(site =>
      typeof site?.name === 'string' && typeof site.kind === 'string' && typeof site.path === 'string'
      && strings(site.domains) && strings(site.preStart) && nullableString(site.root)
      && nullableString(site.build) && (site.port === null || Number.isInteger(site.port)))
}

export function parseDeploymentPreview(output: string, args?: string[]): DeploymentPreview {
  const [line, extra] = output.split(/\r?\n/).filter(entry => entry.startsWith(previewPrefix))
  if (extra)
    throw new Error('Buddy returned multiple deployment preview contracts.')
  if (!line)
    throw new Error('Buddy did not return a deployment preview contract.')

  const invalid = new Error('Buddy returned an invalid deployment preview contract.')
  let plan: DeploymentPreview

  try {
    plan = JSON.parse(line.slice(previewPrefix.length))
  }
  catch {
    throw invalid
  }

  if (!validPlan(plan))
    throw invalid

  if (args) {
    const domain = args.includes('--domain') ? args[args.indexOf('--domain') + 1] : null
    if (plan.environment !== args[args.indexOf('--env') + 1] || plan.target.domain !== domain || plan.target.site !== null)
      throw new Error('Buddy returned a deployment preview for a different target.')
  }

  return plan
}

export async function runDeploymentPreview(args: string[], timeoutMs = 30_000): Promise<DeploymentPreview> {
  const result = await runBoundedBuddy(args, { timeoutMs })
  if (result.timedOut)
    throw new Error(`Deployment preview timed out after ${timeoutMs}ms.`)
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || `buddy deploy preview exited with code ${result.exitCode}`)

  return parseDeploymentPreview(result.stdout, args)
}
