import { afterEach, describe, expect, test } from 'bun:test'
import { fetchBotPRCounts, fetchPullRequestCounts } from '../src/bots'

const originalFetch = globalThis.fetch
const originalToken = process.env.GITHUB_TOKEN

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalToken === undefined)
    delete process.env.GITHUB_TOKEN
  else
    process.env.GITHUB_TOKEN = originalToken
})

function stubSearch(requests: string[]): void {
  process.env.GITHUB_TOKEN = 'test-token'
  globalThis.fetch = (async (input: string | URL | Request) => {
    requests.push(String(input))
    return new Response(JSON.stringify({
      items: [
        { repository_url: 'https://api.github.com/repos/stacksjs/stacks' },
        { repository_url: 'https://api.github.com/repos/stacksjs/stacks' },
        { repository_url: 'https://api.github.com/repos/stacksjs/stx' },
      ],
      total_count: 3,
    }), { status: 200 })
  }) as typeof globalThis.fetch
}

describe('pull request counts', () => {
  test('counts qualifier matches per repository', async () => {
    const requests: string[] = []
    stubSearch(requests)

    const counts = await fetchPullRequestCounts('stacksjs', 'head:buddy-bot')

    expect(counts.get('stacksjs/stacks')).toBe(2)
    expect(counts.get('stacksjs/stx')).toBe(1)
    expect(decodeURIComponent(requests[0]!)).toContain('is:pr is:open org:stacksjs head:buddy-bot')
  })

  test('keeps the GitHub App helper as a compatibility wrapper', async () => {
    const requests: string[] = []
    stubSearch(requests)

    await fetchBotPRCounts('stacksjs', 'github-actions')

    expect(decodeURIComponent(requests[0]!)).toContain('author:app/github-actions')
  })
})

test('overlapping search pages count each PR once', async () => {
  process.env.GITHUB_TOKEN = 'test-token'
  const repositoryUrl = 'https://api.github.com/repos/org/app'
  globalThis.fetch = (async (input: string | URL | Request) => {
    const page = new URL(String(input)).searchParams.get('page')
    const ids = page === '1' ? Array.from({ length: 100 }, (_, i) => i + 1) : [100, 101]
    return Response.json({ total_count: 101, items: ids.map(id => ({ id, repository_url: repositoryUrl })) })
  }) as typeof fetch
  expect((await fetchPullRequestCounts('org', 'head:buddy')).get('org/app')).toBe(101)
})

test('PR searches stop at the last full page or the search result ceiling', async () => {
  process.env.GITHUB_TOKEN = 'test-token'
  for (const total of [100, 1500]) {
    let requests = 0
    globalThis.fetch = (async () => {
      const offset = requests++ * 100
      const items = Array.from({ length: 100 }, (_, i) => ({ id: offset + i, repository_url: 'https://api.github.com/repos/org/app' }))
      return Response.json({ total_count: total, items: offset >= total ? [] : items })
    }) as typeof fetch
    const counts = await fetchPullRequestCounts('org', 'head:buddy')
    expect(requests).toBe(total === 100 ? 1 : 10)
    expect(counts.get('org/app')).toBe(total === 100 ? 100 : 1000)
  }
})
