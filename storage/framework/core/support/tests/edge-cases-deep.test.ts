import { describe, expect, it } from 'bun:test'
import { createAuthenticatedSupportSession, createSupportClient, SupportError } from '../src/server'

describe('support client & authenticated session deep edge cases', () => {
  it('validates client configuration (URL scheme, credentials, query/hash, keys, timeout bounds)', () => {
    expect(() => createSupportClient({ key: '   ', project: 'proj' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: '' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', readKey: '  ' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'http://hq.support' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'https://user:pass@hq.support' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'https://hq.support?foo=1' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'https://hq.support#frag' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', timeoutMs: 0 })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', timeoutMs: 120001 })).toThrow(SupportError)

    // Loopback HTTP is blocked by default (SSRF) and only permitted with allowPrivateHosts: true
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'http://localhost:4000/' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'http://127.0.0.1:4000' })).toThrow(SupportError)
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'http://localhost:4000/', allowPrivateHosts: true })).not.toThrow()
    expect(() => createSupportClient({ key: 'k', project: 'p', url: 'http://127.0.0.1:4000', allowPrivateHosts: true })).not.toThrow()
  })

  it('uses readKey for list, write key + Idempotency-Key for mutations, maps HTTP statuses, and rejects bad payloads', async () => {
    const seen: Array<{ url: string, auth: string | null, idem: string | null, method: string }> = []
    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const url = String(input)
      seen.push({ url, auth: headers.get('Authorization'), idem: headers.get('Idempotency-Key'), method: init?.method ?? 'GET' })
      if (url.includes('status=401')) return new Response('secret body should not leak', { status: 401 })
      if (url.includes('status=429')) return new Response('rate limited', { status: 429 })
      if (url.includes('status=422')) return new Response('invalid', { status: 422 })
      if (url.includes('status=503')) return new Response('down', { status: 503 })
      if (url.includes('status=badjson')) return new Response('not-json', { status: 200 })
      if (url.includes('status=badshape')) return Response.json({ conversations: [{ id: '' }], nextCursor: null })
      if (url.endsWith('/events')) return Response.json({ id: 'evt_1', accepted: true })
      return Response.json({ conversations: [], nextCursor: null })
    }

    const client = createSupportClient({ key: 'write-key', readKey: 'read-key', project: 'my/proj', fetch: mockFetch as typeof fetch })

    const page = await client.conversations.list({ limit: 25 })
    expect(page.conversations).toEqual([])
    expect(seen[0]?.auth).toBe('Bearer read-key')
    expect(seen[0]?.url).toContain('/projects/my%2Fproj/conversations?limit=25')

    const tracked = await client.track({ externalId: 'u1', event: 'signup', idempotencyKey: 'idem-1' })
    expect(tracked).toEqual({ id: 'evt_1', accepted: true })
    expect(seen[1]?.auth).toBe('Bearer write-key')
    expect(seen[1]?.idem).toBe('idem-1')

    // Validation errors before hitting network
    expect(() => client.conversations.list({ limit: 0 })).toThrow(SupportError)
    expect(() => client.conversations.list({ limit: 101 })).toThrow(SupportError)
    expect(() => client.conversations.reply('c1', { body: 'hi', visibility: 'secret' as 'public', idempotencyKey: 'k1' })).toThrow(SupportError)

    // Upstream status code mapping never leaks response bodies
    const expectCode = async (status: string, expected: string) => {
      try {
        await client.conversations.list({ status })
        throw new Error('should have thrown')
      }
      catch (err) {
        expect(err).toBeInstanceOf(SupportError)
        expect((err as SupportError).code).toBe(expected)
        expect((err as SupportError).message).not.toContain('secret body')
      }
    }
    await expectCode('401', 'unauthorized')
    await expectCode('429', 'quota_exceeded')
    await expectCode('422', 'validation')
    await expectCode('503', 'unavailable')
    await expectCode('badjson', 'bad_response')
    await expectCode('badshape', 'bad_response')
  })

  it('derives authenticated support sessions strictly from server identity and tenant context', async () => {
    const received: Array<{ externalId: string, email?: string, name?: string }> = []
    const client = {
      async createSession(identity: { externalId: string, email?: string, name?: string }) {
        received.push(identity)
        return { token: 'tok', expiresAt: '2030-01-01T00:00:00Z', contact: { id: 'c1' } }
      },
    }

    await expect(createAuthenticatedSupportSession(client, { user: async () => null })).rejects.toMatchObject({ code: 'unauthorized', status: 401 })
    await expect(createAuthenticatedSupportSession(client, { user: async () => ({ id: Number.NaN }) })).rejects.toMatchObject({ code: 'unauthorized', status: 401 })
    await expect(createAuthenticatedSupportSession(client, { user: async () => ({ id: 42 }) }, { resolveTenant: () => '   ' })).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    // Does NOT expose email/name unless explicitly opted in
    await createAuthenticatedSupportSession(client, { user: async () => ({ id: 42, email: 'a@b.com', name: 'Alice' }) })
    expect(received[0]).toEqual({ externalId: 'user:42' })

    // Encodes tenant + user IDs and exposes opted-in string fields only
    await createAuthenticatedSupportSession(
      client,
      { user: async () => ({ id: 'u/1', email: 'a@b.com', name: 123 }) },
      { expose: ['email', 'name'], resolveTenant: () => 'org:9' },
    )
    expect(received[1]).toEqual({ externalId: 'tenant:org%3A9:user:u%2F1', email: 'a@b.com' })
  })
})
