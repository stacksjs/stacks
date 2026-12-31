import type { DashboardData, DashboardOptions, RepoStatus } from './types'
import { mkdir, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'
import { fetchPullRequestCounts } from './bots'
import { mapWithConcurrency } from './client'
import { fetchAllRepos } from './repos'
import { fetchRepoActiveRuns } from './runners'
import { fetchRepoStatus } from './runs'

const DEFAULT_TTL_MS = 30 * 1000
const DEFAULT_CACHE_PATH = '.cache/dashboard.json'
const DEFAULT_RUNNER_CAP = 20
const DASHBOARD_CACHE_VERSION = 2
const MAX_CACHE_PATHS = 32
const MAX_FILTERS_PER_PATH = 32
const MAX_DISK_CACHE_ENTRIES = 32

/**
 * In-memory cache scoped per `(cachePath, filterKey)`. Multiple callers hitting
 * the same cache file with the same org/filter set share state; callers asking
 * for different org sets or repo filters never cross-contaminate.
 */
interface CacheEntry {
  data: DashboardData | null
  savedAt: number
  inflight: Promise<DashboardData> | null
  diskLoaded: boolean
}

interface DiskCachePayload {
  version?: number
  entries?: Record<string, { data: DashboardData, savedAt: number }>
  filterKey?: string
  data?: DashboardData
  savedAt?: number
}

const caches = new Map<string, Map<string, CacheEntry>>()
const diskWriteQueue = new Map<string, Promise<void>>()

function dashboardFilterKey(opts: Pick<DashboardOptions, 'orgs' | 'ignoreRepos' | 'repoType'>): string {
  const orgs = Array.from(new Set(opts.orgs)).sort()
  const ignoreRepos = Array.from(new Set(opts.ignoreRepos ?? ['.github'])).sort()
  const repoType = opts.repoType ?? 'all'
  return JSON.stringify({ orgs, ignoreRepos, repoType })
}

function entryFor(path: string, filterKey: string): CacheEntry {
  let byFilter = caches.get(path)

  if (!byFilter) {
    while (caches.size >= MAX_CACHE_PATHS) {
      const oldestPath = caches.keys().next().value
      if (oldestPath === undefined)
        break

      caches.delete(oldestPath)
    }

    byFilter = new Map<string, CacheEntry>()
    caches.set(path, byFilter)
  }
  else {
    // Refresh LRU recency for path
    caches.delete(path)
    caches.set(path, byFilter)
  }

  let e = byFilter.get(filterKey)

  if (!e) {
    while (byFilter.size >= MAX_FILTERS_PER_PATH) {
      const oldestKey = byFilter.keys().next().value
      if (oldestKey === undefined)
        break

      byFilter.delete(oldestKey)
    }

    e = { data: null, savedAt: 0, inflight: null, diskLoaded: false }
    byFilter.set(filterKey, e)
  }
  else {
    byFilter.delete(filterKey)
    byFilter.set(filterKey, e)
  }

  return e
}

async function loadCacheFromDisk(entry: CacheEntry, path: string, filterKey: string): Promise<void> {
  if (entry.diskLoaded)
    return

  entry.diskLoaded = true

  try {
    const file = Bun.file(path)
    if (!(await file.exists()))
      return

    const stored = await file.json() as DiskCachePayload
    if (stored.version !== DASHBOARD_CACHE_VERSION)
      return

    if (stored.entries && typeof stored.entries === 'object') {
      const matched = Object.hasOwn(stored.entries, filterKey) ? stored.entries[filterKey] : undefined

      if (matched) {
        entry.data = matched.data
        entry.savedAt = matched.savedAt
      }

      return
    }

    if (stored.filterKey !== undefined && stored.filterKey !== filterKey)
      return

    if (stored.data && typeof stored.savedAt === 'number') {
      entry.data = stored.data
      entry.savedAt = stored.savedAt
    }
  }
  catch {
    // corrupt or missing cache file is harmless — we just rebuild
  }
}

function trimDiskEntries(
  entries: Record<string, { data: DashboardData, savedAt: number }>,
): Record<string, { data: DashboardData, savedAt: number }> {
  const pairs = Object.entries(entries)
  if (pairs.length <= MAX_DISK_CACHE_ENTRIES)
    return entries
  pairs.sort((a, b) => (b[1].savedAt ?? 0) - (a[1].savedAt ?? 0))
  return Object.fromEntries(pairs.slice(0, MAX_DISK_CACHE_ENTRIES))
}

function saveCacheToDisk(path: string, filterKey: string, data: DashboardData, savedAt: number): Promise<void> {
  const previous = diskWriteQueue.get(path) ?? Promise.resolve()
  const writeOp = previous.catch(() => {}).then(async () => {
    let tmpPath: string | null = null

    try {
      let entries: Record<string, { data: DashboardData, savedAt: number }> = {}
      const file = Bun.file(path)

      if (await file.exists()) {
        try {
          const existing = await file.json() as DiskCachePayload
          if (existing.version === DASHBOARD_CACHE_VERSION && existing.entries && typeof existing.entries === 'object')
            entries = { ...existing.entries }
          else if (existing.version === DASHBOARD_CACHE_VERSION && existing.filterKey && existing.data && typeof existing.savedAt === 'number')
            entries[existing.filterKey] = { data: existing.data, savedAt: existing.savedAt }
        }
        catch {}
      }

      entries[filterKey] = { data, savedAt }
      const bounded = trimDiskEntries(entries)
      await mkdir(dirname(path), { recursive: true })
      tmpPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
      await Bun.write(tmpPath, JSON.stringify({ version: DASHBOARD_CACHE_VERSION, entries: bounded }))
      await rename(tmpPath, path)
      tmpPath = null
    }
    catch (err) {
      if (tmpPath)
        await unlink(tmpPath).catch(() => {})
      console.warn('[github/dashboard] cache write failed:', err)
    }
  })

  const tracked = writeOp.finally(() => {
    if (diskWriteQueue.get(path) === tracked)
      diskWriteQueue.delete(path)
  })
  diskWriteQueue.set(path, tracked)
  return tracked
}

/**
 * Build a fresh snapshot — fans out across orgs / repos / bot authors with
 * bounded concurrency, then collates into the `DashboardData` shape the
 * dashboard UI consumes.
 */
async function buildDashboardData(opts: DashboardOptions): Promise<DashboardData> {
  const orgs = opts.orgs
  const runnerCaps = opts.runnerCaps ?? {}
  const defaultRunnerCap = opts.defaultRunnerCap ?? DEFAULT_RUNNER_CAP

  const repos = await fetchAllRepos(orgs, { ignore: opts.ignoreRepos, type: opts.repoType })
  const statuses = await mapWithConcurrency(repos, 8, r => fetchRepoStatus(r.owner, r.name, r.default_branch))

  // `head:` matches a branch-name prefix, so `buddy` covers both the `buddy/`
  // branches @buddysh/buddy opens and the `buddy-bot/` ones from before the
  // rename.
  const prCountMaps = await Promise.all(
    orgs.flatMap(org => [
      fetchPullRequestCounts(org, 'head:buddy').then(m => ({ type: 'buddy-bot' as const, map: m })),
      fetchPullRequestCounts(org, 'author:app/github-actions -head:buddy').then(m => ({ type: 'actions' as const, map: m })),
    ]),
  )
  const buddyBotCounts = new Map<string, number>()
  const actionsCounts = new Map<string, number>()

  for (const { type, map } of prCountMaps) {
    const target = type === 'buddy-bot' ? buddyBotCounts : actionsCounts
    for (const [k, v] of map) target.set(k, (target.get(k) ?? 0) + v)
  }

  for (const s of statuses) {
    const buddyBotCount = buddyBotCounts.get(s.fullName) ?? 0
    const aCount = actionsCounts.get(s.fullName) ?? 0
    s.buddyBotPRs = buddyBotCount
    s.actionsPRs = aCount
    if (buddyBotCount > 0)
      s.buddyBotPRsUrl = `https://github.com/${s.fullName}/pulls?q=${encodeURIComponent('is:pr is:open head:buddy')}`
    if (aCount > 0)
      s.actionsPRsUrl = `https://github.com/${s.fullName}/pulls?q=${encodeURIComponent('is:pr is:open author:app/github-actions -head:buddy')}`
  }

  const runnerCounts = await mapWithConcurrency(repos, 8, async r => ({
    owner: r.owner,
    ...(await fetchRepoActiveRuns(r.owner, r.name)),
  }))
  const runners: Record<string, { running: number, queued: number, cap: number }> = {}
  for (const org of orgs)
    runners[org] = { running: 0, queued: 0, cap: runnerCaps[org] ?? defaultRunnerCap }

  for (const c of runnerCounts) {
    if (!runners[c.owner])
      runners[c.owner] = { running: 0, queued: 0, cap: runnerCaps[c.owner] ?? defaultRunnerCap }
    runners[c.owner]!.running += c.running
    runners[c.owner]!.queued += c.queued
  }

  // failures float to the top of the feed so the dashboard's eye-line lands
  // on what's broken, not on the long tail of green.
  const order: Record<string, number> = {
    failure: 0,
    error: 1,
    pending: 2,
    cancelled: 3,
    skipped: 4,
    success: 5,
    no_runs: 6,
  }
  statuses.sort((a: RepoStatus, b: RepoStatus) => (order[a.status] ?? 7) - (order[b.status] ?? 7))

  return {
    repos: statuses,
    fetchedAt: new Date().toISOString(),
    total: statuses.length,
    passing: statuses.filter(r => r.status === 'success').length,
    failing: statuses.filter(r => r.status === 'failure' || r.status === 'error').length,
    pending: statuses.filter(r => r.status === 'pending').length,
    noRuns: statuses.filter(r => r.status === 'no_runs').length,
    runners,
  }
}

/**
 * Aggregated CI/runner snapshot across the configured orgs.
 *
 * Stale-while-revalidate: if a cached snapshot exists, it is returned
 * immediately and a background refresh kicks off once the TTL has elapsed.
 * First-ever call (no in-memory and no on-disk cache) waits for the build
 * so the dashboard renders against real data instead of `null`.
 */
export async function getDashboardData(opts: DashboardOptions): Promise<DashboardData> {
  const ttl = opts.cacheTtlMs ?? DEFAULT_TTL_MS
  const path = opts.cachePath ?? DEFAULT_CACHE_PATH
  const filterKey = dashboardFilterKey(opts)
  const entry = entryFor(path, filterKey)

  await loadCacheFromDisk(entry, path, filterKey)
  const now = Date.now()

  if (entry.data) {
    if (now - entry.savedAt >= ttl && !entry.inflight) {
      entry.inflight = buildDashboardData(opts)
        .then(async (data) => {
          entry.data = data
          entry.savedAt = Date.now()
          await saveCacheToDisk(path, filterKey, data, entry.savedAt)
          return data
        })
        .finally(() => { entry.inflight = null })
      entry.inflight.catch(err => console.warn('[github/dashboard] refresh failed:', err))
    }

    return entry.data
  }

  if (!entry.inflight) {
    entry.inflight = buildDashboardData(opts)
      .then(async (data) => {
        entry.data = data
        entry.savedAt = Date.now()
        await saveCacheToDisk(path, filterKey, data, entry.savedAt)
        return data
      })
      .finally(() => { entry.inflight = null })
  }

  return entry.inflight
}

/**
 * Drop the in-memory cache for a given cache path. Disk cache is left
 * alone — callers that want a true reset should `Bun.write` an empty file
 * or delete it before re-fetching. Used by tests and by an eventual
 * "Refresh now" UI action.
 */
export function clearDashboardCache(cachePath: string = DEFAULT_CACHE_PATH): void {
  caches.delete(cachePath)
}
