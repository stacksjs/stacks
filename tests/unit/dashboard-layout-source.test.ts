import { describe, expect, test } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'
import { webSidebarRoleMap } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'

const layoutSource = dashboardSource(
  resolve('storage/framework/defaults/views/dashboard/layouts/default.stx'),
  'utf8',
)
const guestLayoutSource = dashboardSource(
  resolve('storage/framework/defaults/views/dashboard/layouts/guest.stx'),
  'utf8',
)
const notFoundSource = dashboardSource(
  resolve('storage/framework/defaults/resources/components/Dashboard/NotFoundDashboard.stx'),
  'utf8',
)

/** STX expands this declarative contract into the synchronous pre-paint guard. */
const BOOTSTRAP = /@appearanceBootstrap\(\{[\s\S]*?\n\}\)/
const bootstrap = layoutSource.match(BOOTSTRAP)?.[0] ?? ''

describe('dashboard layout client architecture', () => {
  test('filters every copy of a pinned model in both sidebar panes when roles change', () => {
    const filter = layoutSource.match(/function applyRoleFilter\(\) \{[\s\S]*?\n\}/)?.[0]
    expect(filter).toBeDefined()
    const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(filter!)
    const apply = new Function('auth', 'sidebarPanes', 'sidebarRoles', `${js}\napplyRoleFilter()`)
    const row = (itemId: string) => ({ dataset: { itemId }, style: { display: '' } })
    const panes = [0, 1].map(() => {
      const rows = [row('models-bag'), row('orders'), row('models-bag')]
      return { querySelectorAll: () => rows }
    })
    const roles = webSidebarRoleMap([{ id: 'data', label: 'Data', items: [
      { id: 'models-bag', label: 'Bags', icon: '', iconColor: '', roles: ['admin'] },
      { id: 'models-bag', label: 'All bags', icon: '', iconColor: '' },
    ] }])

    for (const role of ['demo-operator', 'admin', 'demo-operator']) {
      apply({ roles: () => [role], isLocalViewer: () => false }, () => panes, roles)
      const display = role === 'admin' ? '' : 'none'
      for (const pane of panes)
        expect(pane.querySelectorAll().map(item => item.style.display)).toEqual([display, '', display])
    }
  })

  test('gives guest pages a semantic SPA navigation container', () => {
    expect(guestLayoutSource).toStartWith('<!DOCTYPE html>')
    expect(guestLayoutSource).toContain('<main data-stx-content>')
    expect(guestLayoutSource).toContain('@yield(\'content\')')
  })

  test('leaves the traffic lights to the platform', () => {
    // The window's buttons are AppKit's in every Craft window that is not
    // frameless. The sidebar header draws none and reserves whatever room the
    // host says they need — which is nothing in a browser, and nothing in a
    // window that keeps them in a titlebar of their own.
    expect(layoutSource).toContain('<SidebarHeader windowControls="native">')
    expect(layoutSource).not.toContain('showWindowControls')
  })

  test('the bar names the page from its sidebar row, or by its own title when no row lists it', () => {
    expect(layoutSource).toContain('data-dashboard-page-crumb')
    expect(layoutSource).toContain("pane.ownerDocument.title)")
    expect(layoutSource).toContain("label: item?.dataset.label ?? title.replace(/^Dashboard - /, '')")
  })

  test('renders the sidebar once and lends it to the mobile drawer', () => {
    // A second Sidebar for the drawer rendered all its rows again on every
    // page and doubled each page's first render (stacksjs/stacks#3177).
    expect(layoutSource.match(/<Sidebar\s/g)?.length).toBe(1)
    expect(layoutSource.match(/<SidebarHeader\s/g)?.length).toBe(1)
    expect(layoutSource).toContain('<MobileSidebar :pageTitle="currentPage().label" @open="showSidebarInDrawer()" @close="returnSidebarFromDrawer()">')
    // The component wrapper moves, not just the pane: the layout's itemClick
    // listener is on the wrapper, so a bare pane never navigated.
    expect(layoutSource).toContain("pane?.closest<HTMLElement>('[data-stx-component-wrapper]')")
  })

  test('returns missing dashboard routes to the canonical home route', () => {
    expect(notFoundSource).toContain('<Button tag="a" href="/">')
    expect(notFoundSource).toContain('<StxLink to="/"')
    expect(notFoundSource).not.toContain('href="/dashboard"')
    expect(notFoundSource).not.toContain('to="/dashboard"')
  })

  test('declares light and dark dashboard favicons in both shells', () => {
    for (const source of [layoutSource, guestLayoutSource]) {
      expect(source).toContain('href="/images/logos/favicon.svg"')
      expect(source).toContain('href="/images/logos/favicon-dark.svg"')
      expect(source).toContain('media="(prefers-color-scheme: dark)"')
    }
  })

  test('uses STX lifecycle and component events for sidebar navigation', () => {
    expect(layoutSource).toContain('useEventListener(\'stx:navigate\'')
    expect(layoutSource).toContain('onMount(() =>')
    expect(layoutSource).toContain('@itemClick="handleSidebarItemClick($event)"')
    expect(layoutSource).toContain('ensureCraftNativeSidebarMarker()')
    expect(layoutSource).toContain('data-dashboard-web-sidebar')
  })

  test('gives every native select the shared chevron, clear of the border', () => {
    // The browser's own arrow sat flush against the right edge. One rule
    // draws UI Select's glyph on every other single select, inset like UI
    // Select's; UI Select opts out because it renders the icon itself.
    const rule = layoutSource.slice(layoutSource.indexOf('select:not([multiple])'))
    expect(rule.startsWith('select:not([multiple]):not([size]):not([data-ui-select]) {')).toBe(true)
    const body = rule.slice(0, rule.indexOf('}'))
    expect(body).toContain('appearance: none;')
    expect(body).toContain("d='M18 9s-4.419 6-6 6s-6-6-6-6'")
    expect(body).toContain('background-position: right 0.5rem center;')
    expect(body).toContain('padding-right: 2rem;')

    const select = dashboardSource(resolve('storage/framework/defaults/resources/components/Dashboard/UI/Select.stx'), 'utf8')
    expect(select).toMatch(/<select\s+data-ui-select\b/)
    expect(select).toContain('i-hugeicons-arrow-down-01')
  })

  test('takes shell, overlay, and appearance timing from the shared motion properties', () => {
    const files = [
      'views/dashboard/layouts/default.stx',
      'styles/dashboard-theme.css',
      'resources/components/Dashboard/UI/Modal.stx',
      'resources/components/Dashboard/UI/Drawer.stx',
      'resources/components/Dashboard/Settings/DashboardSidebarStylePicker.stx',
    ]

    for (const file of files) {
      const source = dashboardSource(resolve('storage/framework/defaults', file), 'utf8')
      const declarations = [...source.matchAll(/(?:^|[;{])\s*(?:transition|animation)(?:-duration)?:\s*([^;{}]+);/gm)]
        .map(match => match[1]!.trim())
        .filter(value => value !== 'none')
      expect(declarations.length).toBeGreaterThan(0)

      for (const value of declarations) {
        // Ignore the standalone component's fallbacks. A time outside the
        // shared property would make this declaration ignore Off.
        const shared = /var\(--dashboard-motion-[\w-]+(?:,\s*(?:[\w.]+|cubic-bezier\([^()]*\)))?\)/g
        expect(value, `${file}: ${value}`).toMatch(shared)
        expect(value.replace(shared, ''), `${file}: ${value}`).not.toMatch(/\d+(?:\.\d+)?m?s\b/)
      }
    }
  })

  test('contains wide page content inside the dashboard shell', () => {
    expect(layoutSource).toMatch(/\[data-stx-content\] \{[^}]*?overflow-x: clip;/)
  })

  test('keeps the sticky header measured from the window, under the phone bar', () => {
    // A scroll container here would take over the header's `top-14`, and push
    // the impersonation banner a bar's height down over the page title. Only
    // the pane's own rule: floating desktop layouts scroll inside the pane.
    expect(layoutSource).not.toMatch(/^\[data-stx-content\] \{[^}]*?overflow(?:-[xy])?: (?:hidden|auto|scroll)/m)
    expect(layoutSource).toContain('sticky top-14 z-40 lg:top-0')
  })

  test('does not carry the legacy raw browser wiring', () => {
    expect(layoutSource.match(/^<script\b[^>]*>$/gm)).toEqual([
      '<script server>',
      '<script client>',
    ])
    expect(layoutSource).not.toContain('document.')
    expect(layoutSource).not.toContain('window.')
    expect(layoutSource).not.toMatch(/\bvar\s+/)
    expect(layoutSource).not.toContain('__sidebarWired')
    expect(layoutSource).toContain('i-hugeicons-cancel-01')
    expect(layoutSource).not.toContain('<svg')
  })

  test('uses the native STX pre-paint appearance contract', () => {
    expect(bootstrap).not.toBe('')
    expect(layoutSource.indexOf(bootstrap)).toBeLessThan(layoutSource.indexOf('<style>'))
    expect(bootstrap).toContain('stacks-dashboard-appearance')
    expect(bootstrap).toContain("key: 'sidebarStyle'")
    expect(bootstrap).toContain("attribute: 'appearance'")
    expect(bootstrap).toContain("allowed: ['macos', 'arc']")
    expect(bootstrap).toContain("default: 'macos'")
    expect(bootstrap).toContain("key: 'colorMode'")
    expect(bootstrap).toContain("attribute: 'color-mode'")
    expect(bootstrap).toContain("default: 'system'")
  })

  test('bridges appearance navigation metadata into the client controller explicitly', () => {
    const appearance = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Settings/AppearanceSettingsDashboard.stx'),
      'utf8',
    )

    expect(appearance).toContain('export const navSections = buildWebSidebarSections()')
    expect(appearance).toContain('const sections = {{ navSections }}')
    expect(appearance).not.toContain('const sections = navSections')
  })

  // The server-to-client bridge serializes what the server block publishes.
  // The map was published as JSON.stringify(...), so it arrived as the JSON
  // TEXT; Object.entries over a string yields index/character pairs, and
  // `required.some` threw for every signed-in viewer before the filter ran
  // (stacksjs/campushq vendored that copy). This runs the layout's own
  // initializer and the client's iteration over what the bridge delivers.
  test('publishes the sidebar role map as a map the client can iterate', () => {
    const server = layoutSource.match(/<script server>([\s\S]*?)<\/script>/)?.[1] ?? ''
    const initializer = server.match(/export const sidebarRoleMap\b[^=]*=\s*(webSidebarRoleMap\(sidebarSections\))/)?.[1]
    expect(initializer).toBeDefined()

    const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(`export default (sidebarSections, webSidebarRoleMap) => (${initializer})`)
    // eslint-disable-next-line no-new-func
    const build = new Function(`${js.replace('export default', 'return')}`)() as (sections: unknown, roleMap: typeof webSidebarRoleMap) => unknown
    const sections = [
      { items: [{ id: 'users', roles: ['admin'] }, { id: 'home' }, { id: 'logs', roles: [] }] },
      { items: [{ id: 'deploys', roles: ['admin', 'dev'] }] },
    ]

    const received = JSON.parse(JSON.stringify(build(sections, webSidebarRoleMap))) as unknown
    expect(typeof received).toBe('object')
    expect(received).toEqual({ users: ['admin'], deploys: ['admin', 'dev'] })

    const roleList = ['dev']
    const allowed = Object.entries(received as Record<string, string[]>)
      .map(([itemId, required]) => [itemId, required.some(role => roleList.includes(role))])
    expect(allowed).toEqual([['users', false], ['deploys', true]])

    // Declared, so `typecheck:views` types the client's view of it.
    // One declaration, and the map and the sections it is built from are both
    // in it, whatever else the layout has come to publish beside them.
    const payloads = [...server.matchAll(/defineClientPayload\(\{([^}]*)\}\)/g)]
    expect(payloads).toHaveLength(1)
    const published = payloads[0]![1]!.split(',').map(name => name.trim())
    expect(published).toContain('sidebarRoleMap')
    expect(published).toContain('sidebarSections')
  })
})
