/**
 * stacksjs/stacks#3567: purging a CDN at runtime, batched and rate limited,
 * with each provider call's outcome reported.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  cloudflarePurger,
  cloudfrontPurger,
  purgeCdn,
  purgeCloudflareDnsCache,
  resolveCloudflareDnsPurgeTarget,
  useCdnPurger,
} from '../src/cdn-purge'

afterEach(() => useCdnPurger(null))

function cloudflareClient(fail?: (body: any) => boolean) {
  const calls: any[] = []
  return {
    calls,
    async purgeCache(zone: string, body: any) {
      calls.push({ zone, ...body })
      if (fail?.(body))
        throw new Error('Cloudflare API error 1134: rate limited')
      return true
    },
  }
}

describe('Cloudflare', () => {
  test('purges URLs and tags in batches of 30, spaced to the rate limit', async () => {
    const client = cloudflareClient()
    const sleeps: number[] = []
    const purger = cloudflarePurger({ client, zone: 'example.com', maxCallsPerMinute: 600, sleep: async (ms) => { sleeps.push(ms) } })
    const urls = Array.from({ length: 65 }, (_, i) => `https://example.com/v1/suggest?q=${i}`)
    const results = await purger.purge({ urls, tags: ['suggest'] })

    expect(client.calls.map(call => (call.files ?? call.tags).length)).toEqual([30, 30, 5, 1])
    expect(client.calls[3]).toEqual({ zone: 'example.com', tags: ['suggest'] })
    expect(results.every(result => result.ok)).toBe(true)
    // Four calls at ten a second: three waits.
    expect(sleeps).toHaveLength(3)
  })

  test('reports a failed batch with its items and the provider\'s error, and carries on', async () => {
    const client = cloudflareClient(body => body.files?.includes('https://example.com/bad'))
    useCdnPurger(cloudflarePurger({ client, zone: 'example.com', sleep: async () => {} }))
    const result = await purgeCdn({ urls: ['https://example.com/bad'], tags: ['ok'] })
    expect(result.ok).toBe(false)
    expect(result.results).toEqual([
      { kind: 'url', items: ['https://example.com/bad'], ok: false, error: 'Cloudflare API error 1134: rate limited' },
      { kind: 'tag', items: ['ok'], ok: true },
    ])
  })

  test('purges everything in one call, and says prefixes are not available', async () => {
    const client = cloudflareClient()
    const purger = cloudflarePurger({ client, zone: 'example.com', sleep: async () => {} })
    expect(await purger.purge({ everything: true })).toEqual([{ kind: 'everything', items: [], ok: true }])
    expect(client.calls).toEqual([{ zone: 'example.com', purgeEverything: true }])
    expect((await purger.purge({ prefixes: ['/v1'] }))[0]).toMatchObject({ kind: 'prefix', ok: false })
  })
})

describe('CloudFront', () => {
  test('invalidates URL paths and prefixes, and refuses tags by name', async () => {
    const invalidations: any[] = []
    const client = { async createInvalidation(options: any) { invalidations.push(options); return { Id: `I${invalidations.length}`, Status: 'InProgress' } } }
    const purger = cloudfrontPurger({ client, distributionId: 'E123', sleep: async () => {} })
    const results = await purger.purge({ urls: ['https://example.com/a?x=1', '/b'], prefixes: ['/v1/suggest'], tags: ['suggest'] })
    expect(invalidations.map(i => i.paths)).toEqual([['/a?x=1', '/b'], ['/v1/suggest*']])
    expect(invalidations[0].distributionId).toBe('E123')
    expect(results.map(r => [r.kind, r.ok, r.id])).toEqual([['url', true, 'I1'], ['prefix', true, 'I2'], ['tag', false, undefined]])
  })

  test('maps a provider error to its batch', async () => {
    const client = { async createInvalidation() { throw new Error('TooManyInvalidationsInProgress') } }
    const results = await cloudfrontPurger({ client, distributionId: 'E123', sleep: async () => {} }).purge({ everything: true })
    expect(results).toEqual([{ kind: 'everything', items: [], ok: false, error: 'TooManyInvalidationsInProgress' }])
  })
})

test('without a configured CDN, nothing pretends to purge', async () => {
  useCdnPurger(null)
  const original = process.env.CLOUDFRONT_DISTRIBUTION_ID
  delete process.env.CLOUDFRONT_DISTRIBUTION_ID
  try {
    const { resolveCdnPurger } = await import('../src/cdn-purge')
    const purger = await resolveCdnPurger()
    if (purger === null) {
      const result = await purgeCdn({ urls: ['https://example.com/'] })
      expect(result).toMatchObject({ provider: 'none', ok: false })
    }
  }
  finally {
    if (original !== undefined)
      process.env.CLOUDFRONT_DISTRIBUTION_ID = original
  }
})

describe('Cloudflare proxied DNS cache purge', () => {
  test('resolves a purge target for Cloudflare DNS with registrar.proxied hosts', () => {
    const config = {
      infrastructure: {
        dns: {
          provider: 'cloudflare',
          domain: 'example.com',
          registrar: {
            provider: 'porkbun',
            proxied: ['example.com', 'www.example.com'],
          },
          zone: {
            ssl: 'strict',
            alwaysUseHttps: true,
          },
        },
      },
    }

    const resolved = resolveCloudflareDnsPurgeTarget(config, {
      CLOUDFLARE_API_TOKEN: 'cf-token-123',
      CLOUDFLARE_ZONE_ID: 'zone-abc',
    })

    expect(resolved).toEqual({
      target: {
        zone: 'example.com',
        hosts: ['example.com', 'www.example.com'],
        apiToken: 'cf-token-123',
        zoneId: 'zone-abc',
        accountId: undefined,
      },
      error: null,
    })
  })

  test('honours explicit unproxied config and purgeOnDeploy: false during deploy, while allowing manual purge', () => {
    const unproxied = {
      infrastructure: {
        dns: {
          provider: 'cloudflare',
          domain: 'example.com',
          registrar: { proxied: [] },
        },
      },
    }
    expect(resolveCloudflareDnsPurgeTarget(unproxied, { CLOUDFLARE_API_TOKEN: 'tok' })).toEqual({ target: null, error: null })
    expect(resolveCloudflareDnsPurgeTarget(unproxied, { CLOUDFLARE_API_TOKEN: 'tok' }, { forDeploy: false }).target?.zone).toBe('example.com')

    const optOut = {
      infrastructure: {
        dns: {
          provider: 'cloudflare',
          domain: 'example.com',
          proxied: true,
          purgeOnDeploy: false,
        },
      },
    }
    expect(resolveCloudflareDnsPurgeTarget(optOut, { CLOUDFLARE_API_TOKEN: 'tok' })).toEqual({ target: null, error: null })
    expect(resolveCloudflareDnsPurgeTarget(optOut, { CLOUDFLARE_API_TOKEN: 'tok' }, { forDeploy: false }).target?.zone).toBe('example.com')
  })

  test('reports missing CLOUDFLARE_API_TOKEN clearly when proxied DNS purge is active', () => {
    const config = {
      infrastructure: {
        dns: {
          provider: 'cloudflare',
          domain: 'example.com',
          proxied: ['example.com'],
        },
      },
    }
    const resolved = resolveCloudflareDnsPurgeTarget(config, {})
    expect(resolved.target).toBeNull()
    expect(resolved.error).toContain('CLOUDFLARE_API_TOKEN')
  })

  test('ignores non-Cloudflare DNS providers', () => {
    const config = {
      infrastructure: {
        dns: {
          provider: 'route53',
          domain: 'example.com',
        },
      },
    }
    expect(resolveCloudflareDnsPurgeTarget(config, { CLOUDFLARE_API_TOKEN: 'tok' })).toEqual({ target: null, error: null })
  })

  test('purgeCloudflareDnsCache purges everything on the zone and reports failures cleanly', async () => {
    const config = {
      infrastructure: {
        dns: {
          provider: 'cloudflare',
          domain: 'example.com',
          registrar: { proxied: ['example.com', 'www.example.com'] },
        },
      },
    }

    const okClient = cloudflareClient()
    const ok = await purgeCloudflareDnsCache(config, {
      env: { CLOUDFLARE_API_TOKEN: 'tok' },
      createClient: () => okClient,
    })
    expect(ok).toEqual({
      attempted: true,
      purged: true,
      zone: 'example.com',
      hosts: ['example.com', 'www.example.com'],
    })
    expect(okClient.calls).toEqual([{ zone: 'example.com', purgeEverything: true }])

    const failingClient = cloudflareClient(() => true)
    const failed = await purgeCloudflareDnsCache(config, {
      env: { CLOUDFLARE_API_TOKEN: 'tok' },
      createClient: () => failingClient,
    })
    expect(failed.attempted).toBe(true)
    expect(failed.purged).toBe(false)
    expect(failed.error).toContain('rate limited')
  })
})

test('blank CloudFront prefixes never expand to a distribution-wide invalidation', async () => {
  const paths: string[] = []
  const purger = cloudfrontPurger({
    distributionId: 'E123',
    client: {
      async createInvalidation(input) {
        paths.push(...input.paths)
        return { Id: 'I1', Status: 'InProgress' }
      },
    },
    sleep: async () => {},
  })
  const results = await purger.purge({ prefixes: ['', '  ', '/assets/'] })
  expect(paths).toEqual(['/assets/*'])
  expect(results).toContainEqual(expect.objectContaining({ kind: 'prefix', items: ['', '  '], ok: false }))
})

test('a failed rate limit wait preserves earlier results and reports the affected batch', async () => {
  const sleep = async () => { throw new Error('wait interrupted') }
  const providers = [
    cloudflarePurger({ client: cloudflareClient(), zone: 'example.com', batchSize: 1, sleep }),
    cloudfrontPurger({
      client: { createInvalidation: async () => ({ Id: 'I1', Status: 'InProgress' }) },
      distributionId: 'E123',
      batchSize: 1,
      sleep,
    }),
  ]
  for (const purger of providers) {
    const results = await purger.purge({ urls: ['https://example.com/first', 'https://example.com/second'] })
    expect(results[0]?.ok).toBe(true)
    expect(results[1]).toEqual({ kind: 'url', items: ['https://example.com/second'], ok: false, error: 'wait interrupted' })
  }
})

test('CloudFront responses missing invalidation IDs do not count as successful purges', async () => {
  const client = { createInvalidation: async () => ({ Id: '', Status: '' }) }
  useCdnPurger(cloudfrontPurger({ client, distributionId: 'E123' }))
  const result = await purgeCdn({ everything: true })
  expect(result.ok).toBe(false)
  expect(result.results[0]?.error).toContain('invalidation ID')
})

test('a Cloudflare client setup failure is reported before any purge attempt', async () => {
  const config = { infrastructure: { dns: { provider: 'cloudflare', domain: 'example.test', proxied: true } } }
  const result = await purgeCloudflareDnsCache(config, {
    env: { CLOUDFLARE_API_TOKEN: 'fixture' },
    createClient: () => { throw new Error('client unavailable') },
  })
  expect(result).toMatchObject({ attempted: false, purged: false, error: 'client unavailable' })
})
