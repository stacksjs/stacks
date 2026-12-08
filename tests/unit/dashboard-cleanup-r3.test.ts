import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const DEFAULTS = join(ROOT, 'storage/framework/defaults')
const read = (rel: string) => readFileSync(join(DEFAULTS, rel), 'utf8')

describe('Round 3 Phase 6b: Dead-code pruning & retained-component cleanup', () => {
  it('removes dead legacy stores, components, layouts, and broken-endpoint function modules', () => {
    const removed = [
      'stores/[name].stx',
      'stores/git.ts',
      'stores/queue.ts',
      'stores/user.ts',
      'resources/components/Dashboard/Settings/SettingsFormManager.stx',
      'resources/components/Dashboard/Tooltip.stx',
      'resources/layouts/dashboard/guest.stx',
      'functions/cms/categorizables.ts',
      'functions/cms/pages.ts',
      'functions/cms/posts.ts',
      'functions/cms/taggables.ts',
      'functions/realtime/websockets.ts',
    ]
    for (const rel of removed)
      expect(existsSync(join(DEFAULTS, rel)), rel).toBe(false)

    const autoImports = readFileSync(join(ROOT, 'storage/framework/auto-imports/functions.ts'), 'utf8')
    expect(autoImports).not.toContain('functions/cms/')
    expect(autoImports).not.toContain('functions/realtime/websockets')
  })

  it('hardens WindowControls, Navbar, DropdownNavigation, DeliveryPagination, and legacy dashboard layout', () => {
    const wc = read('resources/components/Dashboard/UI/WindowControls.stx')
    expect(wc).toContain('if (liveDisabled())')
    expect(wc).toContain('group-focus-visible:block')
    expect(wc).toContain('config().icon')
    expect(wc).toContain('focus-visible:ring-2')
    expect(wc).toContain('disabled:opacity-50')

    const navbar = read('resources/components/Dashboard/Navbar.stx')
    expect(navbar).not.toContain('@apply')
    expect(navbar).toContain('authStore.refresh()')
    expect(navbar).toContain("navigate('/login', { replace: true, reload: true })")
    expect(navbar).toContain('isRouteActive(')
    expect(navbar).toContain(':aria-current=')
    expect(navbar).toContain('role="menuitem"')

    const dropdownNav = read('resources/components/Dashboard/Elements/DropdownNavigation.stx')
    expect(dropdownNav).not.toContain('text-dark')
    expect(dropdownNav).toContain('text-neutral-900')
    expect(dropdownNav).toContain("useId('dropdown-nav')")
    expect(dropdownNav).toContain(':aria-controls="listId"')
    expect(dropdownNav).toContain('aria-hidden="true"')

    const pagination = read('resources/components/Dashboard/Commerce/Delivery/DeliveryPagination.stx')
    expect(pagination).toContain('ariaCurrent="page"')
    expect(pagination).not.toContain('aria-current="page"')
    expect(pagination).toContain('const effectivePage = derived(')
    expect(pagination).toContain('if (currentPage() <= 1)')
    expect(pagination).toContain('if (currentPage() >= totalPages())')

    const legacyLayout = read('resources/layouts/dashboard/default.stx')
    expect(legacyLayout).not.toContain('@apply')
  })

  it('fixes URL encoding in shippings/dashboard-resource.ts and endpoint path in releases.ts', () => {
    const resource = read('functions/commerce/shippings/dashboard-resource.ts')
    expect(resource).toContain('encodeURIComponent(String(record.id))')
    expect(resource).toContain('encodeURIComponent(String(id))')

    const releases = read('functions/releases.ts')
    expect(releases).toContain('`${baseUrl}/dashboard/releases`')
  })
})
