import { describe, expect, it } from 'bun:test'
import { probePublicHttpsReachability, purgeCloudflareCacheAfterDeploy } from '../src/deploy-reachability'

describe('probePublicHttpsReachability', () => {
  it('reports reachable when HTTPS responds', async () => {
    const res = await probePublicHttpsReachability('projectshq.org', {
      fetcher: async () => new Response(null, { status: 200 }),
    })
    expect(res.reachable).toBe(true)
    expect(res.status).toBe(200)
    expect(res.diagnosis).toBeUndefined()
  })

  it('diagnoses Cloudflare-only port 443 restriction when HTTP answers but HTTPS times out without Cloudflare CDN', async () => {
    const res = await probePublicHttpsReachability('projectshq.org', {
      cloudflareCdnEnabled: false,
      fetcher: async (input) => {
        const url = String(input)
        if (url.startsWith('https://'))
          throw new Error('Connection timed out')
        return new Response(null, { status: 301, headers: { Location: 'https://projectshq.org/' } })
      },
    })
    expect(res.reachable).toBe(false)
    expect(res.httpReachable).toBe(true)
    expect(res.diagnosis).toContain('restricts port 443 to Cloudflare edge IPs')
    expect(res.diagnosis).toContain('CLOUDFLARE_API_TOKEN')
  })

  it('reports propagation guidance when Cloudflare CDN is enabled and HTTPS is not reachable yet', async () => {
    const res = await probePublicHttpsReachability('projectshq.org', {
      cloudflareCdnEnabled: true,
      fetcher: async () => {
        throw new Error('Connection timed out')
      },
    })
    expect(res.reachable).toBe(false)
    expect(res.diagnosis).toContain('delegated to Cloudflare')
  })
})

describe('purgeCloudflareCacheAfterDeploy', () => {
  it('skips cleanly when CLOUDFLARE_API_TOKEN is absent', async () => {
    const res = await purgeCloudflareCacheAfterDeploy('the-settlers-remake.stacksjs.com', { apiToken: '' })
    expect(res.purged).toBe(false)
    expect(res.skippedReason).toContain('CLOUDFLARE_API_TOKEN')
  })

  it('resolves the apex Cloudflare zone from a subdomain and purges the deployed host', async () => {
    const calls: Array<{ url: string, body?: string }> = []
    const res = await purgeCloudflareCacheAfterDeploy('the-settlers-remake.stacksjs.com', {
      apiToken: 'cf-test-token',
      fetcher: async (input, init) => {
        const url = String(input)
        calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined })
        if (url.includes('zones?name=the-settlers-remake.stacksjs.com'))
          return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 })
        if (url.includes('zones?name=stacksjs.com'))
          return new Response(JSON.stringify({ success: true, result: [{ id: 'zone-123', name: 'stacksjs.com' }] }), { status: 200 })
        if (url.endsWith('/zones/zone-123/purge_cache'))
          return new Response(JSON.stringify({ success: true }), { status: 200 })
        return new Response('unexpected', { status: 500 })
      },
    })
    expect(res).toEqual({
      domain: 'the-settlers-remake.stacksjs.com',
      purged: true,
      zoneId: 'zone-123',
      zoneName: 'stacksjs.com',
      mode: 'hosts',
    })
    expect(calls.at(-1)?.body).toContain('"hosts":["the-settlers-remake.stacksjs.com"]')
  })

  it('falls back to purge_everything when host purge is refused on non-Enterprise plans', async () => {
    let purgeCalls = 0
    const res = await purgeCloudflareCacheAfterDeploy('app.stacksjs.com', {
      apiToken: 'cf-test-token',
      fetcher: async (input) => {
        const url = String(input)
        if (url.includes('zones?name=stacksjs.com'))
          return new Response(JSON.stringify({ success: true, result: [{ id: 'zone-999', name: 'stacksjs.com' }] }), { status: 200 })
        if (url.includes('zones?name='))
          return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 })
        if (url.endsWith('/zones/zone-999/purge_cache')) {
          purgeCalls++
          return purgeCalls === 1
            ? new Response(JSON.stringify({ success: false }), { status: 400 })
            : new Response(JSON.stringify({ success: true }), { status: 200 })
        }
        return new Response('unexpected', { status: 500 })
      },
    })
    expect(res.purged).toBe(true)
    expect(res.mode).toBe('everything')
    expect(purgeCalls).toBe(2)
  })
})
