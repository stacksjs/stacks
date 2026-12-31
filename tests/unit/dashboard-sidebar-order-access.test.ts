import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'
import process from 'node:process'
import { Rbac, setRbacStore } from '@stacksjs/auth/rbac'

/**
 * Sidebar order for a dashboard viewer who is not an administrator
 * (stacksjs/stacks#3526, stacksjs/stacks#3519).
 *
 * The saved order is served by `/api/dashboard/sidebar-order`, which is
 * `guard()`ed: open on a local deployment, `auth` + `role:admin` anywhere
 * else. The layout asked for it on every page regardless, so a hosted
 * marketplace operator (signed in, admitted to the app's dashboard pages, not
 * an admin) got a 403, "User does not have any of the required roles: admin"
 * and a "Retry loading order" button in the sidebar footer, plus reorder
 * handles that could never work. The identity endpoint now says whether the
 * viewer passes that guard, and the layout asks for the order, adds the
 * handles and shows the controls only when they do. The guard is unchanged.
 */
const { dashboardCapabilities } = await import('../../storage/framework/defaults/app/Actions/Dashboard/Auth/dashboard-capabilities')
const { default: MeAction } = await import('../../storage/framework/defaults/app/Actions/Dashboard/Auth/MeAction')

const saved = { APP_ENV: process.env.APP_ENV, APP_URL: process.env.APP_URL, NODE_ENV: process.env.NODE_ENV }

function deployment(kind: 'hosted' | 'local'): void {
  process.env.APP_ENV = kind === 'hosted' ? 'production' : 'local'
  process.env.APP_URL = kind === 'hosted' ? 'https://marketplace.example.com' : 'http://127.0.0.1:3002'
}

beforeEach(() => {
  setRbacStore({
    getUserRoles: async (id: number) => id === 1
      ? [{ id: 1, name: 'admin', guard_name: 'web' }]
      : [{ id: 2, name: 'demo-operator', guard_name: 'web' }],
    getUserDirectPermissions: async () => [],
    getRolePermissions: async () => [],
  } as any)
  Rbac.flushCache()
})

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

afterAll(() => {
  setRbacStore(null as any)
  Rbac.flushCache()
})

const me = (user: Record<string, unknown> | null) => (MeAction as any).handle({ user: async () => user })

describe('who may use sidebar order', () => {
  test('on a hosted dashboard, only an administrator, as the route guard allows', () => {
    deployment('hosted')
    expect(dashboardCapabilities(['admin']).sidebarOrder).toBe(true)
    expect(dashboardCapabilities(['superadmin']).sidebarOrder).toBe(true)
    expect(dashboardCapabilities(['owner']).sidebarOrder).toBe(true)
    expect(dashboardCapabilities(['demo-operator']).sidebarOrder).toBe(false)
    expect(dashboardCapabilities([]).sidebarOrder).toBe(false)
    expect(dashboardCapabilities(null).sidebarOrder).toBe(false)
  })

  test('on a local deployment, every viewer, signed in or not, as the guard is open there', () => {
    deployment('local')
    expect(dashboardCapabilities(['demo-operator']).sidebarOrder).toBe(true)
    expect(dashboardCapabilities(null).sidebarOrder).toBe(true)
  })

  test('the identity endpoint carries the answer for each viewer', async () => {
    deployment('hosted')
    expect((await me({ id: 1, name: 'Admin', email: 'admin@example.com' })).capabilities).toEqual({ sidebarOrder: true })
    expect((await me({ id: 2, name: 'Operator', email: 'operator@example.com' })).capabilities).toEqual({ sidebarOrder: false })
    const anonymous = await me(null)
    expect(anonymous.unauthenticated).toBe(true)
    expect(anonymous.capabilities).toEqual({ sidebarOrder: false })
    deployment('local')
    expect((await me(null)).capabilities).toEqual({ sidebarOrder: true })
  })
})

describe('the dashboard shell', () => {
  const root = 'storage/framework/defaults'
  const layout = dashboardSource(resolve(root, 'views/dashboard/layouts/default.stx'), 'utf8')
  const store = dashboardSource(resolve(root, 'views/dashboard/stores/auth.ts'), 'utf8')
  const routes = dashboardSource(resolve(root, 'routes/dashboard-api.ts'), 'utf8')

  test('the store fails closed: no answer, or a failed identity request, means no sidebar order', () => {
    expect(store).toMatch(/const canOrderSidebar = derived\(\(\) => loaded\(\) && capabilities\(\)\.sidebarOrder === true\)/)
    expect(store).toContain('canOrderSidebar,')
  })

  test('the layout asks for the order and adds its handles only for a viewer who may use it', () => {
    const onMount = layout.slice(layout.indexOf('onMount(() => {'), layout.indexOf('onDestroy(() => {'))
    expect(onMount).not.toContain('sidebarOrder.load()')
    expect(onMount).not.toContain('sidebarOrder.attach()')
    const start = layout.slice(layout.indexOf('function startSidebarOrder()'))
    expect(start.slice(0, start.indexOf('\n}\n'))).toMatch(/if \(!allowed \|\| !mounted \|\| sidebarOrderStarted\)\s*return/)
    expect(layout).toMatch(/const allowed = auth\.canOrderSidebar\(\)/)
  })

  test('the reorder controls render only for that viewer', () => {
    expect(layout).toMatch(/<div :if="auth\.canOrderSidebar\(\)"[^>]*data-sidebar-order-controls/)
  })

  test('the routes keep their guard', () => {
    expect(routes).toContain("guard(route.get('/sidebar-order', 'Actions/Dashboard/Settings/SidebarOrderShowAction'))")
    expect(routes).toContain("guard(route.put('/sidebar-order', 'Actions/Dashboard/Settings/SidebarOrderUpdateAction'))")
    expect(routes).toContain('r.middleware(DASHBOARD_ADMIN_ROLE_MIDDLEWARE as MiddlewareReference)')
  })
})
