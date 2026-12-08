import { isLocalDeployment } from '@stacksjs/env'
import { DASHBOARD_ADMIN_ROLES } from '../dashboard-response'

/**
 * What the dashboard shell may offer this viewer of its own features.
 *
 * Each answer follows the guard on the route that serves the feature, so the
 * shell never offers what its request would be refused. Sidebar order is
 * served by `/api/dashboard/sidebar-order`, which `routes/dashboard-api.ts`
 * wraps in `guard()`: open on a local deployment, `auth` + admin role
 * anywhere else. A hosted viewer admitted to an application's own dashboard
 * pages without an admin role got a 403 and a retry button in the sidebar
 * footer on every page (stacksjs/stacks#3526, stacksjs/stacks#3519).
 */
export interface DashboardCapabilities {
  sidebarOrder: boolean
}

/** `roles` is null for a viewer who is not signed in. */
export function dashboardCapabilities(roles: readonly string[] | null): DashboardCapabilities {
  return {
    sidebarOrder: isLocalDeployment() || Boolean(roles?.some(role => (DASHBOARD_ADMIN_ROLES as readonly string[]).includes(String(role).trim().toLowerCase()))),
  }
}
