import { ref } from '@stacksjs/stx'
import { resolveApiBaseUrl } from './api-url'
import { dashboardApi } from './dashboard-api'

const baseUrl = resolveApiBaseUrl()

export interface Release {
  version: string
  codename: string
  size: string
  path: string
  createdAt: string
}

export interface ReleaseStats {
  labels: string[]
  downloads: number[]
  releaseTimes: number[]
}

export function useReleases() {
  const releases = ref<Release[]>([])
  const stats = ref<ReleaseStats>({ labels: [], downloads: [], releaseTimes: [] })
  const isLoading = ref(false)
  const error = ref<string | null>(null)

  async function fetchAll() {
    isLoading.value = true
    error.value = null

    try {
      const data = await dashboardApi<{ data?: Release[], releases?: Release[], stats?: ReleaseStats }>(`${baseUrl}/dashboard/releases`)
      releases.value = data?.data || data?.releases || []
      stats.value = data?.stats || stats.value
    }
    catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to load releases.'
      console.error('Failed to fetch releases:', e)
    }
    finally {
      isLoading.value = false
    }
  }

  return { releases, stats, isLoading, error, fetchAll }
}
