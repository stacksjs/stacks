import type { upsells } from '@stacksjs/commerce'
import { db } from '@stacksjs/database/runtime'

/**
 * How the storefront takes the money for a post-purchase offer the shopper
 * accepted. Override this file at `app/Storefront/UpsellCharge.ts` to charge
 * your own way (a stored mandate, a provider of your own).
 *
 * The default follows how the order itself was paid:
 *
 * - The order has a payment a provider took (a `payments` row with a
 *   `transaction_id` and `payment_provider`): the addition is charged
 *   off-session to the customer's default saved payment method through that
 *   provider's driver, with no second checkout. Only the account's owner,
 *   signed in, can have it charged: checkout files a guest's order under the
 *   customer whose email was typed in, and an order's key is a link anyone can
 *   be sent, so neither says whose card it may take from.
 * - Anyone else, or a guest, accepts it: the addition is collected with the
 *   rest of the order.
 * - It has none, as with the default storefront's mock checkout: the addition
 *   is collected the same way the order will be, and no payment is recorded.
 *
 * `shopper` is the signed-in user making the request, when there is one.
 */
export async function storefrontUpsellCharger(order: Record<string, any>, shopper?: { id?: unknown } | null): Promise<upsells.UpsellCharger> {
  const payment = await (db as any)
    .selectFrom('payments')
    .where('order_id', '=', order.id)
    .where('transaction_id', 'is not', null)
    .where('payment_provider', 'is not', null)
    .orderBy('id', 'asc')
    .selectAll()
    .executeTakeFirst()

  if (!payment)
    return 'collect-later'

  // Saved payment methods belong to the account, not to the customer record:
  // the provider's customer id is on the `users` row. A customer's own id would
  // name some other user, and charge their card.
  const customer = order.customer_id
    ? await (db as any).selectFrom('customers').where('id', '=', order.customer_id).selectAll().executeTakeFirst()
    : null
  if (shopper?.id == null || String(customer?.user_id ?? '') !== String(shopper.id))
    return 'collect-later'
  const user = customer?.user_id
    ? await (db as any).selectFrom('users').where('id', '=', customer.user_id).selectAll().executeTakeFirst()
    : null
  if (!user)
    return 'collect-later'

  const { paymentDriver } = await import('@stacksjs/payments')
  const { upsells: { chargeDefaultMethod } } = await import('@stacksjs/commerce')
  const payer = {
    id: user.id,
    email: user.email ?? customer.email ?? null,
    name: user.name ?? customer.name ?? null,
    stripe_id: user.stripe_id ?? null,
    update: (values: Record<string, unknown>) => (db as any).updateTable('users').set(values).where('id', '=', user.id).execute(),
  }
  return chargeDefaultMethod(paymentDriver(String(payment.payment_provider)), payer)
}
