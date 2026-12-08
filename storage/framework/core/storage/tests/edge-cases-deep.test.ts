import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStorageAdapter } from '../src/adapters/local'
import { InMemoryStorageAdapter, verifySignedMemoryUrl } from '../src/adapters/memory'
import {
  createTusHandler,
  encodeTusMetadata,
  LocalTusUploadStore,
  MemoryTusUploadStore,
  parseTusMetadata,
  TUS_PATCH_CONTENT_TYPE,
  TUS_VERSION,
  TusStoreError,
} from '../src/tus'

function sha256B64(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('base64')
}

describe('@stacksjs/storage deep edge cases — TUS Resumable Uploads', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('chunked PATCH across multiple chunks, HEAD offset inspection, SHA-256 checksum verification, and duplicate completion guard', async () => {
    const dir = makeTempDir('stacks-tus-deep-')
    const store = new LocalTusUploadStore({ directory: dir })
    let completedCount = 0
    const handler = createTusHandler({
      store,
      pathPrefix: '/files',
      maxSize: 1024,
      onUploadComplete: () => { completedCount++ },
    })

    const part1 = new TextEncoder().encode('hello ')
    const part2 = new TextEncoder().encode('resumable ')
    const part3 = new TextEncoder().encode('world!')
    const totalLen = part1.byteLength + part2.byteLength + part3.byteLength

    // Create upload
    const postRes = await handler(new Request('http://localhost/files', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': String(totalLen),
        'Upload-Metadata': encodeTusMetadata({ filename: 'greeting.txt', filetype: 'text/plain' }),
      },
    }))
    expect(postRes.status).toBe(201)
    const location = postRes.headers.get('Location')!
    expect(location).toMatch(/^http:\/\/localhost\/files\/[A-Za-z0-9_-]+$/)
    const id = location.split('/').pop()!

    // HEAD before any chunks -> offset 0, Cache-Control: no-store
    const head0 = await handler(new Request(location, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': TUS_VERSION },
    }))
    expect(head0.status).toBe(200)
    expect(head0.headers.get('Upload-Offset')).toBe('0')
    expect(head0.headers.get('Upload-Length')).toBe(String(totalLen))
    expect(head0.headers.get('Cache-Control')).toBe('no-store')

    // Wrong Content-Type -> 415
    const wrongCt = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': 'application/octet-stream',
        'Upload-Offset': '0',
      },
      body: part1,
    }))
    expect(wrongCt.status).toBe(415)

    // Bad checksum -> 460 Checksum Mismatch (must not advance offset)
    const badChecksum = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
        'Upload-Checksum': `sha256 ${sha256B64('wrong-bytes')}`,
      },
      body: part1,
    }))
    expect(badChecksum.status).toBe(460)
    expect((await store.get(id))?.offset).toBe(0)

    // Unsupported checksum algorithm -> 400
    const badAlgo = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
        'Upload-Checksum': 'md5 deadbeef',
      },
      body: part1,
    }))
    expect(badAlgo.status).toBe(400)

    // Valid chunk 1 with sha256 checksum -> 204
    const patch1 = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
        'Upload-Checksum': `sha256 ${sha256B64(part1)}`,
      },
      body: part1,
    }))
    expect(patch1.status).toBe(204)
    expect(patch1.headers.get('Upload-Offset')).toBe(String(part1.byteLength))

    // Offset mismatch -> 409 Conflict with current Upload-Offset header
    const conflict = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
      },
      body: part2,
    }))
    expect(conflict.status).toBe(409)
    expect(conflict.headers.get('Upload-Offset')).toBe(String(part1.byteLength))

    // Chunk exceeding declared Upload-Length -> 409 Conflict
    const overflow = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': String(part1.byteLength),
      },
      body: new Uint8Array(totalLen), // way larger than remaining bytes
    }))
    expect(overflow.status).toBe(409)
    expect((await store.get(id))?.offset).toBe(part1.byteLength)

    // Upload remaining chunks 2 and 3
    const patch2 = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': String(part1.byteLength),
      },
      body: part2,
    }))
    expect(patch2.status).toBe(204)

    const patch3 = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': String(part1.byteLength + part2.byteLength),
        'Upload-Checksum': `sha256 ${sha256B64(part3)}`,
      },
      body: part3,
    }))
    expect(patch3.status).toBe(204)
    expect(patch3.headers.get('Upload-Offset')).toBe(String(totalLen))
    expect(completedCount).toBe(1)

    const bytes = await store.read(id)
    expect(new TextDecoder().decode(bytes!)).toBe('hello resumable world!')

    // Duplicate 0-byte PATCH at final offset MUST NOT re-fire onUploadComplete!
    const dupPatch = await handler(new Request(location, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': String(totalLen),
      },
      body: new Uint8Array(0),
    }))
    expect(dupPatch.status).toBe(204)
    expect(completedCount).toBe(1)
  })

  test('zero-byte TUS upload finalizes immediately on POST and invokes storage + onUploadComplete', async () => {
    const store = new MemoryTusUploadStore()
    const written: Array<{ path: string, size: number }> = []
    let completedId: string | undefined

    const handler = createTusHandler({
      store,
      storage: {
        async put(path, content) {
          written.push({ path, size: (content as Uint8Array).byteLength })
        },
      },
      onUploadComplete: (upload) => { completedId = upload.id },
    })

    const res = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': '0',
        'Upload-Metadata': encodeTusMetadata({ filename: 'empty.dat' }),
      },
    }))
    expect(res.status).toBe(201)
    expect(res.headers.get('Upload-Offset')).toBe('0')
    expect(completedId).toBeDefined()
    expect(written).toEqual([{ path: `${completedId}/empty.dat`, size: 0 }])
  })

  test('TUS rejects path-traversal upload IDs, malformed percent-encoding, and malformed Upload-Metadata cleanly without throwing', async () => {
    const store = new MemoryTusUploadStore()
    const handler = createTusHandler({ store })

    // Traversal upload IDs (raw and percent-encoded) and malformed percent-encoding -> 404 (never 500 or uncaught URIError)
    const maliciousPaths = [
      'http://localhost/uploads/..%2F..%2Fetc%2Fpasswd',
      'http://localhost/uploads/%2e%2e',
      'http://localhost/uploads/abc%00def',
      'http://localhost/uploads/%ZZ%bad',
      'http://localhost/uploads/a/b/c',
    ]

    for (const url of maliciousPaths) {
      for (const method of ['HEAD', 'DELETE'] as const) {
        const res = await handler(new Request(url, {
          method,
          headers: { 'Tus-Resumable': TUS_VERSION },
        }))
        expect(res.status).toBe(404)
      }
    }

    // Store.create also rejects unsafe upload IDs directly
    await expect(store.create({
      id: '../escape',
      length: 10,
      metadata: {},
      createdAt: 1,
      expiresAt: 1000,
    })).rejects.toThrow(TusStoreError)

    // Malformed Upload-Metadata throws TusStoreError(400) and handler returns 400
    expect(() => parseTusMetadata('filename !!!not-base64!!!')).toThrow(TusStoreError)
    const badMetaRes = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': '10',
        'Upload-Metadata': 'filename not_valid_b64***',
      },
    }))
    expect(badMetaRes.status).toBe(400)
  })
})

describe('@stacksjs/storage deep edge cases — Local & Memory Adapter Parity', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('both LocalStorageAdapter and InMemoryStorageAdapter reject ../ traversal and null bytes without side effects', async () => {
    const root = makeTempDir('stacks-storage-trav-')
    const local = new LocalStorageAdapter({ root })
    const memory = new InMemoryStorageAdapter()

    const badPaths = [
      '../outside.txt',
      '../../etc/passwd',
      'a/../../outside.txt',
      'file\0.txt',
      'nonexistent-dir/evil\0.txt',
    ]

    for (const adapter of [local, memory] as const) {
      for (const bad of badPaths) {
        await expect(adapter.write(bad, 'evil')).rejects.toThrow()
        await expect(adapter.read(bad)).rejects.toThrow()
        await expect(adapter.deleteFile(bad)).rejects.toThrow()
        await expect(adapter.fileExists(bad)).rejects.toThrow()
      }
    }

    // Crucially: LocalStorageAdapter must NOT have created `nonexistent-dir/` on disk when null byte was rejected
    expect(existsSync(join(root, 'nonexistent-dir'))).toBe(false)

    // Internal '..' that stays within root and '..filename' are allowed consistently on both
    for (const adapter of [local, memory] as const) {
      await adapter.write('a/b/../inside.txt', 'ok-inside')
      expect(await adapter.readToString('a/inside.txt')).toBe('ok-inside')
      await adapter.write('..hidden-dots.txt', 'dots')
      expect(await adapter.readToString('..hidden-dots.txt')).toBe('dots')
    }
  })

  test('idempotent delete, overwrite semantics, empty buffer, and copy/move edge cases across local and memory adapters', async () => {
    const root = makeTempDir('stacks-storage-ops-')
    const adapters = [
      new LocalStorageAdapter({ root }),
      new InMemoryStorageAdapter(),
    ] as const

    for (const adapter of adapters) {
      // Idempotent deleteFile on never-existent and already-deleted files
      await expect(adapter.deleteFile('never-existed.txt')).resolves.toBeUndefined()
      await adapter.write('ephemeral.txt', 'temp')
      await adapter.deleteFile('ephemeral.txt')
      await expect(adapter.deleteFile('ephemeral.txt')).resolves.toBeUndefined()
      expect(await adapter.fileExists('ephemeral.txt')).toBe(false)

      // Overwrite replaces larger file cleanly with smaller and empty Buffer
      await adapter.write('doc.bin', Buffer.from('0123456789abcdef'))
      expect(await adapter.fileSize('doc.bin')).toBe(16)
      await adapter.write('doc.bin', Buffer.from('hi'))
      expect(await adapter.fileSize('doc.bin')).toBe(2)
      expect(await adapter.readToString('doc.bin')).toBe('hi')
      await adapter.write('doc.bin', Buffer.alloc(0))
      expect(await adapter.fileSize('doc.bin')).toBe(0)
      expect((await adapter.readToBuffer('doc.bin')).byteLength).toBe(0)

      // Copy creates an independent copy into a brand-new nested directory; mutating source does not affect copy
      await adapter.write('src/a.txt', 'v1')
      await adapter.copyFile('src/a.txt', 'nested/deep/b.txt')
      await adapter.write('src/a.txt', 'v2')
      expect(await adapter.readToString('nested/deep/b.txt')).toBe('v1')

      // Move overwrites an existing destination and removes the source
      await adapter.write('dst/target.txt', 'old-target')
      await adapter.moveFile('src/a.txt', 'dst/target.txt')
      expect(await adapter.fileExists('src/a.txt')).toBe(false)
      expect(await adapter.readToString('dst/target.txt')).toBe('v2')

      // Copy / move from missing source throws
      await expect(adapter.copyFile('missing.txt', 'out.txt')).rejects.toThrow()
      await expect(adapter.moveFile('missing.txt', 'out.txt')).rejects.toThrow()
    }

    // LocalStorageAdapter refuses deleting storage root directory
    await expect(localRootDelete(root)).rejects.toThrow(/storage root/)
  })

  test('InMemoryStorageAdapter signed URL verification rejects tampered path, wrong secret, and expired timestamps', async () => {
    const secret = 'super-secret-key-for-testing'
    const mem = new InMemoryStorageAdapter({ secret })
    await mem.write('reports/q1 2026.pdf', 'pdf-bytes')

    const url = await mem.signedUrl('reports/q1 2026.pdf', { expiresIn: 60 })
    const valid = verifySignedMemoryUrl(url, secret)
    expect(valid.valid).toBe(true)
    expect(valid.path).toBe('reports/q1 2026.pdf')

    // Wrong secret -> bad_signature
    expect(verifySignedMemoryUrl(url, 'wrong-secret')).toEqual({ valid: false, reason: 'bad_signature' })

    // Tampered path -> bad_signature
    const tampered = url.replace('q1%202026.pdf', 'q2%202026.pdf')
    expect(verifySignedMemoryUrl(tampered, secret)).toEqual({ valid: false, reason: 'bad_signature' })

    // Expired timestamp -> expired
    const expired = verifySignedMemoryUrl(url, secret, (valid.expires ?? 0) + 1)
    expect(expired).toMatchObject({ valid: false, reason: 'expired' })

    // Malformed URLs
    expect(verifySignedMemoryUrl('', secret)).toEqual({ valid: false, reason: 'malformed' })
    expect(verifySignedMemoryUrl('memory://no-query', secret)).toEqual({ valid: false, reason: 'malformed' })
  })
})

async function localRootDelete(root: string): Promise<void> {
  const local = new LocalStorageAdapter({ root })
  await local.deleteDirectory('')
}
