/** Server-side exposure boundary for the generic dashboard model surfaces. */
import type { DashboardModelOptions } from '@stacksjs/types'
import type { ModelSource } from '@stacksjs/database/model-sources'
import { listModelSources } from '@stacksjs/database/model-sources'
import { config } from '@stacksjs/config'
import { isLocalDeployment } from '@stacksjs/env'
import { getCurrentRequest } from '@stacksjs/router'
import { loadModelIfExists } from './data'
import { listsDashboardModel, resolveDashboardPages } from './pages'

/** Omission preserves the existing dashboard exposure. `enabled` only controls navigation. */
export function hasDashboardModelAccess(Model: { dashboard?: DashboardModelOptions } | null | undefined): boolean {
  return Model?.dashboard?.access !== false
}

/** Apply the caller-specific policy after reading any shared model metadata. */
export async function canAccessDashboardModel(Model: { dashboard?: DashboardModelOptions } | null | undefined): Promise<boolean> {
  if (!Model || !hasDashboardModelAccess(Model))
    return false

  const dashboard = Model.dashboard
  if (isLocalDeployment() || dashboard?.enforce === false || !Array.isArray(dashboard?.roles))
    return true

  const roles = dashboard.roles.filter(role => typeof role === 'string').map(role => role.trim()).filter(Boolean)
  if (!roles.length)
    return false

  const { authenticatedUser } = await import('@stacksjs/auth/middleware')
  const user = await authenticatedUser(getCurrentRequest())
  if (!user)
    return false

  const { hasAnyRole } = await import('@stacksjs/auth/rbac')
  return hasAnyRole(user, roles)
}

/**
 * The models in the app's schema, for {@link resolveDashboardModel}. Read
 * once by a caller that resolves many models and handed to each call, so a
 * page of 110 models lists the model directories once and not 110 times.
 */
export function dashboardModelSources(): ModelSource[] {
  return listModelSources() ?? []
}

/**
 * Resolve metadata without binding a process-wide cache to the current viewer's roles.
 *
 * `sources` is {@link dashboardModelSources}, from a caller that already has
 * it. Without it the directories are listed here: reads only. This used to
 * ask the migration generator's `resolveModelSources`, which rebuilds its
 * staging directory on every call, about 11ms of blocking file writes per
 * model resolved.
 */
export async function resolveDashboardModelDefinition(name: string, candidate?: any, sources: readonly ModelSource[] = dashboardModelSources()): Promise<any | null> {
  // A panel made of named pages reads no model but theirs, whoever asks.
  if (!listsDashboardModel(name, resolveDashboardPages(config.dashboard)))
    return null

  // App-owned definitions retain their native ORM and dashboard access even
  // when a same-named framework feature exports a disabled proxy.
  const source = sources.find(model => model.name === name)

  if (source && source.origin !== 'framework') {
    const Model = candidate ?? await loadModelIfExists(name)
    return Model && hasDashboardModelAccess(Model) ? Model : null
  }

  const injected = (globalThis as Record<string, any>)[name]
  // A model whose feature is off is still the ORM's export, as a proxy that
  // throws on `.where` (#2928). `in` asks it without the throw, and a feature
  // that is off keeps its models out of the dashboard as it does the sidebar.
  // Compared to the ORM's own export so a built-in global the ORM leaves in
  // place, like `Request`, still resolves through its model file.
  if (injected && injected === (await import('@stacksjs/orm') as Record<string, unknown>)[name] && !('where' in injected))
    return null

  const Model = (injected && typeof injected.where === 'function') ? injected : (candidate ?? await loadModelIfExists(name))
  return Model && hasDashboardModelAccess(Model) ? Model : null
}

export async function resolveDashboardModel(name: string, candidate?: any, sources?: readonly ModelSource[]): Promise<any | null> {
  const Model = await resolveDashboardModelDefinition(name, candidate, sources)
  return await canAccessDashboardModel(Model) ? Model : null
}
