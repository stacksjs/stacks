import { afterEach, describe, expect, test } from 'bun:test'
import { cdnPurgerFromConfig, purgeCdn, useCdnPurger } from '../src/cdn-purge'
import {
  createFastlyCdnClient,
  FastlyApiError,
  fastlyPurger,
} from '../src/drivers/fastly'

afterEach(() => useCdnPurger(null))

describe('Fastly CDN driver (#265)', () => {
  test('declaratively reconciles a Fastly service fronting any origin, validates, and activates', async () => {
    const calls: Array<{ method: string, url: string, body?: unknown }> = []
    const client = createFastlyCdnClient({
      apiKey: 'fastly-test-key',
      fetch: async (url, init) => {
        const headers = init?.headers as Record<string, string>
        expect(headers['Fastly-Key']).toBe('fastly-test-key')
        calls.push({
          method: init?.method ?? 'GET',
          url,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        })

        if (url.endsWith('/service') && init?.method === 'GET')
          return Response.json([{ id: 'svc-123', name: 'stacks-prod', type: 'vcl', versions: [{ number: 3, active: true }] }])
        if (url.endsWith('/service/svc-123/version/3/clone'))
          return Response.json({ number: 4 })
        if (url.includes('/version/4/domain/') && init?.method === 'PUT')
          return new Response(JSON.stringify({ msg: 'Record not found' }), { status: 404 })
        if (url.includes('/version/4/backend/') && init?.method === 'PUT')
          return new Response(JSON.stringify({ msg: 'Record not found' }), { status: 404 })
        if (url.includes('/version/4/healthcheck/') && init?.method === 'PUT')
          return new Response(JSON.stringify({ msg: 'Record not found' }), { status: 404 })
        if (url.endsWith('/service/svc-123/version/4/validate'))
          return Response.json({ status: 'ok', errors: [], warnings: [] })

        return Response.json({ status: 'ok' })
      },
    })

    const result = await client.reconcileService({
      name: 'stacks-prod',
      domains: ['app.stacksjs.com'],
      backends: [{ name: 'hetzner-origin', address: 'origin.stacksjs.com', port: 443, useSsl: true, healthcheck: 'app-health' }],
      healthchecks: [{ name: 'app-health', host: 'origin.stacksjs.com', path: '/health' }],
    })

    expect(result).toEqual({
      serviceId: 'svc-123',
      createdService: false,
      version: 4,
      domains: ['app.stacksjs.com'],
      backends: ['hetzner-origin'],
      healthchecks: ['app-health'],
      activated: true,
    })
    expect(calls.some(c => c.url.endsWith('/version/4/activate') && c.method === 'PUT')).toBe(true)
  })

  test('aborts activation loudly when Fastly version validation returns errors', async () => {
    const client = createFastlyCdnClient({
      apiKey: 'fastly-test-key',
      fetch: async (url, init) => {
        if (url.endsWith('/service') && init?.method === 'GET')
          return Response.json([])
        if (url.endsWith('/service') && init?.method === 'POST')
          return Response.json({ id: 'svc-new', name: 'bad-svc', type: 'vcl', versions: [{ number: 1, active: false }] })
        if (url.endsWith('/validate'))
          return Response.json({ status: 'error', errors: ['Invalid backend address'] })

        return Response.json({ status: 'ok' })
      },
    })

    await expect(client.reconcileService({
      name: 'bad-svc',
      domains: ['bad.example.com'],
      backends: [{ name: 'origin', address: '127.0.0.1' }],
    })).rejects.toBeInstanceOf(FastlyApiError)
  })

  test('integrates with purgeCdn for URLs, Surrogate-Key tags, purge-all, soft purge, and config resolution', async () => {
    const seen: Array<{ method: string, url: string, headers: Record<string, string> }> = []
    const client = createFastlyCdnClient({
      apiKey: 'fastly-test-key',
      fetch: async (url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        seen.push({ method: init?.method ?? 'GET', url, headers })
        if (init?.method === 'PURGE')
          return Response.json({ status: 'ok', id: 'purge-url-1' })
        if (url.endsWith('/purge'))
          return Response.json({ products: 'purge-key-1', home: 'purge-key-2' })

        return Response.json({ status: 'ok' })
      },
    })

    useCdnPurger(fastlyPurger({ client, serviceId: 'svc-123', soft: true, sleep: async () => {} }))

    const partial = await purgeCdn({
      urls: ['https://app.stacksjs.com/'],
      tags: ['products', 'home'],
      prefixes: ['/api'],
    })
    expect(partial.provider).toBe('fastly')
    expect(partial.ok).toBe(false) // prefix purge explicitly refused
    expect(partial.results).toEqual([
      { kind: 'url', items: ['https://app.stacksjs.com/'], ok: true, id: 'purge-url-1' },
      { kind: 'tag', items: ['products', 'home'], ok: true, id: 'purge-key-1' },
      { kind: 'prefix', items: ['/api'], ok: false, error: 'Prefix purge is not supported by Fastly; purge by Surrogate-Key tag or URL.' },
    ])
    expect(seen[0]?.headers['Fastly-Soft-Purge']).toBe('1')
    expect(seen[1]?.headers['Surrogate-Key']).toBe('products home')

    const all = await purgeCdn({ everything: true })
    expect(all).toEqual({
      provider: 'fastly',
      ok: true,
      results: [{ kind: 'everything', items: [], ok: true }],
    })

    const resolved = cdnPurgerFromConfig(
      { infrastructure: { cdn: { provider: 'fastly', serviceId: 'svc-123' } } },
      { FASTLY_API_KEY: 'fastly-test-key' },
      {},
    )
    expect(resolved.purger?.name).toBe('fastly')
    expect(resolved.reason).toBeNull()

    const missingKey = cdnPurgerFromConfig(
      { infrastructure: { cdn: { provider: 'fastly', serviceId: 'svc-123' } } },
      {},
      {},
    )
    expect(missingKey.purger).toBeNull()
    expect(missingKey.reason).toContain('FASTLY_API_KEY')
  })
})
