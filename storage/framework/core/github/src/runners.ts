import type { GitHubClientOptions } from './client'
import { ghFetch, GITHUB_API, githubRequest, mapWithConcurrency } from './client'

const JOBS_CONCURRENCY = 6
const JOBS_PER_PAGE = 100
const MAX_JOB_PAGES = 10

function request(path: string, options?: GitHubClientOptions): Promise<Response> {
  return options ? githubRequest(path, {}, options) : ghFetch(`${GITHUB_API}${path}`)
}

/**
 * Count jobs (not runs) currently using or waiting for runners. A workflow run
 * can be `in_progress` while some of its matrix jobs are still queued, OR the
 * entire run can be in `queued` status while waiting for its first runner. We
 * fetch both `in_progress` and `queued` runs, deduplicate by run ID, and sum
 * at the job level.
 */
export async function fetchRepoActiveRuns(
  owner: string,
  name: string,
  options?: GitHubClientOptions,
): Promise<{ running: number, queued: number }> {
  try {
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs`
    const [inProgressRes, queuedRes] = await Promise.all([
      request(`${base}?status=in_progress&per_page=100`, options),
      request(`${base}?status=queued&per_page=100`, options),
    ])

    const seen = new Map<number, { id: number, status?: string }>()
    for (const [res, fallbackStatus] of [[inProgressRes, 'in_progress'], [queuedRes, 'queued']] as const) {
      if (!res.ok)
        continue
      const runData = await res.json() as { workflow_runs?: Array<{ id: number, status?: string }> }
      for (const r of runData.workflow_runs ?? []) {
        if (!seen.has(r.id))
          seen.set(r.id, { id: r.id, status: r.status ?? fallbackStatus })
      }
    }

    const runs = Array.from(seen.values())
    if (runs.length === 0)
      return { running: 0, queued: 0 }

    const counts = await mapWithConcurrency(runs, JOBS_CONCURRENCY, async (r) => {
      let running = 0
      let queued = 0
      let totalSeen = 0

      for (let page = 1; page <= MAX_JOB_PAGES; page++) {
        const jobsRes = await request(
          `${base}/${encodeURIComponent(String(r.id))}/jobs?per_page=${JOBS_PER_PAGE}&page=${page}`,
          options,
        )
        if (!jobsRes.ok) {
          if (page === 1)
            return { running: 0, queued: r.status === 'queued' ? 1 : 0 }
          break
        }
        const jobsData = await jobsRes.json() as { total_count?: number, jobs?: Array<{ status: string }> }
        const jobs = jobsData.jobs ?? []
        totalSeen += jobs.length
        for (const j of jobs) {
          if (j.status === 'in_progress')
            running++
          else if (j.status === 'queued' || j.status === 'waiting' || j.status === 'pending')
            queued++
        }
        if (jobs.length < JOBS_PER_PAGE)
          break
        if (typeof jobsData.total_count === 'number' && totalSeen >= jobsData.total_count)
          break
      }

      // If a queued workflow run has no job records materialized yet, count it
      // as 1 queued unit of demand so runner pressure is not under-reported.
      if (totalSeen === 0 && r.status === 'queued')
        queued = 1
      return { running, queued }
    })

    return counts.reduce(
      (a, b) => ({ running: a.running + b.running, queued: a.queued + b.queued }),
      { running: 0, queued: 0 },
    )
  }
  catch {
    return { running: 0, queued: 0 }
  }
}
