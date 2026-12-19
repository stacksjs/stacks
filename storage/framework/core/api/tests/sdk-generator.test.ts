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
