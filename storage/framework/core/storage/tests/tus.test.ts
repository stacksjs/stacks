import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createTusHandler,
  encodeTusMetadata,
  LocalTusUploadStore,
  MemoryTusUploadStore,
  parseTusMetadata,
  S3MultipartTusUploadStore,
  TUS_EXTENSIONS,
  TUS_PATCH_CONTENT_TYPE,
  TUS_VERSION,
  type S3MultipartClient,
  type TusUpload,
} from '../src/tus'

const tempDir = mkdtempSync(join(tmpdir(), 'stacks-tus-local-'))

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function sha256Header(bytes: Uint8Array | string): string {
  const buf = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
  return `sha256 ${createHash('sha256').update(buf).digest('base64')}`
}

describe('tus metadata helpers', () => {
  test('encodes and decodes base64 Upload-Metadata pairs including valueless flags', () => {
    const encoded = encodeTusMetadata({ filename: 'hello world.txt', filetype: 'text/plain', confidential: '' })
    const decoded = parseTusMetadata(encoded)
    expect(decoded).toEqual({
      filename: 'hello world.txt',
      filetype: 'text/plain',
      confidential: '',
    })
  })
})

describe('tus 1.0.0 protocol handler (MemoryTusUploadStore)', () => {
  test('OPTIONS advertises tus 1.0.0 capabilities, extensions, max size, and checksum algorithm', async () => {
    const handler = createTusHandler({ maxSize: 1024 })
    const res = await handler(new Request('http://localhost/uploads', { method: 'OPTIONS' }))

    expect(res.status).toBe(204)
    expect(res.headers.get('Tus-Resumable')).toBe(TUS_VERSION)
    expect(res.headers.get('Tus-Version')).toBe(TUS_VERSION)
    expect(res.headers.get('Tus-Extension')).toBe(TUS_EXTENSIONS)
    expect(res.headers.get('Tus-Max-Size')).toBe('1024')
    expect(res.headers.get('Tus-Checksum-Algorithm')).toBe('sha256')
  })

  test('enforces Tus-Resumable: 1.0.0 (412) and maxSize (413)', async () => {
    const handler = createTusHandler({ maxSize: 100 })

    const missingVersion = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: { 'Upload-Length': '10' },
    }))
    expect(missingVersion.status).toBe(412)
    expect(missingVersion.headers.get('Tus-Version')).toBe(TUS_VERSION)

    const tooLarge = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': '101',
      },
    }))
    expect(tooLarge.status).toBe(413)
  })

  test('supports full resumable POST -> HEAD -> PATCH (with sha256 checksum) -> complete -> storage & callback', async () => {
    const store = new MemoryTusUploadStore()
    const completed: TusUpload[] = []
    const storedFiles = new Map<string, Uint8Array>()

    const handler = createTusHandler({
      store,
      pathPrefix: '/files',
      storage: {
        async put(path, content) {
          storedFiles.set(path, content as Uint8Array)
        },
      },
      onUploadComplete(upload) {
        completed.push(upload)
      },
    })

    const payload = 'Hello resumable tus 1.0.0 world!'
    const part1 = new TextEncoder().encode(payload.slice(0, 15))
    const part2 = new TextEncoder().encode(payload.slice(15))

    // POST create
    const postRes = await handler(new Request('http://localhost/files', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': String(part1.byteLength + part2.byteLength),
        'Upload-Metadata': encodeTusMetadata({ filename: 'greeting.txt', filetype: 'text/plain' }),
      },
    }))
    expect(postRes.status).toBe(201)
    const location = postRes.headers.get('Location')!
    expect(location).toMatch(/^http:\/\/localhost\/files\/[a-f0-9]+$/)
    expect(postRes.headers.get('Upload-Expires')).toBeTruthy()

    // HEAD before upload
    const head1 = await handler(new Request(location, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(head1.status).toBe(200)
    expect(head1.headers.get('Upload-Offset')).toBe('0')
    expect(head1.headers.get('Upload-Length')).toBe(String(payload.length))
    expect(head1.headers.get('Cache-Control')).toBe('no-store')

    // PATCH with wrong Content-Type -> 415
    const badCt = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': 'application/octet-stream',
        'Upload-Offset': '0',
      },
      body: part1,
    }))
    expect(badCt.status).toBe(415)

    // PATCH with wrong offset -> 409
    const badOffset = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '5',
      },
      body: part1,
    }))
    expect(badOffset.status).toBe(409)

    // PATCH with bad checksum -> 460
    const badChecksum = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
        'Upload-Checksum': sha256Header('wrong bytes'),
      },
      body: part1,
    }))
    expect(badChecksum.status).toBe(460)

    // PATCH part 1 with valid sha256 checksum -> 204
    const patch1 = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
        'Upload-Checksum': sha256Header(part1),
      },
      body: part1,
    }))
    expect(patch1.status).toBe(204)
    expect(patch1.headers.get('Upload-Offset')).toBe(String(part1.byteLength))
    expect(completed).toHaveLength(0)

    // HEAD mid-upload confirms resumed offset
    const head2 = await handler(new Request(location, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(head2.headers.get('Upload-Offset')).toBe(String(part1.byteLength))

    // PATCH part 2 completes upload
    const patch2 = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': String(part1.byteLength),
        'Upload-Checksum': sha256Header(part2),
      },
      body: part2,
    }))
    expect(patch2.status).toBe(204)
    expect(patch2.headers.get('Upload-Offset')).toBe(String(payload.length))

    expect(completed).toHaveLength(1)
    expect(completed[0]!.completed).toBe(true)
    expect(completed[0]!.metadata).toEqual({ filename: 'greeting.txt', filetype: 'text/plain' })
    expect(completed[0]!.storageKey).toBe(`${completed[0]!.id}/greeting.txt`)
    expect(new TextDecoder().decode(storedFiles.get(completed[0]!.storageKey!)!)).toBe(payload)
  })

  test('handles expiration (410 Gone) and DELETE termination (204 -> 404)', async () => {
    let clock = 1_000_000
    const store = new MemoryTusUploadStore()
    const handler = createTusHandler({ store, ttlMs: 5_000, now: () => clock })

    const post1 = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Upload-Length': '10' },
    }))
    const loc1 = post1.headers.get('Location')!

    // Advance past TTL -> 410 Gone
    clock += 10_000
    const expiredHead = await handler(new Request(loc1, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(expiredHead.status).toBe(410)

    // Create another and DELETE it
    const post2 = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Upload-Length': '10' },
    }))
    const loc2 = post2.headers.get('Location')!

    const delRes = await handler(new Request(loc2, {
      method: 'DELETE',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(delRes.status).toBe(204)

    const afterDel = await handler(new Request(loc2, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(afterDel.status).toBe(404)
  })
})

describe('LocalTusUploadStore', () => {
  test('persists chunks to disk across PATCH requests and removes files on DELETE', async () => {
    const store = new LocalTusUploadStore({ directory: tempDir })
    const handler = createTusHandler({ store })

    const post = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': '11',
        'Upload-Metadata': encodeTusMetadata({ filename: 'local.bin' }),
      },
    }))
    const loc = post.headers.get('Location')!
    const id = loc.split('/').pop()!

    await handler(new Request(loc, {
      method: 'PATCH',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '0' },
      body: 'Hello ',
    }))
    await handler(new Request(loc, {
      method: 'PATCH',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '6' },
      body: 'Local',
    }))

    const bytes = await store.read(id)
    expect(new TextDecoder().decode(bytes!)).toBe('Hello Local')

    // Terminate deletes both files
    const del = await handler(new Request(loc, {
      method: 'DELETE',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(del.status).toBe(204)
    expect(await store.read(id)).toBeNull()
  })
})

describe('S3MultipartTusUploadStore', () => {
  test('delegates CreateMultipartUpload, UploadPart, CompleteMultipartUpload, and AbortMultipartUpload', async () => {
    const calls: string[] = []
    const uploadedParts = new Map<string, Map<number, Uint8Array>>()
    let completedObject: Uint8Array | null = null

    const client: S3MultipartClient = {
      async createMultipartUpload({ bucket, key }) {
        calls.push(`create:${bucket}/${key}`)
        const uploadId = `mp_${calls.length}`
        uploadedParts.set(uploadId, new Map())
        return { uploadId }
      },
      async uploadPart({ uploadId, partNumber, body }) {
        calls.push(`part:${uploadId}:${partNumber}:${body.byteLength}`)
        uploadedParts.get(uploadId)!.set(partNumber, new Uint8Array(body))
        return { etag: `"etag-${partNumber}"` }
      },
      async completeMultipartUpload({ uploadId, parts }) {
        calls.push(`complete:${uploadId}:${parts.map(p => `${p.partNumber}=${p.etag}`).join(',')}`)
        const map = uploadedParts.get(uploadId)!
        const buffers = parts.map(p => map.get(p.partNumber)!)
        const total = buffers.reduce((s, b) => s + b.byteLength, 0)
        const merged = new Uint8Array(total)
        let pos = 0
        for (const b of buffers) {
          merged.set(b, pos)
          pos += b.byteLength
        }
        completedObject = merged
        return { etag: '"final-etag"' }
      },
      async abortMultipartUpload({ uploadId }) {
        calls.push(`abort:${uploadId}`)
        uploadedParts.delete(uploadId)
      },
    }

    const store = new S3MultipartTusUploadStore({
      client,
      bucket: 'my-bucket',
      keyPrefix: 'tus-uploads',
    })
    const handler = createTusHandler({ store, generateId: () => 'upload123' })

    // 1) Full multipart upload -> complete
    const post = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': '10',
        'Upload-Metadata': encodeTusMetadata({ filename: 'video.mp4', filetype: 'video/mp4' }),
      },
    }))
    expect(post.status).toBe(201)
    const loc = post.headers.get('Location')!

    await handler(new Request(loc, {
      method: 'PATCH',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '0' },
      body: '12345',
    }))
    await handler(new Request(loc, {
      method: 'PATCH',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '5' },
      body: '67890',
    }))

    expect(new TextDecoder().decode(completedObject!)).toBe('1234567890')
    expect(calls).toEqual([
      'create:my-bucket/tus-uploads/upload123/video.mp4',
      'part:mp_1:1:5',
      'part:mp_1:2:5',
      'complete:mp_1:1="etag-1",2="etag-2"',
    ])

    // 2) Aborted upload calls AbortMultipartUpload
    const handler2 = createTusHandler({ store, generateId: () => 'aborted456' })
    const post2 = await handler2(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Upload-Length': '20' },
    }))
    const loc2 = post2.headers.get('Location')!
    await handler2(new Request(loc2, {
      method: 'PATCH',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '0' },
      body: 'partial',
    }))
    const del2 = await handler2(new Request(loc2, {
      method: 'DELETE',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(del2.status).toBe(204)
    expect(calls[calls.length - 1]).toMatch(/^abort:mp_/)
  })

  test('buffers small chunks until minPartSize is reached and flushes remainder on finalize', async () => {
    const partSizes: number[] = []
    const client: S3MultipartClient = {
      async createMultipartUpload() { return { uploadId: 'mp_buf' } },
      async uploadPart({ partNumber, body }) {
        partSizes.push(body.byteLength)
        return { etag: `"e${partNumber}"` }
      },
      async completeMultipartUpload() { return { etag: '"done"' } },
      async abortMultipartUpload() {},
    }

    const store = new S3MultipartTusUploadStore({ client, bucket: 'b', minPartSize: 10 })
    const handler = createTusHandler({ store })
    const post = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Upload-Length': '15' },
    }))
    const loc = post.headers.get('Location')!

    // 4 + 4 = 8 (< 10, buffered)
    await handler(new Request(loc, { method: 'PATCH', headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '0' }, body: 'aaaa' }))
    await handler(new Request(loc, { method: 'PATCH', headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '4' }, body: 'bbbb' }))
    expect(partSizes).toEqual([])

    // + 4 = 12 (>= 10, flushed as part 1 of 12 bytes)
    await handler(new Request(loc, { method: 'PATCH', headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '8' }, body: 'cccc' }))
    expect(partSizes).toEqual([12])

    // + 3 = 15 (finalized, flushes remaining 3 bytes as part 2)
    await handler(new Request(loc, { method: 'PATCH', headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '12' }, body: 'ddd' }))
    expect(partSizes).toEqual([12, 3])
  })

  describe('when handing the finished upload over fails', () => {
    const tus = { 'Tus-Resumable': TUS_VERSION }
    const patch = (url: string, body: string, offset = 0) => new Request(url, {
      method: 'PATCH',
      headers: { ...tus, 'Upload-Offset': String(offset), 'Content-Type': TUS_PATCH_CONTENT_TYPE },
      body,
    })
    const create = async (handler: (request: Request) => Promise<Response>, length: number) =>
      (await handler(new Request('http://localhost/uploads', { method: 'POST', headers: { ...tus, 'Upload-Length': String(length) } }))).headers.get('Location')!

    function flaky(store: any, failures: { put?: number, complete?: number }) {
      const log = { put: 0, complete: 0, stored: '' }
      const handler = createTusHandler({
        store,
        storage: {
          put: async (_key, content) => {
            if (log.put++ < (failures.put ?? 0)) throw new Error('disk offline')
            log.stored = new TextDecoder().decode(content as Uint8Array)
          },
        },
        onUploadComplete: () => {
          if (log.complete++ < (failures.complete ?? 0)) throw new Error('callback failed')
        },
      })
      return { handler, log }
    }

    test('stores it when the client asks where it had got to', async () => {
      const { handler, log } = flaky(new MemoryTusUploadStore(), { put: 2 })
      const url = await create(handler, 5)
      await expect(handler(patch(url, 'hello'))).rejects.toThrow('disk offline')
      // Still offline: a full offset would tell the client it is done.
      const head = () => handler(new Request(url, { method: 'HEAD', headers: tus }))
      await expect(head()).rejects.toThrow('disk offline')
      const done = await head()
      expect([done.status, done.headers.get('Upload-Offset'), log.stored, log.complete]).toEqual([200, '5', 'hello', 1])
      await head()
      expect([log.put, log.complete]).toEqual([3, 1])
    })

    test('runs a failed callback again without storing the file twice', async () => {
      const { handler, log } = flaky(new MemoryTusUploadStore(), { complete: 1 })
      const url = await create(handler, 5)
      await expect(handler(patch(url, 'hello'))).rejects.toThrow('callback failed')
      expect((await handler(patch(url, '', 5))).status).toBe(204)
      expect([log.put, log.complete]).toEqual([1, 2])
    })

    test('remembers across a restart that a local upload was never handed over', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'tus-settle-'))
      try {
        const first = flaky(new LocalTusUploadStore({ directory }), { put: 1 })
        const url = await create(first.handler, 5)
        await expect(first.handler(patch(url, 'hello'))).rejects.toThrow('disk offline')

        const second = flaky(new LocalTusUploadStore({ directory }), {})
        await second.handler(new Request(url, { method: 'HEAD', headers: tus }))
        expect([second.log.stored, second.log.complete]).toEqual(['hello', 1])

        const third = flaky(new LocalTusUploadStore({ directory }), {})
        await third.handler(new Request(url, { method: 'HEAD', headers: tus }))
        expect(third.log.complete).toBe(0)
      }
      finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })

    test('retries for a store that knows nothing of settling', async () => {
      const memory = new MemoryTusUploadStore()
      const plain = (upload: any) => upload && { ...upload, settled: undefined }
      const store = {
        create: async (input: any) => plain(await memory.create(input)),
        get: async (id: string) => plain(await memory.get(id)),
        append: async (id: string, offset: number, chunk: Uint8Array) => plain(await memory.append(id, offset, chunk)),
        terminate: (id: string) => memory.terminate(id),
        read: (id: string) => memory.read(id),
      }
      const { handler, log } = flaky(store, { put: 1 })
      const url = await create(handler, 5)
      await expect(handler(patch(url, 'hello'))).rejects.toThrow('disk offline')
      expect((await handler(patch(url, '', 5))).status).toBe(204)
      expect([log.stored, log.complete]).toEqual(['hello', 1])
    })

    test('drops an empty upload whose creation failed', async () => {
      const store = new MemoryTusUploadStore()
      const handler = createTusHandler({ store, generateId: () => 'empty', onUploadComplete: () => { throw new Error('no') } })
      await expect(create(handler, 0)).rejects.toThrow('no')
      expect(await store.get('empty')).toBeNull()
    })
  })
})

describe('large bodies', () => {
  const MB = 1024 * 1024
  /** A body of `size` bytes, each its position mod 251, that may fail or go on past the end. */
  function body(size: number, options: { failAt?: number } = {}): ReadableStream<Uint8Array> {
    let sent = 0
    return new ReadableStream({
      pull(controller) {
        if (options.failAt !== undefined && sent >= options.failAt)
          return controller.error(new Error('connection lost'))
        if (sent >= size)
          return controller.close()
        const chunk = Uint8Array.from({ length: Math.min(MB, size - sent) }, (_, i) => (sent + i) % 251)
        sent += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
  }

  /** Records the size of every append on its way to a real store. */
  function recording() {
    const store = new MemoryTusUploadStore()
    const appends: number[] = []
    const append = store.append.bind(store)
    store.append = async (id, offset, chunk) => {
      appends.push(chunk.byteLength)
      return await append(id, offset, chunk)
    }
    return { store, appends }
  }

  async function start(handler: (request: Request) => Promise<Response>, length: number): Promise<(payload: ReadableStream<Uint8Array>, offset?: number, headers?: Record<string, string>) => Promise<Response>> {
    const created = await handler(new Request('http://localhost/uploads', { method: 'POST', headers: { 'Tus-Resumable': TUS_VERSION, 'Upload-Length': String(length) } }))
    const location = created.headers.get('Location')!
    return (payload, offset = 0, headers = {}) => handler(new Request(location, {
      method: 'PATCH',
      headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': String(offset), ...headers },
      body: payload,
    }))
  }

  test('a file sent in one PATCH reaches the store in pieces, none too small for S3', async () => {
    const { store, appends } = recording()
    const patch = await start(createTusHandler({ store, generateId: () => 'big' }), 30 * MB)
    const response = await patch(body(30 * MB))
    expect(response.status).toBe(204)
    expect(response.headers.get('Upload-Offset')).toBe(String(30 * MB))
    expect(appends).toEqual([8 * MB, 8 * MB, 8 * MB, 6 * MB])
    const bytes = (await store.read('big'))!
    expect(bytes.byteLength).toBe(30 * MB)
    expect([0, 8 * MB, 16 * MB + 3, 30 * MB - 1].every(at => bytes[at] === at % 251)).toBe(true)
  })

  test('a cut connection keeps what arrived, and the upload goes on from there', async () => {
    const { store } = recording()
    const patch = await start(createTusHandler({ store, generateId: () => 'cut' }), 20 * MB)
    await expect(patch(body(20 * MB, { failAt: 15 * MB }))).rejects.toThrow('connection lost')
    expect((await store.get('cut'))!.offset).toBe(8 * MB)
  })

  test('a body longer than the upload does not complete it', async () => {
    const { store } = recording()
    let completed = 0
    const patch = await start(createTusHandler({ store, generateId: () => 'long', onUploadComplete: () => { completed++ } }), 16 * MB)
    const response = await patch(body(17 * MB))
    expect(response.status).toBe(409)
    expect(response.headers.get('Upload-Offset')).toBe(String((await store.get('long'))!.offset))
    expect((await store.get('long'))!.offset).toBeLessThan(16 * MB)
    expect(completed).toBe(0)
  })

  test('a body with a checksum is stored whole or not at all', async () => {
    const { store, appends } = recording()
    const patch = await start(createTusHandler({ store, generateId: () => 'sum' }), 20 * MB)
    expect((await patch(body(20 * MB), 0, { 'Upload-Checksum': sha256Header('something else') })).status).toBe(460)
    expect(appends).toEqual([])
    expect((await store.get('sum'))!.offset).toBe(0)
  })
})

describe('expired uploads in the local store', () => {
  const DAY = 24 * 60 * 60 * 1000

  test('go when a new upload starts, except a finished file that is nowhere else', async () => {
    const directory = mkdtempSync(join(tempDir, 'prune-'))
    const store = new LocalTusUploadStore({ directory })
    let clock = 1_800_000_000_000
    let next = 'unfinished'
    const upload = async (id: string, bytes: string, storage?: { put: () => Promise<void> }) => {
      next = id
      const handler = createTusHandler({ store, storage, now: () => clock, generateId: () => next })
      const created = await handler(new Request('http://localhost/uploads', { method: 'POST', headers: { 'Tus-Resumable': TUS_VERSION, 'Upload-Length': '4' } }))
      expect(created.status).toBe(201)
      if (bytes) {
        await handler(new Request(created.headers.get('Location')!, {
          method: 'PATCH',
          headers: { 'Tus-Resumable': TUS_VERSION, 'Content-Type': TUS_PATCH_CONTENT_TYPE, 'Upload-Offset': '0' },
          body: bytes,
        }))
      }
      return handler
    }

    await upload('unfinished', 'ab')
    await upload('copied', 'abcd', { put: async () => {} })
    const handler = await upload('kept', 'abcd')
    clock += DAY + 1
    // Asking about it answers that it expired, and leaves its file alone.
    expect((await handler(new Request('http://localhost/uploads/kept', { method: 'HEAD', headers: { 'Tus-Resumable': TUS_VERSION } }))).status).toBe(410)
    await upload('new', '')

    expect(await store.get('unfinished')).toBeNull()
    expect(await store.read('unfinished')).toBeNull()
    expect(await store.get('copied')).toBeNull()
    expect(new TextDecoder().decode((await store.read('kept'))!)).toBe('abcd')
    expect(await store.get('new')).not.toBeNull()
  })
})
