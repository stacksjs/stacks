import { enterRequestScope } from '@stacksjs/config'
import { addTranslations } from '@stacksjs/i18n'
import { describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { categorizeModel } from '../../storage/framework/core/actions/src/dev/dashboard-utils'
import { resolveDashboardProjectName } from '../../storage/framework/defaults/resources/functions/dashboard/project-switcher'
import { activeDashboardSection, buildDashboardSectionHubs, canSeeDashboardCard } from '../../storage/framework/defaults/resources/functions/dashboard/section-navigation'
import {
  DEFAULT_TOGGLES,
  DISCOVERED_MANIFEST_PATH,
  LEGACY_DISCOVERED_MANIFEST_PATH,
  buildNavSections,
  buildWebSidebarSections,
  filterSchemaNavSections,
  groupRelatedModelItems,
  loadDiscoveredManifest,
  parseDiscoveredManifest,
  webSidebarRoleMap,
} from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'

it('section indexes keep nested destinations and their inherited role gates', () => {
  const icon = 'i-f7-table'
  const [hub] = buildDashboardSectionHubs([
    { id: 'top', label: '', items: [{ id: 'home', label: 'Home', icon, iconColor: 'blue', href: '/' }] },
    {
      id: 'data',
      label: 'Data',
      items: [{
        id: 'models',
        label: 'Models',
        icon,
        iconColor: 'blue',
        roles: ['admin', 'manager'],
        children: [{ id: 'accounts', label: 'Accounts', icon, iconColor: 'blue', roles: ['billing'], href: '/models/account' }],
      }],
    },
  ])
  expect(hub?.href).toBe('/sections/data')
  expect(hub?.destinations.map(card => card.href)).toEqual(['/models/account'])
  expect(canSeeDashboardCard(hub!, ['billing'], false)).toBe(false)
  expect(canSeeDashboardCard(hub!, ['manager', 'billing'], false)).toBe(true)
  expect(activeDashboardSection([hub!], '/models/account/1')).toBe('data')
  expect(activeDashboardSection([hub!], '/models/accounting')).toBeUndefined()
})

describe('dashboard sidebar data', () => {
  it('uses optional sidebar overrides without hiding missing required translations', () => {
    const request = enterRequestScope(new Request('http://localhost/'))
    const defaults = buildWebSidebarSections()
    const section = defaults.find(row => row.label && !row.id.startsWith('app-nav-'))!
    addTranslations('qaa', { dashboard: { nav: { home: 'Start' }, sections: { [section.id]: 'Workspace' } } })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      request.locale = 'qaa-GB'
      const localized = buildWebSidebarSections()
      expect(localized[0]?.items[0]?.label).toBe('Start')
      const translated = localized.find(row => row.id === section.id)
      expect(translated?.label).toBe('Workspace')
      expect(translated?.items).toEqual(section.items)
      expect(warn.mock.calls.filter(([message]) => String(message).includes('[i18n] Missing translation'))).toHaveLength(0)
      const app = buildNavSections([], DEFAULT_TOGGLES, [{
        title: 'Operations',
        items: [{ label: 'Orders', labelKey: 'dashboard.required.unknown', href: '/orders' }],
      }])
      expect(app[0]?.[2][0]?.text).toBe('Orders')
      expect(warn).toHaveBeenCalledWith('[i18n] Missing translation: "dashboard.required.unknown" for locale "qaa-GB"')
    }
    finally {
      delete request.locale
      warn.mockRestore()
    }
  })

  it('shows operational links only when their private backing models are in the native schema', () => {
    const sections = buildNavSections([])
    const links = (models: string[]) => filterSchemaNavSections(sections, models).flatMap(([, , items]) => items.map(item => item.to))
    const scoped = links(['Error', 'Job', 'FailedJob', 'QueueWorker'])
    expect(scoped).toContain('/errors')
    expect(scoped).toContain('/jobs')
    expect(scoped).toContain('/queue')
    expect(scoped).not.toContain('/requests')
    expect(scoped).not.toContain('/logs')
    expect(scoped).not.toContain('/kanban')
    expect(scoped).not.toContain('/management/permissions')
    expect(links(['Request', 'Log', 'Role', 'Permission'])).toContain('/management/permissions')
    expect(filterSchemaNavSections(sections)).toBe(sections)
    expect(filterSchemaNavSections([['app-nav-0', 'App', [{ to: '/requests', text: 'My requests', icon: 'api' }]]], [])).toHaveLength(1)
  })

  it('maps discovered models through native sidebar metadata', () => {
    const sections = buildNavSections([
      {
        id: 'audit-log',
        name: 'AuditLog',
        category: 'data',
        dashboard: {
          label: 'Audit Trail',
          icon: 'log',
          roles: ['admin'],
        },
      },
    ])
    const dataItems = sections.find(([id]) => id === 'data')?.[2] ?? []
    const modelRows = dataItems.filter(item => item.id === 'models' || item.id === 'models-more' || item.to === '/models')
    expect(modelRows).toHaveLength(1)
    expect(modelRows[0]).toMatchObject({ id: 'models', text: 'All Models', to: '/models', expanded: false })
    const auditItem = modelRows[0]?.children?.find(item => item.to === '/models/audit-log')

    expect(auditItem).toEqual({
      to: '/models/audit-log',
      icon: 'log',
      text: 'Audit Trail',
      roles: ['admin'],
    })
  })

  it('pins only highlighted models in numeric order and collapses the remainder', () => {
    const models = [
      { id: 'z', name: 'Zebra', category: 'userland' as const, dashboard: { highlight: 1 } },
      { id: 'b', name: 'Beta', category: 'userland' as const },
      { id: 'a', name: 'Alpha', category: 'userland' as const, dashboard: { highlight: 5 } },
      { id: 'c', name: 'Charlie', category: 'userland' as const, dashboard: { highlight: true } },
      { id: 'private', name: 'Private', category: 'userland' as const, dashboard: { highlight: true, access: false } },
      { id: 'hidden', name: 'Hidden', category: 'userland' as const, dashboard: { enabled: false } },
    ]
    const items = buildNavSections(models).find(([id]) => id === 'data')![2]
    expect(items.filter(item => item.to.startsWith('/models/')).map(item => item.to)).toEqual(['/models/z', '/models/a', '/models/c'])
    const modelsRow = items.find(item => item.id === 'models')!
    expect(modelsRow.expanded).toBe(false)
    expect(modelsRow.children?.map(item => item.to)).toEqual(['/models/b'])
    const allPinned = buildNavSections(models.filter(model => model.dashboard?.highlight)).find(([id]) => id === 'data')![2]
    expect(allPinned.find(item => item.id === 'models')).toEqual({ id: 'models', to: '/models', icon: 'table', text: 'All Models' })
  })

  it('keeps model links in the disclosure when the registry is disabled', () => {
    const toggles = { ...DEFAULT_TOGGLES, data: { ...DEFAULT_TOGGLES.data, allModels: false } }
    const dataItems = (models: Parameters<typeof buildNavSections>[0]) => buildNavSections(models, toggles).find(([id]) => id === 'data')![2]
    const item = dataItems([{ id: 'post', name: 'Post', category: 'userland' }]).find(row => row.id === 'models')
    expect(item).toMatchObject({ text: 'All Models', to: '', expanded: false, children: [{ to: '/models/post' }] })
    expect(dataItems([]).some(row => row.id === 'models')).toBe(false)
  })

  it('inherits the models route roles for discovered links across dashboard sections', () => {
    const manifest = parseDiscoveredManifest(JSON.stringify({
      sections: DEFAULT_TOGGLES,
      models: [
        { id: 'courier', name: 'Courier', category: 'userland', dashboard: { highlight: true } },
        { id: 'partner', name: 'Partner', category: 'userland' },
        { id: 'settlement', name: 'Settlement', category: 'commerce' },
        { id: 'restricted', name: 'Restricted', category: 'data', dashboard: { roles: ['admin'] } },
      ],
    }))
    const roles = ['admin', 'manager']
    const sections = buildNavSections(manifest.models, DEFAULT_TOGGLES, [], roles)
    const data = sections.find(([id]) => id === 'data')![2]
    const models = data.find(item => item.id === 'models')!
    expect(models.roles).toEqual(roles)
    expect(data.find(item => item.to === '/models/courier')?.roles).toEqual(roles)
    expect(models.children?.find(item => item.to === '/models/partner')?.roles).toEqual(roles)
    expect(models.children?.find(item => item.to === '/models/restricted')?.roles).toEqual(['admin'])
    const commerce = sections.find(([id]) => id === 'commerce')![2]
    expect(commerce.find(item => item.to === '/models/settlement')?.roles).toEqual(roles)
    expect(data.find(item => item.to === '/data/users')?.roles).toBeUndefined()
    expect(manifest.models.find(model => model.id === 'partner')?.dashboard?.roles).toBeUndefined()
  })

  it('retains role gates on nested model rows', () => {
    expect(webSidebarRoleMap([{ id: 'data', label: 'Data', items: [{ id: 'models', label: 'All Models', icon: '', iconColor: '', children: [{ id: 'models-private', label: 'Restricted', icon: '', iconColor: '', roles: ['admin'] }] }] }]))
      .toEqual({ 'models-private': ['admin'] })
  })

  it('shows a highlighted app model when its incompatible built-in page is disabled', () => {
    const user = { id: 'user', name: 'User', category: 'userland' as const, hasDedicatedPage: true, dashboard: { highlight: 1 } }
    const links = (users: boolean) => buildNavSections([user], { ...DEFAULT_TOGGLES, data: { ...DEFAULT_TOGGLES.data, users } }).find(([id]) => id === 'data')![2].map(item => item.to)
    expect(links(false)).toContain('/models/user')
    expect(links(true)).toContain('/data/users')
    expect(links(true)).not.toContain('/models/user')
  })

  it('returns component data without serialized markup', () => {
    const sections = buildWebSidebarSections()
    const serialized = JSON.stringify(sections)

    expect(sections[0]?.items[0]?.href).toBe('/')
    expect(serialized).not.toContain('<svg')
    expect(serialized).not.toContain('onclick=')
    expect(serialized).not.toContain('sidebar-link')
  })

  // stacksjs/stacks#3183: the Commerce section was hidden when commerce is off,
  // but Analytics still linked to its sales page, which could only 503.
  it('offers commerce analytics only with the commerce section', () => {
    const analyticsLinks = (commerce: boolean) => (buildNavSections([], { ...DEFAULT_TOGGLES, commerce })
      .find(([id]) => id === 'analytics')?.[2] ?? []).map(item => item.to)

    expect(analyticsLinks(true)).toContain('/analytics/commerce/sales')
    expect(analyticsLinks(true)).toContain('/analytics/commerce/web')
    expect(analyticsLinks(false)).not.toContain('/analytics/commerce/sales')
    expect(analyticsLinks(false)).not.toContain('/analytics/commerce/web')
    expect(analyticsLinks(false)).toContain('/analytics/marketing')
  })

  // stacksjs/stacks#3186: Marketing's Reviews page reads commerce product reviews.
  it('offers marketing reviews only with the commerce section', () => {
    const marketingLinks = (commerce: boolean) => (buildNavSections([], { ...DEFAULT_TOGGLES, commerce })
      .find(([id]) => id === 'marketing')?.[2] ?? []).map(item => item.to)

    expect(marketingLinks(true)).toContain('/marketing/reviews')
    expect(marketingLinks(false)).not.toContain('/marketing/reviews')
    expect(marketingLinks(true)).toContain('/marketing/abandoned-carts')
    expect(marketingLinks(false)).not.toContain('/marketing/abandoned-carts')
  })

  // Settings used to be listed twice: once in Utilities beside Appearance and
  // Mail Settings, and again in a trailing unlabelled section that pinned it
  // to the bottom the way macOS does. Two rows, two clicks apart, same page.
  it('lists Settings once, in Utilities', () => {
    const sections = buildWebSidebarSections()
    const settings = sections.flatMap(section =>
      section.items.filter(item => item.href === '/settings').map(item => [section.id, item.label] as const),
    )

    expect(settings).toEqual([['utilities', 'Settings']])
  })

  it('links the component library through its non-conflicting route', () => {
    const library = buildNavSections().find(([id]) => id === 'library')?.[2] ?? []

    expect(library).toContainEqual({
      to: '/library/components',
      icon: 'layout-table-01',
      text: 'Components',
    })
    expect(library.some(item => item.to === '/components')).toBe(false)
  })

  it('makes the persisted analytics overview directly navigable', () => {
    const analytics = buildNavSections().find(([id]) => id === 'analytics')?.[2] ?? []

    expect(analytics[0]).toEqual({
      to: '/analytics',
      icon: 'dashboard',
      text: 'Overview',
    })
  })

  it('gates optional CI navigation to dev-capable viewers', () => {
    const management = buildNavSections([], { ...DEFAULT_TOGGLES, ci: true })
      .find(([id]) => id === 'management')?.[2] ?? []

    expect(management).toContainEqual({
      to: '/ci',
      icon: 'check-circle',
      text: 'CI',
      roles: ['dev'],
    })
  })

  it('deeply defaults unspecified manifest data toggles', () => {
    const manifest = parseDiscoveredManifest(JSON.stringify({
      models: [],
      sections: {
        data: {
          subscribers: false,
        },
      },
    }))

    expect(manifest.sections.data).toEqual({
      dashboard: true,
      activity: true,
      users: true,
      teams: true,
      subscribers: false,
      allModels: true,
    })
  })

  it('reports malformed generated manifests', () => {
    expect(() => parseDiscoveredManifest('{')).toThrow('invalid JSON')
    expect(() => parseDiscoveredManifest(JSON.stringify([]))).toThrow('manifest must be an object')
    expect(() => parseDiscoveredManifest(JSON.stringify({
      models: [],
      sections: { library: 'false' },
    }))).toThrow('manifest sections.library must be a boolean')
  })
})

/**
 * The manifest is generated per app from its own models and its
 * `config/dashboard.ts` section toggles. It used to be written into
 * `storage/framework/defaults/`, which is the vendored framework tree and is
 * tracked, so every app that ran `buddy dev --dashboard` dirtied a file it
 * does not own, and flipping a dashboard section toggle rewrote it.
 */
describe('discovered-models manifest location', () => {
  const payload = JSON.stringify({
    models: [{ id: 'users', name: 'User' }],
    sections: DEFAULT_TOGGLES,
    nav: [],
  })

  /** A throwaway project root with a manifest at `rel`. */
  function project(rel: string | null): string {
    const dir = mkdtempSync(join(tmpdir(), 'sidebar-manifest-'))
    if (rel !== null) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), payload)
    }
    return dir
  }

  function loadFrom(dir: string): ReturnType<typeof loadDiscoveredManifest> {
    const cwd = process.cwd()
    process.chdir(dir)
    try {
      return loadDiscoveredManifest()
    }
    finally {
      process.chdir(cwd)
    }
  }

  it('writes and reads under storage/framework/runtime, which is gitignored', () => {
    expect(DISCOVERED_MANIFEST_PATH).toBe('storage/framework/runtime/dashboard/.discovered-models.json')
    expect(DISCOVERED_MANIFEST_PATH.startsWith('storage/framework/runtime/')).toBe(true)

    const dir = project(DISCOVERED_MANIFEST_PATH)
    try {
      expect(loadFrom(dir).models).toEqual([{ id: 'users', name: 'User' }])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('still reads the legacy defaults path, so an upgrade keeps its sidebar', () => {
    const dir = project(LEGACY_DISCOVERED_MANIFEST_PATH)
    try {
      expect(loadFrom(dir).models).toEqual([{ id: 'users', name: 'User' }])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prefers the runtime path when both exist', () => {
    const dir = project(DISCOVERED_MANIFEST_PATH)
    try {
      mkdirSync(dirname(join(dir, LEGACY_DISCOVERED_MANIFEST_PATH)), { recursive: true })
      writeFileSync(
        join(dir, LEGACY_DISCOVERED_MANIFEST_PATH),
        JSON.stringify({ models: [{ id: 'stale', name: 'Stale' }], sections: DEFAULT_TOGGLES, nav: [] }),
      )
      expect(loadFrom(dir).models).toEqual([{ id: 'users', name: 'User' }])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to an empty payload when neither path has one', () => {
    const dir = project(null)
    try {
      const manifest = loadFrom(dir)
      expect(manifest.models).toEqual([])
      expect(manifest.sections).toEqual(DEFAULT_TOGGLES)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


it('private models do not leave broken links in the sidebar', () => {
  const sections = buildNavSections([{ id: 'private-record', name: 'PrivateRecord', category: 'userland', dashboard: { access: false } }])
  expect(sections.flatMap(([, , items]) => items).some(item => item.to === '/models/private-record')).toBe(false)
})

describe('sidebar organization and project naming', () => {
  it('categorizes framework models from both relative and absolute paths so commerce models stay out of Data', () => {
    expect(categorizeModel('commerce/Cart.ts', 'cart')).toBe('commerce')
    expect(categorizeModel('/Users/chris/Code/Apps/smakelo/storage/framework/defaults/app/Models/commerce/Cart.ts', 'cart')).toBe('commerce')
    expect(categorizeModel('/Users/chris/Code/Apps/smakelo/storage/framework/defaults/app/Models/Content/Page.ts', 'page')).toBe('content')
    expect(categorizeModel('/Users/chris/Code/Apps/smakelo/storage/framework/defaults/app/Models/realtime/Websocket.ts', 'websocket')).toBe('system')
  })

  it('groups related model rows into collapsible dropdowns and keeps singletons flat', () => {
    const grouped = groupRelatedModelItems([
      { to: '/models/address', icon: 'table', text: 'Addresses' },
      { to: '/models/business-hour', icon: 'table', text: 'Business Hours' },
      { to: '/models/business-photo', icon: 'table', text: 'Business Photos' },
      { to: '/models/payment-method', icon: 'invoice', text: 'Payment Methods' },
      { to: '/models/payment-transaction', icon: 'invoice', text: 'Payment Transactions' },
    ], 'data-models')

    expect(grouped.map(item => item.text)).toEqual(['Addresses', 'Businesses', 'Payments'])
    expect(grouped[0]).toMatchObject({ to: '/models/address' })
    expect(grouped[1]).toMatchObject({ id: 'data-models-business', to: '', expanded: false })
    expect(grouped[1]?.children?.map(child => child.to)).toEqual(['/models/business-hour', '/models/business-photo'])
    expect(grouped[2]).toMatchObject({ id: 'data-models-payment', to: '', expanded: false })
    expect(grouped[2]?.children?.map(child => child.to)).toEqual(['/models/payment-method', '/models/payment-transaction'])
  })

  it('groups Commerce payment models under the Payments dropdown with zero Data overlap', () => {
    const models = [
      { id: 'payment-method', name: 'PaymentMethod', category: 'commerce' as const },
      { id: 'payment-product', name: 'PaymentProduct', category: 'commerce' as const },
      { id: 'payment-transaction', name: 'PaymentTransaction', category: 'commerce' as const },
      { id: 'cart', name: 'Cart', category: 'commerce' as const, dashboard: { highlight: true } },
    ]
    const sections = buildNavSections(models)
    const dataLinks = sections.find(([id]) => id === 'data')![2].flatMap(item => [item.to, ...(item.children ?? []).map(c => c.to)])
    expect(dataLinks).not.toContain('/models/cart')
    expect(dataLinks).not.toContain('/models/payment-method')

    const commerce = sections.find(([id]) => id === 'commerce')![2]
    const payments = commerce.find(item => item.id === 'commerce-payments-group')
    expect(payments?.to).toBe('/commerce/payments')
    expect(payments?.expanded).toBe(false)
    expect(payments?.children?.map(c => c.to)).toEqual([
      '/commerce/taxes',
      '/models/payment-method',
      '/models/payment-product',
      '/models/payment-transaction',
    ])
  })

  it('promotes available nested children when a parent route is unavailable', () => {
    const sections = buildNavSections([])
    const filtered = filterSchemaNavSections(sections, [], { inbox: false })
    const app = filtered.find(([id]) => id === 'app')![2]
    expect(app.some(item => item.to === '/inbox')).toBe(false)
    expect(app.some(item => item.to === '/inbox/captured')).toBe(true)
  })

  it('resolves project display name from .env APP_NAME or config/app.ts before directory basename', () => {
    const dir = mkdtempSync(join(tmpdir(), 'smakelo-'))
    try {
      expect(resolveDashboardProjectName(dir)).toBe(dir.split('/').pop())

      mkdirSync(join(dir, 'config'), { recursive: true })
      writeFileSync(join(dir, 'config/app.ts'), "export default { name: env.APP_NAME ?? 'Tipami' }\n")
      expect(resolveDashboardProjectName(dir)).toBe('Tipami')

      writeFileSync(join(dir, '.env'), 'APP_NAME=Tipami Live\n')
      expect(resolveDashboardProjectName(dir)).toBe('Tipami Live')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
