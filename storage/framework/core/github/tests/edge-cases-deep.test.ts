import { describe, expect, test } from 'bun:test'
import {
  classifyRunConclusion,
  createPullRequestWithFiles,
  detectNewlyFailedRuns,
  detectRunnerPressure,
  fetchAllRepos,
  fetchRepositoryFile,
  fetchWorkflowRuns,
  githubRequest,
  mapWithConcurrency,
} from '../src/index'
import type { PreviousRunState } from '../src/failure-detector'
import type { RepoStatus } from '../src/types'

function makeRepoStatus(overrides: Partial<RepoStatus> = {}): RepoStatus {
  return {
    name: 'stacks',
    owner: 'stacksjs',
    fullName: 'stacksjs/stacks',
    url: 'https://github.com/stacksjs/stacks',
    defaultBranch: 'main',
    status: 'failure',
    conclusion: 'failure',
    workflowName: 'CI',
    commitSha: 'abcdef1',
    commitMessage: 'fix: test',
    commitAuthor: 'chris',
    commitUrl: 'https://github.com/stacksjs/stacks/commit/abcdef1',
    commitCount: null,
    updatedAt: '2026-06-01T12:00:00Z',
    runUrl: 'https://github.com/stacksjs/stacks/actions/runs/1001',
    failedJobs: [],
    buddyBotPRs: 0,
    buddyBotPRsUrl: null,
    actionsPRs: 0,
    actionsPRsUrl: null,
    ...overrides,
  }
}

describe('@stacksjs/github deep edge cases', () => {
  test('mapWithConcurrency handles empty arrays and 0, negative, NaN, float, and Infinity limits', async () => {
    expect(await mapWithConcurrency([], 5, async x => x)).toEqual([])
    const items = [1, 2, 3, 4]
    expect(await mapWithConcurrency(items, 0, async x => x * 2)).toEqual([2, 4, 6, 8])
    expect(await mapWithConcurrency(items, -3, async x => x * 2)).toEqual([2, 4, 6, 8])
    expect(await mapWithConcurrency(items, Number.NaN, async x => x * 2)).toEqual([2, 4, 6, 8])
    expect(await mapWithConcurrency(items, 1.9, async x => x * 2)).toEqual([2, 4, 6, 8])
    expect(await mapWithConcurrency(items, Number.POSITIVE_INFINITY, async x => x * 2)).toEqual([2, 4, 6, 8])
  })

  test('githubRequest blocks cross-origin SSRF, validates timeoutMs, and strips trailing slash on apiUrl', async () => {
    const requestedUrls: string[] = []
    const mockFetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    await githubRequest('/user', {}, { apiUrl: 'https://ghe.example.com///', anonymous: true, fetch: mockFetch })
    expect(requestedUrls[0]).toBe('https://ghe.example.com/user')

    await expect(
      githubRequest('https://evil.example.com/user', {}, { anonymous: true, fetch: mockFetch }),
    ).rejects.toThrow('unexpected origin')

    await expect(
      githubRequest('/user', {}, { anonymous: true, timeoutMs: 0, fetch: mockFetch }),
    ).rejects.toThrow('positive finite number')

    await expect(
      githubRequest('/user', {}, { anonymous: true, timeoutMs: Number.NaN, fetch: mockFetch }),
    ).rejects.toThrow('positive finite number')

    await expect(
      githubRequest('/user', {}, { anonymous: true, timeoutMs: Number.POSITIVE_INFINITY, fetch: mockFetch }),
    ).rejects.toThrow('positive finite number')
  })

  test('pull-requests validates branch names, file paths, duplicate paths, file count, and maxBytes', async () => {
    const baseOpts = {
      owner: 'stacksjs',
      repo: 'stacks',
      branch: 'fix/valid-branch',
      title: 'Title',
      body: 'Body',
      commitMessage: 'fix: msg',
      files: [{ path: 'src/a.ts', content: 'export {}' }],
      token: 'tok',
      fetch: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    }

    for (const badBranch of ['', '.leading-dot', 'trailing-dot.', 'foo.lock', 'a//b', 'a@{b', 'a\x00b', 'a b', 'a..b', '/abs', 'trail/', 'a'.repeat(241)]) {
      await expect(createPullRequestWithFiles({ ...baseOpts, branch: badBranch })).rejects.toThrow('Invalid Git branch name')
    }

    for (const badPath of ['', '/abs.ts', 'dir/', 'a//b.ts', './rel.ts', 'a/./b.ts', '../escape.ts', 'a\\b.ts', 'a\0b.ts']) {
      await expect(createPullRequestWithFiles({ ...baseOpts, files: [{ path: badPath, content: 'x' }] })).rejects.toThrow('Unsafe repository path')
    }

    await expect(createPullRequestWithFiles({ ...baseOpts, files: [] })).rejects.toThrow('At least one file change')
    await expect(createPullRequestWithFiles({
      ...baseOpts,
      files: [
        { path: 'dup.ts', content: '1' },
        { path: 'dup.ts', content: '2' },
      ],
    })).rejects.toThrow('Duplicate repository path')

    await expect(createPullRequestWithFiles({ ...baseOpts, owner: '..', repo: 'stacks' })).rejects.toThrow('invalid characters')
    await expect(createPullRequestWithFiles({ ...baseOpts, owner: 'stacksjs', repo: 'a/b' })).rejects.toThrow('invalid characters')

    await expect(
      fetchRepositoryFile('stacksjs', 'stacks', 'README.md', 'main', {
        anonymous: true,
        maxBytes: Number.NaN,
        fetch: (async () => new Response(JSON.stringify({ type: 'file', encoding: 'base64', content: 'aGk=', size: 2 }))) as typeof fetch,
      }),
    ).rejects.toThrow(RangeError)
  })

  test('fetchAllRepos rejects invalid repo visibility type', async () => {
    await expect(
      fetchAllRepos(['stacksjs'], { type: 'invalid-type' as any }),
    ).rejects.toThrow('Invalid GitHub repo type')
  })

  test('fetchWorkflowRuns clamps NaN, negative, float, and >100 limits cleanly', async () => {
    const origFetch = globalThis.fetch
    const origToken = process.env.GITHUB_TOKEN
    const urls: string[] = []
    process.env.GITHUB_TOKEN = 'test-token'
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input))
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 })
    }) as typeof fetch

    try {
      await fetchWorkflowRuns('stacksjs', 'stacks', { limit: Number.NaN })
      await fetchWorkflowRuns('stacksjs', 'stacks', { limit: -5 })
      await fetchWorkflowRuns('stacksjs', 'stacks', { limit: 5.9 })
      await fetchWorkflowRuns('stacksjs', 'stacks', { limit: 999 })

      expect(urls[0]).toContain('per_page=20')
      expect(urls[1]).toContain('per_page=1')
      expect(urls[2]).toContain('per_page=5')
      expect(urls[3]).toContain('per_page=100')
    }
    finally {
      globalThis.fetch = origFetch
      if (origToken === undefined)
        delete process.env.GITHUB_TOKEN
      else
        process.env.GITHUB_TOKEN = origToken
    }
  })

  test('detectNewlyFailedRuns handles negative/NaN cooldownMs, malformed timestamps, and sticky-red deduplication', () => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    const prev = new Map<string, PreviousRunState>([
      ['stacksjs/stacks', {
        repoFullName: 'stacksjs/stacks',
        lastConclusion: 'success',
        lastRunId: 1000,
        lastNotifiedAt: '2026-06-01T12:05:00Z', // future clock skew
      }],
    ])

    // Negative or NaN cooldown disables cooldown rather than silencing future-skewed timestamps
    expect(detectNewlyFailedRuns({ repos: [makeRepoStatus()] }, prev, { now, cooldownMs: -1000 })).toHaveLength(1)
    expect(detectNewlyFailedRuns({ repos: [makeRepoStatus()] }, prev, { now, cooldownMs: Number.NaN })).toHaveLength(1)

    // Same failed run id stays silent even when cooldown is 0
    const stickyPrev = new Map<string, PreviousRunState>([
      ['stacksjs/stacks', {
        repoFullName: 'stacksjs/stacks',
        lastConclusion: 'failure',
        lastRunId: 1001,
        lastNotifiedAt: 'not-a-date',
      }],
    ])
    expect(detectNewlyFailedRuns({ repos: [makeRepoStatus()] }, stickyPrev, { now, cooldownMs: 0 })).toEqual([])

    // Pending status never triggers transition even with failed conclusion
    expect(detectNewlyFailedRuns({ repos: [makeRepoStatus({ status: 'pending' })] }, new Map(), { now })).toEqual([])
  })

  test('detectRunnerPressure handles NaN/non-positive options, future samples, and invalid timestamps safely', () => {
    const now = Date.parse('2026-06-01T12:10:00Z')
    const samples = [
      { org: 'stacksjs', running: 10, queued: 15, cap: 20, sampledAt: 'not-a-date' },
      { org: 'stacksjs', running: 10, queued: 15, cap: 20, sampledAt: '2026-06-01T12:00:00Z' },
      { org: 'stacksjs', running: 10, queued: 15, cap: 20, sampledAt: '2026-06-01T12:10:00Z' },
      { org: 'stacksjs', running: 10, queued: 0, cap: 20, sampledAt: '2026-06-01T12:15:00Z' }, // future sample ignored
    ]

    expect(detectRunnerPressure(samples, new Map(), { queuedThreshold: 10, windowMinutes: 0, now })).toEqual([])
    expect(detectRunnerPressure(samples, new Map(), { queuedThreshold: 10, windowMinutes: -5, now })).toEqual([])
    expect(detectRunnerPressure(samples, new Map(), { queuedThreshold: Number.NaN, windowMinutes: 10, now })).toEqual([])
    expect(detectRunnerPressure(samples, new Map(), { queuedThreshold: 10, windowMinutes: 10, now: Number.NaN })).toEqual([])

    const actions = detectRunnerPressure(samples, new Map(), { queuedThreshold: 10, windowMinutes: 10, now })
    expect(actions).toHaveLength(1)
    expect(actions[0]?.action).toBe('fire')
    expect(actions[0]?.sustainedMs).toBe(10 * 60_000)
  })

  test('classifyRunConclusion classifies every GitHub Actions conclusion deterministically', () => {
    expect(classifyRunConclusion('success')).toBe('success')
    expect(classifyRunConclusion('neutral')).toBe('success')
    expect(classifyRunConclusion('skipped')).toBe('skipped')
    expect(classifyRunConclusion('cancelled')).toBe('cancelled')
    expect(classifyRunConclusion('failure')).toBe('failure')
    expect(classifyRunConclusion('timed_out')).toBe('failure')
    expect(classifyRunConclusion(null)).toBe('failure')
  })
})
