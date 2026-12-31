import type { GitHubClientOptions } from './client'
import { fetchActionsPages } from './actions-pages'
import { mapWithConcurrency } from './client'

const JOBS_CONCURRENCY = 6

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
    type Run = { id: number, status?: string }
    const [inProgress, queuedRuns] = await Promise.all([
      fetchActionsPages<Run>(`${base}?status=in_progress`, 'workflow_runs', options),
      fetchActionsPages<Run>(`${base}?status=queued`, 'workflow_runs', options),
    ])

    const seen = new Map<number, Run>()

    for (const [rows, fallbackStatus] of [[inProgress, 'in_progress'], [queuedRuns, 'queued']] as const) {
      for (const r of rows) {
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
      const jobs = await fetchActionsPages<{ id: number, status: string }>(
        `${base}/${encodeURIComponent(String(r.id))}/jobs?filter=latest`,
        'jobs',
        options,
      )

      for (const j of jobs) {
        if (j.status === 'in_progress')
          running++
        else if (j.status === 'queued' || j.status === 'waiting' || j.status === 'pending')
          queued++
      }

      // If a queued workflow run has no job records materialized yet, count it
      // as 1 queued unit of demand so runner pressure is not under-reported.
      if (jobs.length === 0 && r.status === 'queued')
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
