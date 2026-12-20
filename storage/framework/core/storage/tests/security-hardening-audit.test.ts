import { describe, expect, test } from 'bun:test'
import { AzureBlobStorageAdapter } from '../src/adapters/azure'
import { GcsStorageAdapter } from '../src/adapters/gcs'
import { InMemoryStorageAdapter } from '../src/adapters/memory'
import { S3StorageAdapter } from '../src/adapters/s3'
import { ScopedStorageAdapter } from '../src/adapters/scoped'
import { CliSftpTransport, SftpStorageAdapter } from '../src/adapters/sftp'
import { confirmStagedUpload, stagedUploadStatus } from '../src/staged-uploads'
import { createTusHandler, MemoryTusUploadStore, S3MultipartTusUploadStore, TUS_PATCH_CONTENT_TYPE, TUS_VERSION } from '../src/tus'
import { UploadedFile } from '../src/uploaded-file'

describe('storage security & correctness hardening', () => {
  test('CliSftpTransport rejects leading-dash host/username and invalid strictHostKeyChecking, and includes -- before target', () => {
    expect(() => new CliSftpTransport({ host: '-oProxyCommand=id' })).toThrow(/Invalid host/i)
    expect(() => new CliSftpTransport({ host: 'example.com', username: '-oProxyCommand=id' })).toThrow(/Invalid username/i)
    expect(() => new CliSftpTransport({ host: 'example.com', strictHostKeyChecking: 'no -oProxyCommand=id' as 'no' })).toThrow(/Invalid strictHostKeyChecking/i)

    const transport = new CliSftpTransport({ host: 'sftp.example.com', username: 'deploy', strictHostKeyChecking: 'yes' })
    const args = (transport as unknown as { buildSshArgs: (cmd: string) => string[] }).buildSshArgs('echo hi')
    const dashDashIdx = args.indexOf('--')
    expect(dashDashIdx).toBeGreaterThan(0)
    expect(args[dashDashIdx + 1]).toBe('deploy@sftp.example.com')
    expect(args[dashDashIdx + 2]).toBe('echo hi')
  })

  test('SftpStorageAdapter rejects raw path traversal, NUL bytes, and root deleteDirectory', async () => {
    let rmdirCalled = false
    const adapter = new SftpStorageAdapter({
      root: '/srv/data',
      client: {
        async readFile() { return new Uint8Array() },
        async writeFile() {},
        async deleteFile() {},
        async mkdir() {},
        async rmdir() { rmdirCalled = true },
        async rename() {},
        async stat() { return { type: 'directory', size: 0, lastModified: 0 } },
        async readdir() { return [] },
        async chmod() {},
      },
    })

    await expect(adapter.read('../../etc/passwd')).rejects.toThrow(/traversal/i)
    await expect(adapter.read('a\0b.txt')).rejects.toThrow(/null/i)
    await expect(adapter.deleteDirectory('')).rejects.toThrow(/root/i)
    await expect(adapter.deleteDirectory('..')).rejects.toThrow(/traversal/i)
    await expect(adapter.deleteDirectory('/')).rejects.toThrow(/root/i)
    expect(rmdirCalled).toBe(false)
  })

  test('S3StorageAdapter.presignedUploadUrl forwards contentType and signs content-type header', async () => {
    const seen: Array<Record<string, unknown>> = []
    const s3 = new S3StorageAdapter(
      {
        async getSignedUrl(opts: Record<string, unknown>) {
          seen.push(opts)
          return 'https://bucket.s3.us-east-1.amazonaws.com/uploads/pic.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeef'
        },
      } as never,
      {
        bucket: 'bucket',
        region: 'us-east-1',
        credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLE' },
      },
    )

    const result = await s3.presignedUploadUrl({
      dir: 'uploads',
      filename: 'pic.png',
      contentType: 'image/png',
      expiresIn: 300,
    })

    expect(seen[0]?.contentType).toBe('image/png')
    const parsed = new URL(result.url)
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host')
  })

  test('S3StorageAdapter and AzureBlobStorageAdapter do not delete file on self-move', async () => {
    let s3Deleted = false
    const s3 = new S3StorageAdapter(
      {
        async copyObject() {},
        async deleteObject() { s3Deleted = true },
      } as never,
      { bucket: 'b', region: 'us-east-1' },
    )
    await s3.moveFile('dir//a.txt', 'dir/a.txt')
    expect(s3Deleted).toBe(false)

    let azureFetchCount = 0
    const azure = new AzureBlobStorageAdapter({
      account: 'acct',
      container: 'cont',
      sasToken: 'sig=abc',
      fetch: (async () => {
        azureFetchCount++
        return new Response(null, { status: 202 })
      }) as typeof fetch,
    })
    await azure.moveFile('folder/a.txt', 'folder/a.txt')
    expect(azureFetchCount).toBe(0)
  })

  test('GcsStorageAdapter and ScopedStorageAdapter reject traversal in presignedUploadUrl', async () => {
    const gcs = new GcsStorageAdapter({
      bucket: 'b',
      prefix: 'tenant-1',
      accessToken: 'tok',
    })
    await expect(gcs.read('../secret.txt')).rejects.toThrow(/traversal/i)
    await expect(gcs.presignedUploadUrl({
      dir: '../other',
      contentType: 'image/png',
      expiresIn: 60,
    })).rejects.toThrow()
    await expect(gcs.presignedUploadUrl({
      filename: '../escape.png',
      contentType: 'image/png',
      expiresIn: 60,
    })).rejects.toThrow()

    const scoped = new ScopedStorageAdapter(gcs, { scope: 'tenant-1' })
    await expect(scoped.presignedUploadUrl({
      filename: '../../escape.png',
      contentType: 'image/png',
      expiresIn: 60,
    })).rejects.toThrow()
  })

  test('TUS default storageKey prevents traversal/overwrite, rejects oversized PATCH bodies, and serializes concurrent S3 PATCHes', async () => {
    const stored = new Map<string, Uint8Array>()
    const handler = createTusHandler({
      store: new MemoryTusUploadStore({ maxUploads: 5 }),
      storage: {
        async put(key, data) {
          stored.set(key, data as Uint8Array)
        },
      },
    })

    const evilName = Buffer.from('../../etc/passwd').toString('base64')
    const createRes = await handler(new Request('http://localhost/uploads', {
      method: 'POST',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Upload-Length': '5',
        'Upload-Metadata': `filename ${evilName}`,
      },
    }))
    expect(createRes.status).toBe(201)
    const loc = createRes.headers.get('Location')!

    // Oversized PATCH rejected before buffering beyond remaining length
    const bigRes = await handler(new Request(loc, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
      },
      body: new Uint8Array(64),
    }))
    expect(bigRes.status).toBe(409)

    const okRes = await handler(new Request(loc, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': TUS_VERSION,
        'Content-Type': TUS_PATCH_CONTENT_TYPE,
        'Upload-Offset': '0',
      },
      body: new TextEncoder().encode('hello'),
    }))
    expect(okRes.status).toBe(204)
    const keys = [...stored.keys()]
    expect(keys).toHaveLength(1)
    expect(keys[0]).not.toContain('..')
    expect(keys[0]!.endsWith('/passwd')).toBe(true)

    // Concurrent S3 multipart PATCHes at same offset: exactly one succeeds and one gets 409
    let partCalls = 0
    const s3Store = new S3MultipartTusUploadStore({
      bucket: 'b',
      client: {
        async createMultipartUpload() { return { uploadId: 'u1' } },
        async uploadPart() {
          partCalls++
          await Bun.sleep(15)
          return { etag: `etag-${partCalls}` }
        },
        async completeMultipartUpload() { return {} },
        async abortMultipartUpload() {},
      },
    })
    await s3Store.create({
      id: 'abc123',
      length: 10,
      metadata: {},
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    })
    const results = await Promise.allSettled([
      s3Store.append('abc123', 0, new Uint8Array([1, 2, 3, 4, 5])),
      s3Store.append('abc123', 0, new Uint8Array([1, 2, 3, 4, 5])),
    ])
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(partCalls).toBe(1)
  })

  test('stagedUploadStatus reports pending (not stale clean) while confirmStagedUpload is scanning', async () => {
    const adapter = new InMemoryStorageAdapter()
    await adapter.write('avatars/user.png', 'old-clean-file')
    await adapter.write('incoming/avatars/user.png', 'new-file-bytes')

    let releaseScan!: () => void
    const scanStarted = new Promise<void>((resolve) => {
      const origGetStream = adapter.getStream.bind(adapter)
      adapter.getStream = async (path, opts) => {
        if (path.startsWith('incoming/.scanning/')) {
          resolve()
          await new Promise<void>(r => { releaseScan = r })
        }
        return origGetStream(path, opts)
      }
    })

    const confirmPromise = confirmStagedUpload(adapter, 'incoming/avatars/user.png')
    await scanStarted
    const midStatus = await stagedUploadStatus(adapter, 'incoming/avatars/user.png')
    expect(midStatus).toBe('pending')

    releaseScan()
    const finalResult = await confirmPromise
    expect(['clean', 'pending', 'rejected']).toContain(finalResult.status)
  })

  test('UploadedFile sanitizes extensions and rejects invalid storeAs/move paths', async () => {
    const malicious = new UploadedFile(new File(['hi'], 'evil.png\x00', { type: 'text/plain' }))
    expect(malicious.extension).toBe('')
    expect(malicious.hashName()).not.toContain('\x00')
    expect(malicious.hashName('png/../../evil')).not.toContain('/')
    // The random part is kept between calls; the extension follows each call.
    const first = malicious.hashName()
    expect(malicious.hashName('webp')).toBe(`${first.split('.')[0]}.webp`)

    await expect(malicious.storeAs('uploads', '.')).rejects.toThrow(/Invalid filename/i)
    await expect(malicious.storeAs('uploads', 'bad\nname.txt')).rejects.toThrow(/Invalid filename/i)
    await expect(malicious.move('../escape.txt')).rejects.toThrow(/path traversal/i)
    await expect(malicious.move('/abs/escape.txt')).rejects.toThrow(/absolute path/i)
  })
})
