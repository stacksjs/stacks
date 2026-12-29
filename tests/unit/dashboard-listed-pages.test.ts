import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { listedSearchFields } from '../../storage/framework/defaults/app/Actions/Dashboard/Search/GlobalSearchAction'
import { brandDashboardTitle, dashboardBrand, installBrandTheme } from '../../storage/framework/defaults/resources/functions/dashboard/brand'
import { dashboardPageAvailable, dashboardSettingsHref, dashboardViewExclusions, unavailableDashboardPages } from '../../storage/framework/defaults/resources/functions/dashboard/page-availability'
import { dashboardPageModel, listsDashboardModel, listsDashboardPage, matchesListedView, resolveDashboardPages } from '../../storage/framework/defaults/resources/functions/dashboard/pages'
import { buildListedPageItems, buildListedSections } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'

const root = join(import.meta.dir, '../../storage/framework/defaults/views/dashboard')
const pages = ['/models/lead', '/content/blog', '/data/subscribers']

describe('dashboard.pages', () => {
  it('is null for an app that lists none, so every built-in page may show', () => {
    expect(resolveDashboardPages(undefined)).toBeNull()
    expect(resolveDashboardPages({})).toBeNull()
    expect(listsDashboardModel('Order', null)).toBe(true)
  })

  it('reads paths and objects in order, once each, without the home page', () => {
    expect(resolveDashboardPages({ pages: ['/', '/models/lead/', { href: '/content/blog', label: 'Articles' }, '/models/lead'] })).toEqual([
      { href: '/models/lead' },
      { href: '/content/blog', label: 'Articles' },
    ])
  })

  it('refuses what is not a path', () => {
    for (const page of ['models/lead', '//evil.example', { label: 'No address' }, null, 4])
      expect(() => resolveDashboardPages({ pages: [page] })).toThrow(TypeError)
    expect(() => resolveDashboardPages({ pages: '/models/lead' })).toThrow(TypeError)
  })

  it('serves a listed page, what is under it, and the pages every panel keeps', () => {
    for (const path of ['/', '/models/lead', '/models/lead/4/edit', '/content/blog?x=1', '/login', '/setup', '/password/reset/abc', '/two-factor/setup', '/settings/account', '/sections/data'])
      expect(listsDashboardPage(path, pages)).toBe(true)
    for (const path of ['/models', '/models/user', '/models/leads', '/settings', '/settings/config/app', '/commerce/orders', '/onboarding', '/queue'])
      expect(listsDashboardPage(path, pages)).toBe(false)
  })

  it('sends Settings to a page the panel has', () => {
    expect(dashboardSettingsHref(path => listsDashboardPage(path, pages))).toBe('/settings/account')
    expect(dashboardSettingsHref(() => true)).toBe('/settings')
  })

  it('searches a listed model by the text its list shows, and nothing else it stores', () => {
    const text = { validation: { rule: { name: 'string' } } }
    const Lead = { attributes: { first_name: text, email: text, message: text, score: { validation: { rule: { name: 'number' } } } }, dashboard: { columns: ['first_name', 'email', 'score', 'created_at'] } }
    expect(listedSearchFields(Lead as never)).toEqual(['first_name', 'email'])
    expect(listedSearchFields({ attributes: { email: text } } as never)).toEqual([])
  })

  it('keeps the view a listed address is drawn by', () => {
    expect(matchesListedView('/models/[model]', pages)).toBe(true)
    expect(matchesListedView('/models/[model]/[id]', pages)).toBe(true)
    expect(matchesListedView('/models', pages)).toBe(false)
    expect(matchesListedView('/commerce/orders', pages)).toBe(false)
  })

  it('leaves every other framework view out of the server', () => {
    const excluded = new Set(dashboardViewExclusions(root, { schemaModels: ['Lead', 'Subscriber'], pages } as never))
    for (const view of ['queue/index.stx', 'onboarding.stx', 'settings/index.stx', 'commerce/orders/index.stx', 'models/index.stx']) {
      const file = join(root, view)
      if (Bun.file(file).size > 0)
        expect([view, excluded.has(file)]).toEqual([view, true])
    }
    for (const view of ['index.stx', 'login.stx', 'setup.stx', 'layouts/default.stx', 'layouts/guest.stx', 'content/blog.stx', 'content/blog/index.stx', 'data/subscribers.stx', 'data/subscribers/index.stx'])
      expect([view, excluded.has(join(root, view))]).toEqual([view, false])
  })

  it('shows a listed page although its section is off, and never one its models are missing for', () => {
    const availability = {
      schemaModels: ['Lead'],
      sections: { library: false, content: false, commerce: false, marketing: false, analytics: false, management: false, utilities: false, data: {} },
      pages,
    } as never
    const unavailable = unavailableDashboardPages(availability)
    expect(dashboardPageAvailable('/content/blog', unavailable, pages)).toBe(true)
    expect(dashboardPageAvailable('/data/subscribers', unavailable, pages)).toBe(false)
  })

  it('names the model behind a page', () => {
    expect(dashboardPageModel('/models/subscriber-email')).toBe('subscriber-email')
    expect(dashboardPageModel('/data/subscribers')).toBe('subscriber')
    expect(dashboardPageModel('/content/blog')).toBeUndefined()
    const listed = resolveDashboardPages({ pages })
    expect(listsDashboardModel('Lead', listed)).toBe(true)
    expect(listsDashboardModel('Subscriber', listed)).toBe(true)
    expect(listsDashboardModel('User', listed)).toBe(false)
  })

  it('names a row by the app, then the model, then the built-in row', () => {
    const lead = { id: 'lead', name: 'Lead', icon: 'doc', category: 'userland' as const, dashboard: { label: 'Inquiries', icon: 'i-hugeicons-mail-01' } }
    const rows = buildListedPageItems(resolveDashboardPages({ pages: ['/models/lead', { href: '/content/blog', label: 'Articles' }, '/data/subscribers'] })!, [lead])
    expect(rows.map(row => [row.to, row.text])).toEqual([['/models/lead', 'Inquiries'], ['/content/blog', 'Articles'], ['/data/subscribers', 'Subscribers']])
    expect(rows[0]!.icon).toBe('i-hugeicons-mail-01')
  })

  it('keeps each row under the heading the full panel has it under', () => {
    const rows = buildListedPageItems(resolveDashboardPages({ pages: ['/models/lead', '/content/blog', '/data/subscribers', '/bookings'] })!)
    expect(buildListedSections(rows).map(([id, , items]) => [id, items.map(item => item.to)])).toEqual([
      ['data', ['/models/lead', '/data/subscribers']],
      ['content', ['/content/blog']],
      ['app', ['/bookings']],
    ])
    expect(buildListedSections([])).toEqual([])
  })
})

describe('dashboard.brand.theme', () => {
  const palette = Object.fromEntries(['window', 'canvas', 'surface', 'surfaceMuted', 'text', 'muted', 'border', 'accent', 'accentFill', 'accentText', 'heroStart', 'heroEnd', 'heroText'].map(key => [key, '#112233']))
  const theme = { version: 1, id: 'acme', name: 'Acme', layout: 'flush', navigation: 'plain', radius: 2, light: palette, dark: palette }

  it('is the look until a person picks another, and one they can go back to', async () => {
    const script = installBrandTheme({ brand: { theme } })
    expect(script).toStartWith('globalThis.__stacksDashboardTheme={')
    // Already loaded, as in a page, where this module comes before the script.
    const themes = await import('../../storage/framework/defaults/views/dashboard/composables/dashboard-themes')
    const saved = (value: unknown) => themes.readDashboardThemes({ getItem: () => value ? JSON.stringify(value) : null })
    expect(saved(null)).toMatchObject({ light: 'acme', dark: 'acme' })
    expect(saved({ light: 'original', dark: 'acme' })).toMatchObject({ light: 'original', dark: 'acme' })
    expect(themes.bundledDashboardThemes()[0].id).toBe('acme')
    expect(installBrandTheme({})).toBe('')
    expect(themes.brandDashboardTheme()).toBeUndefined()
  })
  it('says what is wrong with one', () => {
    expect(() => installBrandTheme({ brand: { theme: { ...theme, radius: 90 } } })).toThrow('config/dashboard.ts brand.theme: Set the radius')
  })
})

describe('dashboard.brand', () => {
  it('keeps the framework look until the app sets one', () => {
    expect(dashboardBrand({}, 'Acme')).toEqual({ custom: false, name: 'Stacks Admin Panel', logo: '', logoDark: '' })
  })
  it('colors the sign-in pages too, from tokens the panel has', async () => {
    const css = await Bun.file(join(root, '../../styles/dashboard-theme.css')).text()
    const roles = css.match(/body\[data-dashboard-guest\] \{\n( {2}--stx-panel:[^}]*)\}/)?.[1] ?? ''
    expect(roles).toContain('--stx-accent-solid: var(--dashboard-accent-fill);')
    for (const [, token] of roles.matchAll(/var\((--dashboard-[a-z-]+)\)/g))
      expect(css).toContain(`${token}:`)
  })

  it('puts the app name in a page title and nowhere else', async () => {
    const page = '<title>Login - Stacks Admin Panel</title><p>Stacks Admin Panel</p>'
    expect(await brandDashboardTitle(new Response(page), 'A & B $&').text()).toBe('<title>Login - A &amp; B $&amp;</title><p>Stacks Admin Panel</p>')
    expect(await brandDashboardTitle(new Response(page), 'Stacks Admin Panel').text()).toBe(page)
    expect(await brandDashboardTitle(new Response(page), 'Acme', 'Inquiries').text()).toBe('<title>Inquiries - Acme</title><p>Stacks Admin Panel</p>')
  })
  it('falls back to the app name and to the one logo given', () => {
    expect(dashboardBrand({ brand: {} }, 'Acme').name).toBe('Acme')
    expect(dashboardBrand({ brand: { name: 'Acme Desk', logo: '/logo.svg' } }, 'Acme')).toEqual({ custom: true, name: 'Acme Desk', logo: '/logo.svg', logoDark: '/logo.svg' })
  })
})
