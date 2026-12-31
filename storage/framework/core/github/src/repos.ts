import type { GitHubClientOptions } from './client'
import type { Repo, RepoVisibilityType } from './types'
import { ghFetch, GITHUB_API, githubRequest } from './client'

export interface FetchAllReposOptions {
  /** Repo names to exclude (matches against the bare repo name). Defaults to `['.github']`. */
  ignore?: string[]
  /**
   * GitHub org repos `type` query filter. Defaults to `'all'` so authenticated
   * callers see private and public repos alike; pass `'public'` or `'private'`
   * to restrict visibility.
   */
  type?: RepoVisibilityType
  /** Optional GitHub client options (token, apiUrl, fetch, timeoutMs, etc.). */
  client?: GitHubClientOptions
}

const VALID_REPO_TYPES = new Set<RepoVisibilityType>(['all', 'public', 'private', 'forks', 'sources', 'member'])

/**
 * Fetch all non-archived repos across `orgs`, filtering out any names
 * in `ignore` (defaults to `.github` which exists in every org and never has
 * project CI on it).
 */
export async function fetchAllRepos(
  orgs: string[],
  ignoreOrOptions: string[] | FetchAllReposOptions = ['.github'],
): Promise<Repo[]> {
  const opts: FetchAllReposOptions = Array.isArray(ignoreOrOptions)
    ? { ignore: ignoreOrOptions }
    : ignoreOrOptions
  const ignored = new Set(opts.ignore ?? ['.github'])
  const repoType: RepoVisibilityType = opts.type ?? 'all'
  if (!VALID_REPO_TYPES.has(repoType))
    throw new Error(`Invalid GitHub repo type: ${String(repoType)}`)

  const all: Repo[] = []

  for (const org of orgs) {
    let page = 1

    while (true) {
      const path = `/orgs/${encodeURIComponent(org)}/repos?per_page=100&page=${page}&type=${encodeURIComponent(repoType)}`
      const res = opts.client
        ? await githubRequest(path, {}, opts.client)
        : await ghFetch(`${GITHUB_API}${path}`)
      if (!res.ok)
        break

      const repos = await res.json() as Array<{
        name: string
        owner: { login: string }
        full_name: string
        html_url: string
        default_branch: string
        archived: boolean
      }>
      if (repos.length === 0)
        break

      for (const repo of repos) {
        all.push({
          name: repo.name,
          owner: repo.owner.login,
          full_name: repo.full_name,
          html_url: repo.html_url,
          default_branch: repo.default_branch,
          archived: repo.archived,
        })
      }

      if (repos.length < 100)
        break

      page++
    }
  }

  return all.filter(r => !r.archived && !ignored.has(r.name))
}
