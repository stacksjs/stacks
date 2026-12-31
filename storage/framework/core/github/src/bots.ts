import { ghFetch, GITHUB_API } from './client'

/**
 * Count open PRs matching GitHub search qualifiers across every repo in an org.
 * Returns a map keyed by `owner/repo` so callers can attribute counts back
 * to the right repo card.
 */
export async function fetchPullRequestCounts(org: string, qualifiers: string): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  const seen = new Set<number>()

  // GitHub search exposes only the first 1,000 matches.
  for (let page = 1; page <= 10; page++) {
    const q = `is:pr is:open org:${org} ${qualifiers}`
    const res = await ghFetch(`${GITHUB_API}/search/issues?q=${encodeURIComponent(q)}&per_page=100&page=${page}`)
    if (!res.ok)
      break

    const data = await res.json() as { items: Array<{ id: number, repository_url: string }>, total_count: number }
    if (!data.items || data.items.length === 0)
      break

    for (const item of data.items) {
      if (item.id != null) {
        if (seen.has(item.id))
          continue

        seen.add(item.id)
      }

      const fullName = item.repository_url.replace(`${GITHUB_API}/repos/`, '')
      counts.set(fullName, (counts.get(fullName) ?? 0) + 1)
    }

    if (data.items.length < 100 || page * 100 >= data.total_count)
      break
  }

  return counts
}

/**
 * Count open pull requests authored by a GitHub App.
 *
 * @deprecated Prefer {@link fetchPullRequestCounts} for new integrations so
 * branch-based automation such as buddy-bot can be identified accurately.
 */
export function fetchBotPRCounts(org: string, authorSlug: string): Promise<Map<string, number>> {
  return fetchPullRequestCounts(org, `author:app/${authorSlug}`)
}
