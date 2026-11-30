import { route } from '@stacksjs/router'

/**
 * The storefront: an anonymous cart, the multi-step checkout and buyer
 * reviews, which the default `cart`, `checkout` and `orders` pages post to.
 *
 * Its own bundle, riding on the `commerce` feature like `delivery` and
 * `payments`, so an app that has not run `./buddy commerce:install` neither
 * mounts these routes nor serves the pages behind them. It lived in
 * `dashboard.ts`, where it was mounted, and its pages served, in every app
 * with a dashboard.
 *
 * Progressive-enhancement HTML forms do not require JS-minted CSRF tokens, so
 * mutating storefront routes skip classic double-submit CSRF while enforcing
 * `same-origin` (Fetch Metadata `Sec-Fetch-Site` + `Origin`/`Referer` host
 * verification) and per-IP rate limits to block cross-site form POSTs and
 * cart/checkout abuse. Apps that want classic double-submit CSRF on top can
 * re-register the same routes in `routes/api.ts` without `.skipCsrf()`.
 */

route.get('/api/cart', 'Actions/Storefront/GetCartAction').skipCsrf()
route.post('/api/cart/add', 'Actions/Storefront/AddToCartAction').skipCsrf().middleware('same-origin').rateLimit(60, 'minute')
route.post('/api/cart/update', 'Actions/Storefront/UpdateCartItemAction').skipCsrf().middleware('same-origin').rateLimit(60, 'minute')
route.post('/api/cart/discount', 'Actions/Storefront/ApplyDiscountCodeAction').skipCsrf().middleware('same-origin').rateLimit(15, 'minute')
route.post('/api/checkout/contact', 'Actions/Storefront/CheckoutContactAction').skipCsrf().middleware('same-origin').rateLimit(20, 'minute')
route.post('/api/checkout/shipping', 'Actions/Storefront/CheckoutShippingAction').skipCsrf().middleware('same-origin').rateLimit(20, 'minute')
route.post('/api/checkout/place', 'Actions/Storefront/PlaceOrderAction').skipCsrf().middleware('same-origin').rateLimit(15, 'minute')

// Post-purchase offers on the order confirmation page: add a discounted item
// to the order just placed, or turn the offer down. Authorised by the order's
// unguessable key (`orders.tracking_token`), plus same-origin & rate limiting.
route.post('/api/orders/offers/accept', 'Actions/Storefront/AcceptOrderOfferAction').skipCsrf().middleware('same-origin').rateLimit(15, 'minute')
route.post('/api/orders/offers/decline', 'Actions/Storefront/DeclineOrderOfferAction').skipCsrf().middleware('same-origin').rateLimit(15, 'minute')

// Buyer-submitted product review. Tied to a shipped order via order_id + email
// match (the SubmitReviewAction verifies ownership and stamps
// is_verified_purchase=1). Stored as is_approved=0 for admin moderation through
// `/dashboard/commerce/reviews`.
route.post('/api/reviews/submit', 'Actions/Storefront/SubmitReviewAction').skipCsrf().middleware('same-origin').rateLimit(10, 'minute')
