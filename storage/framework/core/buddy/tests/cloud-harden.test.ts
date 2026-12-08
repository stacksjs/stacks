/**
 * `buddy cloud:harden` (stacksjs/stacks#3625): the AWS account's IAM password
 * policy and the alarm on use of the root user. ts-cloud's own tests pin what
 * is read from an account and what is decided; this file proves the command:
 * the dry run lists the changes and makes none, the apply makes exactly
 * those, and the exit code says whether the account is where it should be.
 *
 * Every call goes to a fake account that records what was asked of it.
 * Nothing in this file may reach AWS.
 */
import type { AccountHardeningPlan } from '@stacksjs/ts-cloud'
import type { CloudHardenOptions, CloudHardenReport } from '../src/commands/cloud-harden'
import type { FakeAccount } from './fixtures/cloud-harden-account'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { cloudHardenUsageProblem, formatHardeningPlan, hardenEnvironment, hardeningExitCode, hardeningFailure, hardenRegion, hardenRetryCommand, runCloudHarden } from '../src/commands/cloud-harden'
import { ACCOUNT, ACCOUNT_MARKER, awsError, fakeAws, freshAccount, hardenedAccount, LOG_GROUP, TOPIC_ARN } from './fixtures/cloud-harden-account'

const EMAIL = 'security@example.com'
// Access key IDs that open nothing: the one the shell has, and the one in the fixture's .env.staging.
const SHELL_KEY_ID = 'AKIAFAKEFAKEFAKEFAKE'
const STAGING_KEY_ID = 'AKIASTAGINGFAKEFAKE0'

const TRAIL_IN_PLACE = `  - The trail management-events records every Region and delivers to the log group ${LOG_GROUP} (us-east-1).`
const NO_CREDENTIALS_TOUCHED = 'None of these creates, changes or deletes a password, an access key or an MFA device.'
const STILL_NEEDED = 'The account still needs what is listed under "Left for you".'

/** What the command lists for an account nobody has hardened, when it is given an address. */
const FRESH_PLAN = [
  `AWS account ${ACCOUNT}`,
  '',
  'Already in place',
  TRAIL_IN_PLACE,
  '',
  'Changes',
  '  1. Give the account an IAM password policy. It has none, so AWS\'s default applies.',
  '     - minimum length 14 characters (AWS\'s default is 8)',
  '     - require an uppercase letter, a lowercase letter, a number and a symbol (AWS\'s default asks for three of the four)',
  '     - refuse the last 24 passwords (none are remembered now)',
  `  2. Create the metric filter root-account-usage on the log group ${LOG_GROUP} (us-east-1), counting use of the root user as LogMetrics/RootAccountUsage.`,
  '  3. Create the SNS topic account-security-alarms (us-east-1).',
  `  4. Subscribe ${EMAIL} to the topic account-security-alarms.`,
  '  5. Create the alarm root-account-usage: any use of the root user within five minutes notifies the topic account-security-alarms.',
  '',
  NO_CREDENTIALS_TOUCHED,
  '',
  'Left for you',
  `  - AWS sends ${EMAIL} a message from AWS Notifications. The alarm reaches that address once the link in it is opened.`,
  '',
].join('\n')

/** The five calls that change an account nobody has hardened, in the order they are made. */
const FRESH_WRITES = [
  'iam:UpdateAccountPasswordPolicy',
  'us-east-1 logs:PutMetricFilter',
  'us-east-1 sns:CreateTopic',
  'us-east-1 sns:Subscribe',
  'us-east-1 cloudwatch:PutMetricAlarm',
]

/**
 * Run the command against a fake account. `answer` is what the person says
 * when asked; a question the test did not provide an answer for fails it.
 */
async function harden(account: FakeAccount, options: CloudHardenOptions, answer?: boolean) {
  const aws = fakeAws(account)
  const written: string[] = []
  const questions: string[] = []
  const exitCode = await runCloudHarden(options, {
    api: aws.api,
    region: 'us-east-1',
    confirm: async (question) => {
      questions.push(question)
      if (answer === undefined)
        throw new Error(`the command asked "${question}" and this test gave it no answer`)
      return answer
    },
    write: (text) => {
      written.push(text)
    },
  })
  return { ...aws, exitCode, output: written.join(''), questions }
}

describe('buddy cloud:harden, the dry run', () => {
  it('lists every change it would make and makes none', async () => {
    const { output, writes, questions, exitCode } = await harden(freshAccount(), { dryRun: true, email: EMAIL })
    expect(output).toBe(`${FRESH_PLAN}\nDry run: nothing was changed.\n`)
    expect(writes).toEqual([])
    expect(questions).toEqual([])
    expect(exitCode).toBe(0)
  })

  it('says so when the account already has everything', async () => {
    const { output, writes, exitCode } = await harden(hardenedAccount(), { dryRun: true })
    expect(output).toBe([
      `AWS account ${ACCOUNT}`,
      '',
      'Already in place',
      '  - The IAM password policy asks for 14 characters of all four types and refuses the last 24 passwords.',
      TRAIL_IN_PLACE,
      '  - The metric filter root-account-usage counts use of the root user as LogMetrics/RootAccountUsage.',
      '  - The alarm root-account-usage watches LogMetrics/RootAccountUsage and notifies the topic account-security-alarms.',
      '  - The topic account-security-alarms has 1 confirmed subscriber.',
      '',
      'Nothing to change.',
      '',
    ].join('\n'))
    expect(writes).toEqual([])
    expect(exitCode).toBe(0)
  })

  it('exits 0 with gaps still open: it reports, and changes nothing either way', async () => {
    const { output, writes, exitCode } = await harden(freshAccount({ trail: false }), { dryRun: true })
    expect(output).toContain('Left for you\n  - No CloudTrail trail covers us-east-1 in this account')
    expect(output.endsWith('\nDry run: nothing was changed.\n')).toBe(true)
    expect(writes).toEqual([])
    expect(exitCode).toBe(0)
  })
})

describe('buddy cloud:harden, the apply', () => {
  it('makes exactly the changes the dry run listed, and nothing to any credential', async () => {
    const { output, writes, questions, exitCode } = await harden(freshAccount(), { yes: true, email: EMAIL })
    expect(output).toBe(`${FRESH_PLAN}\nMade all 5 changes.\n`)
    // --yes is the answer: nobody is asked.
    expect(questions).toEqual([])
    expect(exitCode).toBe(0)

    expect(writes.map(([call]) => call)).toEqual(FRESH_WRITES)
    expect(writes[0]![1]).toMatchObject({ MinimumPasswordLength: 14, PasswordReusePrevention: 24, RequireUppercaseCharacters: true, RequireLowercaseCharacters: true, RequireNumbers: true, RequireSymbols: true })
    // No expiry is introduced: AWS would enforce it at once, on every password older than the period.
    expect(writes[0]![1]).not.toHaveProperty('MaxPasswordAge')
    expect(writes[1]![1]).toMatchObject({
      logGroupName: LOG_GROUP,
      filterName: 'root-account-usage',
      filterPattern: '{$.userIdentity.type="Root" && $.userIdentity.invokedBy NOT EXISTS && $.eventType !="AwsServiceEvent"}',
    })
    expect(writes[2]![1]).toEqual({ Name: 'account-security-alarms' })
    expect(writes[3]![1]).toEqual({ TopicArn: TOPIC_ARN, Protocol: 'email', Endpoint: EMAIL })
    expect(writes[4]![1]).toMatchObject({ AlarmName: 'root-account-usage', Namespace: 'LogMetrics', MetricName: 'RootAccountUsage', AlarmActions: [TOPIC_ARN] })
  })

  it('leaves an account a second run has nothing to change in', async () => {
    const first = await harden(freshAccount(), { yes: true, email: EMAIL })
    const second = await harden(first.account, { yes: true, email: EMAIL })
    expect(second.writes).toEqual([])
    expect(second.output).toBe([
      `AWS account ${ACCOUNT}`,
      '',
      'Already in place',
      '  - The IAM password policy asks for 14 characters of all four types and refuses the last 24 passwords.',
      TRAIL_IN_PLACE,
      '  - The metric filter root-account-usage counts use of the root user as LogMetrics/RootAccountUsage.',
      '  - The alarm root-account-usage watches LogMetrics/RootAccountUsage and notifies the topic account-security-alarms.',
      '',
      'Left for you',
      `  - ${EMAIL} has not confirmed its subscription to the topic account-security-alarms. The alarm reaches that address once the link in the message from AWS Notifications is opened.`,
      '',
      'Nothing to change.',
      '',
    ].join('\n'))
    // A link nobody has opened yet is not a failure of the command.
    expect(second.exitCode).toBe(0)
  })

  it('asks first, and a no changes nothing', async () => {
    const { output, writes, questions, exitCode } = await harden(freshAccount(), { email: EMAIL }, false)
    expect(questions).toEqual([`Make 5 changes to AWS account ${ACCOUNT}?`])
    expect(writes).toEqual([])
    expect(output).toBe(`${FRESH_PLAN}\nNothing was changed.\n`)
    expect(exitCode).toBe(0)
  })

  it('asks once, after showing the plan, and a yes makes the changes', async () => {
    const aws = fakeAws(freshAccount())
    const order: string[] = []
    const exitCode = await runCloudHarden({ email: EMAIL }, {
      api: aws.api,
      region: 'us-east-1',
      confirm: async (question) => {
        // By the time it asks, the plan is on screen and the account is untouched.
        order.push(`asked: ${question}`, `writes so far: ${aws.writes.length}`)
        return true
      },
      write: (text) => {
        order.push(text.startsWith(`AWS account ${ACCOUNT}`) ? 'the plan' : text.trim())
      },
    })
    expect(order).toEqual(['the plan', `asked: Make 5 changes to AWS account ${ACCOUNT}?`, 'writes so far: 0', 'Made all 5 changes.'])
    expect(aws.writes.map(([call]) => call)).toEqual(FRESH_WRITES)
    expect(exitCode).toBe(0)
  })

  it('counts one change as one', async () => {
    const { questions, output } = await harden(hardenedAccount({ passwordPolicy: null }), {}, true)
    expect(questions).toEqual([`Make 1 change to AWS account ${ACCOUNT}?`])
    expect(output.endsWith('\nMade the change.\n')).toBe(true)
  })
})

describe('buddy cloud:harden, what it cannot finish', () => {
  it('sets the alarm up with no address, says it reaches nobody and how to fix that, and exits 1', async () => {
    const { output, writes, exitCode } = await harden(freshAccount(), { yes: true })
    expect(writes.map(([call]) => call)).toEqual(FRESH_WRITES.filter(call => call !== 'us-east-1 sns:Subscribe'))
    expect(output).toContain([
      'Left for you',
      '  - The alarm reaches nobody: the topic account-security-alarms has no subscriber. Give an address to subscribe.',
      '    Run `buddy cloud:harden --email <address>` to subscribe one.',
      '',
    ].join('\n'))
    expect(output.endsWith(`\nMade all 4 changes.\n${STILL_NEEDED}\n`)).toBe(true)
    expect(exitCode).toBe(1)
  })

  it('finishes with the address on the next run, changing nothing else', async () => {
    const first = await harden(freshAccount(), { yes: true })
    const second = await harden(first.account, { yes: true, email: EMAIL })
    expect(second.writes).toEqual([['us-east-1 sns:Subscribe', { TopicArn: TOPIC_ARN, Protocol: 'email', Endpoint: EMAIL }]])
    expect(second.output.endsWith('\nMade the change.\n')).toBe(true)
    expect(second.exitCode).toBe(0)
  })

  it('still sets the password policy in an account with no trail, and exits 1 for the alarm', async () => {
    const { output, writes, exitCode } = await harden(freshAccount({ trail: false }), { yes: true, email: EMAIL })
    expect(writes.map(([call]) => call)).toEqual(['iam:UpdateAccountPasswordPolicy'])
    expect(output).toContain([
      'Left for you',
      '  - No CloudTrail trail covers us-east-1 in this account, so there is nothing to raise an alarm on use of the root user from. It takes a trail that applies to all Regions, is logging, records read and write management events, and delivers to a CloudWatch Logs log group in this account.',
      '    Once the account has one, run `buddy cloud:harden` again.',
      '',
    ].join('\n'))
    expect(output.endsWith(`\nMade the change.\n${STILL_NEEDED}\n`)).toBe(true)
    expect(exitCode).toBe(1)
  })

  it('exits 1 with nothing to change when a gap is still open', async () => {
    const { output, writes, questions, exitCode } = await harden(hardenedAccount({ trail: false, filters: [], alarms: [], topics: {} }), {})
    expect(writes).toEqual([])
    expect(questions).toEqual([])
    expect(output.endsWith(`\nNothing to change. ${STILL_NEEDED}\n`)).toBe(true)
    expect(exitCode).toBe(1)
  })

  it('says a name it would create is taken, and that the name is fixed here', async () => {
    const taken = freshAccount({ filters: [{ filterName: 'root-account-usage', filterPattern: '{ $.eventName = "ConsoleLogin" }', metricTransformations: [{ metricNamespace: 'Mine', metricName: 'Logins', metricValue: '1' }] }] })
    const { output, exitCode } = await harden(taken, { dryRun: true, email: EMAIL })
    expect(output).toContain([
      `  - The log group ${LOG_GROUP} has a metric filter named root-account-usage whose pattern is not the benchmark's, so it was left alone and no alarm was planned. Rename or delete it, or create the filter under another name.`,
      '    The name is fixed here: rename or delete what holds it, then run `buddy cloud:harden` again.',
    ].join('\n'))
    expect(exitCode).toBe(0)
  })
})

describe('buddy cloud:harden, when AWS refuses', () => {
  const refused = awsError('AuthorizationError', 403, `User: arn:aws:iam::${ACCOUNT}:user/deployer is not authorized to perform: SNS:CreateTopic`)

  it('reports the change that failed with AWS\'s reason, what was not attempted, and exits 1', async () => {
    const { output, writes, exitCode } = await harden(freshAccount({ fail: { 'us-east-1 sns:CreateTopic': refused } }), { yes: true, email: EMAIL })
    // The password policy and the filter do not build on the topic, so they are made.
    expect(writes.map(([call]) => call)).toEqual(['iam:UpdateAccountPasswordPolicy', 'us-east-1 logs:PutMetricFilter'])
    expect(output).toBe(`${FRESH_PLAN}\n${[
      'Made 2 of 5 changes.',
      '',
      'Failed',
      '  - Create the SNS topic account-security-alarms (us-east-1).',
      `    AWS Error [AuthorizationError]: User: arn:aws:iam::${ACCOUNT}:user/deployer is not authorized to perform: SNS:CreateTopic`,
      '',
      'Not attempted, because a change they build on failed',
      `  - Subscribe ${EMAIL} to the topic account-security-alarms.`,
      '  - Create the alarm root-account-usage: any use of the root user within five minutes notifies the topic account-security-alarms.',
      '',
      'Run `buddy cloud:harden` again once that is fixed. What was made stays as it is.',
      '',
    ].join('\n')}`)
    expect(exitCode).toBe(1)
  })

  it('changes nothing in an account it could not read', async () => {
    const aws = fakeAws(hardenedAccount({ fail: { 'iam:GetAccountPasswordPolicy': awsError('AccessDenied', 403, 'not authorized') } }))
    const written: string[] = []
    const run = runCloudHarden({ yes: true, email: EMAIL }, {
      api: aws.api,
      region: 'us-east-1',
      confirm: async () => true,
      write: (text) => {
        written.push(text)
      },
    })
    await expect(run).rejects.toThrow('Could not read the account\'s password policy (iam:GetAccountPasswordPolicy): AWS Error [AccessDenied]: not authorized')
    expect(aws.writes).toEqual([])
    expect(written).toEqual([])
  })

  it('refuses an address that is not one before asking AWS anything', async () => {
    const aws = fakeAws(freshAccount())
    const run = runCloudHarden({ yes: true, email: 'security' }, { api: aws.api, region: 'us-east-1', confirm: async () => true, write: () => {} })
    await expect(run).rejects.toThrow('The alarm address "security" is not an email address.')
    expect(aws.calls).toEqual([])

    // A flag parser turns `--email 123` into a number, and a bare `--email` into `true`.
    for (const parsed of [123, true]) {
      const odd = runCloudHarden({ yes: true, email: parsed as unknown as string }, { api: aws.api, region: 'us-east-1', confirm: async () => true, write: () => {} })
      await expect(odd).rejects.toThrow(`The alarm address "${parsed}" is not an email address.`)
    }
    expect(aws.calls).toEqual([])
  })

  it('says where credentials go when there are none, and passes any other failure on in one line', () => {
    const missing = Object.assign(new Error('AWS credentials not found. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables, or run on an EC2 instance with an IAM role.'), { code: 'CredentialsMissing' })
    expect(hardeningFailure(missing)).toEqual([
      'No AWS credentials were found, so there is no account to look at.',
      'Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the shell, or add a profile to ~/.aws/credentials.',
      'To use the credentials a deploy uses, name its environment: buddy cloud:harden --env production',
    ])
    // Pointed at an environment, the place to put them is that environment's file.
    expect(hardeningFailure(missing, 'staging')).toEqual([
      'No AWS credentials were found, so there is no account to look at.',
      'Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in .env.staging, which is where a deploy to staging reads them.',
    ])
    expect(hardeningFailure(new Error('Could not read this account\'s CloudTrail trails (cloudtrail:DescribeTrails): first line\nsecond line'))).toEqual([
      'Could not read this account\'s CloudTrail trails (cloudtrail:DescribeTrails): first line second line',
    ])
    expect(hardeningFailure('a string')).toEqual(['a string'])
  })
})

describe('buddy cloud:harden --json', () => {
  it('prints the plan as one document for a dry run, and changes nothing', async () => {
    const { output, writes, exitCode } = await harden(freshAccount(), { json: true, dryRun: true, email: EMAIL })
    const report = JSON.parse(output) as CloudHardenReport
    expect(Object.keys(report)).toEqual(['accountId', 'region', 'dryRun', 'inPlace', 'changes', 'remaining', 'result'])
    expect(report).toMatchObject({ accountId: ACCOUNT, region: 'us-east-1', dryRun: true, result: null })
    expect(report.changes.map(change => change.kind)).toEqual(['password-policy', 'metric-filter', 'topic', 'subscription', 'alarm'])
    expect(report.remaining.map(gap => gap.kind)).toEqual(['confirmation'])
    expect(writes).toEqual([])
    expect(exitCode).toBe(0)
  })

  it('prints the plan and what applying it did as one document', async () => {
    const { output, writes, exitCode } = await harden(freshAccount(), { json: true, yes: true, email: EMAIL })
    const report = JSON.parse(output) as CloudHardenReport
    expect(report.dryRun).toBe(false)
    expect(report.result?.applied.map(change => change.kind)).toEqual(['password-policy', 'metric-filter', 'topic', 'subscription', 'alarm'])
    expect(report.result?.failed).toEqual([])
    expect(report.result?.skipped).toEqual([])
    expect(writes.map(([call]) => call)).toEqual(FRESH_WRITES)
    expect(exitCode).toBe(0)
  })

  it('carries a refused change and exits 1', async () => {
    const { output, exitCode } = await harden(freshAccount({ fail: { 'iam:UpdateAccountPasswordPolicy': awsError('AccessDenied', 403, 'not authorized') } }), { json: true, yes: true, email: EMAIL })
    const report = JSON.parse(output) as CloudHardenReport
    expect(report.result?.failed).toMatchObject([{ change: { kind: 'password-policy' }, message: 'AWS Error [AccessDenied]: not authorized' }])
    // A refused password policy does not stop the alarm.
    expect(report.result?.applied.map(change => change.kind)).toEqual(['metric-filter', 'topic', 'subscription', 'alarm'])
    expect(exitCode).toBe(1)
  })

  it('has no question to stop at: it needs --dry-run or --yes', () => {
    expect(cloudHardenUsageProblem({ json: true })).toBe('With --json, add --dry-run to print the plan or --yes to make the changes.')
    expect(cloudHardenUsageProblem({ json: true, dryRun: true })).toBeUndefined()
    expect(cloudHardenUsageProblem({ json: true, yes: true })).toBeUndefined()
    expect(cloudHardenUsageProblem({})).toBeUndefined()
  })
})

describe('buddy cloud:harden, its flags and what it prints', () => {
  it('refuses a Region that is not one', () => {
    for (const region of ['us-east-1', 'eu-central-1', 'ap-southeast-2', 'us-gov-west-1', 'cn-northwest-1'])
      expect(cloudHardenUsageProblem({ region })).toBeUndefined()
    for (const region of ['us-east1', 'US-EAST-1', 'useast1', 'us-east-1 ', ''])
      expect(cloudHardenUsageProblem({ region })).toBe(`"${region}" is not an AWS Region name, such as us-east-1.`)
  })

  it('looks from the Region asked for, else the project\'s, else the environment\'s', () => {
    expect(hardenRegion('ap-southeast-2', 'eu-west-1', { AWS_REGION: 'us-west-2' })).toBe('ap-southeast-2')
    expect(hardenRegion(undefined, 'eu-west-1', { AWS_REGION: 'us-west-2' })).toBe('eu-west-1')
    expect(hardenRegion(undefined, undefined, { AWS_REGION: 'us-west-2', AWS_DEFAULT_REGION: 'eu-north-1' })).toBe('us-west-2')
    expect(hardenRegion(undefined, undefined, { AWS_DEFAULT_REGION: 'eu-north-1' })).toBe('eu-north-1')
    expect(hardenRegion(undefined, undefined, {})).toBe('us-east-1')
  })

  it('refuses an environment name that could not be the end of a file name', () => {
    for (const env of ['production', 'staging', 'prod', 'eu-staging', 'qa_2'])
      expect(cloudHardenUsageProblem({ env })).toBeUndefined()
    for (const env of ['../production', 'a/b', '.hidden', 'two words', '-x', ''])
      expect(cloudHardenUsageProblem({ env })).toBe(`"${env}" is not an environment name, such as production.`)
  })

  it('takes prod and dev for what a deploy takes them for, and no --env for no environment', () => {
    expect(hardenEnvironment(undefined)).toBeUndefined()
    expect(hardenEnvironment('prod')).toBe('production')
    expect(hardenEnvironment('dev')).toBe('development')
    expect(hardenEnvironment('staging')).toBe('staging')
  })

  it('keeps the flags in the command it tells a shell that cannot answer to run', () => {
    expect(hardenRetryCommand({})).toBe('buddy cloud:harden --yes')
    expect(hardenRetryCommand({ email: EMAIL, region: 'eu-west-1' })).toBe(`buddy cloud:harden --yes --email ${EMAIL} --region eu-west-1`)
    expect(hardenRetryCommand({ env: 'production', email: EMAIL })).toBe(`buddy cloud:harden --yes --env production --email ${EMAIL}`)
  })

  it('exits 0 for a link not yet opened, and 1 for a gap a person has to close or a change AWS refused', () => {
    const plan = (kinds: Array<AccountHardeningPlan['remaining'][number]['kind']>): AccountHardeningPlan =>
      ({ accountId: ACCOUNT, inPlace: [], changes: [], remaining: kinds.map(kind => ({ kind, summary: kind })) })
    expect(hardeningExitCode(plan([]))).toBe(0)
    expect(hardeningExitCode(plan(['confirmation']))).toBe(0)
    for (const kind of ['trail', 'conflict', 'subscriber', 'delivery'] as const)
      expect(hardeningExitCode(plan(['confirmation', kind]))).toBe(1)
    const failed = { applied: [], skipped: [], failed: [{ change: { kind: 'topic' as const, summary: '', region: '', topicName: '', topicArn: '' }, message: '' }] }
    expect(hardeningExitCode(plan([]), failed)).toBe(1)
  })

  it('prints a name from the account on one line, whatever is in it', () => {
    // A metric filter is named by whoever made it, and its name may hold anything.
    const escape = String.fromCharCode(27)
    const output = formatHardeningPlan({
      accountId: ACCOUNT,
      inPlace: [`The metric filter evil${escape}[2Jname counts use of the root user.`],
      changes: [],
      remaining: [{ kind: 'delivery', summary: 'first line\nsecond line\r\nthird' }],
    })
    expect(output).toBe([
      `AWS account ${ACCOUNT}`,
      '',
      'Already in place',
      '  - The metric filter evil [2Jname counts use of the root user.',
      '',
      'Left for you',
      '  - first line second line  third',
      '',
    ].join('\n'))
    expect(output.includes(escape)).toBe(false)
  })

  it('prints the plan its docs page shows', () => {
    // The page shows a run against an account nobody has hardened. FRESH_PLAN is that run, pinned above.
    const page = readFileSync(resolve(import.meta.dir, '../../../../../docs/compliance/infrastructure.md'), 'utf-8')
    expect(page).toContain(`\`\`\`text\n${FRESH_PLAN}\`\`\`\n`)
  })
})

// The same command through the real flag parser, in a project of its own:
// no `.env` of this repository, no preloader, and a fake account for AWS.
describe('buddy cloud:harden, through the command line', () => {
  const root = resolve(import.meta.dir, '../../../../..')
  const fixture = join(import.meta.dir, 'fixtures/cloud-harden.ts')
  const directory = mkdtempSync(join(tmpdir(), 'buddy-cloud-harden-'))
  mkdirSync(join(directory, 'storage/framework/core'), { recursive: true })
  mkdirSync(join(directory, 'config'), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
  symlinkSync(join(root, 'storage/framework/core/buddy'), join(directory, 'storage/framework/core/buddy'), 'dir')
  writeFileSync(join(directory, 'package.json'), '{"name":"cloud-harden-fixture","private":true}')
  writeFileSync(join(directory, 'bunfig.toml'), 'preload = []\n')
  // The Region follows the environment, as a config that reads its env file or APP_ENV does.
  writeFileSync(join(directory, 'config/cloud.ts'), `export const tsCloud = { project: { region: process.env.HARDEN_FIXTURE_REGION || (process.env.APP_ENV === 'preview' ? 'sa-east-1' : 'eu-west-1') } }\n`)
  // What a deploy to staging reads: credentials of its own, and a Region of its own.
  writeFileSync(join(directory, '.env.staging'), `AWS_ACCESS_KEY_ID=${STAGING_KEY_ID}\nAWS_SECRET_ACCESS_KEY=fake-staging\nHARDEN_FIXTURE_REGION=ap-northeast-1\n`)

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  // Credentials that open nothing, in case a call ever got past the fake.
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    APP_ENV: 'test',
    AWS_ACCESS_KEY_ID: SHELL_KEY_ID,
    AWS_SECRET_ACCESS_KEY: 'fake',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    AWS_CONFIG_FILE: '/dev/null',
    AWS_EC2_METADATA_DISABLED: 'true',
  }

  function run(args: string[], account: 'fresh' | 'hardened' | 'no-trail' = 'fresh', shell: Record<string, string> = {}) {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', fixture, 'cloud:harden', ...args], {
      cwd: directory,
      env: { ...env, ...shell, CLOUD_HARDEN_ACCOUNT: account },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = child.stdout.toString()
    const stderr = child.stderr.toString()
    const at = stdout.lastIndexOf(ACCOUNT_MARKER)
    if (at === -1)
      throw new Error(`the fixture recorded nothing (exit ${child.exitCode})\n${stdout}\n${stderr}`)
    const recorded = JSON.parse(stdout.slice(at + ACCOUNT_MARKER.length)) as { calls: string[], writes: Array<[string, unknown]>, keyId: string | null, sessionToken: string | null }
    // The marker is written after a newline of its own.
    return { code: child.exitCode ?? -1, stdout: stdout.slice(0, at - 1), stderr, all: `${stdout.slice(0, at - 1)}${stderr}`, calls: recorded.calls, writes: recorded.writes.map(([call]) => call), keyId: recorded.keyId, sessionToken: recorded.sessionToken }
  }

  it('--dry-run lists the changes and makes none, looking from the project\'s Region', () => {
    const dry = run(['--dry-run', '--email', EMAIL])
    expect(dry.code, dry.stderr).toBe(0)
    expect(dry.stdout).toBe(`${FRESH_PLAN}\nDry run: nothing was changed.\n`)
    expect(dry.writes).toEqual([])
    // config/cloud.ts says eu-west-1, which is where the first question goes. The rest go where the trail lives.
    expect(dry.calls.filter(call => call.includes('cloudtrail:'))).toEqual(['eu-west-1 cloudtrail:DescribeTrails', 'us-east-1 cloudtrail:GetTrailStatus', 'us-east-1 cloudtrail:GetEventSelectors'])
    // With no --env, the credentials are the ones the shell had.
    expect(dry.keyId).toBe(SHELL_KEY_ID)
  }, 60_000)

  it('--env uses the credentials and the Region a deploy to that environment uses', () => {
    // A shell holding temporary credentials: the token belongs to the shell's key.
    const staging = run(['--env', 'staging', '--dry-run', '--email', EMAIL], 'fresh', { AWS_SESSION_TOKEN: 'shell-session-token' })
    expect(staging.code, staging.stderr).toBe(0)
    expect(staging.stdout).toBe(`${FRESH_PLAN}\nDry run: nothing was changed.\n`)
    // .env.staging went over what the shell had, before the client was made.
    expect(staging.keyId).toBe(STAGING_KEY_ID)
    // And the shell's token did not come along with a key it was not issued with.
    expect(staging.sessionToken).toBeNull()
    // And config/cloud.ts was read again under it, though buddy had read it already.
    expect(staging.calls).toContain('ap-northeast-1 cloudtrail:DescribeTrails')
    expect(staging.writes).toEqual([])
  }, 60_000)

  it('--env for an environment with no file says so, and uses what the shell had', () => {
    const nowhere = run(['--env', 'preview', '-J', '--dry-run'], 'fresh', { AWS_SESSION_TOKEN: 'shell-session-token' })
    expect(nowhere.code, nowhere.stderr).toBe(0)
    expect(nowhere.stderr).toContain('This project has no .env.preview, so the AWS credentials already in the environment are used.')
    expect(nowhere.keyId).toBe(SHELL_KEY_ID)
    expect(nowhere.sessionToken).toBe('shell-session-token')
    // The config is still read as that environment.
    expect(nowhere.calls).toContain('sa-east-1 cloudtrail:DescribeTrails')
    // The note is not in the way of the one JSON document.
    expect((JSON.parse(nowhere.stdout) as CloudHardenReport).accountId).toBe(ACCOUNT)
  }, 60_000)

  it('--yes makes them', () => {
    const applied = run(['--yes', '--email', EMAIL])
    expect(applied.code, applied.stderr).toBe(0)
    expect(applied.stdout).toBe(`${FRESH_PLAN}\nMade all 5 changes.\n`)
    expect(applied.writes).toEqual(FRESH_WRITES)
  }, 60_000)

  it('shows the plan and changes nothing from a shell that cannot answer, and gives the command to run', () => {
    const refused = run(['--email', EMAIL])
    expect(refused.code).toBe(1)
    expect(refused.writes).toEqual([])
    expect(refused.stdout).toBe(FRESH_PLAN)
    expect(refused.all).toContain('Refusing to change the AWS account from a non-interactive shell without confirmation.')
    expect(refused.all).toContain(`buddy cloud:harden --yes --email ${EMAIL}`)
  }, 60_000)

  it('-J --dry-run prints one JSON document and nothing else', () => {
    const json = run(['-J', '--dry-run', '--region', 'ap-southeast-2'])
    expect(json.code, json.stderr).toBe(0)
    const report = JSON.parse(json.stdout) as CloudHardenReport
    expect(report).toMatchObject({ accountId: ACCOUNT, region: 'ap-southeast-2', dryRun: true, result: null })
    // --region beats the project's.
    expect(json.calls).toContain('ap-southeast-2 cloudtrail:DescribeTrails')
    expect(json.writes).toEqual([])
  }, 60_000)

  it('refuses --json with neither --dry-run nor --yes, and a Region or an environment that is not one, before asking AWS anything', () => {
    const json = run(['--json'])
    expect(json.code).toBe(9)
    expect(json.all).toContain('With --json, add --dry-run to print the plan or --yes to make the changes.')
    expect(json.calls).toEqual([])

    const region = run(['--dry-run', '--region', 'us-east1'])
    expect(region.code).toBe(9)
    expect(region.all).toContain('"us-east1" is not an AWS Region name, such as us-east-1.')
    expect(region.calls).toEqual([])

    const environment = run(['--dry-run', '--env', '../staging'])
    expect(environment.code).toBe(9)
    expect(environment.all).toContain('"../staging" is not an environment name, such as production.')
    expect(environment.calls).toEqual([])
    // No client was made, so no file was read for one.
    expect(environment.keyId).toBeNull()
  }, 60_000)

  it('exits 0 with nothing to change, and 1 when the account has no trail to raise the alarm from', () => {
    const hardened = run([], 'hardened')
    expect(hardened.code, hardened.stderr).toBe(0)
    expect(hardened.stdout.endsWith('\nNothing to change.\n')).toBe(true)
    expect(hardened.writes).toEqual([])

    const noTrail = run(['--yes'], 'no-trail')
    expect(noTrail.code).toBe(1)
    expect(noTrail.writes).toEqual(['iam:UpdateAccountPasswordPolicy'])
    expect(noTrail.stdout.endsWith(`\nMade the change.\n${STILL_NEEDED}\n`)).toBe(true)
  }, 60_000)
})
