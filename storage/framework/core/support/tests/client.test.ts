import { describe, expect, test } from 'bun:test'
import { createSupportClient, SupportError } from '../src/server'

describe('support server client', () => {
  test('creates a customer session with credentials confined to the server request', async () => {
    const requests: Request[] = []
    const client = createSupportClient({
      key: 'secret-server-key',
      project: 'project/one',
      fetch: async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({ token: 'customer-token', expiresAt: '2026-11-13T22:00:00Z', contact: { id: 'contact-1', externalId: 'user-1' } })
      },
    })
    const session = await client.createSession({ externalId: 'user-1', name: 'Customer' })
    expect(session.token).toBe('customer-token')
    expect(requests[0]!.url).toBe('https://hq.support/api/v1/projects/project%2Fone/sessions')
    expect(requests[0]!.headers.get('Authorization')).toBe('Bearer secret-server-key')
    expect(await requests[0]!.json()).toEqual({ externalId: 'user-1', name: 'Customer' })
  })

  test('uses read credentials for summaries and forwards opaque cursor values safely', async () => {
    const client = createSupportClient({ key: 'write', readKey: 'read', project: 'p', fetch: async (input, init) => {
      const request = new Request(input, init)
      expect(request.headers.get('Authorization')).toBe('Bearer read')
      expect(new URL(request.url).searchParams.get('cursor')).toBe('a&status=resolved')
      return Response.json({ conversations: [{ id: 'c', subject: 'Help', status: 'open', customer_id: 'u', updated_at: '2026-11-13T00:00:00Z', unread_count: 1 }], nextCursor: null })
    } })
    expect((await client.conversations.list({ cursor: 'a&status=resolved' })).conversations[0]!.subject).toBe('Help')
  })

  test('sends idempotent writes once and surfaces quota errors without leaking response secrets', async () => {
    let attempts = 0
    const client = createSupportClient({ key: 'write', project: 'p', fetch: async (_input, init) => {
      attempts++
      expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('request-1')
      return Response.json({ code: 'quota_exceeded', secret: 'must-never-escape' }, { status: 429 })
    } })
    try {
      await client.conversations.create({ externalId: 'u', subject: 'Help', body: 'Hi', idempotencyKey: 'request-1' })
      throw new Error('Expected failure')
    }
    catch (error) {
      expect(error).toBeInstanceOf(SupportError)
      expect((error as SupportError).code).toBe('quota_exceeded')
      expect((error as SupportError).status).toBe(429)
      expect(String(error)).not.toContain('must-never-escape')
    }
    expect(attempts).toBe(1)
  })

  test('rejects malformed successful responses and unsafe service URLs', async () => {
    expect(() => createSupportClient({ url: 'https://user:password@example.com', key: 'key', project: 'p' })).toThrow(SupportError)
    expect(() => createSupportClient({ url: 'http://example.com', key: 'key', project: 'p' })).toThrow(SupportError)
    const client = createSupportClient({ key: 'key', project: 'p', fetch: async () => Response.json({ token: 'incomplete' }) })
    await expect(client.createSession({ externalId: 'u' })).rejects.toMatchObject({ code: 'bad_response' })
  })

  test('classifies network failure without retrying a possibly completed write', async () => {
    const client = createSupportClient({ key: 'key', project: 'p', fetch: async () => { throw new Error('sensitive proxy configuration') } })
    await expect(client.track({ externalId: 'u', event: 'order.created', idempotencyKey: 'event-1' })).rejects.toMatchObject({ code: 'network', status: 0 })
  })
})

test('a lost write response never causes a second submission to a fallback address', async () => {
  // Install the transport before module initialization, isolated from other test files.
  const result = Bun.spawnSync([process.execPath, '-e', `
    const attempts = []
    globalThis.fetch = async (url, init) => {
      attempts.push(init.method)
      throw new Error('response lost')
    }
    const { createSupportClient } = await import('./server.ts')
    const client = createSupportClient({ project: 'p', key: 'k', resolve: async () => ['1.1.1.1', '8.8.8.8'] })
    await client.createSession({ externalId: 'example' }).catch(error => attempts.push(error.code))
    await client.conversations.list().catch(error => attempts.push(error.code))
    console.log(JSON.stringify(attempts))
  `], { cwd: `${import.meta.dir}/../src` })
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual(['POST', 'network', 'GET', 'GET', 'network'])
})

test('a pending write keeps the original payload and retry key when the caller reuses an object', async () => {
  const requests: Request[] = []
  const client = createSupportClient({
    project: 'p', key: 'k', resolve: async () => ['1.1.1.1'],
    fetch: async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({ id: 'event', accepted: true })
    },
  })
  const event = { event: 'view', externalId: 'first', attributes: { page: 'one' }, idempotencyKey: 'first-key' }
  const pending = client.track(event)
  event.externalId = 'second'
  event.attributes.page = 'two'
  event.idempotencyKey = 'second-key'
  await pending
  expect(requests[0]!.headers.get('Idempotency-Key')).toBe('first-key')
  expect(await requests[0]!.json()).toEqual({ event: 'view', externalId: 'first', attributes: { page: 'one' }, idempotencyKey: 'first-key' })
})

test('clients keep the configured project and keys together when settings are reused', async () => {
  const requests: Request[] = []
  const options = {
    key: 'write-one', readKey: 'read-one', project: 'one',
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      requests.push(request)
      return Response.json(request.method === 'GET' ? { conversations: [], nextCursor: null } : { id: 'event', accepted: true })
    },
  }
  const client = createSupportClient(options)
  Object.assign(options, { project: 'two', key: 'write-two', readKey: 'read-two' })
  await client.conversations.list()
  await client.track({ externalId: 'first', event: 'view', idempotencyKey: 'first-key' })
  expect(requests.map(request => request.headers.get('Authorization'))).toEqual(['Bearer read-one', 'Bearer write-one'])
})

test('conversation responses must belong to the requested thread, including every message', async () => {
  const conversation = { id: 'other', subject: 'Help', status: 'closed', customer_id: 'c', updated_at: '2026-01-02', unread_count: 0 }
  const message = { id: 'm', conversation_id: 'other', body: 'Hi', visibility: 'public', created_at: '2026-01-02' }
  const client = createSupportClient({
    key: 'k', project: 'p',
    fetch: async () => Response.json({ conversation, message, messages: [{ ...message, conversation_id: 'thread' }, message], nextCursor: null }),
  })
  const failure = { code: 'bad_response', source: 'upstream' }
  await expect(client.conversations.listMessages('thread')).rejects.toMatchObject(failure)
  await expect(client.conversations.get('thread')).rejects.toMatchObject(failure)
  await expect(client.conversations.close('thread', { idempotencyKey: 'close' })).rejects.toMatchObject(failure)
  await expect(client.conversations.reply('thread', { body: 'Hi', visibility: 'public', idempotencyKey: 'reply' })).rejects.toMatchObject(failure)
})

test('timeouts settle even if a custom transport ignores cancellation and returns late', async () => {
  const late = Promise.withResolvers<Response>()
  const cancelled = Promise.withResolvers<void>()
  const client = createSupportClient({ key: 'k', project: 'p', timeoutMs: 10, fetch: () => late.promise })
  await expect(client.conversations.list()).rejects.toMatchObject({ code: 'timeout' })
  late.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve() } })))
  await cancelled.promise
})

test('a stalled response body is cancelled and unlocked on timeout', async () => {
  let cancelled = false
  const response = new Response(new ReadableStream({ cancel() { cancelled = true } }))
  const client = createSupportClient({ key: 'k', project: 'p', timeoutMs: 10, fetch: async () => response })
  await expect(client.conversations.list()).rejects.toMatchObject({ code: 'timeout' })
  expect(cancelled).toBe(true)
  expect(response.body?.locked).toBe(false)
})
