import type { GitHubClientOptions } from './client'
import type { FailedJob, RepoStatus, RepoStatusKind } from './types'
import { fetchActionsPages } from './actions-pages'
import { ghFetch, GITHUB_API, githubRequest } from './client'

function request(path: string, options?: GitHubClientOptions): Promise<Response> {
  return options ? githubRequest(path, {}, options) : ghFetch(`${GITHUB_API}${path}`)
}

const NON_FAILING_JOB_CONCLUSIONS = new Set(['success', 'skipped', 'cancelled', 'neutral'])

export type ClassifiedRunConclusion = Extract<RepoStatusKind, 'success' | 'failure' | 'skipped' | 'cancelled'>

export function classifyRunConclusion(conclusion: string | null): ClassifiedRunConclusion {
  switch (conclusion) {
    case 'success':
    case 'neutral':
      return 'success'
    case 'skipped':
      return 'skipped'
    case 'cancelled':
      return 'cancelled'
    default:
      return 'failure'
  }
}

async function fillLatestCommit(
  base: RepoStatus,
  owner: string,
  name: string,
  branch: string,
  options?: GitHubClientOptions,
): Promise<void> {
  try {
    const res = await request(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits?sha=${encodeURIComponent(branch)}&per_page=1`, options)
    if (!res.ok)
      return

    const commits = await res.json() as Array<{
      sha: string
      commit: { message: string, author: { name: string, date: string } | null }
      author: { login: string } | null
    }>

    const [c] = commits
    if (!c)
      return

    base.commitSha = c.sha.slice(0, 7)
    base.commitMessage = c.commit.message.split('\n')[0] ?? null
    base.commitUrl = `https://github.com/${owner}/${name}/commit/${c.sha}`
    base.commitAuthor = c.commit.author?.name ?? c.author?.login ?? null
    base.updatedAt = c.commit.author?.date ?? null
  }
  catch {
    // commit info is best-effort
  }
}

export async function fetchFailedJobs(
  owner: string,
  name: string,
  runId: number,
  options?: GitHubClientOptions,
): Promise<FailedJob[]> {
  const jobs = await fetchActionsPages<{ id: number, name: string, conclusion: string | null, html_url: string }>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${encodeURIComponent(String(runId))}/jobs?filter=latest`,
    'jobs',
    options,
  )
  return jobs
    .filter(j => j.conclusion && !NON_FAILING_JOB_CONCLUSIONS.has(j.conclusion))
    .map(j => ({ name: j.name, conclusion: j.conclusion!, url: j.html_url }))
}

export async function fetchRepoStatus(
  owner: string,
  name: string,
  defaultBranch: string,
  options?: GitHubClientOptions,
): Promise<RepoStatus> {
  const base: RepoStatus = {
    name,
    owner,
    fullName: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}`,
    defaultBranch,
    status: 'no_runs',
    conclusion: null,
    workflowName: null,
    commitSha: null,
    commitMessage: null,
    commitUrl: null,
    commitAuthor: null,
    commitCount: null,
    updatedAt: null,
    runUrl: null,
    failedJobs: [],
    buddyBotPRs: 0,
    buddyBotPRsUrl: null,
    actionsPRs: 0,
    actionsPRsUrl: null,
  }

  try {
    const res = await request(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs?branch=${encodeURIComponent(defaultBranch)}&event=push&per_page=1`, options)

    if (!res.ok) {
      base.status = 'error'
      await fillLatestCommit(base, owner, name, defaultBranch, options)
      return base
    }

    const data = await res.json() as {
      workflow_runs: Array<{
        id: number
        status: string
        conclusion: string | null
        name: string
        head_sha: string
        head_commit: { message: string, author: { name: string } | null } | null
        updated_at: string
        html_url: string
        actor: { login: string } | null
      }>
    }

    const [run] = data.workflow_runs ?? []

    if (!run) {
      await fillLatestCommit(base, owner, name, defaultBranch, options)
      return base
    }

    base.workflowName = run.name
    base.commitSha = run.head_sha.slice(0, 7)
    base.commitMessage = run.head_commit?.message.split('\n')[0] ?? null
    base.commitUrl = `https://github.com/${owner}/${name}/commit/${run.head_sha}`
    base.commitAuthor = run.head_commit?.author?.name ?? run.actor?.login ?? null
    base.updatedAt = run.updated_at
    base.runUrl = run.html_url

    if (run.status === 'completed') {
      base.status = classifyRunConclusion(run.conclusion)
      base.conclusion = run.conclusion

      if (base.status === 'failure')
        base.failedJobs = await fetchFailedJobs(owner, name, run.id, options)
    }
    else {
      base.status = 'pending'
      base.conclusion = run.status
    }
  }
  catch {
    base.status = 'error'
  }

  return base
}
