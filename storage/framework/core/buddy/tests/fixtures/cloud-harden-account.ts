/**
 * An AWS account, as far as `buddy cloud:harden` is concerned, that records
 * what was asked of it and reaches nothing. For cloud-harden.test.ts and the
 * `cloud-harden.ts` fixture beside this file.
 *
 * A write changes the account, so looking again after an apply reads what
 * the apply did.
 */
import type { AccountHardeningApi, AccountHardeningRegionApi } from '@stacksjs/ts-cloud'

export const ACCOUNT = '123456789012'
export const TRAIL_ARN = `arn:aws:cloudtrail:us-east-1:${ACCOUNT}:trail/management-events`
export const LOG_GROUP = 'aws-cloudtrail-logs'
export const TOPIC_ARN = `arn:aws:sns:us-east-1:${ACCOUNT}:account-security-alarms`
/** What the `cloud-harden.ts` fixture prints before the calls its account received. */
export const ACCOUNT_MARKER = '@@cloud-harden-account '

type PasswordPolicy = Awaited<ReturnType<AccountHardeningApi['getAccountPasswordPolicy']>>
type MetricFilter = Awaited<ReturnType<AccountHardeningRegionApi['describeMetricFilters']>>[number]
type MetricAlarm = Awaited<ReturnType<AccountHardeningRegionApi['describeAlarms']>>[number]
interface Subscription { SubscriptionArn: string, Protocol: string, Endpoint: string }

export interface FakeAccount {
  /** null: the account has no policy of its own, and AWS answers NoSuchEntity. */
  passwordPolicy: PasswordPolicy | null
  /** Whether the account has a trail that applies to all Regions and delivers to CloudWatch Logs. */
  trail: boolean
  filters: MetricFilter[]
  alarms: MetricAlarm[]
  /** Subscriptions by topic ARN. A topic that is not a key does not exist. */
  topics: Record<string, Subscription[]>
  /** Calls that fail, by the name they are recorded under. */
  fail: Record<string, Error>
}

/** An error as ts-cloud's client throws it: a message, AWS's code and the HTTP status. */
export function awsError(code: string, statusCode: number, message: string): Error {
  return Object.assign(new Error(`AWS Error [${code}]: ${message}`), { code, statusCode })
}

/** An account with a usable trail and nothing else: no password policy, no filter, no alarm, no topic. */
export function freshAccount(overrides: Partial<FakeAccount> = {}): FakeAccount {
  return { passwordPolicy: null, trail: true, filters: [], alarms: [], topics: {}, fail: {}, ...overrides }
}

/** An account the command has nothing left to do in: the baseline policy, and an alarm that reaches a confirmed address. */
export function hardenedAccount(overrides: Partial<FakeAccount> = {}): FakeAccount {
  return freshAccount({
    passwordPolicy: {
      MinimumPasswordLength: 14,
      RequireUppercaseCharacters: true,
      RequireLowercaseCharacters: true,
      RequireNumbers: true,
      RequireSymbols: true,
      PasswordReusePrevention: 24,
      AllowUsersToChangePassword: false,
      HardExpiry: false,
    },
    filters: [{
      filterName: 'root-account-usage',
      filterPattern: '{$.userIdentity.type="Root" && $.userIdentity.invokedBy NOT EXISTS && $.eventType !="AwsServiceEvent"}',
      metricTransformations: [{ metricNamespace: 'LogMetrics', metricName: 'RootAccountUsage', metricValue: '1', defaultValue: 0 }],
    }],
    alarms: [{ AlarmName: 'root-account-usage', Namespace: 'LogMetrics', MetricName: 'RootAccountUsage', AlarmActions: [TOPIC_ARN], ActionsEnabled: true }],
    topics: { [TOPIC_ARN]: [{ SubscriptionArn: `${TOPIC_ARN}:6b0e71bd-7e97-4d97-80ce-4a0994e55286`, Protocol: 'email', Endpoint: 'security@example.com' }] },
    ...overrides,
  })
}

export interface FakeAws {
  api: AccountHardeningApi
  /** Every call made, in order. */
  calls: string[]
  /** The calls that change the account, with what was sent. */
  writes: Array<[string, unknown]>
  account: FakeAccount
}

export function fakeAws(account: FakeAccount): FakeAws {
  const calls: string[] = []
  const writes: Array<[string, unknown]> = []
  const called = (name: string): void => {
    calls.push(name)
    if (account.fail[name])
      throw account.fail[name]
  }
  const wrote = (name: string, sent: unknown): void => {
    called(name)
    writes.push([name, sent])
  }

  const region = (name: string): AccountHardeningRegionApi => ({
    describeTrails: async () => {
      called(`${name} cloudtrail:DescribeTrails`)
      return account.trail
        ? [{ Name: 'management-events', TrailARN: TRAIL_ARN, HomeRegion: 'us-east-1', IsMultiRegionTrail: true, CloudWatchLogsLogGroupArn: `arn:aws:logs:us-east-1:${ACCOUNT}:log-group:${LOG_GROUP}:*` }]
        : []
    },
    getTrailStatus: async () => {
      called(`${name} cloudtrail:GetTrailStatus`)
      return { IsLogging: true }
    },
    getEventSelectors: async () => {
      called(`${name} cloudtrail:GetEventSelectors`)
      return { EventSelectors: [{ ReadWriteType: 'All', IncludeManagementEvents: true }] }
    },
    describeMetricFilters: async () => {
      called(`${name} logs:DescribeMetricFilters`)
      return account.filters
    },
    putMetricFilter: async (options) => {
      wrote(`${name} logs:PutMetricFilter`, options)
      account.filters = [...account.filters.filter(filter => filter.filterName !== options.filterName), options]
    },
    describeAlarms: async (options) => {
      called(`${name} cloudwatch:DescribeAlarms`)
      return account.alarms.filter(alarm => String(alarm.AlarmName).startsWith(options?.AlarmNamePrefix ?? ''))
    },
    describeAlarmsForMetric: async ({ Namespace, MetricName }) => {
      called(`${name} cloudwatch:DescribeAlarmsForMetric`)
      return account.alarms.filter(alarm => alarm.Namespace === Namespace && alarm.MetricName === MetricName)
    },
    putMetricAlarm: async (options) => {
      wrote(`${name} cloudwatch:PutMetricAlarm`, options)
      account.alarms = [
        ...account.alarms.filter(alarm => alarm.AlarmName !== options.AlarmName),
        { AlarmName: options.AlarmName, Namespace: options.Namespace, MetricName: options.MetricName, AlarmActions: options.AlarmActions, ActionsEnabled: true },
      ]
    },
    listSubscriptionsByTopic: async (topicArn) => {
      called(`${name} sns:ListSubscriptionsByTopic`)
      const subscriptions = account.topics[topicArn]
      if (!subscriptions)
        throw awsError('NotFound', 404, 'Topic does not exist')
      return { Subscriptions: subscriptions }
    },
    createTopic: async (params) => {
      wrote(`${name} sns:CreateTopic`, params)
      const arn = `arn:aws:sns:${name}:${ACCOUNT}:${params.Name}`
      account.topics[arn] ??= []
      return { TopicArn: arn }
    },
    subscribe: async (params) => {
      wrote(`${name} sns:Subscribe`, params)
      // What SNS lists for an address that has not opened its link yet.
      account.topics[params.TopicArn]!.push({ SubscriptionArn: 'PendingConfirmation', Protocol: params.Protocol, Endpoint: params.Endpoint! })
      return { SubscriptionArn: 'pending confirmation' }
    },
  })

  const api: AccountHardeningApi = {
    getCallerIdentity: async () => {
      called('sts:GetCallerIdentity')
      return { Account: ACCOUNT, Arn: `arn:aws:iam::${ACCOUNT}:user/deployer`, UserId: 'AIDAEXAMPLE' }
    },
    getAccountPasswordPolicy: async () => {
      called('iam:GetAccountPasswordPolicy')
      if (!account.passwordPolicy)
        throw awsError('NoSuchEntity', 404, `The Password Policy with domain name ${ACCOUNT} cannot be found.`)
      return account.passwordPolicy
    },
    updateAccountPasswordPolicy: async (params) => {
      wrote('iam:UpdateAccountPasswordPolicy', params)
      account.passwordPolicy = { ...params }
    },
    region,
  }

  return { api, calls, writes, account }
}
