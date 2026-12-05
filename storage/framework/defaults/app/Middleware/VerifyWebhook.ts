import type { InboundWebhookMiddlewareOptions, WebhookProvider } from '@stacksjs/security'
import { config } from '@stacksjs/config'
import { Middleware } from '@stacksjs/router'
import { createInboundWebhookMiddleware } from '@stacksjs/security'

const VALID_PROVIDERS: ReadonlySet<string> = new Set([
  'stripe',
  'github',
  'shopify',
  'linear',
  'slack',
  'svix',
  'standard-webhooks',
  'signed',
  'generic',
])

const PROVIDER_ENV_KEYS: Record<string, string[]> = {
  'stripe': ['STRIPE_WEBHOOK_SECRET'],
  'github': ['GITHUB_WEBHOOK_SECRET'],
  'shopify': ['SHOPIFY_WEBHOOK_SECRET'],
  'linear': ['LINEAR_WEBHOOK_SECRET'],
  'slack': ['SLACK_SIGNING_SECRET', 'SLACK_WEBHOOK_SECRET'],
  'svix': ['SVIX_WEBHOOK_SECRET'],
  'standard-webhooks': ['STANDARD_WEBHOOK_SECRET', 'WEBHOOK_SECRET'],
  'signed': ['WEBHOOK_SECRET', 'APP_KEY'],
  'generic': ['WEBHOOK_SECRET'],
}

interface WebhookSecurityEntry {
  secret?: string | string[]
  toleranceSeconds?: number
}

function resolveWebhookConfig(param?: string): InboundWebhookMiddlewareOptions {
  const parts = (param ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const rawProvider = parts[0]?.toLowerCase() || 'generic'
  const provider = (VALID_PROVIDERS.has(rawProvider) ? rawProvider : 'generic') as WebhookProvider
  const explicitSecretKey = parts[1]

  const configuredMap = (config.security as { webhooks?: Record<string, WebhookSecurityEntry> } | undefined)?.webhooks
  const configured = configuredMap?.[provider]

  const resolveSecret = (): string | string[] => {
    if (explicitSecretKey && process.env[explicitSecretKey])
      return process.env[explicitSecretKey]!
    if (configured?.secret)
      return configured.secret
    for (const envKey of PROVIDER_ENV_KEYS[provider] ?? ['WEBHOOK_SECRET']) {
      if (process.env[envKey])
        return process.env[envKey]!
    }
    return ''
  }

  return {
    provider,
    secret: resolveSecret,
    toleranceSeconds: configured?.toleranceSeconds,
  }
}

/**
 * Standard `(request, next) => Response` inbound webhook verification &
 * replay-deduplication middleware wrapping `@stacksjs/security`'s
 * `createInboundWebhookMiddleware`.
 */
export function createVerifyWebhookMiddleware(options: InboundWebhookMiddlewareOptions) {
  return createInboundWebhookMiddleware(options)
}

/**
 * Verify Webhook Middleware (`webhook`)
 *
 * Verifies cryptographic signatures and suppresses replay deliveries for
 * inbound webhooks (Stripe, GitHub, Shopify, Linear, Slack, Svix, Standard Webhooks, generic).
 *
 * Usage:
 * `route.post('/webhooks/stripe', 'Actions/StripeWebhook').skipCsrf().middleware('webhook:stripe')`
 */
export default new Middleware({
  name: 'webhook',
  priority: 2,

  async handle(request) {
    const param = request._middlewareParams?.webhook
    const options = resolveWebhookConfig(param)
    const verify = createInboundWebhookMiddleware(options)

    let passed = false
    const result = await verify(request as unknown as Parameters<typeof verify>[0], () => {
      passed = true
      return new Response(null, { status: 204 })
    })

    if (!passed) {
      throw result
    }
  },
})
