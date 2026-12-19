import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateTypeScriptSdk } from '../src/sdk-generator'

const directory = mkdtempSync(join(tmpdir(), 'stacks-sdk-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const path = '/a/{x.y}/{xay}/{x.y}'
const file = join(directory, 'client.ts')
writeFileSync(file, generateTypeScriptSdk({ paths: { [path]: { get: {} } } }))
const { StacksApiClient } = await import(file)

describe('generated SDK path parameters', () => {
  it('matches dotted names literally, replaces repeated placeholders and encodes each value once', async () => {
    const urls: string[] = []
    const client = new StacksApiClient({
      fetch: async (url: string) => {
        urls.push(url)
        return new Response(null, { status: 204 })
      },
    })
    const params = { 'x.y': 'a /{xay}', xay: 0 }
    await client.request(path, { params })
    await client.requestBytes(path, { params })
    expect(urls).toEqual(Array(2).fill('https://localhost/a/a%20%2F%7Bxay%7D/0/a%20%2F%7Bxay%7D'))
  })

  it('rejects an unresolved path before calling fetch', async () => {
    let calls = 0
    const client = new StacksApiClient({ fetch: async () => {
      calls++
      return new Response()
    } })
    await expect(client.request(path)).rejects.toThrow('x.y')
    await expect(client.requestBytes(path, { params: { 'x.y': 2 } })).rejects.toThrow('xay')
    expect(calls).toBe(0)
  })
})

describe('generated SDK requests', () => {
  it('infers POST for body-bearing downloads and respects explicit methods', async () => {
    const requests: Request[] = []
    const client = new StacksApiClient({
      fetch: async (url: string, init: RequestInit) => {
        requests.push(new Request(url, init))
        return new Response('csv')
      },
    })
    await client.requestBytes('/export', { body: { format: 'csv' } })
    await client.requestBytes('/export', { method: 'GET' })
    await client.request('/export', { method: 'PUT', body: {} })
    expect(requests.map(request => request.method)).toEqual(['POST', 'GET', 'PUT'])
    expect(await requests[0]!.json()).toEqual({ format: 'csv' })
  })

  it('matches JSON media types case-insensitively without matching parameters or longer subtypes', async () => {
    for (const [type, json] of [
      ['Application/JSON; charset=UTF-8', true],
      ['application/vnd.stacks+JSON ; charset=utf-8', true],
      ['text/plain; note="application/json"', false],
      ['application/jsonlines', false],
    ] as const) {
      const client = new StacksApiClient({
        fetch: async () => new Response('{"id":42}', { headers: { 'Content-Type': type } }),
      })
      expect(await client.request('/export')).toEqual(json ? { id: 42 } : '{"id":42}')
    }
  })

  it('applies caller headers once regardless of casing, with configured credentials taking precedence', async () => {
    const requests: Request[] = []
    const client = new StacksApiClient({
      token: 'client-token',
      fetch: async (url: string, init: RequestInit) => {
        requests.push(new Request(url, init))
        return new Response()
      },
    })
    const options = {
      body: {},
      headers: { 'content-type': 'application/vnd.stacks+json', ACCEPT: 'text/plain', authorization: 'other' },
    }
    await client.request('/export', options)
    await client.requestBytes('/export', options)
    for (const { headers } of requests) {
      expect(headers.get('Content-Type')).toBe('application/vnd.stacks+json')
      expect(headers.get('Accept')).toBe('text/plain')
      expect(headers.get('Authorization')).toBe('Bearer client-token')
    }
  })
})

function typecheck(...files: string[]) {
  const tsc = join(import.meta.dir, '../../../../../node_modules/.bin/tsc')
  const result = Bun.spawnSync([
    tsc, '--noEmit', '--strict', '--skipLibCheck', '--target', 'esnext', '--module', 'esnext', ...files,
  ], { cwd: directory })
  expect(result.stdout.toString() + result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
}

describe('generated SDK source', () => {
  it('emits valid, distinct TypeScript names even for reserved, numeric and colliding options', () => {
    const files = [
      ['2026Client', 'class'],
      ['default', 'ApiClientError'],
      ['Client', 'ClientOptions'],
      ['Client', 'Client'],
      ['ApiRequestOptions', 'unknown'],
      ['ApiRequest', 'Route'],
      ['Headers', 'Promise'],
      ['My$Client', '$Route'],
    ].map(([clientName, pathTypeName], index) => {
      const name = join(directory, `names-${index}.ts`)
      writeFileSync(name, generateTypeScriptSdk({}, { clientName, pathTypeName }) + `
        // @ts-expect-error client credentials do not belong to request options
        const options: ApiRequestOptions = { token: 'invalid' }
      `)
      return name
    })
    typecheck(...files)
  })

  it('keeps option and spec literals intact in the generated module', async () => {
    const name = join(directory, 'quoted.ts')
    const apiKeyHeader = "Partner's-Key"
    const defaultBaseUrl = "https://example.test/partner's\\team"
    const route = "/partner's/\\service"
    writeFileSync(name, generateTypeScriptSdk({
      info: { version: '1.0 */ preview' },
      paths: { [route]: { get: {} } },
    }, { apiKeyHeader, defaultBaseUrl }))
    typecheck(name)
    const sdk = await import(name)
    const client = new sdk.StacksApiClient({
      token: 'partner-token',
      authMode: 'api-key',
      fetch: async (url: string, init: RequestInit) => {
        expect(url).toBe(defaultBaseUrl + route)
        expect(new Headers(init.headers).get(apiKeyHeader)).toBe('partner-token')
        return new Response()
      },
    })
    await client.request(route)
  })

  it('accepts and sends typed scalar parameters, repeated query values and binary bodies', async () => {
    const name = join(directory, 'upload.ts')
    writeFileSync(name, generateTypeScriptSdk({
      paths: {
        '/upload/{public}': {
          post: {
            parameters: [
              { in: 'path', name: 'public', schema: { type: 'boolean' } },
              { in: 'query', name: 'id', required: true, schema: { type: 'array', items: { type: 'integer' } } },
              { in: 'header', name: 'X-Version', required: true, schema: { type: 'integer' } },
            ],
            requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
          },
        },
      },
    }) + `
      export function upload(client: StacksApiClient, body: Blob) {
        return client.request('/upload/{public}', {
          params: { public: false }, query: { id: [4, 5] }, headers: { 'X-Version': 0 }, body,
        })
      }
    `)
    typecheck(name)
    const sdk = await import(name)
    const requests: Request[] = []
    const client = new sdk.StacksApiClient({
      fetch: async (url: string, init: RequestInit) => {
        requests.push(new Request(url, init))
        return new Response(null, { status: 204 })
      },
    })
    const bytes = new Uint8Array([0, 255, 42])
    for (const type of ['', 'image/png']) {
      await sdk.upload(client, new Blob([bytes], { type }))
      const request = requests.pop()!
      expect(request.url).toBe('https://localhost/upload/false?id=4&id=5')
      expect(request.headers.get('X-Version')).toBe('0')
      expect(request.headers.get('Content-Type')).toBe(type || 'application/octet-stream')
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes)
    }
  })

  it('rejects cookie parameters instead of silently omitting required input', () => {
    expect(() => generateTypeScriptSdk({
      paths: { '/private': { parameters: [{ in: 'cookie', name: 'session', required: true }], get: {} } },
    })).toThrow('Unsupported parameter serialization: cookie')
  })

  it('checks the path, method and required inputs together for JSON and binary calls', () => {
    const name = join(directory, 'typed.ts')
    writeFileSync(name, generateTypeScriptSdk({
      paths: {
        '/health': { get: {} },
        '/search': { get: { parameters: [{ in: 'query', name: 'search', required: true }] } },
        [path]: { get: {} },
        '/export': { post: {} },
        '/users/{id}': {
          parameters: [{ $ref: '#/components/parameters/id' }],
          get: { parameters: [{ in: 'query', name: 'page', required: true, schema: { type: 'integer' } }] },
          patch: {
            parameters: [{ in: 'header', name: 'If-Match', required: true }],
            requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } },
          },
        },
      },
      components: {
        parameters: { id: { in: 'path', name: 'id', schema: { type: 'integer' } } },
        schemas: { User: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
      },
    }) + `
      const client = new StacksApiClient()
      const url: ApiPath = '/health'
      client.request<{ ok: boolean }>(url)
      client.requestBytes('/export', { method: 'POST' })
      client.request('/export', { body: { format: 'csv' } })
      client.request('${path}', { params: { 'x.y': 1, xay: 2 } })
      client.request('/users/{id}', { params: { id: 1 }, query: { page: 2 } })
      const update = { method: 'PATCH', params: { id: 1 }, headers: { 'If-Match': 'etag' } } as const
      client.request('/users/{id}', { ...update, body: { name: 'Ada' } })
      client.requestUnchecked('/other')
      client.requestBytesUnchecked('/other')
      // @ts-expect-error unknown path
      client.request('/other')
      // @ts-expect-error GET only
      client.request('/health', { method: 'POST' })
      // @ts-expect-error body implies POST
      client.requestBytes('/health', { body: {} })
      // @ts-expect-error no body or method implies GET
      client.request('/export')
      // @ts-expect-error undefined body also implies GET
      client.request('/export', { body: undefined })
      // @ts-expect-error missing params
      client.request('${path}')
      // @ts-expect-error missing x.y
      client.requestBytes('${path}', { params: { xay: 2 } })
      // @ts-expect-error missing required query value
      client.request('/search', { query: { search: undefined } })
      // @ts-expect-error required query
      client.request('/users/{id}', { params: { id: 1 } })
      // @ts-expect-error inherited path type
      client.request('/users/{id}', { params: { id: 'abc' }, query: { page: 2 } })
      // @ts-expect-error missing header
      client.request('/users/{id}', { method: 'PATCH', params: { id: 1 }, body: { name: 'Ada' } })
      // @ts-expect-error missing body
      client.requestBytes('/users/{id}', update)
      // @ts-expect-error malformed body
      client.request('/users/{id}', { ...update, body: { name: 42 } })
    `)
    typecheck(name)
  })
})
