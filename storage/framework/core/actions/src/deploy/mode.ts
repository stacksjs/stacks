/**
 * Which deploys the CloudFormation path may run.
 *
 * The CloudFormation deploy builds an AWS stack for a serverless project:
 * a container service plus static sites. It used to accept server mode too,
 * where it provisioned an EC2 instance and then wrote a hardcoded stub API to
 * it instead of the project, with no error (stacksjs/stacks#3579). Server mode
 * goes through `buddy deploy`'s box pipeline on every provider now, so a
 * server-mode config reaching this path is a routing bug, and it stops here
 * with a message that says what to do.
 */

/** The deployment mode a ts-cloud config declares; unset means server. */
export function cloudDeploymentMode(config: { mode?: unknown } | null | undefined): 'server' | 'serverless' {
  return config?.mode === 'serverless' ? 'serverless' : 'server'
}

/**
 * Why the CloudFormation path must not deploy this config, or undefined when
 * it may. Only serverless deploys are allowed through.
 */
export function cloudFormationDeployProblem(provider: string | undefined, mode: 'server' | 'serverless'): string | undefined {
  if (mode === 'serverless')
    return undefined

  const name = provider || 'aws'
  if (name === 'aws') {
    return 'Server mode on AWS deploys through the ts-cloud box pipeline (`buddy deploy`), not CloudFormation. '
      + 'This path only builds serverless stacks: run `buddy deploy` for a server-mode project, or set `mode: \'serverless\'` in config/cloud.ts to deploy one.'
  }

  return `cloud.provider '${name}' has no server-mode deploy. Use 'hetzner', 'aws' or 'ssh' for a server, 'fly' for a container, or set mode: 'serverless' with provider 'aws'.`
}
