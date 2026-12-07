import type { ResponseStatus } from '@stacksjs/bun-router'
import type { RequestInstance } from '@stacksjs/types'
import { hasAnyRole } from '@stacksjs/auth'
import { isLocalDeployment } from '@stacksjs/env'
import { response } from '@stacksjs/router'

export const DASHBOARD_ADMIN_ROLES = ['admin', 'superadmin', 'super-admin', 'owner'] as const
export const DASHBOARD_ADMIN_ROLE_MIDDLEWARE = `role:${DASHBOARD_ADMIN_ROLES.join(',')}` as const

/**
 * Defense-in-depth admin gate for high-privilege operational actions
 * (reading/writing `.env`, editing `cloud/deploy-script.ts`, spawning
 * `buddy deploy`, scaffolding files in `resources/`).
 *
 * In local development, the single local developer passes straight through.
 * Outside local deployments, any signed-in non-admin user is refused with 403
 * even if the app did not add a custom `dashboard.access` override.
 */
export async function requireDashboardAdmin(request: RequestInstance): Promise<Response | null> {
  if (isLocalDeployment())
    return null

  const user = await request.user()
  if (!user)
    return response.json({ message: 'Authentication required.' }, 401)

  if (!(await hasAnyRole(user, [...DASHBOARD_ADMIN_ROLES])))
    return response.json({ message: 'Administrator role required.' }, 403)

  return null
}

/**
 * The feature whose models this error says were never loaded, if it is the
 * ORM's `ModelUnavailableError` for a feature that is off.
 */
function disabledFeature(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== 'ModelUnavailableError')
    return undefined
  const feature = (error as Error & { feature?: unknown }).feature
  return typeof feature === 'string' && feature ? feature : undefined
}

export function dashboardOperationalError(
  error: unknown,
  message: string,
  action: string,
  status: ResponseStatus = 503,
): Response {
  // A page whose feature is off is not an outage, and saying "could not be
  // read" sent people looking at their database (stacksjs/stacks#3184).
  const feature = disabledFeature(error)
  if (feature) {
    console.warn(`[dashboard/api] ${action}: the '${feature}' feature is off`)
    return response.json({
      message: `${feature.charAt(0).toUpperCase()}${feature.slice(1)} is turned off for this app, so this page has no data. Set \`enabled: true\` in config/${feature}.ts to use it.`,
    }, 404)
  }
  console.error(`[dashboard/api] ${action} failed:`, error)
  return response.json({ message }, status)
}

export function dashboardOperationalIssue(error: unknown, message: string, action: string): string {
  console.error(`[dashboard/api] ${action} failed:`, error)
  return message
}
