import type { CLI, ConfigureOptions } from '@stacksjs/types'
import process from 'node:process'
import { log, onUnknownSubcommand, outro, runCommand } from "@stacksjs/cli"
import { path as p } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function configure(buddy: CLI): void {
  const descriptions = {
    configure: 'Configure project and cloud provider settings',
    aws: 'Configure the AWS connection',
    project: 'Target a specific project',
    profile: 'The AWS profile to use',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('configure', descriptions.configure)
    .option('--aws', descriptions.aws, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options?: ConfigureOptions) => {
      log.debug('Running `buddy configure` ...', options)

      if (options?.aws) {
        await configureAws(options)
        process.exit(ExitCode.Success)
      }

      log.info('Specify a provider to configure (for example: `buddy configure --aws` or `buddy configure:aws`).')
      await log.flush()
      process.exit(ExitCode.Success)
    })

  buddy
    .command('configure:aws', descriptions.aws)
    .option('-p, --project [project]', descriptions.project, { default: false })
    // No default. It used to be `process.env.AWS_PROFILE`, which made the
    // documented default a property of whoever generated the docs: "stacks" on
    // a machine that can decrypt the dev env, the raw `encrypted:…` ciphertext
    // in CI where it cannot, and empty on a machine that never set it. The
    // command reference is generated from this registry and checked in, so an
    // environment-derived default meant the check could not pass in two places
    // at once — and it blocked a release.
    //
    // Behaviour is unchanged: `runConfigureAws` already reads the environment
    // first (`process.env.AWS_PROFILE ?? options?.profile`), so the default
    // never decided anything it decides now.
    .option('--profile <profile>', descriptions.profile)
    .option('--verbose', descriptions.verbose, { default: false })
    .option('--access-key-id <id>', 'The AWS access key')
    .option('--secret-access-key <secret>', 'The AWS secret access key')
    .option('--region <region>', 'The AWS region')
    .option('--output <format>', 'The AWS output format')
    .option('--quiet', 'Suppress output')
    .action(async (options?: ConfigureOptions) => {
      log.debug('Running `buddy configure:aws` ...', options)
      await configureAws(options)
      process.exit(ExitCode.Success)
    })

  onUnknownSubcommand(buddy, "configure")
}

async function configureAws(options?: ConfigureOptions) {
  const startTime = performance.now()

  const awsAccessKeyId = options?.accessKeyId ?? process.env.AWS_ACCESS_KEY_ID
  const awsSecretAccessKey = options?.secretAccessKey ?? process.env.AWS_SECRET_ACCESS_KEY
  const defaultRegion = options?.region ?? process.env.AWS_REGION ?? 'us-east-1'
  const defaultOutputFormat = options?.output ?? 'json'

  const profile = process.env.AWS_PROFILE ?? options?.profile
  const command = profile ? `aws configure --profile ${profile}` : `aws configure`
  const input = `${awsAccessKeyId}\n${awsSecretAccessKey}\n${defaultRegion}\n${defaultOutputFormat}\n`

  const result = await runCommand(command, {
    cwd: p.projectPath(),
    stdin: 'pipe', // set stdin mode to 'pipe' to write to it
    input, // the actual input to write
    // `aws configure` echoes a prompt per answer written above. Kept out of the
    // terminal, as it always was when stdout silently followed stdin.
    stdout: 'pipe',
  })

  if (resultFailed(result)) {
    await outro('While configuring AWS, there was an issue', { startTime, useSeconds: true }, result.error)
    process.exit(ExitCode.FatalError)
  }

  if (options?.quiet)
    return

  await outro('Exited', { startTime, useSeconds: true })
}
