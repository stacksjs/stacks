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
