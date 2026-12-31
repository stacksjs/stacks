import type { StacksFeature } from '@stacksjs/config'
import type { FeatureName } from '@stacksjs/features/names'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { complianceProfile, config, feature, settledConfigSource, validateConfig } from '@stacksjs/config'
import { isLocalDeployment } from '@stacksjs/env'
import { FEATURE_NAMES } from '@stacksjs/features/names'
import { Health } from '@stacksjs/health'
import { checkApplicationComponents, runHealthProbes } from '@stacksjs/router'

const featureInfo = {
  dashboard: ['Dashboard', 'See how your app is running and manage its settings.'],
  commerce: ['Commerce', 'Manage products, orders, customers, and shipping.'],
  cms: ['Content', 'Write and publish pages and blog posts.'],
  forms: ['Forms', 'Build forms and collect responses.'],
  marketing: ['Marketing', 'Manage email lists, campaigns, and social posts.'],
  monitoring: ['Monitoring', 'Find and track errors in your app.'],
  realtime: ['Live updates', 'Show changes without asking people to refresh the page.'],
  queue: ['Background jobs', 'Run work such as sending mail or generating reports outside a web request.'],
  auth: ['Accounts', 'Load the records your app uses for accounts and teams.'],
  email: ['Email delivery updates', 'Receive delivery and bounce reports from your email provider.'],
} satisfies Record<StacksFeature, readonly [string, string]>

const configGates = ['auth', 'email'] as const satisfies readonly Exclude<StacksFeature, FeatureName>[]

const serviceInfo = {
  database: { label: 'Database', description: 'Records can’t be saved or loaded.', docs: '/docs/packages/database' },
  cache: { label: 'Cache', description: 'The app may repeat work instead of reusing saved results.', docs: '/docs/packages/cache' },
  queue: { label: 'Queue', description: 'The queue runs work in the background. Without it, scheduled work may go unfinished.', docs: '/docs/packages/queue' },
  mail: { label: 'Mail', description: 'The app may be unable to send password resets or email updates.', docs: '/docs/features/email' },
  storage: { label: 'File storage', description: 'Uploads may not be saved or available later.', docs: '/docs/packages/storage' },
  search: { label: 'Search', description: 'Search results may be missing or out of date.', docs: '/docs/packages/search-engine' },
  payments: { label: 'Payments', description: 'People may be unable to pay or manage their subscriptions.', docs: '/docs/packages/payments' },
} as const

type ServiceId = keyof typeof serviceInfo
type SetupStatus = 'set-up' | 'not-set-up' | 'not-needed' | 'could-not-check'
type Setup = { status: SetupStatus, detail?: string }
const serviceIds = Object.keys(serviceInfo) as ServiceId[]

export interface DashboardOnboardingAppData {
  features: Array<{ id: StacksFeature, label: string, description: string, enabled: boolean | null, install?: string, detail?: string }>
  services: Array<{ id: ServiceId, label: string, description: string, docs: string } & Setup>
  compliance: ReturnType<typeof complianceProfile> | null
  complianceError?: string
}

const configFile: Record<ServiceId, string> = {
  database: 'database', cache: 'cache', queue: 'queue', mail: 'email', storage: 'filesystems', search: 'search-engine', payments: 'payment',
}

function unknownSetup(detail = 'The setup check could not run.'): Setup {
  return { status: 'could-not-check', detail }
}

function failedSetup(detail: string): Setup {
  return { status: 'not-set-up', detail }
}

const notNeeded: Setup = { status: 'not-needed' }
const setUp: Setup = { status: 'set-up' }

function has(value: unknown): boolean {
  return typeof value === 'string' && Boolean(value.trim())
}

async function mailSetup(): Promise<Setup> {
  const { mail, resolveDefaultMailDriver } = await import('@stacksjs/email')
  const services = config.services
  const commshqKey = services?.commshq?.key || process.env.COMMSHQ_KEY
  const driver = resolveDefaultMailDriver({
    configured: config.email?.default || process.env.MAIL_MAILER,
    explicit: Boolean(process.env.MAIL_MAILER || process.env.MAIL_DRIVER),
    commshqKey,
    commshqMail: services?.commshq?.mail,
    environment: process.env.APP_ENV || config.app?.env,
    testMail: process.env.STACKS_TEST_MAIL,
  })
  if (driver === 'log' || driver === 'capture')
    return isLocalDeployment() ? { ...notNeeded, detail: 'Messages are collected locally.' } : failedSetup('The selected mailer does not deliver email.')
  if (!mail.getDriver(driver)) return failedSetup('The selected mailer is unavailable.')

  const configured = {
    sendgrid: has(services?.sendgrid?.apiKey),
    mailgun: has(services?.mailgun?.apiKey) && has(services?.mailgun?.domain),
    mailtrap: has(services?.mailtrap?.token),
    commshq: has(commshqKey),
    ses: (has(services?.ses?.credentials?.accessKeyId || process.env.AWS_ACCESS_KEY_ID)
      && has(services?.ses?.credentials?.secretAccessKey || process.env.AWS_SECRET_ACCESS_KEY))
      || has(process.env.AWS_PROFILE) || has(process.env.AWS_WEB_IDENTITY_TOKEN_FILE)
      || has(process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) || has(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI),
  } as Record<string, boolean | undefined>
  if (configured[driver] === false) return failedSetup('The selected mailer is missing its connection settings.')
  // An app can supply its own transport or credentials through its execution
  // environment. The optional health probe can check a live mail connection.
  return { ...setUp, detail: 'Mail delivery has not been tested.' }
}

async function paymentSetup(): Promise<Setup> {
  const { configuredPaymentDriver, isStripeConfigured, paymentDriver } = await import('@stacksjs/payments')
  const driver = configuredPaymentDriver()
  if (driver === 'stripe' && !isStripeConfigured())
    return feature('commerce') ? failedSetup('Add the Stripe secret key and install the payment dependencies.') : notNeeded

  try {
    paymentDriver(driver)
    return { ...setUp, detail: 'Payment processing has not been tested.' }
  }
  catch {
    return failedSetup('Check the payment provider settings and credentials.')
  }
}

async function searchSetup(explicitlyConfigured: boolean): Promise<Setup> {
  if (!explicitlyConfigured || config.searchEngine.driver === 'null') return notNeeded

  const { searchEngineHealthProbe, searchEngineReady } = await import('@stacksjs/search-engine')
  const result = await runHealthProbes([searchEngineHealthProbe(searchEngineReady, { timeoutMs: 1500 })])
  if (result.checks.search?.ok) return setUp

  return result.checks.search?.message === 'timeout' ? unknownSetup('The search check timed out.') : failedSetup('The search engine did not answer its health check.')
}

export async function readDashboardOnboardingApp(): Promise<DashboardOnboardingAppData> {
  const source = await settledConfigSource()
  const loaded = new Set(source?.loaded)
  const failed = new Set(source?.failed.map(file => file.name))

  function configProblem(file: string): string | undefined {
    const key = file === 'search-engine' ? 'searchEngine' : file
    if (failed.has(file) || (source?.from === 'files' && source.root && !loaded.has(file) && existsSync(join(source.root, 'config', `${file}.ts`))))
      return `config/${file}.ts could not be loaded.`

    try {
      if (validateConfig({ [key]: Reflect.get(config, key) }).length)
        return `config/${file}.ts has invalid settings.`
    }
    catch { return `config/${file}.ts could not be read.` }
  }

  // Use the same native dependency checks as /health. An app can also
  // register a check for providers the framework doesn't probe by default.
  const [nativeReport, customReport] = await Promise.all([
    checkApplicationComponents().catch(() => null),
    Health.run({ only: serviceIds, timeoutMs: 1500 }).catch(() => null),
  ])
  const declaredChecks = new Set(Health.list().map(check => check.name))

  async function serviceSetup(id: ServiceId): Promise<Setup> {
    const problem = configProblem(configFile[id]) || (id === 'mail' ? configProblem('services') : undefined)
    if (problem) return unknownSetup(problem)

    const custom = customReport?.checks.find(check => check.name === id)
    if (custom) return custom.status === 'ok' ? setUp : failedSetup('The app’s health check did not pass.')
    if (declaredChecks.has(id)) return unknownSetup('The app’s health check could not run.')

    const native = nativeReport?.services.find(service => service.name === id)
    if (native?.status === 'healthy') return setUp
    if (native?.message === 'timeout') return unknownSetup('The connection check timed out.')
    if (native) return failedSetup('The connection check did not pass.')

    switch (id) {
      case 'database':
      case 'cache': return unknownSetup()
      case 'queue': return !config.queue?.default || config.queue.default === 'sync' ? notNeeded : unknownSetup()
      case 'mail': return mailSetup()
      case 'storage': {
        const { Storage } = await import('@stacksjs/storage')
        try {
          Storage.disk()
          return setUp
        }
        catch { return failedSetup('Check the selected disk in config/filesystems.ts.') }
      }
      case 'search': return searchSetup(loaded.has('search-engine') || loaded.has('searchEngine') || has(process.env.SEARCH_ENGINE_DRIVER))
      case 'payments': return paymentSetup()
    }
  }

  const features = [...FEATURE_NAMES, ...configGates].map((id) => {
    const [label, description] = featureInfo[id]
    let detail = configProblem(id)
    let enabled: boolean | null = null

    if (!detail) {
      try { enabled = feature(id) }
      catch { detail = `config/${id}.ts could not be read.` }
    }

    const install = enabled === false && (FEATURE_NAMES as readonly string[]).includes(id) ? `buddy ${id}:install` : undefined
    return { id, label, description, enabled, ...(install ? { install } : {}), ...(detail ? { detail } : {}) }
  })

  const services = await Promise.all(serviceIds.map(async (id) => {
    const setup = await serviceSetup(id).catch(() => unknownSetup())
    return { id, ...serviceInfo[id], ...setup }
  }))

  let complianceError = configProblem('compliance')
  let compliance: DashboardOnboardingAppData['compliance'] = null

  if (!complianceError) {
    try { compliance = complianceProfile() || null }
    catch { complianceError = 'config/compliance.ts does not name a supported profile.' }
  }

  return { features, services, compliance, ...(complianceError ? { complianceError } : {}) }
}
