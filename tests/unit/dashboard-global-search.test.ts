import { describe, expect, test } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'

function source(path: string): string {
  return dashboardSource(resolve(path), 'utf8')
}

describe('dashboard global search', () => {
  test('queries only fields declared by model useSearch traits', () => {
    const action = source('storage/framework/defaults/app/Actions/Dashboard/Search/GlobalSearchAction.ts')

    expect(action).toContain('definition.traits?.useSearch')
    expect(action).toContain('Array.isArray(search.searchable)')
    // The app's schema, listed once and without the generator's staging (dashboard-model-sources.test.ts).
    expect(action).toContain('dashboardModelSources()')
    expect(action).toContain('searchModelRows(model.model')
    expect(action).not.toContain("import('bun:sqlite')")
    expect(action).toContain('hiddenModelColumns(definition)')
    expect(action).toContain('HIDDEN_FIELDS')
    expect(action).toContain('isSafeIdentifier')
    expect(action).toContain('unavailable.push')
    expect(action).toContain('Check its migrated schema')
    expect(action).toContain('Could not search model')
    expect(action).not.toContain('A single optional model must not make dashboard search unavailable')
    expect(action).not.toContain('Chris Breuer')
    expect(action).not.toContain('Premium Plan')
    expect(action).not.toContain('Getting Started with Stacks')
  })

  test('registers the search endpoint on the delegated dashboard API surface', () => {
    const apiRoutes = source('storage/framework/defaults/routes/dashboard-api.ts')
    const viewRoutes = source('storage/framework/defaults/routes/dashboard.ts')
    const client = source('storage/framework/defaults/functions/search.ts')

    expect(apiRoutes).toContain("guard(route.get('/search', 'Actions/Dashboard/Search/GlobalSearchAction'))")
    expect(viewRoutes).not.toContain("'Actions/Dashboard/Search/GlobalSearchAction'")
    expect(client).toContain('`/api/dashboard/search?q=${encodeURIComponent(query)}`')
    expect(client).toContain('dashboardApi<GlobalSearchResponse>')
    expect(client).not.toContain('fetch(')
  })

  test('mounts the command palette through the canonical native modal', () => {
    const component = source('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
    const layout = source('storage/framework/defaults/views/dashboard/layouts/default.stx')

    expect(layout).toContain('<GlobalSearch />')
    expect(component).toContain('x-model="query"')
    expect(component).toContain("useEventListener('keydown', handleGlobalKeydown)")
    expect(component).toContain('navigate(item.href)')
    expect(component).toContain('unavailable().length')
    expect(component).toContain('<Modal')
    expect(component).toContain('ariaLabel="Spotlight command palette"')
    expect(component).toContain('position="top"')
    expect(component).toContain(':showCloseButton="false"')
    expect(component).toContain('@close="close()"')
    expect(component).toContain('autofocus')
    expect(component).not.toContain('fixed inset-0')
    expect(component).not.toContain('role="dialog"')
    expect(component).not.toContain('<svg')
    expect(component).not.toContain('window.')
    expect(component).not.toContain('document.')
  })

  test('moves command palette focus chrome from the raw input to the themed header bar', () => {
    const component = source('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
    const themeCss = source('storage/framework/defaults/styles/dashboard-theme.css')

    expect(component).toContain('data-dashboard-global-search')
    expect(component).toContain('data-dashboard-global-search-header')
    expect(component).toContain('data-dashboard-global-search-input')
    expect(component).toContain('data-dashboard-global-search-option')
    expect(component).toContain('data-dashboard-global-search-footer')

    // Selector must outweigh `html[data-dashboard-layout] :is(... [tabindex]:not([tabindex="-1"]) ...):focus-visible` (0, 4, 1).
    expect(themeCss).toContain('html[data-dashboard-layout] [data-dashboard-global-search] [data-dashboard-global-search-header] input[data-dashboard-global-search-input]:focus-visible')
    expect(themeCss).toContain('html[data-dashboard-theme="original"] [data-dashboard-global-search] [data-dashboard-global-search-header] input[data-dashboard-global-search-input]:focus-visible')
    expect(themeCss).toContain('[data-dashboard-global-search-header]:focus-within')
    expect(themeCss).toContain('[data-dashboard-global-search-option][aria-selected="true"]')
  })

  test('the generic model browser honors a search query from navigation', () => {
    const modelView = source('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordsDashboard.stx')

    expect(modelView).toContain("const search = state(navigation.urlQuery('q') || '')")
    expect(modelView).toContain('<SearchFilter v-model:searchValue="search"')
    // The page size is text, as the shared dropdown reports it, and a number where it is used.
    expect(modelView).toContain('<Select v-model:value="perPage"')
    expect(modelView).toContain('Number(perPage())')
    expect(modelView).not.toContain(':value="search()"')
  })
})
