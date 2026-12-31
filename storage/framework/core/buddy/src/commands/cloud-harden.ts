import type { AccountHardeningApi, AccountHardeningChange, AccountHardeningGap, AccountHardeningPlan, AccountHardeningResult } from '@stacksjs/ts-cloud'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

/**
 * `buddy cloud:harden` sets what belongs to an AWS account and to no stack:
 * the IAM password policy, and an alarm that tells someone when the root user
 * is used (stacksjs/stacks#3625). ts-cloud looks at the account and makes the
 * changes; this file is what the command says, when it asks and when it stops.
 *
 * Every change is shown before one is made. No credential is created, changed
 * or deleted: no password, access key or MFA device, the root user's included.
 */

export interface CloudHardenOptions {
  /** Who to tell when the root user is used. */
  email?: string
  /** Where to look for the account's trail from. */
  region?: string
  /** The environment whose AWS credentials and Region to use, as a deploy to it does. */
  env?: string
  dryRun?: boolean
  yes?: boolean
  json?: boolean
}

/** Everything outside the command itself, so a test can stand in for AWS, the terminal and the person at it. */
export interface CloudHardenContext {
  api: AccountHardeningApi
  /** The Region to look for the account's CloudTrail trail from. */
  region: string
  /** Asks before the account is changed. Not called for a dry run, with `--yes`, or when there is nothing to change. */
  confirm: (question: string) => Promise<boolean>
  write: (text: string) => void
}

/** What `--json` prints: the plan, and the outcome of applying it when it was applied. */
export interface CloudHardenReport {
  accountId: string
  region: string
  dryRun: boolean
  inPlace: string[]
  changes: AccountHardeningChange[]
  remaining: AccountHardeningGap[]
  /** null when nothing was applied: a dry run, or a plan with no changes. */
  result: AccountHardeningResult | null
}

/**
 * What a person can do about a gap with this command, where the gap's own
 * words stop short of it. A confirmation link and a delivery error already
 * say all there is.
 */
const GAP_HINTS: Partial<Record<AccountHardeningGap['kind'], string>> = {
  trail: 'Once the account has one, run `buddy cloud:harden` again.',
  subscriber: 'Run `buddy cloud:harden --email <address>` to subscribe one.',
  conflict: 'The name is fixed here: rename or delete what holds it, then run `buddy cloud:harden` again.',
}

const STILL_NEEDED = 'The account still needs what is listed under "Left for you".'

/**
 * One line of terminal text. A trail, a filter and an alarm are named by
 * whoever made them and AWS words its own errors, so nothing from the account
 * gets to move the cursor or start a new line.
 */
function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
}

function changeLines(change: AccountHardeningChange, index: number): string[] {
  const lines = [`  ${index + 1}. ${oneLine(change.summary)}`]
  if (change.kind === 'password-policy')
    lines.push(...change.settings.map(setting => `     - ${oneLine(setting)}`))
  return lines
}

function gapLines(gap: AccountHardeningGap): string[] {
  const hint = GAP_HINTS[gap.kind]
  return [`  - ${oneLine(gap.summary)}`, ...(hint ? [`    ${hint}`] : [])]
}

/** The account, what it already has, what would change, and what no change made here can finish. */
export function formatHardeningPlan(plan: AccountHardeningPlan): string {
  const sections: string[][] = [[`AWS account ${oneLine(plan.accountId)}`]]
  if (plan.inPlace.length)
    sections.push(['Already in place', ...plan.inPlace.map(line => `  - ${oneLine(line)}`)])

  if (plan.changes.length) {
    sections.push(['Changes', ...plan.changes.flatMap(changeLines)])
    sections.push(['None of these creates, changes or deletes a password, an access key or an MFA device.'])
  }

  if (plan.remaining.length)
    sections.push(['Left for you', ...plan.remaining.flatMap(gapLines)])
  return `${sections.map(section => section.join('\n')).join('\n\n')}\n`
}

/** What applying the plan did: one line when all of it happened, and AWS's reason for each change that did not. */
export function formatHardeningResult(plan: AccountHardeningPlan, result: AccountHardeningResult): string {
  const total = plan.changes.length
  if (!result.failed.length && !result.skipped.length)
    return total === 1 ? 'Made the change.\n' : `Made all ${total} changes.\n`

  const lines = [
    `Made ${result.applied.length} of ${total === 1 ? '1 change' : `${total} changes`}.`,
    '',
    'Failed',
    ...result.failed.flatMap(({ change, message }) => [`  - ${oneLine(change.summary)}`, `    ${oneLine(message)}`]),
  ]
  if (result.skipped.length)
    lines.push('', 'Not attempted, because a change they build on failed', ...result.skipped.map(change => `  - ${oneLine(change.summary)}`))
  lines.push('', 'Run `buddy cloud:harden` again once that is fixed. What was made stays as it is.')
  return `${lines.join('\n')}\n`
}

/**
 * Whether the account is where the command set out to leave it. A change AWS
 * refused, or a gap only a person can close, is a failure. A confirmation
 * link that has not been opened yet is not: the command did all it could.
 */
export function hardeningExitCode(plan: AccountHardeningPlan, result?: AccountHardeningResult | null): number {
  if (result?.failed.length)
    return ExitCode.FatalError

  return plan.remaining.some(gap => gap.kind !== 'confirmation') ? ExitCode.FatalError : ExitCode.Success
}

/** Why these flags cannot run as given, or nothing when they can. */
export function cloudHardenUsageProblem(options: CloudHardenOptions): string | undefined {
  // One JSON document a run, so there is no question to answer in the middle of it.
  if (options.json && !options.dryRun && !options.yes)
    return 'With --json, add --dry-run to print the plan or --yes to make the changes.'
  if (options.region !== undefined && !/^[a-z]{2,}(?:-[a-z]+)+-\d+$/.test(options.region))
    return `"${oneLine(String(options.region))}" is not an AWS Region name, such as us-east-1.`
  // The name becomes part of a file name: `.env.<environment>`.
  if (options.env !== undefined && !/^[a-z][\w-]*$/i.test(String(options.env)))
    return `"${oneLine(String(options.env))}" is not an environment name, such as production.`

  return undefined
}

/**
 * The environment asked for with `--env`, by the name its env file carries,
 * or nothing when none was. `prod` and `dev` are what `buddy deploy` takes
 * them for.
 */
export function hardenEnvironment(asked: string | undefined): string | undefined {
  if (!asked)
    return undefined

  return asked === 'prod' ? 'production' : asked === 'dev' ? 'development' : asked
}

/**
 * The Region to look for the account's trail from: the one asked for, else
 * the project's, else the environment's. A trail that applies to all Regions
 * is visible from any of them, so this only decides where the first question
 * is asked. The alarm goes where the trail's log group is.
 */
export function hardenRegion(asked: string | undefined, configured: string | undefined, env: Record<string, string | undefined> = process.env): string {
  return asked || configured || env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1'
}

/** The command to run again from a shell that cannot answer a question, flags kept. */
export function hardenRetryCommand(options: CloudHardenOptions): string {
  return [
    'buddy cloud:harden --yes',
    ...(options.env ? [`--env ${options.env}`] : []),
    ...(options.email ? [`--email ${options.email}`] : []),
    ...(options.region ? [`--region ${options.region}`] : []),
  ].join(' ')
}

/**
 * What to say when the account could not be looked at or the command could
 * not run. `environment` is the one `--env` named, when it named one.
 */
export function hardeningFailure(error: unknown, environment?: string): string[] {
  if ((error as { code?: unknown } | null)?.code === 'CredentialsMissing') {
    return [
      'No AWS credentials were found, so there is no account to look at.',
      ...(environment
        ? [`Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in .env.${environment}, which is where a deploy to ${environment} reads them.`]
        : [
            'Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the shell, or add a profile to ~/.aws/credentials.',
            'To use the credentials a deploy uses, name its environment: buddy cloud:harden --env production',
          ]),
    ]
  }

  return [oneLine(error instanceof Error ? error.message : String(error))]
}

/**
 * Look at the account, show the plan, and apply it once that is agreed to.
 * Returns the exit code. Throws when the account cannot be read: nothing is
 * changed on the strength of a read that failed.
 */
export async function runCloudHarden(options: CloudHardenOptions, context: CloudHardenContext): Promise<number> {
  const { applyAccountHardening, planAccountHardening } = await import('@stacksjs/ts-cloud')
  // A flag parser hands over a number or `true` as readily as text, and the address is checked as text.
  const plan = await planAccountHardening(context.api, { region: context.region, alarmEmail: options.email === undefined ? undefined : String(options.email) })

  const report = (result: AccountHardeningResult | null): void => {
    const document: CloudHardenReport = {
      accountId: plan.accountId,
      region: context.region,
      dryRun: Boolean(options.dryRun),
      inPlace: plan.inPlace,
      changes: plan.changes,
      remaining: plan.remaining,
      result,
    }
    context.write(`${JSON.stringify(document, null, 2)}\n`)
  }

  if (!options.json)
    context.write(formatHardeningPlan(plan))

  if (options.dryRun) {
    if (options.json)
      report(null)
    else
      context.write(plan.changes.length ? '\nDry run: nothing was changed.\n' : '\nNothing to change.\n')
    return ExitCode.Success
  }

  if (!plan.changes.length) {
    const exitCode = hardeningExitCode(plan)
    if (options.json)
      report(null)
    else
      context.write(`\nNothing to change.${exitCode === ExitCode.Success ? '' : ` ${STILL_NEEDED}`}\n`)
    return exitCode
  }

  const count = plan.changes.length === 1 ? '1 change' : `${plan.changes.length} changes`

  if (!options.yes && !await context.confirm(`Make ${count} to AWS account ${plan.accountId}?`)) {
    context.write('\nNothing was changed.\n')
    return ExitCode.Success
  }

  const result = await applyAccountHardening(context.api, plan)
  const exitCode = hardeningExitCode(plan, result)

  if (options.json) {
    report(result)
    return exitCode
  }

  context.write(`\n${formatHardeningResult(plan, result)}`)
  // What is left was listed before the question. After a failure the next run lists it afresh.
  if (!result.failed.length && exitCode !== ExitCode.Success)
    context.write(`${STILL_NEEDED}\n`)
  return exitCode
}

/**
 * Become the environment `--env` named, the way a deploy to it does: its env
 * file goes into this process, decrypted, over what was there. A deployed
 * environment's AWS credentials live in that file. Returns whether the
 * project has the file.
 */
async function enterEnvironment(environment: string): Promise<boolean> {
  const { path } = await import('@stacksjs/path')
  const { loadDeploymentEnvironment } = await import('../deploy-environment')
  process.env.APP_ENV = environment

  try {
    return await loadDeploymentEnvironment(environment, { projectRoot: path.projectPath() })
  }
  catch (error) {
    // Not carried on with whatever credentials were there before: those may belong to another account.
    throw new Error(`Could not read .env.${environment}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

/**
 * The Region `config/cloud.ts` gives the project, when there is one to read.
 * The config may have been evaluated before `--env` put its environment in
 * place, so it is read again under that name: a query on the path makes Bun
 * evaluate the module afresh, as `loadTsCloudConfig` does for a deploy.
 */
async function configuredRegion(environment?: string): Promise<string | undefined> {
  try {
    const { path } = await import('@stacksjs/path')
    const file = path.projectPath('config/cloud.ts')
    const config = await import(environment ? `${file}?harden-env=${encodeURIComponent(environment)}` : file)
    const region = config.tsCloud?.project?.region
    return typeof region === 'string' && region ? region : undefined
  }
  catch {
    return undefined
  }
}

/**
 * `buddy cloud:harden` against the real account. The credentials are the ones
 * in the environment it runs in, or with `--env` the ones a deploy to that
 * environment uses.
 */
export async function cloudHarden(options: CloudHardenOptions, confirm: CloudHardenContext['confirm']): Promise<number> {
  const problem = cloudHardenUsageProblem(options)

  if (problem) {
    await log.error(problem)
    return ExitCode.InvalidArgument
  }

  const environment = hardenEnvironment(options.env)

  try {
    // Before the client is made: it takes its credentials from the process.
    if (environment && !await enterEnvironment(environment))
      await log.warn(`This project has no .env.${environment}, so the AWS credentials already in the environment are used.`)

    const { awsAccountHardeningApi } = await import('@stacksjs/ts-cloud')
    return await runCloudHarden(options, {
      api: awsAccountHardeningApi(),
      region: hardenRegion(options.region, await configuredRegion(environment)),
      confirm,
      write: (text) => {
        process.stdout.write(text)
      },
    })
  }
  catch (error) {
    for (const line of hardeningFailure(error, environment))
      await log.error(line)
    return ExitCode.FatalError
  }
}
