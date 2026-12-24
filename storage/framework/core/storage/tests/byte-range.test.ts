/**
 * Every disk reads a part of a file, and asks its store for only that part
 * (stacksjs/stacks#3748). A desktop update resumes a download with a byte
 * range, and the local disk used to read the file from its first byte for it.
 */

import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AzureBlobStorageAdapter } from '../src/adapters/azure'
import { BunStorageAdapter } from '../src/adapters/bun'
import { GcsStorageAdapter } from '../src/adapters/gcs'
import { LocalStorageAdapter } from '../src/adapters/local'
import { InMemoryStorageAdapter } from '../src/adapters/memory'
import { ScopedStorageAdapter } from '../src/adapters/scoped'
import { rangeResponseBody } from '../src/byte-range'
import type { StorageAdapter } from '../src/types'

const bytes = Uint8Array.from({ length: 300_000 }, (_, index) => index % 251)
const realFetch = globalThis.fetch
let root: string
let asked: Array<string | null> = []

/** A store that holds one file and honours ranges, as Azure and Google Cloud Storage do. */
const store = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers)
  const range = headers.get('x-ms-range') ?? headers.get('range')
  asked.push(range)
  const [, from, to] = /bytes=(\d+)-(\d*)/.exec(range ?? '') ?? []
  if (from === undefined)
    return new Response(bytes)
  if (Number(from) >= bytes.length)
    return new Response(null, { status: 416 })
  return new Response(bytes.slice(Number(from), to ? Number(to) + 1 : undefined), { status: 206 })
}) as typeof globalThis.fetch

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'stacks-byte-range-'))
  writeFileSync(join(root, 'file.bin'), bytes)
})
afterEach(() => {
  globalThis.fetch = realFetch
  asked = []
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

async function inMemory(path = 'file.bin'): Promise<InMemoryStorageAdapter> {
  const adapter = new InMemoryStorageAdapter()
  await adapter.write(path, bytes)
  return adapter
}

const disks: Record<string, () => Promise<StorageAdapter>> = {
  local: async () => new LocalStorageAdapter({ root }),
  bun: async () => new BunStorageAdapter({ root }),
  memory: () => inMemory(),
  scoped: async () => new ScopedStorageAdapter(await inMemory('tenant/file.bin'), { scope: 'tenant' }),
  azure: async () => {
    globalThis.fetch = store
    return new AzureBlobStorageAdapter({ account: 'testaccount', accountKey: Buffer.from('a-test-key-not-a-credential').toString('base64'), container: 'files' })
  },
  gcs: async () => new GcsStorageAdapter({ bucket: 'files', accessToken: 'a-test-token', fetch: store }),
}

const read = async (stream: Promise<ReadableStream<Uint8Array>>) => new Uint8Array(await new Response(await stream).arrayBuffer())

for (const [name, make] of Object.entries(disks)) {
  describe(`getRange() on the ${name} disk`, () => {
    test('returns the bytes asked for, both ends included', async () => {
      const disk = await make()
      expect(await read(disk.getRange!('file.bin', 199_990, 200_009))).toEqual(bytes.slice(199_990, 200_010))
      expect(await read(disk.getRange!('file.bin', 0, 0))).toEqual(bytes.slice(0, 1))
    })

    test('reads to the end of the file without an end, or with one past it', async () => {
      const disk = await make()
      expect(await read(disk.getRange!('file.bin', 299_990))).toEqual(bytes.slice(299_990))
      expect(await read(disk.getRange!('file.bin', 299_990, 400_000))).toEqual(bytes.slice(299_990))
    })

    test('a start past the end is an empty stream', async () => {
      expect((await read((await make()).getRange!('file.bin', 300_000))).byteLength).toBe(0)
    })

    test('refuses a range no file can have', async () => {
      const disk = await make()
      for (const [start, end] of [[-1, 5], [5, 4], [1.5, 3], [0, Number.NaN]] as const)
        expect(disk.getRange!('file.bin', start, end)).rejects.toThrow(RangeError)
    })
  })
}

test('Azure and Google Cloud Storage are asked for the range only', async () => {
  for (const name of ['azure', 'gcs'] as const) {
    asked = []
    await read((await disks[name]!()).getRange!('file.bin', 100, 199))
    expect(asked).toEqual(['bytes=100-199'])
  }
})

describe('a store that ignores the range', () => {
  const whole = () => new Response(bytes, { headers: { 'content-length': String(bytes.length) } })

  test('is an error, not the wrong bytes', async () => {
    expect(rangeResponseBody(whole(), 'file.bin', 10, 20)).rejects.toThrow('ignored the byte range')
    expect(rangeResponseBody(whole(), 'file.bin', 0, 20)).rejects.toThrow('ignored the byte range')
  })

  test('is right when the range is the whole file', async () => {
    expect(await read(rangeResponseBody(whole(), 'file.bin', 0))).toEqual(bytes)
    expect(await read(rangeResponseBody(whole(), 'file.bin', 0, bytes.length - 1))).toEqual(bytes)
  })
})
