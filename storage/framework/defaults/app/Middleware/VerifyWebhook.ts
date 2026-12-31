import type { InboundWebhookMiddleware, InboundWebhookMiddlewareOptions, WebhookIdempotencyStore, WebhookProvider, WebhookRequest } from '@stacksjs/security'
import { config } from '@stacksjs/config'
import { Middleware } from '@stacksjs/router'
import { createInboundWebhookMiddleware, MemoryWebhookIdempotencyStore } from '@stacksjs/security'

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
  if (!VALID_PROVIDERS.has(rawProvider)) {
    throw new Error(`[VerifyWebhook] Unknown webhook provider "${rawProvider}". Allowed providers: ${[...VALID_PROVIDERS].join(', ')}`)
  }

  const provider = rawProvider as WebhookProvider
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

const MAX_CACHED_MIDDLEWARES = 256
const sharedIdempotencyStores = new Map<string, WebhookIdempotencyStore>()
const cachedMiddlewares = new Map<string, InboundWebhookMiddleware>()
let applicationStore: WebhookIdempotencyStore | undefined

/**
 * Keep the ids of handled deliveries somewhere every server process sees, a
 * cache or a table. The default is this process's memory: a retry that lands
 * on another instance is not recognised there. Pass nothing to go back to it.
 */
export function setWebhookIdempotencyStore(store?: WebhookIdempotencyStore): void {
  applicationStore = store
  cachedMiddlewares.clear()
}

function getOrCreateWebhookMiddleware(param?: string): InboundWebhookMiddleware {
  const normalized = (param ?? '').trim()
  const existing = cachedMiddlewares.get(normalized)
  if (existing)
    return existing

  const options = resolveWebhookConfig(normalized)
  const storeKey = `${options.provider}:${normalized}`
  let store = applicationStore ?? sharedIdempotencyStores.get(storeKey)

  if (!store) {
    if (sharedIdempotencyStores.size >= MAX_CACHED_MIDDLEWARES) {
      const oldest = sharedIdempotencyStores.keys().next().value
      if (oldest !== undefined)
        sharedIdempotencyStores.delete(oldest)
    }

    store = new MemoryWebhookIdempotencyStore()
    sharedIdempotencyStores.set(storeKey, store)
  }

  const middleware = createInboundWebhookMiddleware({
    ...options,
    idempotencyStore: store,
  })

  if (cachedMiddlewares.size >= MAX_CACHED_MIDDLEWARES) {
    const oldest = cachedMiddlewares.keys().next().value
    if (oldest !== undefined)
      cachedMiddlewares.delete(oldest)
  }

  cachedMiddlewares.set(normalized, middleware)
  return middleware
}

/** The store that the middleware for this parameter records deliveries in. */
function webhookStore(param?: string): WebhookIdempotencyStore | undefined {
  const normalized = (param ?? '').trim()
  return applicationStore ?? sharedIdempotencyStores.get(`${resolveWebhookConfig(normalized).provider}:${normalized}`)
}

/** Reset cached webhook verification middleware and replay stores (for tests). */
export function resetVerifyWebhookCache(): void {
  cachedMiddlewares.clear()
  sharedIdempotencyStores.clear()
  applicationStore = undefined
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
    const verify = getOrCreateWebhookMiddleware(param)

    const incoming = request as unknown as WebhookRequest & { _afterResponse?: Array<(outcome: { status: number }) => unknown> }
    let passed = false
    const result = await verify(request as unknown as Parameters<typeof verify>[0], () => {
      passed = true
      return new Response(null, { status: 204 })
    })

    if (!passed) {
      throw result
    }

    // The delivery was marked as handled before the route ran. If the route
    // then refuses or fails, the provider sends it again, and that retry has
    // to reach the route rather than be answered as a duplicate.
    const deliveryId = incoming._webhookDeliveryId

    if (deliveryId) {
      const store = webhookStore(param)
      ;(incoming._afterResponse ??= []).push(({ status }) => {
        if (status >= 400)
          return store?.delete?.(deliveryId)
      })
    }
  },
})
