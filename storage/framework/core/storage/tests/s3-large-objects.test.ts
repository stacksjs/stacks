/**
 * stacksjs/stacks#3565: S3 downloads that stream, ranged reads, resumable and
 * verified downloads, streamed checksums, and uploads that check their bytes.
 * A fake S3 client stands in for ts-cloud's; ranged reads go over real HTTP to
 * a loopback server, as they do through a presigned URL.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChecksumMismatchError, S3StorageAdapter } from '../src/adapters/s3'

const objects = new Map<string, { body: Uint8Array, metadata?: Record<string, string>, etag: string }>()
let corruptParts = false
let rangeRequests: string[] = []

const md5 = (bytes: Uint8Array) => new Bun.CryptoHasher('md5').update(bytes).digest('hex')
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const key = decodeURIComponent(new URL(req.url).pathname.slice(1))
    const object = objects.get(key)
    if (!object)
      return new Response(null, { status: 404 })
    const range = req.headers.get('range')
    if (!range)
      return new Response(object.body)
    rangeRequests.push(range)
    const [, from, to] = /bytes=(\d+)-(\d*)/.exec(range)!
    const start = Number(from)
    const end = to ? Number(to) : object.body.length - 1
    if (start >= object.body.length)
      return new Response(null, { status: 416 })
    return new Response(object.body.slice(start, end + 1), { status: 206 })
  },
})
afterAll(() => server.stop(true))

/** A stream that hands out `bytes` in small chunks, as a network body does. */
function chunked(bytes: Uint8Array, size = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length)
        return controller.close()
      controller.enqueue(bytes.slice(offset, offset + size))
      offset += size
    },
  })
}

const parts = new Map<string, Map<number, Uint8Array>>()
const client = {
  async getObjectStream(_bucket: string, key: string) {
    const object = objects.get(key)
    if (!object)
      throw new Error('NoSuchKey')
    return { body: chunked(object.body), contentLength: object.body.length }
  },
  generatePresignedGetUrl(_bucket: string, key: string) {
    return `http://127.0.0.1:${server.port}/${encodeURIComponent(key)}`
  },
  async headObject(_bucket: string, key: string) {
    const object = objects.get(key)
    return object ? { ContentLength: object.body.length, ETag: `"${object.etag}"`, Metadata: object.metadata } : null
  },
  async putObject(options: { key: string, body: Uint8Array, metadata?: Record<string, string> }) {
    const body = new Uint8Array(options.body)
    objects.set(options.key, { body, metadata: options.metadata, etag: md5(body) })
  },
  async deleteObject(_bucket: string, key: string) {
    objects.delete(key)
  },
  async createMultipartUpload(_bucket: string, key: string, options?: { metadata?: Record<string, string> }) {
    const uploadId = `up-${key}`
    parts.set(uploadId, new Map())
    ;(parts.get(uploadId) as any).metadata = options?.metadata
    return { UploadId: uploadId }
  },
  async uploadPart(_bucket: string, _key: string, uploadId: string, n: number, body: Uint8Array) {
    parts.get(uploadId)!.set(n, new Uint8Array(body))
    // A damaged part: the store hashes what it received, not what was sent.
    const received = corruptParts && n === 2 ? new Uint8Array(body).map(b => b ^ 1) : body
    return { ETag: `"${md5(received)}"` }
  },
  async completeMultipartUpload(_bucket: string, key: string, uploadId: string, done: Array<{ PartNumber: number }>) {
    const pieces = done.map(part => parts.get(uploadId)!.get(part.PartNumber)!)
    const body = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0))
    let offset = 0
    for (const piece of pieces) {
      body.set(piece, offset)
      offset += piece.length
    }
    objects.set(key, { body, metadata: (parts.get(uploadId) as any).metadata, etag: 'multipart-etag-2' })
  },
  async abortMultipartUpload(_bucket: string, _key: string, uploadId: string) {
    parts.delete(uploadId)
  },
}

const adapter = new S3StorageAdapter(client as never, { bucket: 'test-bucket' })
const dir = mkdtempSync(join(tmpdir(), 'stacks-s3-large-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const big = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 31) % 251)
/** Past S3's 5 MiB minimum part, so it uploads in several parts. */
const huge = new Uint8Array(12 * 1024 * 1024).map((_, i) => (i * 17) % 253)

beforeEach(() => {
  objects.clear()
  corruptParts = false
  rangeRequests = []
  objects.set('artifact.bin', { body: big, etag: md5(big) })
})

describe('reading', () => {
  test('getStream hands out the body in chunks rather than one buffer', async () => {
    const reader = (await adapter.getStream('artifact.bin')).getReader()
    let chunks = 0
    let bytes = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done)
        break
      chunks++
      bytes += value.length
    }
    expect(bytes).toBe(big.length)
    expect(chunks).toBeGreaterThan(1)
  })

  test('getRange reads exactly the bytes asked for', async () => {
    const bytes = new Uint8Array(await new Response(await adapter.getRange('artifact.bin', 100, 199)).arrayBuffer())
    expect(bytes).toEqual(big.slice(100, 200))
    expect(rangeRequests).toEqual(['bytes=100-199'])
  })

  test('checksum is streamed, or read from the upload\'s metadata', async () => {
    expect(await adapter.checksum('artifact.bin')).toBe(sha256(big))
    objects.set('tagged.bin', { body: new Uint8Array([1]), metadata: { sha256: 'recorded' }, etag: md5(new Uint8Array([1])) })
    expect(await adapter.checksum('tagged.bin', { fromMetadata: true })).toBe('recorded')
  })
})

describe('downloadTo()', () => {
  test('writes a verified, byte-identical file', async () => {
    const target = join(dir, 'fresh.bin')
    const result = await adapter.downloadTo('artifact.bin', target, { expectedChecksum: sha256(big) })
    expect(result).toMatchObject({ bytes: big.length, checksum: sha256(big), resumedFrom: 0 })
    expect(new Uint8Array(readFileSync(target))).toEqual(big)
    expect(existsSync(`${target}.part`)).toBe(false)
  })

  test('resumes an interrupted download from where it stopped', async () => {
    const target = join(dir, 'resumed.bin')
    writeFileSync(`${target}.part`, big.slice(0, 1_000_000))
    const result = await adapter.downloadTo('artifact.bin', target, { resume: true, expectedChecksum: sha256(big) })
    expect(result.resumedFrom).toBe(1_000_000)
    expect(rangeRequests).toEqual(['bytes=1000000-'])
    expect(new Uint8Array(readFileSync(target))).toEqual(big)
  })

  test('a corrupted object fails verification and leaves no partial file', async () => {
    const target = join(dir, 'corrupt.bin')
    const damaged = big.slice()
    damaged[12345] ^= 0xFF
    objects.set('artifact.bin', { body: damaged, etag: md5(damaged) })
    await expect(adapter.downloadTo('artifact.bin', target, { expectedChecksum: sha256(big) })).rejects.toBeInstanceOf(ChecksumMismatchError)
    expect(existsSync(target)).toBe(false)
    expect(existsSync(`${target}.part`)).toBe(false)
  })
})

describe('uploading with a checksum', () => {
  test('a single PUT records its digest and returns it', async () => {
    const small = new Uint8Array([1, 2, 3])
    const result = await adapter.putStream('small.bin', chunked(small), { checksum: 'sha256' })
    expect(result.checksum).toBe(sha256(small))
    expect(objects.get('small.bin')?.metadata).toEqual({ sha256: sha256(small) })
  })

  test('a multipart upload checks every part, and a damaged part fails the upload', async () => {
    const ok = await adapter.putStream('multi.bin', chunked(huge), { checksum: 'sha256', maxRetries: 0 })
    expect(ok.checksum).toBe(sha256(huge))
    expect(objects.get('multi.bin')?.body).toEqual(huge)

    corruptParts = true
    await expect(adapter.putStream('damaged.bin', chunked(huge), { checksum: 'sha256', maxRetries: 0 })).rejects.toThrow('arrived damaged')
    expect(objects.has('damaged.bin')).toBe(false)
  })

  test('an upload whose bytes miss the expected digest is aborted, leaving no object', async () => {
    await expect(adapter.putStream('wrong.bin', chunked(huge), { expectedChecksum: 'f'.repeat(64) })).rejects.toBeInstanceOf(ChecksumMismatchError)
    expect(objects.has('wrong.bin')).toBe(false)
    const fine = await adapter.putStream('right.bin', chunked(huge), { expectedChecksum: sha256(huge) })
    expect(fine.checksum).toBe(sha256(huge))
    expect(await adapter.checksum('right.bin', { fromMetadata: true })).toBe(sha256(huge))
  })
})
