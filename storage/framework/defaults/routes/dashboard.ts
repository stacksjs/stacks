/**
 * Framework Default Routes
 *
 * These routes power the Stacks dashboard and framework features.
 * They are loaded automatically AFTER user-defined routes.
 *
 * Users should NOT edit this file. To override any framework route,
 * simply define the same method + path in your routes/api.ts file.
 * bun-router uses first-registration-wins, and user routes load first,
 * so your custom handler will always take priority.
 *
 * @example Override the login route in routes/api.ts:
 * ```ts
 * route.post('/login', 'Actions/MyCustomLoginAction')
 * ```
 */

import { config, feature } from '@stacksjs/config'
import { listModelSources } from '@stacksjs/database/model-sources'
import { isLocalDeployment } from '@stacksjs/env'
import { projectPath } from '@stacksjs/path'
import { dashboardGroupMiddleware, describeUnknownDashboardGroups, resolveDashboardAccess, route } from '@stacksjs/router'
import { log } from '@stacksjs/logging/runtime'

/**
 * Which roles may reach each group below, from `config/dashboard.ts`
 * (stacksjs/stacks#2883).
 *
 * Every group here shipped `middleware: 'auth'` and nothing more, so any
 * signed-in user could reach `/api/commerce`, `/cms` or `/models` whatever the
 * sidebar showed them - and an app could not tighten it, because this file is
 * framework-owned and nothing attached middleware to a path.
 *
 * Read by path rather than through `@stacksjs/config`, matching how the ORM
 * route generator reads `config/security.ts`: registration runs at import time,
 * which is before `overridesReady` resolves, so the config package would hand
 * back framework defaults here. A missing or malformed file resolves to no
 * gating at all, which is exactly how this file behaved before.
 */
const dashboardAccess = await (async () => {
  try {
    const configured = (await import(projectPath('config/dashboard.ts'))).default?.access
    return resolveDashboardAccess(configured)
  }
  catch {
    return resolveDashboardAccess(undefined)
  }
})()

{
  // A typo'd prefix gates nothing, and would read as a gate that is quietly
  // absent. Named once, not per group.
  const report = describeUnknownDashboardGroups(dashboardAccess.unknown)
  if (report)
    log.warn(report)
}

// Same rule as dashboard-api.ts: a deployment is local when its URL says so.
// The environment name alone left operational groups open in any app whose
// `.env` still carried the `APP_ENV=development` that `.env.example` ships.
const IS_LOCAL_ENV = isLocalDeployment()

/** One group's middleware: its `auth` base, plus any role the app declared (or admin outside local deployments). */
function guarded(
  prefix: string,
  base?: Parameters<typeof dashboardGroupMiddleware>[2],
  options?: Parameters<typeof dashboardGroupMiddleware>[3],
) {
  return dashboardGroupMiddleware(prefix, dashboardAccess, base, { isLocal: IS_LOCAL_ENV, ...options })
}

// ============================================================================
// Email
// ============================================================================

// The newsletter signup, its double opt-in confirmation and its unsubscribe
// links are in routes/email.ts: they ship in every app, dashboard or not.

// Public contact form. CSRF skipped for the same reason as the
// subscribe endpoint — the form renders without JS — and the outbound
// mailer hop makes rate-limiting essential. Quota is enforced inside
// the action itself.
route.post('/api/contact', 'Actions/ContactAction').name('contact.send').skipCsrf()

// Team invitation bearers are high-entropy, single-use tokens. The public
// read supplies the acceptance screen; the write still requires a real
// authenticated user whose email matches the invitation.
route.get('/api/team-invitation-links/{token}', 'Actions/Teams/ShowInvitationAction').rateLimit(30, 'minute')
route.post('/api/team-invitations/{token}/accept', 'Actions/Teams/AcceptInvitationAction').middleware('auth').rateLimit(10, 'minute')

// Creating a team (assigning the caller as active owner), renaming it (its
// managers), and deleting a team (its owner, who confirms their password and
// types the name; `auth.teams.beforeDelete` runs first). The Team model API
// keeps GET /api/teams and /api/teams/{id} read-only; the switcher's list,
// with roles and the current team, is GET /api/me/teams.
route.post('/api/teams', 'Actions/Teams/CreateTeamAction').middleware('auth').rateLimit(10, 'minute')
route.patch('/api/teams/{id}', 'Actions/Teams/UpdateTeamAction').middleware('auth').rateLimit(20, 'minute')
route.delete('/api/teams/{id}', 'Actions/Teams/DeleteTeamAction').middleware('auth').rateLimit(5, 'minute')

// The workspace switcher: pins the current team after a membership check, so
// pages, `team`-guarded routes and team-scoped actions all follow it.
route.post('/api/teams/{id}/switch', 'Actions/Teams/SwitchTeamAction').middleware('auth').rateLimit(30, 'minute')
// Leaving a team, and handing it to another member (owner only, after a
// password confirmation). Neither lets the team end up without an owner.
route.post('/api/teams/{id}/leave', 'Actions/Teams/LeaveTeamAction').middleware('auth').rateLimit(10, 'minute')
route.post('/api/teams/{id}/transfer-ownership', 'Actions/Teams/TransferTeamOwnershipAction').middleware('auth').rateLimit(5, 'minute')
// A team's own people, managed by its owners and admins
// (`config.auth.teams.managers`): the members and pending invitations, inviting
// by email, resending or revoking an invitation, changing a member's role and
// removing a member. Each action checks that the requester manages the team in
// `{id}`; nobody grants or takes `owner` here, which only a transfer does. The
// TeamMember, TeamInvitation and Team model APIs are read-only for this reason.
route.get('/api/teams/{id}/people', 'Actions/Teams/TeamPeopleAction').middleware('auth').rateLimit(60, 'minute')
route.post('/api/teams/{id}/invitations', 'Actions/Teams/InviteTeamMemberAction').middleware('auth').rateLimit(20, 'minute')
route.post('/api/teams/{id}/invitations/{invitationId}/resend', 'Actions/Teams/ResendTeamInvitationAction').middleware('auth').rateLimit(10, 'minute')
route.delete('/api/teams/{id}/invitations/{invitationId}', 'Actions/Teams/RevokeTeamInvitationAction').middleware('auth').rateLimit(30, 'minute')
route.patch('/api/teams/{id}/members/{memberId}', 'Actions/Teams/UpdateTeamMemberAction').middleware('auth').rateLimit(30, 'minute')
route.delete('/api/teams/{id}/members/{memberId}', 'Actions/Teams/RemoveTeamMemberAction').middleware('auth').rateLimit(30, 'minute')

// An external reviewer files feedback through a revocable link, without an
// account: the only unauthenticated write the dashboard has. Outside every
// `auth` group on purpose, and narrow because of it - the token names one
// board, adds a card to it, and reads nothing.
//
// CSRF is skipped for the same reason `/api/contact` above skips it, and more
// safely: there is no ambient authority to borrow here. The capability is the
// high-entropy token in the path, not a cookie the browser attaches, so a
// cross-site POST has nothing to forge with.
//
// Rate limited like the other token-bearing unauthenticated routes. The token
// is 256 bits, so this is about stopping a flood of cards from a link that
// leaked, not about guessing.
route.post('/api/feedback/{token}', 'Actions/Dashboard/Feedback/FeedbackStoreAction').name('feedback.store').skipCsrf().rateLimit(10, 'minute')

// The storefront (cart, checkout, buyer reviews) is its own bundle,
// `storefront.ts`, mounted with the commerce feature.

// ============================================================================
// Health & System
// ============================================================================

route.health()

// Dev-only diagnostics (stacksjs/stacks#1955). `/install` returns the
// framework's shell bootstrap script (free stack fingerprinting) and
// `/test-error` is an on-demand exception generator — `?type=` picks a
// 401/404/422/500 scenario — so neither belongs on a production app's
// public API. Same env detection as defaults/routes/dashboard-api.ts:
// APP_ENV wins over NODE_ENV, and an unset env counts as local so
// `buddy dev` and test suites keep both endpoints out of the box.
// Apps that intentionally want either route in production can
// re-register the path in `routes/api.ts` — user routes load first,
// so their copy wins.
if (IS_LOCAL_ENV) {
  route.get('/install', 'Actions/InstallAction')
  route.get('/test-error', 'Actions/TestErrorAction')
}

// ============================================================================
// SEO — sitemap.xml + robots.txt
//
// Both are framework defaults so every Stacks app ships discoverable
// out of the box. SitemapAction walks resources/views (skipping
// dynamic [slug] / [...all] pages and private routes like /cart) and
// fans the products table for product detail URLs. RobotsAction emits
// safe defaults — Allow: / plus Disallow on cart/checkout/auth/dashboard.
//
// Apps with stricter rules can re-register either route in routes/api.ts
// against their own action; user routes load before framework defaults
// so the override wins.
// ============================================================================

route.get('/sitemap.xml', 'Actions/SitemapAction')
route.get('/robots.txt', 'Actions/RobotsAction')

// ============================================================================
// AI
// ============================================================================

// `/ai/*` hits the user's configured LLM provider on the server side. Left
// unauthenticated, an attacker can rack up token bills and exfiltrate
// completions. Auth-gate by default; if a userland app intentionally wants
// a public AI endpoint (e.g. a homepage chat widget), it can register the
// route in `routes/api.ts` without the middleware — user routes load before
// framework routes, so the unauthenticated copy wins.
// Prefixed so `access` can name it; `/ai/ask` and `/ai/summary` as before.
route.group({ prefix: '/ai', middleware: guarded('/ai') }, () => {
  route.post('/ask', 'Actions/AI/AskAction').rateLimit(20, 'minute')
  route.post('/summary', 'Actions/AI/SummaryAction').rateLimit(20, 'minute')
  // Ghost-text completions for editors: `{ before, after?, kind?, context? }` -> `{ completion }`.
  route.post('/complete', 'Actions/AI/CompleteAction').rateLimit(60, 'minute')
})

// ============================================================================
// Voide — Voice AI Code Assistant
//
// These endpoints drive the buddy/voice agent: open repos, run AI commits,
// push branches, manage GitHub credentials. Unauthenticated, an attacker
// could open arbitrary local repos and push to the user's GitHub account.
// Always auth-gated.
// ============================================================================

if (IS_LOCAL_ENV) {
  route.group({ prefix: '/voide', middleware: guarded('/voide') }, () => {
    route.get('/state', 'Actions/Buddy/BuddyStateAction')
    route.post('/repo', 'Actions/Buddy/BuddyRepoOpenAction')
    route.post('/repo/validate', 'Actions/Buddy/BuddyRepoValidateAction')
    route.post('/process', 'Actions/Buddy/BuddyProcessAction')
    route.post('/process/stream', 'Actions/Buddy/BuddyProcessStreamAction')
    route.post('/commit', 'Actions/Buddy/BuddyCommitAction')
    route.post('/push', 'Actions/Buddy/BuddyPushAction')
    route.post('/cancel', 'Actions/Buddy/BuddyCancelAction')
    route.post('/browse', 'Actions/Buddy/BuddyBrowseAction')
    route.post('/title', 'Actions/Buddy/BuddyTitleAction')
    route.get('/settings', 'Actions/Buddy/BuddySettingsAction')
    route.post('/settings', 'Actions/Buddy/BuddySettingsUpdateAction')
    route.post('/github/connect', 'Actions/Buddy/BuddyGitHubConnectAction')
    route.post('/github/disconnect', 'Actions/Buddy/BuddyGitHubDisconnectAction')
  })
}

// ============================================================================
// Dashboard
//
// Every dashboard-internal endpoint below is auth-gated. These routes back
// the admin UI and dump operational data (jobs, queues, mailboxes, captured
// transactional emails, error tracking, deployments). Anonymous access here
// would leak password-reset tokens, billing receipts, and PII via the
// inbox / notifications endpoints. The public CMS mirror lives at /blog,
// the newsletter signup lives at /api/email/subscribe — those stay open.
// ============================================================================

route.group({ prefix: '/dashboard', middleware: guarded('/dashboard') }, () => {
  route.get('/home', 'Actions/Dashboard/DashboardHomeAction')
  route.get('/stats', 'Actions/Dashboard/DashboardStatsAction')
  route.get('/activity', 'Actions/Dashboard/DashboardActivityAction')
  route.get('/health', 'Actions/Dashboard/DashboardHealthAction')
  route.get('/services', 'Actions/Dashboard/ServiceHealthAction')
  route.get('/buddy', 'Actions/Dashboard/BuddyDashboardAction')
  route.get('/settings', 'Actions/Dashboard/Settings/SettingsIndexAction')
})

// ============================================================================
// Payments
// ============================================================================

// Auth-gated: every handler reads a `{id}` path param and resolves that user's
// Stripe customer/payment data. Without `auth` the whole group was an
// unauthenticated IDOR — anyone could enumerate billing/PII or mutate payment
// methods by incrementing the id. `auth` closes the unauthenticated hole; each
// action must STILL scope to the authenticated user (derive the customer from
// `await request.user()`, never trust the `{id}` path param) to prevent an
// authenticated user from reaching another user's billing.
route.group({ prefix: '/payments', middleware: guarded('/payments', undefined, { defaultRoles: [] }) }, () => {
  route.get('/fetch-customer/{id}', 'Actions/Payment/FetchPaymentCustomerAction').rateLimit(30, 'minute')
  route.get('/fetch-transaction-history/{id}', 'Actions/Payment/FetchTransactionHistoryAction').rateLimit(30, 'minute')
  route.get('/fetch-user-subscriptions/{id}', 'Actions/Payment/FetchUserSubscriptionsAction').rateLimit(30, 'minute')
  route.get('/fetch-active-subscription/{id}', 'Actions/Payment/FetchActiveSubscriptionAction').rateLimit(30, 'minute')
  route.get('/default-payment-method/{id}', 'Actions/Payment/FetchDefaultPaymentMethodAction').rateLimit(30, 'minute')
  route.get('/payment-methods/{id}', 'Actions/Payment/FetchPaymentMethodsAction').rateLimit(30, 'minute')
  route.post('/create-setup-intent/{id}', 'Actions/Payment/CreateSetupIntentAction').rateLimit(15, 'minute')
  route.delete('/delete-payment-method/{id}', 'Actions/Payment/DeleteDefaultPaymentAction').rateLimit(15, 'minute')
  route.put('/update-default-payment-method/{id}', 'Actions/Payment/UpdateDefaultPaymentMethodAction').rateLimit(15, 'minute')
  route.post('/set-default-payment-method/{id}', 'Actions/Payment/SetDefaultPaymentAction').rateLimit(15, 'minute')
  route.post('/user-default-payment-method/{id}', 'Actions/Payment/SetUserDefaultPaymentAction').rateLimit(15, 'minute')
  route.post('/payment-method/{id}', 'Actions/Payment/StorePaymentMethodAction').rateLimit(15, 'minute')
  route.post('/create-payment-intent/{id}', 'Actions/Payment/CreatePaymentIntentAction').rateLimit(15, 'minute')
  route.post('/create-subscription/{id}', 'Actions/Payment/CreateSubscriptionAction').rateLimit(10, 'minute')
  route.post('/update-subscription/{id}', 'Actions/Payment/UpdateSubscriptionAction').rateLimit(10, 'minute')
  route.post('/cancel-subscription/{id}', 'Actions/Payment/CancelSubscriptionAction').rateLimit(10, 'minute')
  route.patch('/update-customer/{id}', 'Actions/Payment/UpdateCustomerAction').rateLimit(15, 'minute')
  route.post('/checkout/{id}', 'Actions/Payment/CreateCheckoutAction').rateLimit(15, 'minute')
  route.get('/fetch-product/{id}', 'Actions/Payment/FetchProductAction').rateLimit(60, 'minute')
  route.post('/store-transaction/{id}', 'Actions/Payment/StoreTransactionAction').rateLimit(15, 'minute')
})

// Net-30 invoiced subscriptions extend credit before payment settles — require
// an explicit admin or billing role rather than exposing to every signed-in user.
route.group({ prefix: '/payments', middleware: guarded('/payments', undefined, { defaultRoles: ['admin', 'billing_admin'] }) }, () => {
  route.post('/create-invoice-subscription/{id}', 'Actions/Payment/CreateInvoiceSubscription').rateLimit(10, 'minute')
})

// ============================================================================
// Queues & Realtime (legacy endpoints)
// ============================================================================

// Auth-gated to match every other operational dashboard group — these expose
// internal job/queue and websocket state and were the only siblings missing
// `auth`, leaking infra telemetry to anonymous callers.
route.group({ prefix: '/queues', middleware: guarded('/queues') }, () => {
  route.get('/', 'Actions/Queue/FetchQueuesAction')
})

route.group({ prefix: '/realtime', middleware: guarded('/realtime') }, () => {
  route.get('/websockets', 'Actions/Realtime/FetchWebsocketsAction')
  route.get('/stats', 'Actions/Dashboard/Realtime/RealtimeStatsAction')
})

// ============================================================================
// Query Dashboard
// ============================================================================

route.group({ prefix: '/api/queries', middleware: guarded('/api/queries') }, () => {
  route.get('/dashboard', 'Actions/Dashboard/Queries/QueryIndexAction')
  route.get('/stats', 'Controllers/QueryController@getStats')
  route.get('/recent', 'Controllers/QueryController@getRecentQueries')
  route.get('/slow', 'Controllers/QueryController@getSlowQueries')
  route.get('/timeline', 'Controllers/QueryController@getQueryTimeline')
  route.get('/frequent', 'Controllers/QueryController@getFrequentQueries')
  route.get('/{id}', 'Controllers/QueryController@getQuery')
  route.post('/prune', 'Controllers/QueryController@pruneQueryLogs')
})

// ============================================================================
// Monitoring / Error Tracking
// ============================================================================

const hasErrorModel = listModelSources()?.some(model => model.name === 'Error')

if (hasErrorModel || config.dashboard?.providers?.errors?.driver === 'hq') {
  route.group({ prefix: '/api/monitoring', middleware: guarded('/api/monitoring') }, () => {
    route.get('/errors', 'Actions/Monitoring/ErrorIndexAction')
    route.get('/errors/stats', 'Actions/Monitoring/ErrorStatsAction')
    route.get('/errors/timeline', 'Actions/Monitoring/ErrorTimelineAction')
    route.get('/errors/group', 'Actions/Monitoring/ErrorGroupAction')
    route.get('/errors/{id}', 'Actions/Monitoring/ErrorShowAction')

    if (hasErrorModel) {
      route.patch('/errors/resolve', 'Actions/Monitoring/ErrorResolveAction')
      route.patch('/errors/ignore', 'Actions/Monitoring/ErrorIgnoreAction')
      route.patch('/errors/unresolve', 'Actions/Monitoring/ErrorUnresolveAction')
      route.delete('/errors', 'Actions/Monitoring/ErrorDestroyAction')
    }
  })
}

// ============================================================================
// CMS (admin surface, auth-gated)
//
// The PUBLIC blog at /blog is served separately by BunPress from markdown in
// content/blog/ (dev: actions onRequest; prod: a static BunPress build) — it
// is no longer a DB/CMS mirror. /cms below remains the authoring API.
// ============================================================================

if (feature('cms')) {
  route.group({ prefix: '/cms', middleware: guarded('/cms') }, () => {
    route.get('/dashboard', 'Actions/Dashboard/Content/ContentDashboardAction')
    route.get('/posts', 'Actions/Cms/PostIndexAction')
    route.get('/posts/{id}', 'Actions/Cms/PostShowAction')
    route.post('/posts', 'Actions/Cms/PostStoreAction')
    route.patch('/posts/{id}', 'Actions/Cms/PostUpdateAction')
    route.delete('/posts/{id}', 'Actions/Cms/PostDestroyAction')
    route.patch('/posts/{id}/views', 'Actions/Cms/PostViewsUpdateAction')

    route.get('/authors', 'Actions/Cms/AuthorIndexAction')
    route.get('/authors/{id}', 'Actions/Cms/AuthorShowAction')
    route.post('/authors', 'Actions/Cms/AuthorStoreAction')
    route.patch('/authors/{id}', 'Actions/Cms/AuthorUpdateAction')
    route.delete('/authors/{id}', 'Actions/Cms/AuthorDestroyAction')

    route.get('/categories', 'Actions/Cms/CategorizableIndexAction')
    route.get('/categories/{id}', 'Actions/Cms/CategorizableShowAction')
    route.post('/categories', 'Actions/Cms/CategorizableStoreAction')
    route.patch('/categories/{id}', 'Actions/Cms/CategorizableUpdateAction')
    route.delete('/categories/{id}', 'Actions/Cms/CategorizableDestroyAction')

    route.get('/tags', 'Actions/Cms/TaggableIndexAction')
    route.get('/tags/{id}', 'Actions/Cms/TaggableShowAction')
    route.post('/tags', 'Actions/Cms/TaggableStoreAction')
    route.patch('/tags/{id}', 'Actions/Cms/TaggableUpdateAction')
    route.delete('/tags/{id}', 'Actions/Cms/TaggableDestroyAction')

    route.get('/comments', 'Actions/Cms/CommentIndexAction')
    route.get('/comments/{id}', 'Actions/Cms/CommentShowAction')
    route.post('/comments', 'Actions/Cms/CommentStoreAction')
    route.patch('/comments/{id}', 'Actions/Cms/CommentUpdateAction')
    route.delete('/comments/{id}', 'Actions/Cms/CommentDestroyAction')

    route.get('/pages', 'Actions/Cms/PageIndexAction')
    route.post('/pages', 'Actions/Cms/PageStoreAction')
    route.patch('/pages/{id}', 'Actions/Cms/PageUpdateAction')
    route.delete('/pages/{id}', 'Actions/Cms/PageDestroyAction')

    route.get('/files', 'Actions/Dashboard/Content/FileIndexAction')
  })
}

// (The public /blog mirror — posts/categories/tags/feed/sitemap from the DB —
// was retired. The blog is now BunPress + markdown; its feed.xml and
// sitemap.xml are generated by BunPress from content/blog/.)

// ============================================================================
// Commerce
//
// Admin commerce surface — products, orders, customers, etc. Storefront
// flows that need anonymous access (checkout, public product browsing,
// guest carts) should be defined in `routes/api.ts` against the same
// underlying actions, since user routes load before framework routes.
// ============================================================================

if (feature('commerce')) {
  route.group({ prefix: '/api/commerce', middleware: guarded('/api/commerce') }, () => {
    route.get('/dashboard', 'Actions/Dashboard/Commerce/CommerceDashboardAction')
    route.get('/pos', 'Actions/Dashboard/Commerce/PosIndexAction')
    route.get('/products', 'Actions/Commerce/Product/ProductIndexAction')
    route.get('/products/{id}', 'Actions/Commerce/Product/ProductShowAction')
    route.post('/products', 'Actions/Commerce/Product/ProductStoreAction')
    route.patch('/products/{id}', 'Actions/Commerce/Product/ProductUpdateAction')
    route.delete('/products/{id}', 'Actions/Commerce/Product/ProductDestroyAction')

    // Product subresources nested under /products/* to match the
    // frontend composables (defaults/functions/commerce/products/*.ts).
    route.get('/products/{productId}/variants', 'Actions/Commerce/Product/ProductVariantIndexAction')
    route.get('/products/variants', 'Actions/Commerce/Product/ProductVariantIndexAction')
    route.get('/products/variants/{id}', 'Actions/Commerce/Product/ProductVariantShowAction')
    route.post('/products/variants', 'Actions/Commerce/Product/ProductVariantStoreAction')
    route.patch('/products/variants/{id}', 'Actions/Commerce/Product/ProductVariantUpdateAction')
    route.delete('/products/variants/{id}', 'Actions/Commerce/Product/ProductVariantDestroyAction')

    route.get('/products/units', 'Actions/Commerce/Product/ProductUnitIndexAction')
    route.get('/products/units/{id}', 'Actions/Commerce/Product/ProductUnitShowAction')
    route.post('/products/units', 'Actions/Commerce/Product/ProductUnitStoreAction')
    route.patch('/products/units/{id}', 'Actions/Commerce/Product/ProductUnitUpdateAction')
    route.delete('/products/units/{id}', 'Actions/Commerce/Product/ProductUnitDestroyAction')

    route.get('/product-categories', 'Actions/Commerce/Product/ProductCategoryIndexAction')
    route.get('/product-categories/{id}', 'Actions/Commerce/Product/ProductCategoryShowAction')
    route.post('/product-categories', 'Actions/Commerce/Product/ProductCategoryStoreAction')
    route.patch('/product-categories/{id}', 'Actions/Commerce/Product/ProductCategoryUpdateAction')
    route.delete('/product-categories/{id}', 'Actions/Commerce/Product/ProductCategoryDestroyAction')

    // Manufacturers — frontend composable hits `/commerce/product-manufacturers`,
    // so the resource name is namespaced to disambiguate from any future
    // standalone manufacturers concept.
    route.get('/product-manufacturers', 'Actions/Commerce/Product/ManufacturerIndexAction')
    route.get('/product-manufacturers/{id}', 'Actions/Commerce/Product/ManufacturerShowAction')
    route.post('/product-manufacturers', 'Actions/Commerce/Product/ManufacturerStoreAction')
    route.patch('/product-manufacturers/{id}', 'Actions/Commerce/Product/ManufacturerUpdateAction')
    route.delete('/product-manufacturers/{id}', 'Actions/Commerce/Product/ManufacturerDestroyAction')

    route.get('/orders', 'Actions/Commerce/OrderIndexAction')
    route.get('/orders/{id}', 'Actions/Commerce/OrderShowAction')
    route.post('/orders', 'Actions/Commerce/OrderStoreAction')
    route.patch('/orders/{id}', 'Actions/Commerce/OrderUpdateAction')
    route.delete('/orders/{id}', 'Actions/Commerce/OrderDestroyAction')
    route.get('/orders/export', 'Actions/Commerce/OrderExportAction')

    route.get('/customers', 'Actions/Commerce/CustomerIndexAction')
    route.get('/customers/{id}', 'Actions/Commerce/CustomerShowAction')
    route.post('/customers', 'Actions/Commerce/CustomerStoreAction')
    route.patch('/customers/{id}', 'Actions/Commerce/CustomerUpdateAction')
    route.delete('/customers/{id}', 'Actions/Commerce/CustomerDestroyAction')

    route.get('/coupons', 'Actions/Commerce/CouponIndexAction')
    route.get('/coupons/{id}', 'Actions/Commerce/CouponShowAction')
    route.post('/coupons', 'Actions/Commerce/CouponStoreAction')
    route.patch('/coupons/{id}', 'Actions/Commerce/CouponUpdateAction')
    route.delete('/coupons/{id}', 'Actions/Commerce/CouponDestroyAction')

    route.get('/gift-cards', 'Actions/Commerce/GiftCardIndexAction')
    route.get('/gift-cards/stats', 'Actions/Commerce/GiftCardStatsAction')
    route.get('/gift-cards/{id}', 'Actions/Commerce/GiftCardShowAction')
    route.post('/gift-cards', 'Actions/Commerce/GiftCardStoreAction')
    route.patch('/gift-cards/{id}', 'Actions/Commerce/GiftCardUpdateAction')
    route.patch('/gift-cards/{id}/balance', 'Actions/Commerce/GiftCardUpdateBalanceAction')
    route.delete('/gift-cards/{id}', 'Actions/Commerce/GiftCardDestroyAction')

    route.get('/tax-rates', 'Actions/Commerce/TaxRateIndexAction')
    route.get('/tax-rates/{id}', 'Actions/Commerce/TaxRateShowAction')
    route.post('/tax-rates', 'Actions/Commerce/TaxRateStoreAction')
    route.patch('/tax-rates/{id}', 'Actions/Commerce/TaxRateUpdateAction')
    route.delete('/tax-rates/{id}', 'Actions/Commerce/TaxRateDestroyAction')

    // Reviews are scoped to products — frontend composable hits
    // `/commerce/products/reviews`, not `/commerce/reviews`.
    route.get('/products/reviews', 'Actions/Commerce/ReviewIndexAction')
    route.get('/products/reviews/{id}', 'Actions/Commerce/ReviewShowAction')
    route.post('/products/reviews', 'Actions/Commerce/ReviewStoreAction')
    route.patch('/products/reviews/{id}', 'Actions/Commerce/ReviewUpdateAction')
    route.delete('/products/reviews/{id}', 'Actions/Commerce/ReviewDestroyAction')

    route.get('/receipts', 'Actions/Commerce/ReceiptIndexAction')
    route.get('/receipts/{id}', 'Actions/Commerce/ReceiptShowAction')
    route.post('/receipts', 'Actions/Commerce/ReceiptStoreAction')
    route.patch('/receipts/{id}', 'Actions/Commerce/ReceiptUpdateAction')
    route.delete('/receipts/{id}', 'Actions/Commerce/ReceiptDestroyAction')

    route.get('/print-devices', 'Actions/Commerce/PrintDeviceIndexAction')
    route.get('/print-devices/{id}', 'Actions/Commerce/PrintDeviceShowAction')
    route.post('/print-devices', 'Actions/Commerce/PrintDeviceStoreAction')
    route.patch('/print-devices/{id}', 'Actions/Commerce/PrintDeviceUpdateAction')
    route.delete('/print-devices/{id}', 'Actions/Commerce/PrintDeviceDestroyAction')

    route.get('/payment-stats', 'Actions/Commerce/PaymentFetchStatsAction')
    route.get('/payment-trends', 'Actions/Commerce/PaymentMonthlyTrendsAction')
    // Renamed from `/commerce-payments` — that path was double-prefixed
    // because this group already mounts under `/commerce`, so callers
    // hitting `/api/commerce/payments` (which the frontend composable
    // does — see defaults/functions/commerce/payments.ts) were 404ing.
    route.get('/payments', 'Actions/Commerce/PaymentIndexAction')
    route.get('/payments/{id}', 'Actions/Commerce/PaymentShowAction')
    route.post('/payments', 'Actions/Commerce/PaymentStoreAction')
    route.patch('/payments/{id}', 'Actions/Commerce/PaymentUpdateAction')
    route.delete('/payments/{id}', 'Actions/Commerce/PaymentDestroyAction')

    route.get('/waitlist/products', 'Actions/Commerce/WaitlistProductIndexAction')
    route.get('/waitlist/products/analytics', 'Actions/Commerce/WaitlistProductAnalyticsAction')
    route.get('/waitlist/products/status', 'Actions/Commerce/WaitlistProductStatusAction')
    route.get('/waitlist/products/time-series', 'Actions/Commerce/WaitlistProductTimeSeriesAction')
    route.get('/waitlist/products/quantity-distribution', 'Actions/Commerce/WaitlistProductQuantityDistributionAction')
    route.get('/waitlist/products/{id}', 'Actions/Commerce/WaitlistProductShowAction')
    route.post('/waitlist/products', 'Actions/Commerce/WaitlistProductStoreAction')
    route.patch('/waitlist/products/{id}', 'Actions/Commerce/WaitlistProductUpdateAction')
    route.delete('/waitlist/products/{id}', 'Actions/Commerce/WaitlistProductDestroyAction')

    route.get('/waitlist/restaurants', 'Actions/Commerce/WaitlistRestaurantIndexAction')
    route.get('/waitlist/restaurants/dashboard', 'Actions/Commerce/WaitlistRestaurantDashboardAction')
    route.get('/waitlist/restaurants/{id}', 'Actions/Commerce/WaitlistRestaurantShowAction')
    route.post('/waitlist/restaurants', 'Actions/Commerce/WaitlistRestaurantStoreAction')
    route.patch('/waitlist/restaurants/{id}', 'Actions/Commerce/WaitlistRestaurantUpdateAction')
    route.delete('/waitlist/restaurants/{id}', 'Actions/Commerce/WaitlistRestaurantDestroyAction')

    // ----------------------------------------------------------------
    // Shipping (moved from a top-level /shipping group on 2026-05-08).
    // The frontend composables (defaults/functions/commerce/shippings/*.ts)
    // all expect these resources under /commerce/*, so the prior /shipping
    // group was orphaned — every shipping/courier/license/digital call
    // from the dashboard was 404ing. Resource names match the composable
    // file names: shipping-methods/rates/zones, delivery-routes, couriers,
    // digital-deliveries, license-keys.
    // ----------------------------------------------------------------
    route.get('/shipping-methods', 'Actions/Commerce/Shipping/ShippingMethodIndexAction')
    route.get('/shipping-methods/{id}', 'Actions/Commerce/Shipping/ShippingMethodShowAction')
    route.post('/shipping-methods', 'Actions/Commerce/Shipping/ShippingMethodStoreAction')
    route.patch('/shipping-methods/{id}', 'Actions/Commerce/Shipping/ShippingMethodUpdateAction')
    route.delete('/shipping-methods/{id}', 'Actions/Commerce/Shipping/ShippingMethodDestroyAction')

    route.get('/shipping-rates', 'Actions/Commerce/Shipping/ShippingRateIndexAction')
    route.get('/shipping-rates/{id}', 'Actions/Commerce/Shipping/ShippingRateShowAction')
    route.post('/shipping-rates', 'Actions/Commerce/Shipping/ShippingRateStoreAction')
    route.patch('/shipping-rates/{id}', 'Actions/Commerce/Shipping/ShippingRateUpdateAction')
    route.delete('/shipping-rates/{id}', 'Actions/Commerce/Shipping/ShippingRateDestroyAction')

    route.get('/shipping-zones', 'Actions/Commerce/Shipping/ShippingZoneIndexAction')
    route.get('/shipping-zones/{id}', 'Actions/Commerce/Shipping/ShippingZoneShowAction')
    route.post('/shipping-zones', 'Actions/Commerce/Shipping/ShippingZoneStoreAction')
    route.patch('/shipping-zones/{id}', 'Actions/Commerce/Shipping/ShippingZoneUpdateAction')
    route.delete('/shipping-zones/{id}', 'Actions/Commerce/Shipping/ShippingZoneDestroyAction')

    route.get('/delivery-routes', 'Actions/Commerce/Shipping/DeliveryRouteIndexAction')
    route.get('/delivery-routes/{id}', 'Actions/Commerce/Shipping/DeliveryRouteShowAction')
    route.post('/delivery-routes', 'Actions/Commerce/Shipping/DeliveryRouteStoreAction')
    route.patch('/delivery-routes/{id}', 'Actions/Commerce/Shipping/DeliveryRouteUpdateAction')
    route.delete('/delivery-routes/{id}', 'Actions/Commerce/Shipping/DeliveryRouteDestroyAction')

    route.get('/couriers', 'Actions/Commerce/Shipping/CourierIndexAction')
    route.get('/couriers/{id}', 'Actions/Commerce/Shipping/CourierShowAction')
    route.post('/couriers', 'Actions/Commerce/Shipping/CourierStoreAction')
    route.patch('/couriers/{id}', 'Actions/Commerce/Shipping/CourierUpdateAction')
    route.delete('/couriers/{id}', 'Actions/Commerce/Shipping/CourierDestroyAction')

    // Renamed from `/digital` — frontend composable expects `/digital-deliveries`.
    route.get('/digital-deliveries', 'Actions/Commerce/Shipping/DigitalDeliveryIndexAction')
    route.get('/digital-deliveries/{id}', 'Actions/Commerce/Shipping/DigitalDeliveryShowAction')
    route.post('/digital-deliveries', 'Actions/Commerce/Shipping/DigitalDeliveryStoreAction')
    route.patch('/digital-deliveries/{id}', 'Actions/Commerce/Shipping/DigitalDeliveryUpdateAction')
    route.delete('/digital-deliveries/{id}', 'Actions/Commerce/Shipping/DigitalDeliveryDestroyAction')

    route.get('/license-keys', 'Actions/Commerce/Shipping/LicenseKeyIndexAction')
    route.get('/license-keys/{id}', 'Actions/Commerce/Shipping/LicenseKeyShowAction')
    route.post('/license-keys', 'Actions/Commerce/Shipping/LicenseKeyStoreAction')
    route.patch('/license-keys/{id}', 'Actions/Commerce/Shipping/LicenseKeyUpdateAction')
    route.delete('/license-keys/{id}', 'Actions/Commerce/Shipping/LicenseKeyDestroyAction')
  })
}

// ============================================================================
// Analytics
// ============================================================================

route.group({ prefix: '/api/analytics', middleware: guarded('/api/analytics') }, () => {
  route.get('/web', 'Actions/Dashboard/Analytics/WebAnalyticsAction')
  route.get('/blog', 'Actions/Dashboard/Analytics/BlogAnalyticsAction')
  route.get('/browsers', 'Actions/Dashboard/Analytics/BrowserAnalyticsAction')
  route.get('/countries', 'Actions/Dashboard/Analytics/CountryAnalyticsAction')
  route.get('/devices', 'Actions/Dashboard/Analytics/DeviceAnalyticsAction')
  route.get('/events', 'Actions/Dashboard/Analytics/EventAnalyticsAction')
  route.get('/marketing', 'Actions/Dashboard/Analytics/MarketingAnalyticsAction')
  route.get('/pages', 'Actions/Dashboard/Analytics/PageAnalyticsAction')
  route.get('/referrers', 'Actions/Dashboard/Analytics/ReferrerAnalyticsAction')
  // Sales and commerce analytics read the commerce tables, so they exist only
  // with commerce installed.
  if (feature('commerce')) {
    route.get('/sales', 'Actions/Dashboard/Analytics/SalesAnalyticsAction')
    route.get('/commerce', 'Actions/Dashboard/Analytics/CommerceAnalyticsAction')
  }
})

// ============================================================================
// Jobs & Queue
// ============================================================================

route.group({ prefix: '/jobs', middleware: guarded('/jobs') }, () => {
  route.get('/', 'Actions/Dashboard/Jobs/JobIndexAction')
  route.get('/stats', 'Actions/Dashboard/Jobs/JobStatsAction')
  route.post('/{id}/retry', 'Actions/Dashboard/Jobs/JobRetryAction')
})

route.group({ prefix: '/queue', middleware: guarded('/queue') }, () => {
  route.get('/stats', 'Actions/Dashboard/Queue/QueueStatsAction')
  route.get('/workers', 'Actions/Dashboard/Queue/QueueWorkersAction')
  route.get('/metrics', 'Actions/Dashboard/Queue/QueueMetricsAction')
  route.post('/retry-failed', 'Actions/Dashboard/Queue/QueueRetryFailedAction')
  route.post('/pause', 'Actions/Dashboard/Queue/QueuePauseAction')
  route.post('/resume', 'Actions/Dashboard/Queue/QueueResumeAction')
  route.delete('/failed/{id}', 'Actions/Dashboard/Queue/QueueForgetFailedAction')
  route.delete('/failed', 'Actions/Dashboard/Queue/QueueFlushFailedAction')
  route.get('/dlq', 'Actions/Dashboard/Queue/QueueDlqIndexAction')
  route.post('/dlq/{id}/retry', 'Actions/Dashboard/Queue/QueueDlqRetryAction')
  route.delete('/dlq', 'Actions/Dashboard/Queue/QueueDlqPurgeAction')
  route.get('/quarantine', 'Actions/Dashboard/Queue/QueueQuarantineAction')
  route.post('/quarantine', 'Actions/Dashboard/Queue/QueueQuarantineAction')
  route.delete('/quarantine/{jobName}', 'Actions/Dashboard/Queue/QueueQuarantineAction')
  route.get('/batches', 'Actions/Dashboard/Queue/BatchIndexAction')
  route.get('/batches/{id}', 'Actions/Dashboard/Queue/BatchShowAction')
  route.post('/batches/{id}/cancel', 'Actions/Dashboard/Queue/BatchCancelAction')
})

// ============================================================================
// Releases
// ============================================================================

route.group({ prefix: '/releases', middleware: guarded('/releases') }, () => {
  route.get('/', 'Actions/Dashboard/Releases/ReleaseIndexAction')
  route.get('/stats', 'Actions/Dashboard/Releases/ReleaseIndexAction')
})

// ============================================================================
// Settings
// ============================================================================

route.group({ prefix: '/api/settings', middleware: guarded('/api/settings') }, () => {
  route.get('/mail', 'Actions/Dashboard/Settings/MailSettingsGetAction')
  route.put('/mail', 'Actions/Dashboard/Settings/MailSettingsUpdateAction')
})

// ============================================================================
// Data Management
// ============================================================================

route.group({ prefix: '/api/data', middleware: guarded('/api/data') }, () => {
  route.get('/subscribers', 'Actions/Dashboard/Data/SubscriberIndexAction')
  route.get('/teams', 'Actions/Dashboard/Data/TeamIndexAction')
  route.get('/users', 'Actions/Dashboard/Data/UserIndexAction')
  route.get('/activity', 'Actions/Dashboard/Data/ActivityIndexAction')
})

// ============================================================================
// Infrastructure
// ============================================================================

route.group({ prefix: '/infrastructure', middleware: guarded('/infrastructure') }, () => {
  route.get('/servers', 'Actions/Dashboard/Infrastructure/ServerIndexAction')
  route.get('/dns', 'Actions/Dashboard/Infrastructure/DnsIndexAction')
  route.get('/environment', 'Actions/Dashboard/Infrastructure/EnvironmentIndexAction')
  route.get('/logs', 'Actions/Dashboard/Infrastructure/LogIndexAction')
  route.get('/mailboxes', 'Actions/Dashboard/Infrastructure/MailboxIndexAction')
  route.get('/permissions', 'Actions/Dashboard/Infrastructure/PermissionIndexAction')
  route.get('/insights', 'Actions/Dashboard/Infrastructure/InsightsAction')
  route.get('/cloud', 'Actions/Dashboard/Cloud/CloudIndexAction')
})

route.get('/api/serverless', 'Actions/Dashboard/Cloud/ServerlessIndexAction').middleware(guarded('/infrastructure'))

// ============================================================================
// Dashboard Views — Commerce
// ============================================================================

if (feature('commerce')) {
  route.group({ prefix: '/dashboard/commerce', middleware: guarded('/dashboard/commerce') }, () => {
    route.get('/customers', 'Actions/Dashboard/Commerce/CommerceCustomersAction')
    route.get('/orders', 'Actions/Dashboard/Commerce/CommerceOrdersAction')
    route.get('/products', 'Actions/Dashboard/Commerce/CommerceProductsAction')
    route.get('/coupons', 'Actions/Dashboard/Commerce/CommerceCouponsAction')
    route.get('/discounts', 'Actions/Dashboard/Commerce/CommerceDiscountsAction')
    route.get('/upsells', 'Actions/Dashboard/Commerce/CommerceUpsellsAction')
    route.get('/gift-cards', 'Actions/Dashboard/Commerce/CommerceGiftCardsAction')
    route.get('/payments', 'Actions/Dashboard/Commerce/CommercePaymentsAction')
    route.get('/delivery', 'Actions/Dashboard/Commerce/CommerceDeliveryAction')
    route.get('/taxes', 'Actions/Dashboard/Commerce/CommerceTaxesAction')
    route.get('/reviews', 'Actions/Dashboard/Commerce/ReviewIndexAction')
  })
}

// ============================================================================
// Dashboard Views — CMS Content
// ============================================================================

if (feature('cms')) {
  route.group({ prefix: '/dashboard/cms', middleware: guarded('/dashboard/cms') }, () => {
    route.get('/posts', 'Actions/Dashboard/Content/PostIndexAction')
    route.get('/pages', 'Actions/Dashboard/Content/PageIndexAction')
    route.get('/categories', 'Actions/Dashboard/Content/CategoryIndexAction')
    route.get('/tags', 'Actions/Dashboard/Content/TagIndexAction')
    route.get('/comments', 'Actions/Dashboard/Content/CommentIndexAction')
    route.get('/authors', 'Actions/Dashboard/Content/AuthorIndexAction')
  })
}

// ============================================================================
// Marketing
// ============================================================================

if (feature('marketing')) {
  route.group({ prefix: '/api/marketing', middleware: guarded('/api/marketing') }, () => {
    route.get('/campaigns', 'Actions/Dashboard/Marketing/CampaignIndexAction')
    route.get('/lists', 'Actions/Dashboard/Marketing/ListIndexAction')
    route.get('/social-posts', 'Actions/Dashboard/Marketing/SocialPostIndexAction')
  })
}

// ============================================================================
// Notifications
// ============================================================================

route.group({ prefix: '/api/notifications', middleware: guarded('/api/notifications') }, () => {
  route.get('/dashboard', 'Actions/Dashboard/Notifications/NotificationDeliveryOverviewAction')
  route.get('/email', 'Actions/Dashboard/Notifications/NotificationDeliveryIndexAction')
  route.get('/sms', 'Actions/Dashboard/Notifications/NotificationDeliveryIndexAction')
  route.get('/history', 'Actions/Dashboard/Notifications/NotificationDeliveryHistoryAction')
})

// ============================================================================
// Library & Packages
// ============================================================================

route.group({ prefix: '/library', middleware: guarded('/library') }, () => {
  route.get('/dependencies', 'Actions/Dashboard/Library/DependencyIndexAction')
  route.get('/packages', 'Actions/Dashboard/Library/PackageIndexAction')
  route.get('/functions', 'Actions/Dashboard/Library/GetFunctions')
  route.get('/functions/downloads', 'Actions/Dashboard/Library/GetFunctionsDownloadCount')
  route.post('/functions', 'Actions/Dashboard/Library/CreateFunction')
  route.get('/components', 'Actions/Dashboard/Library/GetComponents')
  route.get('/components/downloads', 'Actions/Dashboard/Library/GetComponentsDownloadCount')
  route.post('/components', 'Actions/Dashboard/Library/CreateComponent')
  route.get('/releases', 'Actions/Dashboard/Library/GetReleases')
  route.get('/releases/count', 'Actions/Dashboard/Library/GetReleaseCount')
  route.get('/releases/avg-time', 'Actions/Dashboard/Library/GetAverageReleaseTime')
  route.get('/downloads', 'Actions/Dashboard/Library/GetDownloadCount')
})

// ============================================================================
// Deployments
// ============================================================================

route.group({ prefix: '/deployments', middleware: guarded('/deployments') }, () => {
  route.get('/', 'Actions/Dashboard/Deployments/GetDeployments')
  route.get('/count', 'Actions/Dashboard/Deployments/GetDeploymentCount')
  route.get('/recent', 'Actions/Dashboard/Deployments/GetRecentDeployments')
  route.get('/avg-time', 'Actions/Dashboard/Deployments/GetAverageDeploymentTime')
  route.post('/', 'Actions/Dashboard/Deployments/CreateDeployment').rateLimit(10, 'minute')
  route.post('/preview', 'Actions/Dashboard/Deployments/PreviewDeployment').rateLimit(15, 'minute')
  route.get('/script', 'Actions/Dashboard/Deployments/GetDeployScript')
  route.put('/script', 'Actions/Dashboard/Deployments/UpdateDeployScript').rateLimit(15, 'minute')
  route.get('/terminal', 'Actions/Dashboard/Deployments/GetDeploymentLiveTerminalOutput')
})

// ============================================================================
// Models
// ============================================================================

route.group({ prefix: '/models', middleware: guarded('/models') }, () => {
  route.get('/', 'Actions/Dashboard/Models/GetModels')
  route.get('/user-count', 'Actions/Dashboard/Models/GetUserCount')
  route.get('/subscriber-count', 'Actions/Dashboard/Models/GetSubscriberCount')
})
