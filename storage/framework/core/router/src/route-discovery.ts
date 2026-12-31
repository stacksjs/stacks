/**
 * Resource/singleton route registration and file/package route discovery.
 *
 * Extracted from `stacks-router.ts` and loaded lazily so programmatic API
 * servers that register routes directly never pay to parse CRUD builders or
 * filesystem route-discovery code at boot.
 */

import type { ActionPath, MiddlewareReference } from '@stacksjs/bun-router/runtime'
import { log } from '@stacksjs/logging/runtime'
import { frameworkPath, projectPath, storagePath } from '@stacksjs/path/project'
import type { ChainableRoute } from './stacks-router'

export type ResourceAction = 'index' | 'store' | 'show' | 'update' | 'destroy'
export type SingletonAction = 'create' | 'store' | 'show' | 'edit' | 'update' | 'destroy'

export interface ResourceMountOptions {
  only?: readonly ResourceAction[]
  except?: readonly ResourceAction[]
  middleware?: MiddlewareReference | MiddlewareReference[]
}

export interface SingletonMountOptions {
  only?: readonly SingletonAction[]
  except?: readonly SingletonAction[]
  creatable?: boolean
  destroyable?: boolean
  middleware?: MiddlewareReference | MiddlewareReference[]
}

export interface ResourceRouterSurface {
  get: (path: string, handler: ActionPath) => ChainableRoute
  post: (path: string, handler: ActionPath) => ChainableRoute
  put: (path: string, handler: ActionPath) => ChainableRoute
  delete: (path: string, handler: ActionPath) => ChainableRoute
  match: (methods: readonly ('GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD')[], path: string, handler: ActionPath) => ChainableRoute
  group: (options: { middleware?: MiddlewareReference | MiddlewareReference[] }, callback: () => void) => unknown
  register: (routePath: string, options?: { prefix?: string, middleware?: MiddlewareReference | MiddlewareReference[] }) => Promise<unknown>
  loadDiscoveredRoutes: () => Promise<void>
}

function normalizeResourceName(name: string): string {
  return name.replace(/^\/+|\/+$/g, '')
}

function resolveResourceHandlerBase(handler: string): string {
  const base = handler.endsWith('Action') ? handler.slice(0, -'Action'.length) : handler
  return base.startsWith('Actions/') ? base : `Actions/${base}`
}

export function mountResourceRoutes(
  router: ResourceRouterSurface,
  name: string,
  handler: string,
  options?: ResourceMountOptions,
): void {
  const actions: ResourceAction[] = ['index', 'store', 'show', 'update', 'destroy']
  const activeActions = options?.only
    ? actions.filter(a => options.only!.includes(a))
    : options?.except
      ? actions.filter(a => !options.except!.includes(a))
      : actions

  const cleanName = normalizeResourceName(name)
  const handlerBase = resolveResourceHandlerBase(handler)
  log.debug(`[router] Resource: /${cleanName} → ${handlerBase}*Action [${activeActions.join(', ')}]`)
  const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

  const registerRoutes = () => {
    for (const action of activeActions) {
      switch (action) {
        case 'index':
          router.get(`/${cleanName}`, sibling('IndexAction')).name(`${cleanName}.index`)
          break
        case 'store':
          router.post(`/${cleanName}`, sibling('StoreAction')).name(`${cleanName}.store`)
          break
        case 'show':
          router.get(`/${cleanName}/:id`, sibling('ShowAction')).name(`${cleanName}.show`)
          break
        case 'update':
          router.put(`/${cleanName}/:id`, sibling('UpdateAction')).name(`${cleanName}.update`)
          break
        case 'destroy':
          router.delete(`/${cleanName}/:id`, sibling('DestroyAction')).name(`${cleanName}.destroy`)
          break
      }
    }
  }

  if (options?.middleware)
    router.group({ middleware: options.middleware }, registerRoutes)
  else
    registerRoutes()
}

export function mountApiResourceRoutes(
  router: ResourceRouterSurface,
  name: string,
  handler: string,
  options?: ResourceMountOptions,
): void {
  const actions: ResourceAction[] = ['index', 'store', 'show', 'update', 'destroy']
  const activeActions = options?.only
    ? actions.filter(a => options.only!.includes(a))
    : options?.except
      ? actions.filter(a => !options.except!.includes(a))
      : actions

  const cleanName = normalizeResourceName(name)
  const handlerBase = resolveResourceHandlerBase(handler)
  const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

  const registerRoutes = () => {
    for (const action of activeActions) {
      switch (action) {
        case 'index':
          router.get(`/${cleanName}`, sibling('IndexAction')).name(`${cleanName}.index`)
          break
        case 'store':
          router.post(`/${cleanName}`, sibling('StoreAction')).name(`${cleanName}.store`)
          break
        case 'show':
          router.get(`/${cleanName}/:id`, sibling('ShowAction')).name(`${cleanName}.show`)
          break
        case 'update':
          router.match(['PUT', 'PATCH'], `/${cleanName}/:id`, sibling('UpdateAction')).name(`${cleanName}.update`)
          break
        case 'destroy':
          router.delete(`/${cleanName}/:id`, sibling('DestroyAction')).name(`${cleanName}.destroy`)
          break
      }
    }
  }

  if (options?.middleware)
    router.group({ middleware: options.middleware }, registerRoutes)
  else
    registerRoutes()
}

export function mountSingletonRoutes(
  router: ResourceRouterSurface,
  name: string,
  handler: string,
  options: SingletonMountOptions = {},
): void {
  const baseActions: SingletonAction[] = ['show', 'edit', 'update']
  if (options.creatable)
    baseActions.push('create', 'store')
  if (options.destroyable)
    baseActions.push('destroy')

  const activeActions = options.only
    ? baseActions.filter(a => options.only!.includes(a))
    : options.except
      ? baseActions.filter(a => !options.except!.includes(a))
      : baseActions

  const cleanName = normalizeResourceName(name)
  const handlerBase = resolveResourceHandlerBase(handler)
  const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

  const registerRoutes = () => {
    for (const action of activeActions) {
      switch (action) {
        case 'create':
          router.get(`/${cleanName}/create`, sibling('CreateAction')).name(`${cleanName}.create`)
          break
        case 'store':
          router.post(`/${cleanName}`, sibling('StoreAction')).name(`${cleanName}.store`)
          break
        case 'show':
          router.get(`/${cleanName}`, sibling('ShowAction')).name(`${cleanName}.show`)
          break
        case 'edit':
          router.get(`/${cleanName}/edit`, sibling('EditAction')).name(`${cleanName}.edit`)
          break
        case 'update':
          router.match(['PUT', 'PATCH'], `/${cleanName}`, sibling('UpdateAction')).name(`${cleanName}.update`)
          break
        case 'destroy':
          router.delete(`/${cleanName}`, sibling('DestroyAction')).name(`${cleanName}.destroy`)
          break
      }
    }
  }

  if (options.middleware)
    router.group({ middleware: options.middleware }, registerRoutes)
  else
    registerRoutes()
}

export function mountApiSingletonRoutes(
  router: ResourceRouterSurface,
  name: string,
  handler: string,
  options: SingletonMountOptions = {},
): void {
  const baseActions: SingletonAction[] = ['show', 'update']
  if (options.creatable)
    baseActions.push('store')
  if (options.destroyable)
    baseActions.push('destroy')

  const activeActions = options.only
    ? baseActions.filter(a => options.only!.includes(a))
    : options.except
      ? baseActions.filter(a => !options.except!.includes(a))
      : baseActions

  const cleanName = normalizeResourceName(name)
  const handlerBase = resolveResourceHandlerBase(handler)
  const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

  const registerRoutes = () => {
    for (const action of activeActions) {
      switch (action) {
        case 'store':
          router.post(`/${cleanName}`, sibling('StoreAction')).name(`${cleanName}.store`)
          break
        case 'show':
          router.get(`/${cleanName}`, sibling('ShowAction')).name(`${cleanName}.show`)
          break
        case 'update':
          router.match(['PUT', 'PATCH'], `/${cleanName}`, sibling('UpdateAction')).name(`${cleanName}.update`)
          break
        case 'destroy':
          router.delete(`/${cleanName}`, sibling('DestroyAction')).name(`${cleanName}.destroy`)
          break
      }
    }
  }

  if (options.middleware)
    router.group({ middleware: options.middleware }, registerRoutes)
  else
    registerRoutes()
}

export async function runImportRoutes(
  router: ResourceRouterSurface,
  assertMiddlewareResolvable: () => Promise<void>,
): Promise<void> {
  log.debug('[router] Loading user routes from registry...')

  try {
    const { appRouteRegistry, loadRoutes } = await import('./route-loader')
    await loadRoutes(await appRouteRegistry())
  }
  catch (error) {
    log.error('Failed to load route registry:', error)
    throw error
  }

  log.debug('[router] Loading ORM routes...')
  const ormRoutesPackage = '@stacksjs/orm/routes'
  let ormRoutesLoaded = false

  try {
    await import(ormRoutesPackage)
    ormRoutesLoaded = true
    log.debug(`[router] ORM routes loaded from ${ormRoutesPackage}`)
  }
  catch (error) {
    log.debug('[router] ORM routes not available from the package, trying the vendored copy\n', error)
  }

  const ormRoutesCandidates = ormRoutesLoaded
    ? []
    : [
        frameworkPath('orm/routes.ts'),
        frameworkPath('core/orm/routes.ts'),
      ]

  for (const candidate of ormRoutesCandidates) {
    try {
      if (await Bun.file(candidate).exists()) {
        await import(candidate)
        ormRoutesLoaded = true
        log.info(`[router] ORM routes loaded from the vendored copy at ${candidate}. `
          + `This file is not refreshed by upgrading @stacksjs/orm - delete it to use the package.`)
        break
      }
    }
    catch (error) {
      log.warn(`[router] ORM routes candidate failed to load, falling back to next: ${candidate}\n`, error)
    }
  }

  if (!ormRoutesLoaded)
    log.warn('[router] No ORM routes candidate loaded - model useApi endpoints are unavailable.')

  log.debug('[router] Loading discovered package routes...')

  try {
    await router.loadDiscoveredRoutes()
  }
  catch (error) {
    log.debug('Package route discovery skipped:', error)
  }

  await assertMiddlewareResolvable()
}

interface DiscoveredPackageMeta {
  routes?: string | string[]
  root?: string
  routePrefix?: string
  routeMiddleware?: NonNullable<Parameters<ResourceRouterSurface['register']>[1]>['middleware']
}

export async function runLoadDiscoveredRoutes(router: ResourceRouterSurface): Promise<void> {
  try {
    const manifestPath = storagePath('framework/discovered-packages.json')
    const file = Bun.file(manifestPath)
    if (!(await file.exists())) return

    const manifest = await file.json() as { packages?: Record<string, DiscoveredPackageMeta> } | null
    const packages = manifest?.packages
    if (!packages) return

    for (const [pkgName, meta] of Object.entries(packages)) {
      const routes = meta?.routes
      if (!routes) continue

      const routeList = Array.isArray(routes) ? routes : [routes]
      const pkgDir = meta?.root
        ? projectPath(meta.root)
        : `${projectPath('pantry')}/${pkgName}`

      for (const routeFile of routeList) {
        log.debug(`[router] Discovered route: ${pkgName} → ${routeFile}`)
        const fullPath = routeFile.startsWith('/') ? routeFile : `${pkgDir}/${routeFile}`
        const prefix = meta?.routePrefix
        const middleware = meta?.routeMiddleware

        try {
          await router.register(fullPath, { prefix, middleware })
        }
        catch (err) {
          log.warn(`Failed to load routes from package '${pkgName}': ${err}`)
        }
      }
    }
  }
  catch {
    // No manifest or failed to parse — skip silently
  }
}
