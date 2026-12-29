/**
 * Dashboard API Routes
 *
 * JSON endpoints under `/api/dashboard/*` that the dev dashboard UI fetches
 * from. Kept separate from `defaults/routes/dashboard.ts` (which mounts the
 * STX views, auth flows, email subscribe, etc.) so the data layer for the
 * dashboard has one obvious file to grep.
 *
 * Registered in `defaults/bootstrap.ts`. The dev dashboard server delegates
 * `/api/dashboard/*` requests to the Stacks router; user-defined routes in
 * `routes/api.ts` still take priority because they load first.
 *
 * Dashboard data routes are wrapped in `guard()` (see below): a no-op locally
 * so the dev dashboard works without a token, `auth` + `role:admin`
 * everywhere else. Only the soft-fallback identity endpoint is intentionally
 * unauthenticated.
 */

import type { MiddlewareReference } from '@stacksjs/router'
import { config, feature } from '@stacksjs/config'
import { listModelSources } from '@stacksjs/database/model-sources'
import { isLocalDeployment } from '@stacksjs/env'
import { projectPath } from '@stacksjs/path'
import { resolveDashboardAccess, route } from '@stacksjs/router'
import { DASHBOARD_ADMIN_ROLE_MIDDLEWARE } from '../app/Actions/Dashboard/dashboard-response'

// The `/api/dashboard/*` surface is unauthenticated by design for the local
// dev dashboard (which gates content client-side via `useRole()`). Client-side
// gating is no protection for a JSON API, so once the dashboard is reachable
// off localhost the privilege-bearing endpoints — RBAC role/permission writes
// (assign-any-role-to-any-user = privilege escalation) and the model-row dump
// (arbitrary DB read) — must be gated server-side. In a local/dev/test env the
// guard is a no-op so the dev dashboard keeps working without a token.
//
// The gate is the deployment, not the environment NAME. `.env.example` ships
// `APP_ENV=development`, so every app that never edited that line called
// itself development in production - and this gate then attached no
// middleware at all to the 300-plus routes below, including the ones that
// read and rewrite the project's `.env`, write the deploy script, sync RBAC
// roles and dump arbitrary model rows. `@stacksjs/auth`'s cookie policy hit
// the same shape in stacksjs/stacks#2275 and moved to the URL; this follows.
const IS_LOCAL_ENV = isLocalDeployment()
// Read `config/dashboard.ts` by path rather than solely through `@stacksjs/config`,
// matching `defaults/routes/dashboard.ts`: route registration runs at import time
// before `overridesReady` merges app overrides, so reading `config.dashboard?.access`
// synchronously silently ignored custom app RBAC policies across all `/api/dashboard/*` routes.
const dashboardAccess = await (async () => {
  try {
    const configured = (await import(projectPath('config/dashboard.ts'))).default?.access
    return resolveDashboardAccess(configured ?? config.dashboard?.access)
  }
  catch {
    return resolveDashboardAccess(config.dashboard?.access)
  }
})()

const DELEGABLE_DASHBOARD_API_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ['/api/dashboard/commerce', '/api/commerce'],
  ['/api/dashboard/marketing', '/api/marketing'],
  ['/api/dashboard/analytics', '/api/analytics'],
  ['/api/dashboard/event-metrics', '/api/analytics'],
  ['/api/dashboard/monitoring', '/api/monitoring'],
  ['/api/dashboard/queries', '/api/queries'],
  ['/api/dashboard/data', '/api/data'],
  ['/api/dashboard/content', '/cms'],
  ['/api/dashboard/posts', '/cms'],
  ['/api/dashboard/authors', '/cms'],
  ['/api/dashboard/categories', '/cms'],
  ['/api/dashboard/tags', '/cms'],
  ['/api/dashboard/pages', '/cms'],
  ['/api/dashboard/comments', '/cms'],
  ['/api/dashboard/files', '/cms'],
  ['/api/dashboard/blog', '/cms'],
  ['/api/dashboard/models', '/models'],
  ['/api/dashboard/markdown', '/models'],
  ['/api/dashboard/jobs', '/jobs'],
  ['/api/dashboard/queue', '/queue'],
  ['/api/dashboard/realtime', '/realtime'],
  ['/api/dashboard/releases', '/releases'],
  ['/api/dashboard/library', '/library'],
  ['/api/dashboard/deployments', '/deployments'],
  ['/api/dashboard/cloud', '/infrastructure'],
  ['/api/dashboard/servers', '/infrastructure'],
  ['/api/dashboard/serverless', '/infrastructure'],
  ['/api/dashboard/dns', '/infrastructure'],
  ['/api/dashboard/mailboxes', '/infrastructure'],
  ['/api/dashboard/logs', '/infrastructure'],
  ['/api/dashboard/requests', '/infrastructure'],
  ['/api/dashboard/insights', '/infrastructure'],
  ['/api/dashboard/mail-settings', '/api/settings'],
  ['/api/dashboard/sidebar-order', '/api/settings'],
]

const DASHBOARD_API_RATE_LIMITS: Readonly<Record<string, readonly [number, 'second' | 'minute' | 'hour' | 'day']>> = {
  '/api/dashboard/search': [60, 'minute'],
  '/api/dashboard/operations/scheduler/{name}/run': [10, 'minute'],
  '/api/dashboard/operations/audit/application': [30, 'minute'],
  '/api/dashboard/models/{slug}/export': [15, 'minute'],
  '/api/dashboard/models/{slug}/uploads': [30, 'minute'],
  '/api/dashboard/markdown': [60, 'minute'],
  '/api/dashboard/commerce/coupons/export': [15, 'minute'],
  '/api/dashboard/commerce/gift-cards/export': [15, 'minute'],
  '/api/dashboard/commerce/customers/export': [15, 'minute'],
  '/api/dashboard/commerce/orders/export': [15, 'minute'],
  '/api/dashboard/commerce/products/export': [15, 'minute'],
  '/api/dashboard/commerce/payments/export': [15, 'minute'],
  '/api/dashboard/commerce/print-logs/export': [15, 'minute'],
}

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`)
}

export function resolveDashboardApiAccessGroup(path: string | undefined): string | undefined {
  if (!path)
    return undefined
  // Deploy script writes and rollbacks stay strictly admin-only even when deployments are delegated.
  if (matchesPrefix(path, '/api/dashboard/deployments/script') || matchesPrefix(path, '/api/dashboard/deployments/rollback'))
    return undefined

  for (const [prefix, group] of DELEGABLE_DASHBOARD_API_GROUPS) {
    if (matchesPrefix(path, prefix))
      return group
  }

  return undefined
}

interface GuardableRoute {
  rateLimit: (max: number, window: 'second' | 'minute' | 'hour' | 'day') => unknown
  middleware: (name: MiddlewareReference | readonly MiddlewareReference[]) => unknown
}

// Apply auth + admin-role middleware to a sensitive route outside local envs.
// Honours an explicit `config/dashboard.ts` `access` group rule when one is
// passed or inferred from the route path, falling back to the unified admin role set.
function guard<T extends GuardableRoute>(r: T, accessGroup?: string): T {
  const registeredPath = (route as { routes?: Array<{ path?: string }> }).routes?.at(-1)?.path
  const rateLimitRule = registeredPath ? DASHBOARD_API_RATE_LIMITS[registeredPath] : undefined
  if (rateLimitRule)
    r.rateLimit(rateLimitRule[0], rateLimitRule[1])

  if (!IS_LOCAL_ENV) {
    r.middleware('auth')
    const effectiveGroup = accessGroup ?? resolveDashboardApiAccessGroup(registeredPath)
    const configured = effectiveGroup ? dashboardAccess.roles.get(effectiveGroup) : undefined

    if (configured) {
      if (!configured.includes('*'))
        r.middleware(`role:${configured.join(',')}` as MiddlewareReference)
    }
    else {
      r.middleware(DASHBOARD_ADMIN_ROLE_MIDDLEWARE as MiddlewareReference)
    }
  }

  return r
}

// Billing is user-scoped even on localhost. Unlike operational dashboard
// telemetry, payment data must never fall back to anonymous local access.
function authenticatedGuard<T extends Pick<GuardableRoute, 'middleware'>>(r: T): T {
  r.middleware('auth')
  if (!IS_LOCAL_ENV)
    r.middleware(DASHBOARD_ADMIN_ROLE_MIDDLEWARE as MiddlewareReference)
  return r
}

route.group({ prefix: '/api/dashboard', apiResponse: true }, () => {
  const showPreferences = route.get('/preferences', 'Actions/Dashboard/Settings/DashboardPreferencesShowAction')
  const updatePreferences = route.patch('/preferences', 'Actions/Dashboard/Settings/DashboardPreferencesUpdateAction')

  if (!IS_LOCAL_ENV) {
    showPreferences.middleware('auth')
    updatePreferences.middleware('auth')
  }

  guard(route.get('/sidebar-order', 'Actions/Dashboard/Settings/SidebarOrderShowAction'))
  guard(route.put('/sidebar-order', 'Actions/Dashboard/Settings/SidebarOrderUpdateAction'))
  guard(route.get('/home', 'Actions/Dashboard/DashboardHomeAction'))
  guard(route.get('/stats', 'Actions/Dashboard/DashboardStatsAction'))
  guard(route.get('/activity', 'Actions/Dashboard/DashboardActivityAction'))
  guard(route.get('/search-engine', 'Actions/Dashboard/Search/SearchEngineIndexAction'))
  guard(route.get('/jobs/definitions', 'Actions/Dashboard/Jobs/JobDefinitionsAction'))
  guard(route.get('/search', 'Actions/Dashboard/Search/GlobalSearchAction'))
  guard(route.get('/requests', 'Actions/Dashboard/Infrastructure/RequestIndexAction'))
  guard(route.get('/cloud', 'Actions/Dashboard/Cloud/CloudIndexAction'))
  guard(route.get('/servers', 'Actions/Dashboard/Infrastructure/ServerIndexAction'))
  guard(route.get('/servers/{id}', 'Actions/Dashboard/Infrastructure/ServerShowAction'))
  guard(route.get('/serverless', 'Actions/Dashboard/Cloud/ServerlessIndexAction'))
  guard(route.get('/dns', 'Actions/Dashboard/Infrastructure/DnsIndexAction'))
  guard(route.get('/mailboxes', 'Actions/Dashboard/Infrastructure/MailboxIndexAction'))
  guard(route.get('/logs', 'Actions/Dashboard/Infrastructure/LogIndexAction'))
  guard(route.get('/health', 'Actions/Dashboard/DashboardHealthAction'))
  guard(route.get('/onboarding/app', 'Actions/Dashboard/Onboarding/DashboardOnboardingAppAction'))
  guard(route.get('/insights', 'Actions/Dashboard/Infrastructure/InsightsAction'))
  guard(route.get('/source/actions', 'Actions/Dashboard/Actions/GetActions'))
  guard(route.get('/source/commands', 'Actions/Dashboard/Infrastructure/CommandIndexAction'))
  // Runs a process: a signed-in user even locally (authenticatedGuard, not
  // guard()), and the action refuses unless the dashboard runs locally.
  authenticatedGuard(route.post('/source/commands/run', 'Actions/Dashboard/Infrastructure/CommandRunAction').rateLimit(15, 'minute'))
  guard(route.get('/environment', 'Actions/Dashboard/Infrastructure/EnvironmentIndexAction'))
  guard(route.put('/environment', 'Actions/Dashboard/Infrastructure/EnvironmentUpdateAction').rateLimit(15, 'minute'))
  guard(route.get('/mail-settings', 'Actions/Dashboard/Settings/MailSettingsGetAction'))
  guard(route.put('/mail-settings', 'Actions/Dashboard/Settings/MailSettingsUpdateAction'))
  guard(route.get('/email/captured', 'Actions/Dashboard/Email/CapturedMailIndexAction'))
  guard(route.get('/email/captured/{id}', 'Actions/Dashboard/Email/CapturedMailShowAction'))
  authenticatedGuard(route.get('/billing', 'Actions/Dashboard/Settings/BillingShowAction'))

  guard(route.get('/analytics/web', 'Actions/Dashboard/Analytics/WebAnalyticsAction'))
  if (feature('commerce'))
    guard(route.get('/analytics/sales', 'Actions/Dashboard/Analytics/SalesAnalyticsAction'))
  guard(route.get('/analytics/marketing', 'Actions/Dashboard/Analytics/MarketingAnalyticsAction'))
  // Avoid tracker-shaped URLs here. Content blockers commonly reject paths
  // containing `/analytics/events` before the request reaches the dashboard.
  guard(route.get('/event-metrics', 'Actions/Dashboard/Analytics/EventAnalyticsAction'))
  guard(route.post('/event-metrics', 'Actions/Dashboard/Analytics/EventStoreAction').rateLimit(60, 'minute'))
  guard(route.get('/buddy/chat', 'Actions/Dashboard/Buddy/BuddyChatStateAction'))
  guard(route.post('/buddy/chat', 'Actions/Dashboard/Buddy/BuddyChatAction').rateLimit(20, 'minute'))
  guard(route.post('/buddy/chat/clear', 'Actions/Dashboard/Buddy/BuddyChatClearAction'))
  guard(route.get('/jobs', 'Actions/Dashboard/Jobs/JobIndexAction'))
  guard(route.get('/jobs/stats', 'Actions/Dashboard/Jobs/JobStatsAction'))
  guard(route.get('/jobs/{id}', 'Actions/Dashboard/Jobs/JobShowAction'))
  guard(route.post('/jobs/{id}/retry', 'Actions/Dashboard/Jobs/JobRetryAction'))
  guard(route.get('/queue/stats', 'Actions/Dashboard/Queue/QueueStatsAction'))
  guard(route.get('/queue/workers', 'Actions/Dashboard/Queue/QueueWorkersAction'))
  guard(route.get('/queue/metrics', 'Actions/Dashboard/Queue/QueueMetricsAction'))
  guard(route.post('/queue/retry-failed', 'Actions/Dashboard/Queue/QueueRetryFailedAction'))
  guard(route.post('/queue/pause', 'Actions/Dashboard/Queue/QueuePauseAction'))
  guard(route.post('/queue/resume', 'Actions/Dashboard/Queue/QueueResumeAction'))
  guard(route.delete('/queue/failed/{id}', 'Actions/Dashboard/Queue/QueueForgetFailedAction'))
  guard(route.delete('/queue/failed', 'Actions/Dashboard/Queue/QueueFlushFailedAction'))
  guard(route.get('/queue/dlq', 'Actions/Dashboard/Queue/QueueDlqIndexAction'))
  guard(route.post('/queue/dlq/{id}/retry', 'Actions/Dashboard/Queue/QueueDlqRetryAction'))
  guard(route.delete('/queue/dlq', 'Actions/Dashboard/Queue/QueueDlqPurgeAction'))
  guard(route.get('/queue/quarantine', 'Actions/Dashboard/Queue/QueueQuarantineIndexAction'))
  guard(route.post('/queue/quarantine', 'Actions/Dashboard/Queue/QueueQuarantineAction'))
  guard(route.delete('/queue/quarantine/{jobName}', 'Actions/Dashboard/Queue/QueueQuarantineDestroyAction'))
  guard(route.get('/queue/batches', 'Actions/Dashboard/Queue/BatchIndexAction'))
  guard(route.get('/queue/batches/{id}', 'Actions/Dashboard/Queue/BatchShowAction'))
  guard(route.post('/queue/batches/{id}/cancel', 'Actions/Dashboard/Queue/BatchCancelAction'))
  guard(route.get('/realtime', 'Actions/Dashboard/Realtime/RealtimeStatsAction'))
  guard(route.get('/releases', 'Actions/Dashboard/Releases/ReleaseIndexAction'))
  guard(route.get('/library/dependencies', 'Actions/Dashboard/Library/DependencyIndexAction'))
  guard(route.get('/library/packages', 'Actions/Dashboard/Library/PackageIndexAction'))
  guard(route.get('/library/functions', 'Actions/Dashboard/Library/GetFunctions'))
  guard(route.post('/library/functions', 'Actions/Dashboard/Library/CreateFunction'))
  guard(route.get('/library/components', 'Actions/Dashboard/Library/GetComponents'))
  guard(route.post('/library/components', 'Actions/Dashboard/Library/CreateComponent'))

  if (feature('commerce')) {
    // The products and customers the waitlist dialogs offer, searched (commerce-choices.ts).
    guard(route.get('/commerce/product-choices', 'Actions/Dashboard/Commerce/CommerceProductChoicesAction'))
    guard(route.get('/commerce/customer-choices', 'Actions/Dashboard/Commerce/CommerceCustomerChoicesAction'))
    guard(route.get('/commerce/waitlist-products', 'Actions/Dashboard/Commerce/ProductWaitlistIndexAction'))
    guard(route.post('/commerce/waitlist-products', 'Actions/Commerce/WaitlistProductStoreAction'))
    guard(route.patch('/commerce/waitlist-products/{id}', 'Actions/Commerce/WaitlistProductUpdateAction'))
    guard(route.delete('/commerce/waitlist-products/{id}', 'Actions/Commerce/WaitlistProductDestroyAction'))
    guard(route.get('/commerce/waitlist-restaurants', 'Actions/Dashboard/Commerce/RestaurantWaitlistIndexAction'))
    guard(route.post('/commerce/waitlist-restaurants', 'Actions/Commerce/WaitlistRestaurantStoreAction'))
    guard(route.patch('/commerce/waitlist-restaurants/{id}', 'Actions/Commerce/WaitlistRestaurantUpdateAction'))
    guard(route.delete('/commerce/waitlist-restaurants/{id}', 'Actions/Commerce/WaitlistRestaurantDestroyAction'))
    guard(route.get('/commerce/reviews', 'Actions/Dashboard/Commerce/ReviewIndexAction'))
    guard(route.patch('/commerce/reviews/{id}', 'Actions/Commerce/ReviewUpdateAction'))
    guard(route.delete('/commerce/reviews/{id}', 'Actions/Commerce/ReviewDestroyAction'))
    guard(route.get('/commerce/coupons', 'Actions/Dashboard/Commerce/CommerceCouponsAction'))
    guard(route.get('/commerce/coupons/export', 'Actions/Dashboard/Commerce/CommerceCouponsExportAction'))
    guard(route.post('/commerce/coupons', 'Actions/Commerce/CouponStoreAction'))
    guard(route.patch('/commerce/coupons/{id}', 'Actions/Commerce/CouponUpdateAction'))
    guard(route.delete('/commerce/coupons/{id}', 'Actions/Commerce/CouponDestroyAction'))
    // Automatic and code discounts (buy X get Y, volume tiers, free shipping),
    // written through the discount engine so a saved rule always prices.
    guard(route.get('/commerce/discounts', 'Actions/Dashboard/Commerce/CommerceDiscountsAction'))
    guard(route.post('/commerce/discounts', 'Actions/Dashboard/Commerce/CommerceDiscountStoreAction'))
    guard(route.patch('/commerce/discounts/{id}', 'Actions/Dashboard/Commerce/CommerceDiscountUpdateAction'))
    guard(route.delete('/commerce/discounts/{id}', 'Actions/Dashboard/Commerce/CommerceDiscountDestroyAction'))
    // Post-purchase offers with their funnel, and one offer's latest responses.
    guard(route.get('/commerce/upsells', 'Actions/Dashboard/Commerce/CommerceUpsellsAction'))
    guard(route.get('/commerce/upsells/{id}', 'Actions/Dashboard/Commerce/CommerceUpsellDetailAction'))
    guard(route.post('/commerce/upsells', 'Actions/Dashboard/Commerce/CommerceUpsellStoreAction'))
    guard(route.patch('/commerce/upsells/{id}', 'Actions/Dashboard/Commerce/CommerceUpsellUpdateAction'))
    guard(route.delete('/commerce/upsells/{id}', 'Actions/Dashboard/Commerce/CommerceUpsellDestroyAction'))
    guard(route.get('/commerce/gift-cards', 'Actions/Dashboard/Commerce/CommerceGiftCardsAction'))
    guard(route.get('/commerce/gift-cards/export', 'Actions/Dashboard/Commerce/CommerceGiftCardsExportAction'))
    guard(route.post('/commerce/gift-cards', 'Actions/Commerce/GiftCardStoreAction'))
    guard(route.patch('/commerce/gift-cards/{id}', 'Actions/Commerce/GiftCardUpdateAction'))
    guard(route.patch('/commerce/gift-cards/{id}/balance', 'Actions/Commerce/GiftCardUpdateBalanceAction'))
    guard(route.delete('/commerce/gift-cards/{id}', 'Actions/Commerce/GiftCardDestroyAction'))
    guard(route.get('/commerce/categories', 'Actions/Dashboard/Commerce/CommerceCategoriesAction'))
    guard(route.post('/commerce/categories', 'Actions/Commerce/Product/ProductCategoryStoreAction'))
    guard(route.patch('/commerce/categories/{id}', 'Actions/Commerce/Product/ProductCategoryUpdateAction'))
    guard(route.delete('/commerce/categories/{id}', 'Actions/Commerce/Product/ProductCategoryDestroyAction'))
    guard(route.get('/commerce/customers', 'Actions/Dashboard/Commerce/CommerceCustomersAction'))
    guard(route.get('/commerce/customers/export', 'Actions/Dashboard/Commerce/CommerceCustomersExportAction'))
    guard(route.post('/commerce/customers', 'Actions/Commerce/CustomerStoreAction'))
    guard(route.patch('/commerce/customers/{id}', 'Actions/Commerce/CustomerUpdateAction'))
    guard(route.delete('/commerce/customers/{id}', 'Actions/Commerce/CustomerDestroyAction'))
    guard(route.get('/commerce/orders', 'Actions/Dashboard/Commerce/CommerceOrdersAction'))
    guard(route.get('/commerce/orders/export', 'Actions/Dashboard/Commerce/CommerceOrdersExportAction'))
    guard(route.get('/commerce/orders/customers', 'Actions/Dashboard/Commerce/CommerceOrderCustomersAction'))
    guard(route.post('/commerce/orders', 'Actions/Commerce/OrderStoreAction'))
    guard(route.patch('/commerce/orders/{id}', 'Actions/Commerce/OrderUpdateAction'))
    guard(route.delete('/commerce/orders/{id}', 'Actions/Commerce/OrderDestroyAction'))
    guard(route.get('/commerce/pos', 'Actions/Dashboard/Commerce/CommercePosAction'))
    guard(route.get('/commerce/pos/products', 'Actions/Dashboard/Commerce/CommercePosProductsAction'))
    guard(route.post('/commerce/pos/checkout', 'Actions/Dashboard/Commerce/CommercePosCheckoutAction').rateLimit(30, 'minute'))
    guard(route.get('/commerce/products', 'Actions/Dashboard/Commerce/CommerceProductsAction'))
    // Before `{id}`, so "export" is never read as a product id.
    guard(route.get('/commerce/products/export', 'Actions/Dashboard/Commerce/CommerceProductsExportAction'))
    guard(route.get('/commerce/products/{id}', 'Actions/Dashboard/Commerce/CommerceProductDetailAction'))
    guard(route.post('/commerce/products', 'Actions/Commerce/Product/ProductStoreAction'))
    guard(route.patch('/commerce/products/{id}', 'Actions/Commerce/Product/ProductUpdateAction'))
    guard(route.delete('/commerce/products/{id}', 'Actions/Commerce/Product/ProductDestroyAction'))
    guard(route.get('/commerce/manufacturers', 'Actions/Dashboard/Commerce/ManufacturerIndexAction'))
    guard(route.post('/commerce/manufacturers', 'Actions/Commerce/Product/ManufacturerStoreAction'))
    guard(route.patch('/commerce/manufacturers/{id}', 'Actions/Commerce/Product/ManufacturerUpdateAction'))
    guard(route.delete('/commerce/manufacturers/{id}', 'Actions/Commerce/Product/ManufacturerDestroyAction'))
    guard(route.get('/commerce/units', 'Actions/Dashboard/Commerce/ProductUnitIndexAction'))
    guard(route.post('/commerce/units', 'Actions/Commerce/Product/ProductUnitStoreAction'))
    guard(route.patch('/commerce/units/{id}', 'Actions/Commerce/Product/ProductUnitUpdateAction'))
    guard(route.delete('/commerce/units/{id}', 'Actions/Commerce/Product/ProductUnitDestroyAction'))
    guard(route.patch('/commerce/units/{id}/default', 'Actions/Dashboard/Commerce/ProductUnitDefaultAction'))
    guard(route.get('/commerce/taxes', 'Actions/Dashboard/Commerce/CommerceTaxesAction'))
    guard(route.post('/commerce/taxes', 'Actions/Commerce/TaxRateStoreAction'))
    guard(route.patch('/commerce/taxes/{id}', 'Actions/Commerce/TaxRateUpdateAction'))
    guard(route.delete('/commerce/taxes/{id}', 'Actions/Commerce/TaxRateDestroyAction'))
    guard(route.patch('/commerce/taxes/{id}/default', 'Actions/Dashboard/Commerce/TaxRateDefaultAction'))
    guard(route.get('/commerce/variants', 'Actions/Dashboard/Commerce/ProductVariantIndexAction'))
    guard(route.post('/commerce/variants', 'Actions/Commerce/Product/ProductVariantStoreAction'))
    guard(route.patch('/commerce/variants/{id}', 'Actions/Commerce/Product/ProductVariantUpdateAction'))
    guard(route.delete('/commerce/variants/{id}', 'Actions/Commerce/Product/ProductVariantDestroyAction'))
    guard(route.get('/commerce/payments', 'Actions/Dashboard/Commerce/CommercePaymentsAction'))
    guard(route.get('/commerce/payments/export', 'Actions/Dashboard/Commerce/CommercePaymentsExportAction'))
    guard(route.post('/commerce/payments/{id}/refund', 'Actions/Dashboard/Commerce/PaymentRefundAction').rateLimit(15, 'minute'))
    guard(route.get('/commerce/print-devices', 'Actions/Dashboard/Commerce/CommercePrintDevicesAction'))
    guard(route.post('/commerce/print-devices', 'Actions/Commerce/PrintDeviceStoreAction'))
    guard(route.patch('/commerce/print-devices/{id}', 'Actions/Commerce/PrintDeviceUpdateAction'))
    guard(route.delete('/commerce/print-devices/{id}', 'Actions/Commerce/PrintDeviceDestroyAction'))
    guard(route.get('/commerce/print-logs', 'Actions/Dashboard/Commerce/CommercePrintLogsAction'))
    guard(route.get('/commerce/print-logs/export', 'Actions/Dashboard/Commerce/CommercePrintLogsExportAction'))
    guard(route.delete('/commerce/print-logs/{id}', 'Actions/Commerce/ReceiptDestroyAction'))
  }

  guard(route.get('/deployments', 'Actions/Dashboard/Deployments/GetDeployments'))
  guard(route.post('/deployments', 'Actions/Dashboard/Deployments/CreateDeployment').rateLimit(10, 'minute'))
  guard(route.post('/deployments/preview', 'Actions/Dashboard/Deployments/PreviewDeployment').rateLimit(15, 'minute'))
  guard(route.post('/deployments/rollback/preview', 'Actions/Dashboard/Deployments/PreviewDeploymentRollback').rateLimit(15, 'minute'))
  guard(route.post('/deployments/rollback', 'Actions/Dashboard/Deployments/CreateDeploymentRollback').rateLimit(10, 'minute'))
  guard(route.get('/deployments/count', 'Actions/Dashboard/Deployments/GetDeploymentCount'))
  guard(route.get('/deployments/recent', 'Actions/Dashboard/Deployments/GetRecentDeployments'))
  guard(route.get('/deployments/avg-time', 'Actions/Dashboard/Deployments/GetAverageDeploymentTime'))
  guard(route.get('/deployments/script', 'Actions/Dashboard/Deployments/GetDeployScript'))
  guard(route.put('/deployments/script', 'Actions/Dashboard/Deployments/UpdateDeployScript').rateLimit(15, 'minute'))
  guard(route.get('/deployments/terminal', 'Actions/Dashboard/Deployments/GetDeploymentLiveTerminalOutput'))
  guard(route.get('/deployments/{id}', 'Actions/Dashboard/Deployments/GetDeployment'))
  guard(route.get('/operations/scheduler', 'Actions/Dashboard/Operations/SchedulerIndexAction'))
  guard(route.post('/operations/scheduler/{name}/run', 'Actions/Dashboard/Operations/SchedulerRunAction'))
  guard(route.patch('/operations/scheduler/{name}', 'Actions/Dashboard/Operations/SchedulerToggleAction'))
  guard(route.get('/operations/recovery', 'Actions/Dashboard/Operations/RecoveryIndexAction'))
  guard(route.post('/operations/recovery/destinations', 'Actions/Dashboard/Operations/RecoveryDestinationStoreAction'))
  guard(route.post('/operations/recovery/destinations/{id}/test', 'Actions/Dashboard/Operations/RecoveryDestinationTestAction').rateLimit(15, 'minute'))
  guard(route.post('/operations/recovery/policies', 'Actions/Dashboard/Operations/RecoveryPolicyStoreAction'))
  guard(route.post('/operations/recovery/policies/{id}/run', 'Actions/Dashboard/Operations/RecoveryRunAction').rateLimit(10, 'minute'))
  guard(route.post('/operations/recovery/points/{id}/verify', 'Actions/Dashboard/Operations/RecoveryVerifyAction').rateLimit(15, 'minute'))
  guard(route.post('/operations/recovery/points/{id}/restore', 'Actions/Dashboard/Operations/RecoveryRestoreAction').rateLimit(10, 'minute'))
  guard(route.patch('/operations/recovery/points/{id}/protection', 'Actions/Dashboard/Operations/RecoveryProtectAction'))
  guard(route.post('/operations/recovery/retention', 'Actions/Dashboard/Operations/RecoveryRetentionAction').rateLimit(10, 'minute'))
  guard(route.get('/operations/migrations', 'Actions/Dashboard/Operations/MigrationIndexAction'))
  guard(route.post('/operations/migrations/apply', 'Actions/Dashboard/Operations/MigrationApplyAction').rateLimit(10, 'minute'))
  guard(route.post('/operations/migrations/reconcile', 'Actions/Dashboard/Operations/MigrationReconcileAction'))
  guard(route.get('/operations/changes', 'Actions/Dashboard/Operations/ChangeIndexAction'))
  guard(route.post('/operations/changes/releases/{id}/decision', 'Actions/Dashboard/Operations/ChangeApprovalAction'))
  guard(route.get('/operations/incidents', 'Actions/Dashboard/Operations/IncidentIndexAction'))
  guard(route.patch('/operations/incidents/{id}', 'Actions/Dashboard/Operations/IncidentUpdateAction'))
  guard(route.get('/operations/audit', 'Actions/Dashboard/Operations/AuditIndexAction'))
  guard(route.get('/operations/audit/application', 'Actions/Dashboard/Operations/AppAuditIndexAction'))
  guard(route.get('/data/activity', 'Actions/Dashboard/Data/ActivityIndexAction'))
  guard(route.get('/data/users', 'Actions/Dashboard/Data/UserIndexAction'))
  // Adding a user: the account is created and its holder is mailed a link to
  // choose their password, since no form can supply one.
  guard(route.post('/users/invitations', 'Actions/Dashboard/Users/UserInviteAction').rateLimit(20, 'minute'))
  guard(route.get('/data/teams', 'Actions/Dashboard/Data/TeamIndexAction'))
  guard(route.get('/data/subscribers', 'Actions/Dashboard/Data/SubscriberIndexAction'))
  guard(route.get('/teams/{id}/people', 'Actions/Dashboard/Teams/TeamPeopleIndexAction'))
  guard(route.post('/teams/{id}/invitations', 'Actions/Dashboard/Teams/TeamInviteAction').rateLimit(20, 'minute'))
  guard(route.post('/teams/{id}/invitations/{invitationId}/resend', 'Actions/Dashboard/Teams/TeamInvitationResendAction').rateLimit(20, 'minute'))
  guard(route.delete('/teams/{id}/invitations/{invitationId}', 'Actions/Dashboard/Teams/TeamInvitationDestroyAction'))
  guard(route.patch('/teams/{id}/members/{memberId}', 'Actions/Dashboard/Teams/TeamMemberUpdateAction'))
  guard(route.delete('/teams/{id}/members/{memberId}', 'Actions/Dashboard/Teams/TeamMemberDestroyAction'))

  // CMS admin — backs the pages under `views/dashboard/content/`.
  //
  // This is the dashboard-reachable surface for CMS CRUD. The `/cms/*` group in
  // `defaults/routes/dashboard.ts` is the public authoring API and is NOT usable
  // from here: the dev dashboard server only delegates `/api/*` to the Stacks
  // router on GET (a GET `/cms/posts` renders the STX 404 page instead), and
  // that group is `middleware: 'auth'` while the dashboard server runs with
  // `auth: false` and sends no credentials.
  //
  // Guarded for the same reason as the blog routes below: the writes mutate the
  // database and the reads expose unpublished drafts and unmoderated comments.
  if (feature('cms')) {
    guard(route.get('/content/overview', 'Actions/Dashboard/Content/ContentDashboardAction'))
    guard(route.get('/posts', 'Actions/Dashboard/Content/PostIndexAction'))
    guard(route.post('/posts', 'Actions/Dashboard/Content/PostStoreAction'))
    guard(route.get('/posts/{id}', 'Actions/Dashboard/Content/PostShowAction'))
    guard(route.patch('/posts/{id}', 'Actions/Dashboard/Content/PostUpdateAction'))
    guard(route.delete('/posts/{id}', 'Actions/Dashboard/Content/PostDestroyAction'))

    guard(route.get('/authors', 'Actions/Dashboard/Content/AuthorIndexAction'))
    guard(route.post('/authors', 'Actions/Dashboard/Content/AuthorStoreAction'))
    guard(route.patch('/authors/{id}', 'Actions/Dashboard/Content/AuthorUpdateAction'))
    guard(route.delete('/authors/{id}', 'Actions/Dashboard/Content/AuthorDestroyAction'))

    guard(route.get('/categories', 'Actions/Dashboard/Content/CategoryIndexAction'))
    guard(route.post('/categories', 'Actions/Dashboard/Content/CategoryStoreAction'))
    guard(route.patch('/categories/{id}', 'Actions/Dashboard/Content/CategoryUpdateAction'))
    guard(route.delete('/categories/{id}', 'Actions/Dashboard/Content/CategoryDestroyAction'))

    guard(route.get('/tags', 'Actions/Dashboard/Content/TagIndexAction'))
    guard(route.post('/tags', 'Actions/Dashboard/Content/TagStoreAction'))
    guard(route.patch('/tags/{id}', 'Actions/Dashboard/Content/TagUpdateAction'))
    guard(route.delete('/tags/{id}', 'Actions/Dashboard/Content/TagDestroyAction'))

    guard(route.get('/pages', 'Actions/Dashboard/Content/PageIndexAction'))
    guard(route.post('/pages', 'Actions/Dashboard/Content/PageStoreAction'))
    guard(route.patch('/pages/{id}', 'Actions/Dashboard/Content/PageUpdateAction'))
    guard(route.delete('/pages/{id}', 'Actions/Dashboard/Content/PageDestroyAction'))

    // No store route: comments arrive from readers, the dashboard only moderates.
    guard(route.get('/comments', 'Actions/Dashboard/Content/CommentIndexAction'))
    guard(route.patch('/comments/{id}', 'Actions/Dashboard/Content/CommentUpdateAction'))
    guard(route.delete('/comments/{id}', 'Actions/Dashboard/Content/CommentDestroyAction'))
  }

  guard(route.get('/files', 'Actions/Dashboard/Content/FileIndexAction'))
  guard(route.post('/files/directories', 'Actions/Dashboard/Content/FileDirectoryStoreAction'))
  guard(route.post('/files/uploads', 'Actions/Dashboard/Content/FileUploadAction').rateLimit(30, 'minute'))
  guard(route.patch('/files', 'Actions/Dashboard/Content/FileRenameAction'))
  guard(route.put('/files/visibility', 'Actions/Dashboard/Content/FileVisibilityAction'))
  // Favourites and tags are the metadata layer, not a storage operation: a disk
  // has nowhere to record either, so both write `storage_items` and the listing
  // above joins them back on (stacksjs/stacks#2577).
  guard(route.put('/files/favorite', 'Actions/Dashboard/Content/FileFavoriteAction'))
  guard(route.put('/files/tags', 'Actions/Dashboard/Content/FileTagsAction'))
  // Re-running the background processing (stacksjs/stacks#2578). Not optional:
  // the first version of any of these produces output somebody wants
  // regenerated - a better ladder, a model that has improved, an optimization
  // that ran before a preset changed.
  guard(route.post('/files/reprocess', 'Actions/Dashboard/Content/FileReprocessAction').rateLimit(15, 'minute'))
  guard(route.get('/files/inspect', 'Actions/Dashboard/Content/FileInspectAction'))
  guard(route.post('/files/transform', 'Actions/Dashboard/Content/FileTransformAction').rateLimit(20, 'minute'))
  guard(route.post('/files/duplicates', 'Actions/Dashboard/Content/FileDuplicateAction').rateLimit(20, 'minute'))
  guard(route.delete('/files', 'Actions/Dashboard/Content/FileDestroyAction'))

  /*
   * Remote commands (stacksjs/stacks#960).
   *
   * Deliberately NOT behind `guard()`. That helper drops auth entirely when
   * `APP_ENV` is local, development or test - which is a reasonable trade for
   * operational telemetry on a developer machine, and an unauthenticated
   * command runner for this. `authenticatedGuard` keeps `auth` in every
   * environment, the same treatment billing gets and for the same reason.
   *
   * Authorization proper is the `run-remote-command` gate, checked per host and
   * per command inside the action. Being authenticated is not being allowed.
   */
  authenticatedGuard(route.get('/remote/commands', 'Actions/Dashboard/Remote/RemoteCommandIndexAction'))
  authenticatedGuard(route.post('/remote/run', 'Actions/Dashboard/Remote/RemoteCommandRunAction').rateLimit(20, 'minute'))
  // Interactive terminals into hosts that opt in with `terminal: true`,
  // authorized by the `open-remote-terminal` gate. Same guard, same reason.
  authenticatedGuard(route.post('/remote/terminals', 'Actions/Dashboard/Remote/RemoteTerminalOpenAction').rateLimit(15, 'minute'))
  authenticatedGuard(route.get('/remote/terminals/{id}/stream', 'Actions/Dashboard/Remote/RemoteTerminalStreamAction'))
  authenticatedGuard(route.post('/remote/terminals/{id}/input', 'Actions/Dashboard/Remote/RemoteTerminalInputAction'))
  authenticatedGuard(route.post('/remote/terminals/{id}/resize', 'Actions/Dashboard/Remote/RemoteTerminalResizeAction'))
  authenticatedGuard(route.delete('/remote/terminals/{id}', 'Actions/Dashboard/Remote/RemoteTerminalCloseAction'))

  guard(route.get('/ci/status', 'Actions/Dashboard/Ci/StatusAction').rateLimit(60, 'minute'))
  // CI drilldown (stacksjs/stacks#1848): per-repo run history + per-run
  // job detail. On-demand reads so the polled snapshot stays cheap.
  // `name` is the URL-meaningful identifier here; bun-router segments
  // route on per-param basis so the `runs/{runId}/jobs` form doesn't
  // conflict with the `runs?limit=N` collection form.
  guard(route.get('/ci/repos/{owner}/{name}/runs', 'Actions/Dashboard/Ci/RepoRunsAction'))
  guard(route.get('/ci/repos/{owner}/{name}/runs/{runId}/jobs', 'Actions/Dashboard/Ci/RepoRunJobsAction'))
  // Runner-pressure history for the sparkline (stacksjs/stacks#1850).
  // Only useful when `ci.alerts.enabled` is on — otherwise no samples
  // have been recorded.
  guard(route.get('/ci/runner-history', 'Actions/Dashboard/Ci/RunnerHistoryAction'))

  // RBAC management surface (stacksjs/stacks#1845).
  //
  // These endpoints can assign any role to any user (privilege
  // escalation) and enumerate users, so they are wrapped in `guard()`:
  // unauthenticated in local/dev (the dashboard gates client-side via
  // `useRole().isAdmin()`), but `auth` + `role:admin` enforced server-side
  // in every non-local env (see the guard definition at the top of file).
  guard(route.get('/rbac/roles', 'Actions/Dashboard/Rbac/RolesIndexAction'))
  guard(route.post('/rbac/roles', 'Actions/Dashboard/Rbac/RoleStoreAction'))
  guard(route.delete('/rbac/roles/{name}', 'Actions/Dashboard/Rbac/RoleDestroyAction'))

  guard(route.get('/rbac/permissions', 'Actions/Dashboard/Rbac/PermissionsIndexAction'))
  guard(route.post('/rbac/permissions', 'Actions/Dashboard/Rbac/PermissionStoreAction'))
  guard(route.delete('/rbac/permissions/{name}', 'Actions/Dashboard/Rbac/PermissionDestroyAction'))

  guard(route.get('/rbac/users', 'Actions/Dashboard/Rbac/UsersListAction'))
  guard(route.get('/rbac/users/{id}/roles', 'Actions/Dashboard/Rbac/UserRolesShowAction'))
  guard(route.post('/rbac/users/{id}/roles', 'Actions/Dashboard/Rbac/UserRolesSyncAction'))

  guard(route.get('/rbac/roles/{name}/permissions', 'Actions/Dashboard/Rbac/RolePermissionsShowAction'))
  guard(route.post('/rbac/roles/{name}/permissions', 'Actions/Dashboard/Rbac/RolePermissionsSyncAction'))
  // RBAC identity endpoint (stacksjs/stacks#1843). Returns the
  // authenticated user + their role names so the dashboard's `useRole()`
  // composable can gate dev-mode surfaces. Tolerates unauthenticated
  // requests — see the action for the soft-fallback shape.
  route.get('/auth/me', 'Actions/Dashboard/Auth/MeAction').cache({ private: true, noStore: true })

  // Kanban reads and mutations share the guarded dashboard surface.
  // Kanban data is local-only without authentication. Outside local
  // environments every read and write uses the same auth + admin guard as
  // the other operational dashboard surfaces.
  // Reads
  guard(route.get('/kanban/boards', 'Actions/Dashboard/Kanban/BoardsIndexAction'))
  guard(route.get('/kanban/boards/{id}', 'Actions/Dashboard/Kanban/BoardShowAction'))

  // Writes. The reorder endpoints are POST not PATCH because
  // their semantics — "here's the full new state of this slice of the
  // board" — match the resource-replacement intent better than PATCH's
  // "apply this delta" verb. They also accept a body shape that PATCH
  // verbs don't conventionally carry.
  guard(route.post('/kanban/boards', 'Actions/Dashboard/Kanban/BoardStoreAction'))
  guard(route.patch('/kanban/boards/{id}', 'Actions/Dashboard/Kanban/BoardUpdateAction'))
  guard(route.delete('/kanban/boards/{id}', 'Actions/Dashboard/Kanban/BoardDestroyAction'))
  guard(route.post('/kanban/boards/reorder', 'Actions/Dashboard/Kanban/BoardsReorderAction'))

  guard(route.post('/kanban/columns', 'Actions/Dashboard/Kanban/ColumnStoreAction'))
  guard(route.patch('/kanban/columns/{id}', 'Actions/Dashboard/Kanban/ColumnUpdateAction'))
  guard(route.delete('/kanban/columns/{id}', 'Actions/Dashboard/Kanban/ColumnDestroyAction'))
  guard(route.post('/kanban/columns/reorder', 'Actions/Dashboard/Kanban/ColumnsReorderAction'))

  guard(route.post('/kanban/cards', 'Actions/Dashboard/Kanban/CardStoreAction'))
  guard(route.patch('/kanban/cards/{id}', 'Actions/Dashboard/Kanban/CardUpdateAction'))
  guard(route.delete('/kanban/cards/{id}', 'Actions/Dashboard/Kanban/CardDestroyAction'))
  guard(route.post('/kanban/cards/reorder', 'Actions/Dashboard/Kanban/CardsReorderAction'))

  // Card detail, labels, assignees, and comments.
  //
  // The card-show endpoint is the only "single card with everything"
  // read; the boards/{id} response already embeds labels + assignees
  // per card for the kanban view, so the modal only fetches when
  // opening (or for direct URL access).
  guard(route.get('/kanban/cards/{id}', 'Actions/Dashboard/Kanban/CardShowAction'))

  // Label CRUD. No reorder endpoint — labels are board-scoped tag
  // palettes, no inherent order beyond alphabetical.
  guard(route.post('/kanban/labels', 'Actions/Dashboard/Kanban/LabelStoreAction'))
  guard(route.patch('/kanban/labels/{id}', 'Actions/Dashboard/Kanban/LabelUpdateAction'))
  guard(route.delete('/kanban/labels/{id}', 'Actions/Dashboard/Kanban/LabelDestroyAction'))

  // Card-pivot sync endpoints. Sync semantics: pass the full new
  // list, the action diffs against current state. Single-shot calls
  // from the modal's label/assignee pickers.
  guard(route.post('/kanban/cards/{id}/labels', 'Actions/Dashboard/Kanban/CardLabelsSyncAction'))
  guard(route.post('/kanban/cards/{id}/assignees', 'Actions/Dashboard/Kanban/CardAssigneesSyncAction'))

  // Card-scoped comment thread. Writes stay under the dashboard guard while
  // the CardComment model also exposes its conventional generated API.
  guard(route.post('/kanban/cards/{id}/comments', 'Actions/Dashboard/Kanban/CardCommentStoreAction'))
  guard(route.patch('/kanban/comments/{id}', 'Actions/Dashboard/Kanban/CardCommentUpdateAction'))
  guard(route.delete('/kanban/comments/{id}', 'Actions/Dashboard/Kanban/CardCommentDestroyAction'))

  // Lightweight user list for the assignee picker. Distinct from the
  // wider `/api/dashboard/users` (Data section consumer) — the
  // picker only needs id/name/email.
  guard(route.get('/kanban/users', 'Actions/Dashboard/Kanban/UsersListAction'))

  // Commerce dashboard stats. Same Action that backs the auth'd
  // `/api/commerce/dashboard`, projected through the local-friendly dashboard
  // guard so production totals are never protected by client-side role checks.
  if (feature('commerce')) {
    guard(route.get('/commerce/stats', 'Actions/Dashboard/Commerce/CommerceDashboardAction'))

    // Delivery operations overview. Guarded because route and courier data is
    // operational information even though the underlying models expose their
    // own generated useApi endpoints.
    guard(route.get('/commerce/delivery', 'Actions/Dashboard/Commerce/CommerceDeliveryAction'))

    // Dashboard-local aliases for the model-backed delivery resources. These
    // reuse the same commerce Actions as the authenticated public API while the
    // local guard keeps `buddy dev --dashboard` usable without a login session.
    guard(route.get('/commerce/shipping-methods', 'Actions/Dashboard/Commerce/ShippingMethodIndexAction'))
    guard(route.get('/commerce/shipping-methods/{id}', 'Actions/Commerce/Shipping/ShippingMethodShowAction'))
    guard(route.post('/commerce/shipping-methods', 'Actions/Commerce/Shipping/ShippingMethodStoreAction'))
    guard(route.patch('/commerce/shipping-methods/{id}', 'Actions/Commerce/Shipping/ShippingMethodUpdateAction'))
    guard(route.delete('/commerce/shipping-methods/{id}', 'Actions/Commerce/Shipping/ShippingMethodDestroyAction'))

    guard(route.get('/commerce/shipping-rates', 'Actions/Dashboard/Commerce/ShippingRateIndexAction'))
    guard(route.get('/commerce/shipping-rates/{id}', 'Actions/Commerce/Shipping/ShippingRateShowAction'))
    guard(route.post('/commerce/shipping-rates', 'Actions/Commerce/Shipping/ShippingRateStoreAction'))
    guard(route.patch('/commerce/shipping-rates/{id}', 'Actions/Commerce/Shipping/ShippingRateUpdateAction'))
    guard(route.delete('/commerce/shipping-rates/{id}', 'Actions/Commerce/Shipping/ShippingRateDestroyAction'))

    guard(route.get('/commerce/shipping-zones', 'Actions/Dashboard/Commerce/ShippingZoneIndexAction'))
    guard(route.get('/commerce/shipping-zones/{id}', 'Actions/Commerce/Shipping/ShippingZoneShowAction'))
    guard(route.post('/commerce/shipping-zones', 'Actions/Commerce/Shipping/ShippingZoneStoreAction'))
    guard(route.patch('/commerce/shipping-zones/{id}', 'Actions/Commerce/Shipping/ShippingZoneUpdateAction'))
    guard(route.delete('/commerce/shipping-zones/{id}', 'Actions/Commerce/Shipping/ShippingZoneDestroyAction'))

    guard(route.get('/commerce/delivery-routes', 'Actions/Dashboard/Commerce/DeliveryRouteIndexAction'))
    guard(route.get('/commerce/delivery-routes/{id}', 'Actions/Commerce/Shipping/DeliveryRouteShowAction'))
    guard(route.post('/commerce/delivery-routes', 'Actions/Commerce/Shipping/DeliveryRouteStoreAction'))
    guard(route.patch('/commerce/delivery-routes/{id}', 'Actions/Commerce/Shipping/DeliveryRouteUpdateAction'))
    guard(route.delete('/commerce/delivery-routes/{id}', 'Actions/Commerce/Shipping/DeliveryRouteDestroyAction'))

    guard(route.get('/commerce/couriers', 'Actions/Dashboard/Commerce/CourierIndexAction'))
    guard(route.get('/commerce/couriers/{id}', 'Actions/Commerce/Shipping/CourierShowAction'))
    guard(route.post('/commerce/couriers', 'Actions/Commerce/Shipping/CourierStoreAction'))
    guard(route.patch('/commerce/couriers/{id}', 'Actions/Commerce/Shipping/CourierUpdateAction'))
    guard(route.delete('/commerce/couriers/{id}', 'Actions/Commerce/Shipping/CourierDestroyAction'))

    guard(route.get('/commerce/digital-deliveries', 'Actions/Dashboard/Commerce/DigitalDeliveryIndexAction'))
    guard(route.get('/commerce/digital-deliveries/{id}', 'Actions/Commerce/Shipping/DigitalDeliveryShowAction'))
    guard(route.post('/commerce/digital-deliveries', 'Actions/Commerce/Shipping/DigitalDeliveryStoreAction'))
    guard(route.patch('/commerce/digital-deliveries/{id}', 'Actions/Commerce/Shipping/DigitalDeliveryUpdateAction'))
    guard(route.delete('/commerce/digital-deliveries/{id}', 'Actions/Commerce/Shipping/DigitalDeliveryDestroyAction'))

    guard(route.get('/commerce/license-keys', 'Actions/Dashboard/Commerce/LicenseKeyIndexAction'))
    guard(route.get('/commerce/license-key-options', 'Actions/Dashboard/Commerce/LicenseKeyOptionsAction'))
    guard(route.get('/commerce/license-keys/{id}', 'Actions/Commerce/Shipping/LicenseKeyShowAction'))
    guard(route.post('/commerce/license-keys', 'Actions/Commerce/Shipping/LicenseKeyStoreAction'))
    guard(route.patch('/commerce/license-keys/{id}', 'Actions/Commerce/Shipping/LicenseKeyUpdateAction'))
    guard(route.delete('/commerce/license-keys/{id}', 'Actions/Commerce/Shipping/LicenseKeyDestroyAction'))
  }

  if (feature('marketing')) {
    guard(route.get('/marketing/lists', 'Actions/Dashboard/Marketing/ListIndexAction'))
    guard(route.post('/marketing/lists', 'Actions/Dashboard/Marketing/ListStoreAction'))
    guard(route.patch('/marketing/lists/{id}', 'Actions/Dashboard/Marketing/ListUpdateAction'))
    guard(route.delete('/marketing/lists/{id}', 'Actions/Dashboard/Marketing/ListDestroyAction'))
    guard(route.get('/marketing/campaigns', 'Actions/Dashboard/Marketing/CampaignIndexAction'))
    guard(route.post('/marketing/campaigns', 'Actions/Dashboard/Marketing/CampaignStoreAction'))
    guard(route.patch('/marketing/campaigns/{id}', 'Actions/Dashboard/Marketing/CampaignUpdateAction'))
    guard(route.delete('/marketing/campaigns/{id}', 'Actions/Dashboard/Marketing/CampaignDestroyAction'))
    guard(route.post('/marketing/campaigns/{id}/send', 'Actions/Dashboard/Marketing/CampaignSendAction').rateLimit(10, 'minute'))
    guard(route.post('/marketing/campaigns/{id}/schedule', 'Actions/Dashboard/Marketing/CampaignScheduleAction').rateLimit(15, 'minute'))
    guard(route.post('/marketing/campaigns/{id}/cancel', 'Actions/Dashboard/Marketing/CampaignCancelAction'))

    // Abandoned carts: the audience a shop already has, and the campaign that
    // goes after it. The campaign it writes is an ordinary Campaign row, so it
    // shows up on /marketing/campaigns and sends through the same pipeline.
    if (feature('commerce')) {
      guard(route.get('/marketing/abandoned-carts', 'Actions/Dashboard/Marketing/AbandonedCartIndexAction'))
      guard(route.post('/marketing/abandoned-carts/campaign', 'Actions/Dashboard/Marketing/AbandonedCartCampaignAction').rateLimit(10, 'minute'))
    }

    guard(route.get('/marketing/social-posts', 'Actions/Dashboard/Marketing/SocialPostIndexAction'))
    guard(route.post('/marketing/social-posts', 'Actions/Dashboard/Marketing/SocialPostStoreAction'))
    guard(route.patch('/marketing/social-posts/{id}', 'Actions/Dashboard/Marketing/SocialPostUpdateAction'))
    guard(route.delete('/marketing/social-posts/{id}', 'Actions/Dashboard/Marketing/SocialPostDestroyAction'))
  }

  guard(route.get('/notification-deliveries', 'Actions/Dashboard/Notifications/NotificationDeliveryIndexAction'))
  guard(route.get('/notification-deliveries/overview', 'Actions/Dashboard/Notifications/NotificationDeliveryOverviewAction'))
  guard(route.get('/notification-deliveries/history', 'Actions/Dashboard/Notifications/NotificationDeliveryHistoryAction'))
  guard(route.post('/notification-deliveries/{id}/retry', 'Actions/Dashboard/Notifications/NotificationDeliveryRetryAction').rateLimit(20, 'minute'))

  // Outbound customer webhooks (stacksjs/stacks#3573). Operators manage any
  // owner's endpoints here; an app's own customer-facing routes call the same
  // `@stacksjs/notifications/webhooks` functions with the owner it resolves.
  guard(route.get('/webhooks/events', 'Actions/Dashboard/Webhooks/WebhookEventIndexAction'))
  guard(route.get('/webhooks/endpoints', 'Actions/Dashboard/Webhooks/WebhookEndpointIndexAction'))
  guard(route.post('/webhooks/endpoints', 'Actions/Dashboard/Webhooks/WebhookEndpointStoreAction'))
  guard(route.patch('/webhooks/endpoints/{id}', 'Actions/Dashboard/Webhooks/WebhookEndpointUpdateAction'))
  guard(route.delete('/webhooks/endpoints/{id}', 'Actions/Dashboard/Webhooks/WebhookEndpointDestroyAction'))
  guard(route.post('/webhooks/endpoints/{id}/rotate', 'Actions/Dashboard/Webhooks/WebhookEndpointRotateAction'))
  guard(route.post('/webhooks/endpoints/{id}/test', 'Actions/Dashboard/Webhooks/WebhookEndpointTestAction').rateLimit(20, 'minute'))
  guard(route.get('/webhooks/endpoints/{id}/deliveries', 'Actions/Dashboard/Webhooks/WebhookDeliveryIndexAction'))
  guard(route.post('/webhooks/deliveries/{id}/redeliver', 'Actions/Dashboard/Webhooks/WebhookDeliveryRedeliverAction').rateLimit(20, 'minute'))

  // Models overview. Walks `app/Models/` + framework default models,
  // counts rows for each, returns grouped JSON for the
  // `views/dashboard/models/index.stx` page (stacksjs/stacks#1838).
  guard(route.get('/models', 'Actions/Dashboard/Models/ModelsIndexAction'))

  // Per-model row query for the dynamic `views/dashboard/models/[model].stx`
  // page: paging, sorting, search and column filters, all resolved
  // server-side. ORM path first, raw SQLite fallback if no model file
  // matches the slug.
  guard(route.get('/models/{slug}', 'Actions/Dashboard/Models/ModelShowAction'))
  // A model's records by name, for choosing one in a form: the picker behind
  // every `belongsTo` field. Light on purpose, since it answers each keystroke.
  guard(route.get('/models/{slug}/options', 'Actions/Dashboard/Models/ModelOptionsAction'))
  guard(route.get('/models/{slug}/export', 'Actions/Dashboard/Models/ModelExportAction'))
  // The records that point at one record: a team's members, a user's teams.
  // From the model's own `hasMany` and `hasOne`, for the panels of its page.
  guard(route.get('/models/{slug}/{id}/related', 'Actions/Dashboard/Models/ModelRelatedAction'))

  // Row writes from the same page. Guarded like every other mutating
  // dashboard endpoint; models with no ORM file stay read-only, which the
  // actions enforce rather than the route.
  guard(route.post('/models/{slug}', 'Actions/Dashboard/Models/ModelStoreAction'))
  guard(route.patch('/models/{slug}/{id}', 'Actions/Dashboard/Models/ModelUpdateAction'))
  // A record and its related rows, all or nothing (stacksjs/stacks#3315).
  guard(route.patch('/models/{slug}/{id}/save', 'Actions/Dashboard/Models/ModelSaveAction'))
  guard(route.delete('/models/{slug}/{id}', 'Actions/Dashboard/Models/ModelDestroyAction'))
  // The actions a model lists under `dashboard.actions`, run on one record:
  // "Mark as shipped". The parameters other than `id` are named so that an
  // action validating a `slug` or a `name` of its own does not read these.
  guard(route.post('/models/{dashboardModel}/{id}/actions/{dashboardAction}', 'Actions/Dashboard/Models/ModelActionRunAction'))
  // The file chosen for a field a model asks for as one (`input: 'upload'`):
  // stored, and its address answered for the form to hold. And how a field's
  // Markdown reads, for the preview beside its editor. Neither writes a record.
  guard(route.post('/models/{slug}/uploads', 'Actions/Dashboard/Models/ModelUploadAction'))
  guard(route.post('/markdown', 'Actions/Dashboard/Models/ModelMarkdownAction'))

  // Error monitoring - the same native Error model aggregation exposed by
  // the token-authenticated `/api/monitoring` routes, projected through the
  // dashboard guard so the local dashboard session can read and manage it.
  const hasErrorModel = listModelSources()?.some(model => model.name === 'Error')

  if (hasErrorModel || config.dashboard?.providers?.errors?.driver === 'hq') {
    guard(route.get('/monitoring/errors', 'Actions/Monitoring/ErrorIndexAction'))
    guard(route.get('/monitoring/errors/stats', 'Actions/Monitoring/ErrorStatsAction'))
    guard(route.get('/monitoring/errors/timeline', 'Actions/Monitoring/ErrorTimelineAction'))
    guard(route.get('/monitoring/errors/group', 'Actions/Monitoring/ErrorGroupAction'))
    guard(route.get('/monitoring/errors/{id}', 'Actions/Monitoring/ErrorShowAction'))
  }

  if (hasErrorModel) {
    guard(route.patch('/monitoring/errors/resolve', 'Actions/Monitoring/ErrorResolveAction'))
    guard(route.patch('/monitoring/errors/ignore', 'Actions/Monitoring/ErrorIgnoreAction'))
    guard(route.patch('/monitoring/errors/unresolve', 'Actions/Monitoring/ErrorUnresolveAction'))
    guard(route.delete('/monitoring/errors', 'Actions/Monitoring/ErrorDestroyAction'))
  }

  guard(route.get('/queries', 'Actions/Dashboard/Queries/QueryDashboardAction'))
  guard(route.get('/queries/{id}', 'Actions/Dashboard/Queries/QueryShowAction'))

  // Markdown blog admin — the write side of the BunPress blog that /blog
  // renders from `content/blog/*.md` (storage/framework/core/actions/src/blog.ts).
  // Backs `views/dashboard/content/blog/index.stx`.
  //
  // Every route is guarded: the writes put files on disk, and the reads expose
  // unpublished drafts. Neither belongs on an unauthenticated endpoint once the
  // dashboard is reachable off localhost.
  guard(route.get('/blog', 'Actions/Blog/BlogIndexAction'))
  guard(route.get('/blog/{slug}', 'Actions/Blog/BlogShowAction'))
  guard(route.post('/blog', 'Actions/Blog/BlogStoreAction'))
  guard(route.patch('/blog/{slug}', 'Actions/Blog/BlogUpdateAction'))
  guard(route.delete('/blog/{slug}', 'Actions/Blog/BlogDestroyAction'))

  // Email inbox — real inbound mailbox data from S3.
  //
  // Reads expose recipient/subject metadata; the mark-read endpoint mutates
  // the per-mailbox inbox.json index. Both are guarded outside local/dev
  // because they touch real mailbox state and PII.
  guard(route.get('/email/inbox', 'Actions/Dashboard/Email/InboxIndexAction'))
  guard(route.get('/email/inbox/{id}/attachments/{attachmentId}', 'Actions/Dashboard/Email/InboxAttachmentDownloadAction'))
  guard(route.get('/email/inbox/{id}', 'Actions/Dashboard/Email/InboxShowAction'))
  guard(route.get('/email/stats', 'Actions/Dashboard/Email/InboxStatsAction'))
  guard(route.get('/email/activity', 'Actions/Dashboard/Email/InboxActivityAction'))
  guard(route.get('/email/preferences', 'Actions/Dashboard/Email/InboxPreferenceShowAction'))
  guard(route.put('/email/preferences', 'Actions/Dashboard/Email/InboxPreferenceUpdateAction'))
  guard(route.post('/email/send', 'Actions/Dashboard/Email/InboxSendAction').rateLimit(20, 'minute'))
  guard(route.post('/email/read', 'Actions/Dashboard/Email/InboxMarkReadAction'))
  guard(route.post('/email/unread', 'Actions/Dashboard/Email/InboxMarkUnreadAction'))
  guard(route.delete('/email/inbox/{id}', 'Actions/Dashboard/Email/InboxDeleteAction'))

  // Malware quarantine management (Guardian P8.08, stacksjs/stacks#3330).
  // Lists refused uploads on the private quarantine disk, re-scans before
  // restoring, and permanently deletes confirmed threats.
  guard(route.get('/security/quarantine', 'Actions/Dashboard/Security/QuarantineIndexAction').cache({ private: true, noStore: true }))
  guard(route.post('/security/quarantine/{id}/restore', 'Actions/Dashboard/Security/QuarantineRestoreAction').rateLimit(15, 'minute'))
  guard(route.delete('/security/quarantine/{id}', 'Actions/Dashboard/Security/QuarantineDestroyAction'))

  // SOC 2, HIPAA, and GDPR compliance readiness & auditor evidence bundles.
  // Reuses `buddy compliance:check` and `buddy compliance:evidence` directly so
  // the Admin Panel and CLI evaluate identical controls.
  guard(route.get('/security/compliance', 'Actions/Dashboard/Security/ComplianceIndexAction').cache({ private: true, noStore: true }))
  guard(route.post('/security/compliance/evidence', 'Actions/Dashboard/Security/ComplianceEvidenceAction').rateLimit(6, 'minute'))

  // Visual Page Builder + AI generation linked directly to ./resources/views
  // and ./resources/components. Kept off DELEGABLE_DASHBOARD_API_GROUPS so
  // reading/writing repository .stx templates remains strictly admin-only.
  guard(route.get('/page-builder', 'Actions/Dashboard/Library/PageBuilderIndexAction').cache({ private: true, noStore: true }))
  guard(route.post('/page-builder/generate', 'Actions/Dashboard/Library/PageBuilderGenerateAction').rateLimit(20, 'minute'))
  guard(route.post('/page-builder/save', 'Actions/Dashboard/Library/PageBuilderSaveAction').rateLimit(30, 'minute'))
  guard(route.delete('/page-builder', 'Actions/Dashboard/Library/PageBuilderDeleteAction').rateLimit(20, 'minute'))

  // Stacks Marketplace storefront and fail-closed license authorization (#963, #3773).
  guard(route.get('/marketplace', 'Actions/Dashboard/Marketplace/MarketplaceIndexAction').cache({ private: true, noStore: true }))
  guard(route.post('/marketplace/checkout', 'Actions/Dashboard/Marketplace/MarketplaceCheckoutAction').rateLimit(15, 'minute'))
  guard(route.post('/marketplace/install', 'Actions/Dashboard/Marketplace/MarketplaceInstallAction').rateLimit(15, 'minute'))
  guard(route.post('/marketplace/verify-license', 'Actions/Dashboard/Marketplace/MarketplaceVerifyLicenseAction').rateLimit(30, 'minute'))
})
