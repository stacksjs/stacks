import { describe, expect, test } from 'bun:test'
import { fetchAllRepos } from '../src/repos'
import { fetchRepoActiveRuns } from '../src/runners'
import { classifyRunConclusion, fetchFailedJobs, fetchRepoStatus } from '../src/runs'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('fetchRepoActiveRuns', () => {
  test('includes both status=in_progress and status=queued workflow runs and deduplicates overlap', async () => {
    const requestedUrls: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      requestedUrls.push(url)

      if (url.includes('status=in_progress')) {
        return jsonResponse({
          workflow_runs: [{ id: 101, status: 'in_progress' }],
        })
      }
      if (url.includes('status=queued')) {
        return jsonResponse({
          workflow_runs: [
            { id: 101, status: 'queued' }, // overlap with in_progress
            { id: 102, status: 'queued' },
            { id: 103, status: 'queued' }, // queued run whose jobs haven't materialized yet
          ],
        })
      }
      if (url.includes('/runs/101/jobs')) {
        return jsonResponse({
          jobs: [
            { status: 'in_progress' },
            { status: 'queued' },
            { status: 'completed' },
          ],
        })
      }
      if (url.includes('/runs/102/jobs')) {
        return jsonResponse({
          jobs: [
            { status: 'queued' },
            { status: 'waiting' },
          ],
        })
      }
      if (url.includes('/runs/103/jobs')) {
        return jsonResponse({ jobs: [] })
      }
      return jsonResponse({}, 404)
    }

    const counts = await fetchRepoActiveRuns('stacksjs', 'stacks', { anonymous: true, fetch: fakeFetch })
    expect(requestedUrls.some(u => u.includes('status=in_progress'))).toBe(true)
    expect(requestedUrls.some(u => u.includes('status=queued'))).toBe(true)
    // Run 101: 1 running, 1 queued; Run 102: 2 queued; Run 103: 1 fallback queued.
    expect(counts).toEqual({ running: 1, queued: 4 })
  })
})

describe('fetchAllRepos', () => {
  test('defaults to type=all instead of hardcoding type=public and respects explicit repo type', async () => {
    const seenUrls: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input)
      seenUrls.push(url)
      return jsonResponse([
        {
          name: 'private-app',
          owner: { login: 'acme' },
          full_name: 'acme/private-app',
          html_url: 'https://github.com/acme/private-app',
          default_branch: 'main',
          archived: false,
        },
        {
          name: '.github',
          owner: { login: 'acme' },
          full_name: 'acme/.github',
          html_url: 'https://github.com/acme/.github',
          default_branch: 'main',
          archived: false,
        },
      ])
    }

    const defaultRepos = await fetchAllRepos(['acme'], { client: { anonymous: true, fetch: fakeFetch } })
    expect(seenUrls[0]).toContain('type=all')
    expect(defaultRepos.map(r => r.name)).toEqual(['private-app'])

    await fetchAllRepos(['acme'], { type: 'private', ignore: [], client: { anonymous: true, fetch: fakeFetch } })
    expect(seenUrls[1]).toContain('type=private')

    await fetchAllRepos(['acme'], { type: 'public', client: { anonymous: true, fetch: fakeFetch } })
    expect(seenUrls[2]).toContain('type=public')
  })
})

describe('fetchRepoStatus and conclusion classification', () => {
  test('classifies skipped and cancelled conclusions accurately instead of lumping them into failure', async () => {
    expect(classifyRunConclusion('success')).toBe('success')
    expect(classifyRunConclusion('neutral')).toBe('success')
    expect(classifyRunConclusion('skipped')).toBe('skipped')
    expect(classifyRunConclusion('cancelled')).toBe('cancelled')
    expect(classifyRunConclusion('failure')).toBe('failure')
    expect(classifyRunConclusion('timed_out')).toBe('failure')

    for (const conclusion of ['skipped', 'cancelled'] as const) {
      let jobsFetched = false
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input)
        if (url.includes('/jobs')) {
          jobsFetched = true
          return jsonResponse({ jobs: [] })
        }
        return jsonResponse({
          workflow_runs: [{
            id: 55,
            status: 'completed',
            conclusion,
            name: 'CI',
            head_sha: 'abcdef1234567890',
            head_commit: { message: 'docs: update readme', author: { name: 'Alice' } },
            updated_at: '2026-05-20T12:00:00Z',
            html_url: 'https://github.com/acme/app/actions/runs/55',
            actor: { login: 'alice' },
          }],
        })
      }

      const status = await fetchRepoStatus('acme', 'app', 'main', { anonymous: true, fetch: fakeFetch })
      expect(status.status).toBe(conclusion)
      expect(status.conclusion).toBe(conclusion)
      expect(status.failedJobs).toEqual([])
      expect(jobsFetched).toBe(false)
    }
  })

  test('fetchFailedJobs excludes cancelled, skipped, neutral, and success jobs', async () => {
    const fakeFetch: typeof fetch = async () => jsonResponse({
      jobs: [
        { name: 'lint', conclusion: 'success', html_url: 'https://github.com/acme/app/runs/1' },
        { name: 'deploy', conclusion: 'skipped', html_url: 'https://github.com/acme/app/runs/2' },
        { name: 'e2e', conclusion: 'cancelled', html_url: 'https://github.com/acme/app/runs/3' },
        { name: 'audit', conclusion: 'neutral', html_url: 'https://github.com/acme/app/runs/4' },
        { name: 'unit', conclusion: 'failure', html_url: 'https://github.com/acme/app/runs/5' },
        { name: 'bench', conclusion: 'timed_out', html_url: 'https://github.com/acme/app/runs/6' },
      ],
    })

    const failed = await fetchFailedJobs('acme', 'app', 99, { anonymous: true, fetch: fakeFetch })
    expect(failed.map(j => `${j.name}:${j.conclusion}`)).toEqual(['unit:failure', 'bench:timed_out'])
  })
})

test('failed jobs include later matrix pages and keep the latest attempt filter', async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const query = new URL(String(input)).searchParams
    if (query.get('filter') !== 'latest')
      return jsonResponse({}, 400)
    const jobs = query.get('page') === '2'
      ? [{ id: 101, name: 'linux', conclusion: 'failure', html_url: 'job-101' }]
      : Array.from({ length: 100 }, (_, id) => ({ id, conclusion: 'success' }))
    return jsonResponse({ total_count: 101, jobs })
  }
  const failed = await fetchFailedJobs('org', 'app', 1, { anonymous: true, fetch: fakeFetch })
  expect(failed).toEqual([{ name: 'linux', conclusion: 'failure', url: 'job-101' }])
})

test('runner totals include queued runs beyond the first page', async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/jobs'))
      return jsonResponse({ jobs: [] })
    if (url.searchParams.get('status') !== 'queued')
      return jsonResponse({ workflow_runs: [] })
    const runs = url.searchParams.get('page') === '2' ? [{ id: 101 }] : Array.from({ length: 100 }, (_, id) => ({ id }))
    return jsonResponse({ total_count: 101, workflow_runs: runs })
  }
  expect(await fetchRepoActiveRuns('org', 'app', { anonymous: true, fetch: fakeFetch })).toEqual({ running: 0, queued: 101 })
})

test('one failed job lookup does not erase runner demand for other runs', async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/1/jobs'))
      throw new Error('offline')
    if (url.pathname.endsWith('/2/jobs'))
      return jsonResponse({ jobs: [{ id: 31, status: 'in_progress' }] })
    return jsonResponse({ workflow_runs: [{ id: url.searchParams.get('status') === 'queued' ? 1 : 2 }] })
  }
  expect(await fetchRepoActiveRuns('org', 'app', { anonymous: true, fetch: fakeFetch })).toEqual({ running: 1, queued: 1 })
})
