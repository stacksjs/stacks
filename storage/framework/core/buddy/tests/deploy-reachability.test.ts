import { describe, expect, it } from 'bun:test'
import { probePublicHttpsReachability } from '../src/deploy-reachability'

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
