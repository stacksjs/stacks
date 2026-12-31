import type { WebSidebarItem, WebSidebarSection } from '../resources/functions/dashboard/sidebar'
import { dashboardApi } from './dashboard-api'

export interface SearchResultItem {
  id: string | number
  title: string
  subtitle?: string
  href: string
  icon: string
}

export interface SearchResults {
  [modelType: string]: SearchResultItem[]
}

export interface SearchUnavailable {
  model: string
  reason: string
}

export interface GlobalSearchResponse {
  results?: SearchResults
  unavailable?: SearchUnavailable[]
}

export interface LoadedGlobalSearch {
  results: SearchResults
  unavailable: SearchUnavailable[]
}

// Use the same localized tree as the sidebar, including restrictions on groups.
export function applicationSearchPages(sections: WebSidebarSection[], roles: string[], localViewer = false): SearchResultItem[] {
  const pages: SearchResultItem[] = []
  const seen = new Set<string>()

  function visit(items: WebSidebarItem[], subtitle: string): void {
    for (const item of items) {
      if (item.roles?.length && !localViewer && !item.roles.some(role => roles.includes(role)))
        continue

      const href = item.href

      if (href?.startsWith('/') && !href.startsWith('//') && !/[\\\s]/.test(href) && !seen.has(href)) {
        seen.add(href)
        pages.push({ id: `app-page-${pages.length}`, title: item.label, subtitle, href, icon: item.icon })
      }

      if (item.children)
        visit(item.children, subtitle)
    }
  }

  for (const section of sections) {
    if (section.id.startsWith('app-nav-'))
      visit(section.items, section.label)
  }

  return pages
}

export async function fetchGlobalSearch(query: string, signal?: AbortSignal): Promise<LoadedGlobalSearch> {
  const data = await dashboardApi<GlobalSearchResponse>(
    `/api/dashboard/search?q=${encodeURIComponent(query)}`,
    { signal },
  )
  return {
    results: data?.results && typeof data.results === 'object' ? data.results : {},
    unavailable: Array.isArray(data?.unavailable) ? data.unavailable : [],
  }
}

export function openGlobalSearch(): void {
  if (typeof window !== 'undefined')
    window.dispatchEvent(new CustomEvent('stacks:open-global-search'))
}

export function scrollElementIntoView(id: string | null | undefined): void {
  if (!id || typeof document === 'undefined')
    return

  document.getElementById(id)?.scrollIntoView({ block: 'nearest' })
}

export function assignLocation(href: string): void {
  if (typeof window !== 'undefined')
    window.location.assign(href)
}
