import { Action } from '@stacksjs/actions/runtime'
import { db, sqlDateTime } from '@stacksjs/database/runtime'
import { refuse } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { readCartCookie } from '../../Storefront/CartCookie'

const CART_COOKIE = 'stacks_cart'

const validations = {
  shipping_name: { rule: schema.string().max(255).matches(/\S/).required(), message: 'Enter the name to ship to.' },
  shipping_address: { rule: schema.string().max(255).matches(/\S/).required(), message: 'Enter the street address.' },
  shipping_city: { rule: schema.string().max(255).matches(/\S/).required(), message: 'Enter the city.' },
  shipping_state: { rule: schema.string().max(100).matches(/\S/).required(), message: 'Enter the state.' },
  shipping_zip: { rule: schema.string().max(20).matches(/\S/).required(), message: 'Enter the ZIP or postal code.' },
}

/**
 * Step 2 of multi-step checkout. Saves shipping address fields on the
 * cart and advances to the payment step.
 */
export default new Action({
  name: 'CheckoutShippingAction',
  description: 'Save shipping address on the active cart.',
  method: 'POST',
  // A browser form goes on to the next step; a script gets `next` in the body.
  next: '/checkout/payment',

  // Declared, so a missing field is answered the way the caller asked: the
  // checkout page gets the shopper back with the message under the field and
  // what they typed kept (stacksjs/stacks#3311). A field of spaces is missing.
  validations,

  async handle(request) {
    const address: Record<string, string> = {}
    for (const [field, { rule, message }] of Object.entries(validations)) {
      const input = request.get(field)
      if (typeof input !== 'string' || !rule.validate(input).valid)
        return refuse(message, { field })
      address[field] = input.trim()
    }

    const token = readCartCookie(request, CART_COOKIE)
    if (!token)
      return refuse('Your cart is empty.', { status: 400 })

    const cart = await (db as any)
      .selectFrom('carts')
      .where('session_token', '=', token)
      .where('status', '=', 'active')
      .selectAll()
      .executeTakeFirst()

    if (!cart)
      return refuse('Your cart is empty.', { status: 400 })

    await (db as any)
      .updateTable('carts')
      .set({
        ...address,
        checkout_step: 'payment',
        updated_at: sqlDateTime(),
      })
      .where('id', '=', cart.id)
      .execute()

    return { ok: true, next: '/checkout/payment' }
  },
})
