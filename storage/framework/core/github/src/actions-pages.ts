import type { GitHubClientOptions } from './client'
import { githubRequest } from './client'

const PAGE_SIZE = 100
const MAX_PAGES = 10

/** Best-effort dashboard reads. Keep completed pages if a later request fails. */
export async function fetchActionsPages<T extends { id: number }>(
  path: string,
  key: 'jobs' | 'workflow_runs',
  options?: GitHubClientOptions,
): Promise<T[]> {
  const items: T[] = []
  const seen = new Set<number>()

  for (let page = 1; page <= MAX_PAGES; page++) {
    try {
      const response = await githubRequest(`${path}&per_page=${PAGE_SIZE}&page=${page}`, {}, options)
      if (!response.ok)
        break

      const data = await response.json() as { total_count?: number, jobs?: T[], workflow_runs?: T[] }
      const rows = data[key] ?? []

      for (const row of rows) {
        if (row.id != null) {
          if (seen.has(row.id))
            continue

          seen.add(row.id)
        }

        items.push(row)
      }

      if (rows.length < PAGE_SIZE || (data.total_count !== undefined && page * PAGE_SIZE >= data.total_count))
        break
    }
    catch {
      break
    }
  }

  return items
}
