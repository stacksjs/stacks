import { Action } from '@stacksjs/actions/runtime'
import { orders } from '@stacksjs/commerce'
import { db } from '@stacksjs/database/runtime'
import { rateLimit, response } from '@stacksjs/router'
import { readCartCookie } from '../../Storefront/CartCookie'
import { keysMatch } from '../../Storefront/OrderKey'

const CART_COOKIE = 'stacks_cart'

/**
 * Public review-submission endpoint. Posted from `/orders/{id}` by
 * the buyer after their order ships.
 *
 * Trust model:
 *   - Verifies the submitter actually owns the order by matching the
 *     `email` on the order against the `email` they're posting with,
 *     and additionally accepts a still-valid cart cookie path for
 *     guest shoppers who haven't enrolled in account auth.
 *   - Marks `is_verified_purchase` true only when that email-on-order
 *     check passes.
 *   - Always inserts with `is_approved` false. The dashboard's reviews
 *     index shows pending entries to admins for moderation.
 *
 * Spam handling: rate-limit per IP (5/min) so a hostile actor can't
 * dump 1000 boilerplate reviews from one address. Honeypot field
 * (`website`) catches drive-by bots — a non-empty value short-circuits
 * with a fake-success response.
 */
export default new Action({
  name: 'SubmitReviewAction',
  description: 'Buyer-submitted review tied to a shipped order. Marked pending until moderated.',
  method: 'POST',

  async handle(request) {
    await rateLimit('review-submit', 5).per('minute')

    const orderId = Number(request.get('order_id') ?? 0)
    const productSlug = String(request.get('product_slug') ?? '').trim()
    const rawRating = Number(request.get('rating'))
    const title = String(request.get('title') ?? '').trim()
    const content = String(request.get('content') ?? '').trim()
    const email = String(request.get('email') ?? '').trim().toLowerCase()
    const trackingKey = String(request.get('key') ?? request.get('tracking_token') ?? '').trim()
    // Honeypot. Bots fill every field; a real form keeps this hidden
    // and untouched. Pretend to succeed so the bot moves on without
    // retrying with a different shape.
    const honeypot = String(request.get('website') ?? '').trim()
    if (honeypot)
      return response.json({ success: true })

    if (!Number.isInteger(rawRating) || rawRating < 1 || rawRating > 5)
      return response.json({ success: false, message: 'Rating must be an integer between 1 and 5.' }, { status: 422 })

    const rating = rawRating

    if (!orderId || !productSlug || !title || !content || !email)
      return response.json({ success: false, message: 'All fields are required.' }, { status: 422 })

    if (title.length > 100)
      return response.json({ success: false, message: 'Title is too long.' }, { status: 422 })
    if (content.length > 2000)
      return response.json({ success: false, message: 'Review is too long.' }, { status: 422 })

    // Verify the order + ownership. Bare (order_id, email) is NOT sufficient
    // because sequential order IDs + guessed emails would allow enumeration and
    // unauthorized reviews. Require one of:
    //   (a) the order's unguessable `tracking_token` (`key` / `tracking_token`)
    //   (b) an authenticated user who owns the order's customer record
    //   (c) the signed cart cookie that placed this exact order + matching email
    const order = await (db as any)
      .selectFrom('orders')
      .where('id', '=', orderId)
      .selectAll()
      .executeTakeFirst()

    let ownsOrder = false
    if (order) {
      const customer = order.customer_id
        ? await (db as any)
            .selectFrom('customers')
            .where('id', '=', order.customer_id)
            .selectAll()
            .executeTakeFirst()
        : null

      // (a) Unguessable order tracking token (constant-time comparison).
      if (trackingKey.length >= 16 && order.tracking_token && keysMatch(String(order.tracking_token), trackingKey)) {
        if (!customer?.email || String(customer.email).toLowerCase() === email)
          ownsOrder = true
      }

      // (b) Authenticated user owns the order's customer row.
      if (!ownsOrder && typeof request.user === 'function') {
        try {
          const authUser = await request.user()
          if (authUser && customer) {
            const matchesUserId = customer.user_id != null
              && authUser.id != null
              && Number(customer.user_id) === Number(authUser.id)
            const matchesVerifiedEmail = !customer.user_id
              && typeof authUser.email === 'string'
              && authUser.email.toLowerCase() === String(customer.email || '').toLowerCase()
            if (matchesUserId || matchesVerifiedEmail)
              ownsOrder = true
          }
        }
        catch {
          // Treat unresolvable auth context as unauthenticated.
        }
      }

      // (c) Guest shopper still holding the signed cart cookie that created the order.
      if (!ownsOrder) {
        const cookieToken = readCartCookie(request, CART_COOKIE)
        if (cookieToken) {
          const cart = await (db as any)
            .selectFrom('carts')
            .where('session_token', '=', cookieToken)
            .selectAll()
            .executeTakeFirst()
          // Checkout places the order under the cart's key, which is kept in
          // `order_idempotency` and not on the order.
          const placed = cart?.status === 'converted' ? await orders.findOrderByIdempotencyKey(`storefront-cart-${cart.id}`) : null
          if (placed && Number(placed.id) === Number(order.id) && cart.email && String(cart.email).toLowerCase() === email)
            ownsOrder = true
        }
      }
    }
    if (!order || !ownsOrder)
      return response.json({ success: false, message: 'We could not match you to that order.' }, { status: 403 })

    // Resolve the product row by slug. Reviews use `product_id` as a
    // FK; the storefront submits the slug because it's what the URL
    // and cart row already carry.
    const product = await (db as any)
      .selectFrom('products')
      .where('slug', '=', productSlug)
      .selectAll()
      .executeTakeFirst()
    if (!product)
      return response.json({ success: false, message: 'Unknown product.' }, { status: 422 })

    // Verify the product was actually purchased on this order before
    // recording an `is_verified_purchase: true` review.
    const purchasedLine = await (db as any)
      .selectFrom('order_items')
      .where('order_id', '=', orderId)
      .where('product_id', '=', product.id)
      .select(['id'])
      .executeTakeFirst()
    if (!purchasedLine)
      return response.json({ success: false, message: 'That product was not part of this order.' }, { status: 403 })

    // Block duplicates per (order, product) pair so a curious shopper
    // can't refresh-spam the form and clobber the moderation queue.
    const dup = await (db as any)
      .selectFrom('reviews')
      .where('product_id', '=', product.id)
      .where('order_id', '=', orderId)
      .selectAll()
      .executeTakeFirst()
    if (dup)
      return response.json({ success: false, message: 'You already submitted a review for this product on this order.' }, { status: 409 })

    await (db as any)
      .insertInto('reviews')
      .values({
        product_id: product.id,
        customer_id: order.customer_id ?? null,
        order_id: orderId,
        rating,
        title,
        content,
        // Booleans, which PostgreSQL requires of these columns (#3005).
        is_verified_purchase: true,
        is_approved: false,
        is_featured: false,
        helpful_votes: 0,
        unhelpful_votes: 0,
        purchase_date: order.created_at || new Date().toISOString(),
      })
      .execute()

    return response.json({
      success: true,
      message: "Thanks — your review is in. We'll publish it once a human gives it a quick look.",
    })
  },
})
