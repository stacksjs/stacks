import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const FUNCTIONS_DIR = join(ROOT, 'storage/framework/defaults/functions')

const originalFetch = globalThis.fetch
const originalDocument = (globalThis as { document?: unknown }).document
const originalWindow = (globalThis as { window?: unknown }).window

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory())
      out.push(...collectTsFiles(full))
    else if (entry.name.endsWith('.ts'))
      out.push(full)
  }
  return out
}

describe('Phase 2b dashboard client APIs & commerce composables', () => {
  beforeEach(() => {
    ;(globalThis as { document?: unknown }).document = {
      cookie: 'stacks_csrf=r2-csrf-token',
    }
    ;(globalThis as { window?: unknown }).window = {
      location: {
        origin: 'http://localhost:3333',
        href: 'http://localhost:3333/commerce/orders',
      },
      localStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    }
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    ;(globalThis as { document?: unknown }).document = originalDocument
    ;(globalThis as { window?: unknown }).window = originalWindow
  })

  it('uses dashboardApi (zero raw fetch) across api.ts, blog.ts, releases.ts, and all commerce composables', () => {
    const files = [
      join(FUNCTIONS_DIR, 'api.ts'),
      join(FUNCTIONS_DIR, 'blog.ts'),
      join(FUNCTIONS_DIR, 'releases.ts'),
      ...collectTsFiles(join(FUNCTIONS_DIR, 'commerce')),
    ]

    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      expect(source).not.toMatch(/\bfetch\s*\(/)
    }
  })

  it('functions/api.ts serializes falsy bodies (0, false, "") and encodes resource IDs', async () => {
    const calls: Array<{ url: string, method: string, body: unknown }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method || 'GET',
        body: init?.body,
      })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const { post, createResource } = await import('../../storage/framework/defaults/functions/api.ts?r2-falsy-bodies')

    await post('/zero', 0)
    await post('/false', false)
    await post('/empty', '')

    expect(calls[0]?.body).toBe('0')
    expect(calls[1]?.body).toBe('false')
    expect(calls[2]?.body).toBe('""')

    const resource = createResource<{ id: string }>('/items')
    await resource.get('a/b?c=1')
    expect(calls[3]?.url).toBe('http://localhost:3333/api/items/a%2Fb%3Fc%3D1')
  })

  it('functions/releases.ts surfaces non-2xx API failures into error.value', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Upstream unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch

    const { useReleases } = await import('../../storage/framework/defaults/functions/releases.ts?r2-error')
    const { fetchAll, error, releases } = useReleases()
    await fetchAll()
    expect(releases.value).toEqual([])
    expect(error.value).toBeTruthy()
    expect(error.value).toContain('Upstream unavailable')
  })

  it('createCommerceResource unwraps bare arrays and { data } envelopes and updates storage immutably', async () => {
    let phase = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method || 'GET'
      const url = String(input)
      if (method === 'GET' && phase === 0) {
        return new Response(JSON.stringify([{ id: 1, name: 'Alpha' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'GET' && phase === 1) {
        return new Response(JSON.stringify({ data: [{ id: 2, name: 'Beta' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST') {
        return new Response(JSON.stringify({ data: { id: 3, name: 'Gamma' } }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'PATCH') {
        expect(url).toContain('/3')
        return new Response(JSON.stringify({ id: 3, name: 'Gamma Updated' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const { createCommerceResource } = await import('../../storage/framework/defaults/functions/commerce/commerce-resource')
    const resource = createCommerceResource<{ id: number, name: string }>({
      endpoint: '/commerce/test-items',
      storageKey: 'test_r2_commerce_items',
      singular: 'item',
      plural: 'items',
    })

    const bare = await resource.fetchAll()
    expect(bare).toEqual([{ id: 1, name: 'Alpha' }])

    phase = 1
    const wrapped = await resource.fetchAll()
    expect(wrapped).toEqual([{ id: 2, name: 'Beta' }])

    const beforeCreate = resource.items.value
    const created = await resource.create({ id: 3, name: 'Gamma' })
    expect(created).toEqual({ id: 3, name: 'Gamma' })
    expect(resource.items.value).not.toBe(beforeCreate)
    expect(resource.items.value.map(i => i.id)).toEqual([2, 3])

    const beforeUpdate = resource.items.value
    const updated = await resource.update({ id: 3, name: 'Gamma Updated' })
    expect(updated?.name).toBe('Gamma Updated')
    expect(resource.items.value).not.toBe(beforeUpdate)
    expect(resource.items.value.find(i => i.id === 3)?.name).toBe('Gamma Updated')

    const beforeDelete = resource.items.value
    const deleted = await resource.remove(3)
    expect(deleted).toBe(true)
    expect(resource.items.value).not.toBe(beforeDelete)
    expect(resource.items.value.map(i => i.id)).toEqual([2])
  })

  it('useDirectUpload exposes abort(), sets a finite XHR timeout, and extracts clean JSON errors', () => {
    const source = readFileSync(join(FUNCTIONS_DIR, 'uploads.ts'), 'utf8')
    expect(source).toContain('abort: () => void')
    expect(source).toContain('xhr.timeout = DIRECT_UPLOAD_TIMEOUT_MS')
    expect(source).toContain('xhr.ontimeout')
    expect(source).toContain('extractErrorMessage')
    expect(source).toContain('uploadSeq')
  })
})
