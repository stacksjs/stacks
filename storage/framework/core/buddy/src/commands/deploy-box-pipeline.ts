/**
 * Which deploy pipeline a project takes, and how the box pipeline talks to the
 * box it deploys to.
 *
 * `buddy deploy` has two pipelines that share nothing. The box pipeline
 * provisions (or adopts) one server through a ts-cloud driver, packages each
 * configured site and ships it as a systemd service behind the rpx gateway.
 * The CloudFormation pipeline builds an AWS stack and is only meant for
 * serverless (container + static site) deploys.
 *
 * AWS in server mode used to fall through to the CloudFormation pipeline,
 * which provisioned an instance and then installed a hardcoded stub API on it
 * instead of the project (stacksjs/stacks#3579). Server mode is a single box on
 * every provider now, so the decision lives here, in pure functions, where it
 * can be tested without a cloud account.
 */
import type { SshTarget } from './deploy-ssh-target'
import { isSshPipelineProvider, remoteExecOptions, sshCliArgs } from './deploy-ssh-target'

/** A provider whose server-mode deploy goes through the box pipeline. */
export type BoxPipelineProvider = 'hetzner' | 'ssh' | 'aws'

/** Where a deploy goes. */
export type DeployPipeline = 'box' | 'cloudformation' | 'fly'

export type DeploymentMode = 'server' | 'serverless'

/**
 * The deployment mode a config declares. Unset means server, the same default
 * the CloudFormation action and the deploy preview have always applied.
 */
export function resolveDeploymentMode(config: { mode?: unknown } | null | undefined): DeploymentMode {
  return config?.mode === 'serverless' ? 'serverless' : 'server'
}

/**
 * The pipeline a provider and mode deploy through.
 *
 * Hetzner and ssh only have boxes. AWS has both: server mode is one EC2
 * instance driven like the Hetzner box, serverless is the CloudFormation
 * stack. An unrecognised provider keeps landing on CloudFormation, where it
 * landed before, so a typo is reported by that path rather than silently
 * provisioning a server somewhere.
 */
export function resolveDeployPipeline(provider: string, mode: DeploymentMode): DeployPipeline {
  if (provider === 'fly')
    return 'fly'
  if (isSshPipelineProvider(provider))
    return 'box'
  if (provider === 'aws' && mode === 'server')
    return 'box'

  return 'cloudformation'
}

/** True when this provider and mode deploy through the box pipeline. */
export function usesBoxPipeline(provider: string, mode: DeploymentMode): provider is BoxPipelineProvider {
  return resolveDeployPipeline(provider, mode) === 'box'
}

/**
 * Why mail is not reconciled on an EC2 box itself.
 *
 * The tenant reconcile is one script that carries the mailbox passwords. Over
 * SSH it travels on stdin and is gone; over SSM it would be kept, readable, in
 * the account's command history. So on AWS it only runs against a mail server
 * named by `email.server.attachTo`, which is reached over SSH.
 */
export function awsSameBoxMailMessage(): string {
  return 'not reconciled on the EC2 instance: the mailbox script carries passwords, and SSM keeps every command it runs in the account\'s command history. '
    + 'Point email.server.attachTo in config/email.ts at a mail server box, or set email.server.enabled: false. The application deploy is unaffected.'
}

/**
 * Why the box pipeline cannot deploy this AWS config, or undefined when it can.
 *
 * Attaching to another project's box resolves that box through the Hetzner API
 * and pins it in local driver state. Nothing equivalent exists for EC2 yet, so
 * an attached AWS project is refused before anything is created rather than
 * provisioning a box of its own that nobody asked for.
 */
export function awsBoxDeployProblem(config: { cloud?: { attachTo?: unknown } } | null | undefined): string | undefined {
  const attachTo = config?.cloud?.attachTo
  if (typeof attachTo === 'string' && attachTo)
    return `cloud.attachTo ('${attachTo}') is not supported for the aws provider yet: attaching resolves the shared box through the Hetzner API. Remove attachTo to give this project its own EC2 instance, or deploy it with cloud.provider 'hetzner' or 'ssh'.`

  return undefined
}

/**
 * Where an AWS deploy reads its credentials from, or undefined when nothing
 * local supplies them. The instance metadata service can still answer on an
 * EC2 runner, so a missing local source is reported, not refused.
 */
export function awsCredentialSource(
  env: Record<string, string | undefined>,
  credentialsFileExists: boolean,
): string | undefined {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY)
    return 'AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY'
  if (env.AWS_PROFILE)
    return `the '${env.AWS_PROFILE}' profile`
  if (credentialsFileExists)
    return '~/.aws/credentials'

  return undefined
}

/**
 * How the box pipeline runs a command on the box.
 *
 * A Hetzner box and an ssh host are reached over SSH. An EC2 instance is not:
 * ts-cloud boots it without a key pair and drives it over SSM, through the
 * driver's `runRemoteDeploy`. Everything the pipeline does on the box itself
 * (readiness checks, the live-release guard, certificate renewal) goes through
 * this interface, so it works on whichever channel the provider has.
 */
export interface BoxRemote {
  /** `ssh` or `driver`: which channel the commands travel over. */
  readonly channel: 'ssh' | 'driver'
  /** The address or instance the commands reach, for log lines. */
  readonly where: string
  /**
   * Run one command as the deploy user and return its stdout. Throws on
   * failure. `connectTimeoutSecs` bounds how long SSH waits for the connection;
   * the driver channel has no connection step and ignores it.
   */
  run: (command: string, connectTimeoutSecs?: number) => Promise<string>
  /** Run a bash script with root privileges and return its stdout. Throws on failure. */
  runScript: (script: string, connectTimeoutSecs?: number) => Promise<string>
  /** What to print when the box never answered. */
  unreachableMessage: (opts: { waitSecs: number, elapsedSecs: number, detail?: string }) => string
}

/** The slice of a ts-cloud driver the driver channel needs. */
export interface RemoteCommandDriver {
  runRemoteDeploy: (options: {
    targets: Array<{ id: string, publicIp?: string }>
    commands: string[]
    comment?: string
  }) => Promise<{
    success: boolean
    error?: string
    perInstance: Array<{ instanceId: string, status: string, output?: string, error?: string }>
  }>
}

/** Format seconds as `8m` or `1m30s`. */
function duration(secs: number): string {
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return m ? (s ? `${m}m${s}s` : `${m}m`) : `${s}s`
}

/**
 * A box reached through the driver's own remote-command channel (SSM on AWS).
 *
 * Commands run as root there, so `run` and `runScript` are the same call. The
 * output of the one target is returned; a failed invocation throws with the
 * remote error so polling can report what the last attempt said.
 */
export function driverBoxRemote(
  driver: RemoteCommandDriver,
  target: { id: string, publicIp?: string },
  label = 'the instance',
): BoxRemote {
  const exec = async (command: string): Promise<string> => {
    const result = await driver.runRemoteDeploy({ targets: [target], commands: [command], comment: 'buddy deploy' })
    const instance = result.perInstance.find(entry => entry.instanceId === target.id) ?? result.perInstance[0]
    if (!result.success || !instance || instance.status.toLowerCase() !== 'success')
      throw new Error(instance?.error || result.error || `remote command on ${target.id} ended ${instance?.status ?? 'without a result'}`)

    return instance.output ?? ''
  }

  return {
    channel: 'driver',
    where: target.publicIp ? `${target.id} (${target.publicIp})` : target.id,
    run: exec,
    runScript: exec,
    unreachableMessage: ({ waitSecs, elapsedSecs, detail }) =>
      `${label} ${target.id} did not accept remote commands within ${duration(waitSecs)} (waited ${elapsedSecs}s).`
      + (detail ? `\nLast attempt: ${detail}` : '')
      + '\nDeploys reach an EC2 instance through SSM, so it needs the SSM agent and a role that carries the agent\'s policy. '
      + 'The deploy creates that role unless config/cloud.ts names an instance profile (infrastructure.compute.server.iamInstanceProfile), '
      + 'which then has to grant AmazonSSMManagedEC2InstanceDefaultPolicy itself. '
      + 'A box that is still booting needs more time: raise TS_CLOUD_SSH_WAIT_SECS and retry.',
  }
}

/** The ts-cloud SSH helper the ssh channel calls. */
export type SshExec = (host: string, command: string, options: ReturnType<typeof remoteExecOptions>) => Promise<string>

/** The process runner the ssh channel pipes scripts through. */
export type SshScriptRunner = (args: string[], input: string) => Promise<string>

/**
 * A box reached over SSH: a Hetzner server or an ssh host.
 *
 * `run` is the same `sshExecOrThrow` call the pipeline has always made;
 * `runScript` pipes a script into `bash -s`, through `sudo` for a non-root user.
 */
export function sshBoxRemote(
  target: SshTarget,
  exec: SshExec,
  runScriptProcess: SshScriptRunner,
  unreachableMessage: BoxRemote['unreachableMessage'],
): BoxRemote {
  return {
    channel: 'ssh',
    where: target.host,
    run: (command, connectTimeoutSecs = 15) => exec(target.host, command, remoteExecOptions(target, connectTimeoutSecs)),
    runScript: (script, connectTimeoutSecs = 20) => {
      const shell = target.user === 'root' ? ['bash', '-s'] : ['sudo', '-n', 'bash', '-s']
      return runScriptProcess([...sshCliArgs(target, { connectTimeoutSec: connectTimeoutSecs }), ...shell], script)
    },
    unreachableMessage,
  }
}
