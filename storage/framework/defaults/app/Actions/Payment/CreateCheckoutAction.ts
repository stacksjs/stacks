import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { isBillable } from '@stacksjs/orm'
import { BILLING_NOT_ENABLED, saasPlans } from '@stacksjs/payments'
import { response } from '@stacksjs/router'
import { positiveIdOrNull } from '@stacksjs/validation/input'
import { forBrowser, paymentFailure } from './payment-response'

async function resolveAuthoritativeCheckoutItem(
  requestedPrice: string,
  requestedMode: string | undefined,
): Promise<{ price: string, mode: 'payment' | 'subscription' } | null> {
  // 1. Check SaaS plans configured in config/saas.ts.
  const plans = saasPlans()
  for (const plan of plans) {
    for (const pricing of plan.pricing ?? []) {
      const providerPriceId = (pricing as { providerId?: string, stripePriceId?: string }).providerId
        ?? (pricing as { stripePriceId?: string }).stripePriceId
      if (pricing.key === requestedPrice || (providerPriceId && providerPriceId === requestedPrice)) {
        const authoritativeMode: 'payment' | 'subscription' = pricing.interval ? 'subscription' : 'payment'
        if (requestedMode && requestedMode !== authoritativeMode)
          return null
        return { price: providerPriceId || pricing.key, mode: authoritativeMode }
      }
    }
  }

  // 2. Check payment_products catalog in the database.
  try {
    const product = await db
      .selectFrom('payment_products')
      .where('provider_id', '=', requestedPrice)
      .select(['provider_id', 'key', 'status'])
      .executeTakeFirst()
      ?? await db
        .selectFrom('payment_products')
        .where('key', '=', requestedPrice)
        .select(['provider_id', 'key', 'status'])
        .executeTakeFirst()

    if (product && product.status !== 'archived' && product.status !== 'inactive') {
      const resolvedPrice = String(product.provider_id || product.key || '').trim()
      if (!resolvedPrice)
        return null
      if (requestedMode && requestedMode !== 'payment')
        return null
      return { price: resolvedPrice, mode: 'payment' }
    }
  }
  catch {
    // Table may not be migrated in apps that only configure config/saas.ts.
  }

  return null
}

/**
 * A hosted checkout for a catalog price, answered with the page to send the payer to.
 *
 * Price and checkout mode are resolved authoritatively from `config/saas.ts` or
 * `payment_products` so callers cannot tamper with arbitrary Stripe price IDs or
 * swap subscription prices into one-time payment checkouts.
 */
export default new Action({
  name: 'CreateCheckoutAction',
  description: 'Create a hosted checkout page for a price',
  method: 'POST',
  async handle(request: RequestInstance) {
    const user = await request.user()

    if (!user)
      return response.unauthorized('Authentication required')

    if (!isBillable(user))
      return response.error(BILLING_NOT_ENABLED, 503)

    const price = request.get('price')
    const successUrl = request.get('successUrl')
    const cancelUrl = request.get('cancelUrl')
    const rawMode = request.get('mode')
    const requestedMode = rawMode === 'subscription' || rawMode === 'payment' ? rawMode : undefined
    const rawQuantity = request.get('quantity')
    const quantity = rawQuantity === undefined ? 1 : positiveIdOrNull(rawQuantity)

    if (typeof price !== 'string' || !price.trim())
      return response.json({ message: 'A `price` is required.' }, 422)
    if (typeof successUrl !== 'string' || !successUrl)
      return response.json({ message: 'A `successUrl` is required.' }, 422)
    if (quantity === null)
      return response.json({ message: '`quantity` is a whole number of at least 1.' }, 422)
    if (rawMode !== undefined && rawMode !== null && rawMode !== '' && !requestedMode)
      return response.json({ message: '`mode` must be `payment` or `subscription`.' }, 422)

    const resolved = await resolveAuthoritativeCheckoutItem(price.trim(), requestedMode)
    if (!resolved)
      return response.json({ message: 'Unknown or disallowed checkout `price` or `mode`.' }, 422)

    try {
      const session = await user.checkout({
        mode: resolved.mode,
        lines: [{ price: resolved.price, quantity }],
        successUrl,
        ...(typeof cancelUrl === 'string' && cancelUrl ? { cancelUrl } : {}),
      })
      return response.json(forBrowser(session))
    }
    catch (error) {
      return paymentFailure(error)
    }
  },
})
