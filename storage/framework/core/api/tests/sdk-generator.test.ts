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
