import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AzureBlobStorageAdapter } from '../src/adapters/azure'
import { BunStorageAdapter } from '../src/adapters/bun'
import { GcsStorageAdapter } from '../src/adapters/gcs'
import { LocalStorageAdapter } from '../src/adapters/local'
import { InMemoryStorageAdapter } from '../src/adapters/memory'
import { S3StorageAdapter } from '../src/adapters/s3'
import { ScopedStorageAdapter } from '../src/adapters/scoped'
import { CliSftpTransport } from '../src/adapters/sftp'

describe('Wave 3 storage adapters hardening (#17, #18, #19, #27, #28, #32, #35, #38)', () => {
  test('#17 & #32 GcsStorageAdapter rejects CRLF in signed URL contentType and coalesces concurrent OAuth2 token exchanges', async () => {
    let tokenFetches = 0
    const gcs = new GcsStorageAdapter({
      bucket: 'my-bucket',
      credentials: {
        clientEmail: 'svc@proj.iam.gserviceaccount.com',
        privateKey: 'unused',
      },
      fetch: async () => {
        tokenFetches++
        await new Promise(resolve => setTimeout(resolve, 25))
        return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }), { status: 200 })
      },
    })
    ;(gcs as any).signRsaSha256 = async () => new Uint8Array([1, 2, 3])

    // Concurrent getAccessToken() calls share one OAuth2 exchange
    const tokens = await Promise.all([gcs.getAccessToken(), gcs.getAccessToken(), gcs.getAccessToken()])
    expect(tokens).toEqual(['tok-1', 'tok-1', 'tok-1'])
    expect(tokenFetches).toBe(1)

    // Canonical header injection rejected
    await expect(gcs.presignedUploadUrl({
      contentType: 'image/png\r\nx-goog-acl:public-read',
      expiresIn: 60,
    })).rejects.toThrow(/CR, LF/i)
  })

  test('#18 CliSftpTransport validates port, privateKeyPath, and POSIX mode', async () => {
    expect(() => new CliSftpTransport({ host: 'example.com', port: 0 })).toThrow(RangeError)
    expect(() => new CliSftpTransport({ host: 'example.com', port: 70000 })).toThrow(RangeError)
    expect(() => new CliSftpTransport({ host: 'example.com', privateKeyPath: '-oProxyCommand=evil' })).toThrow(/privateKeyPath/i)

    const transport = new CliSftpTransport({ host: 'example.com', username: 'deploy' })
    await expect(transport.chmod('/tmp/a', 0o4755)).rejects.toThrow(RangeError)
    await expect(transport.chmod('/tmp/a', Number.NaN)).rejects.toThrow(RangeError)
  })

  test('#19 AzureBlobStorageAdapter stat() degrades visibility to private when container ACL is forbidden (blob-scoped SAS)', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': '42', 'content-type': 'text/plain', 'last-modified': new Date().toUTCString() },
        })
      }
      if (url.includes('comp=acl')) {
        return new Response('Forbidden', { status: 403 })
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    try {
      const azure = new AzureBlobStorageAdapter({
        account: 'acct',
        container: 'docs',
        sasToken: 'sp=r&sv=2024-01-01',
      })
      const entry = await azure.stat('report.txt')
      expect(entry.size).toBe(42)
      expect(entry.visibility).toBe('private')
    }
    finally {
      globalThis.fetch = origFetch
    }
  })

  test('#35 S3 and Azure publicUrl() percent-encode special path characters', async () => {
    const s3 = new S3StorageAdapter(null, { bucket: 'assets', region: 'us-east-1' })
    const s3Url = await s3.publicUrl('docs/my photo #1.jpg')
    expect(s3Url).toBe('https://assets.s3.us-east-1.amazonaws.com/docs/my%20photo%20%231.jpg')

    const azure = new AzureBlobStorageAdapter({
      account: 'acct',
      container: 'docs',
      accountKey: Buffer.from('0'.repeat(32)).toString('base64'),
      url: 'https://cdn.example.com',
    })
    const azUrl = await azure.publicUrl('my photo #1.jpg')
    expect(azUrl).toBe('https://cdn.example.com/my%20photo%20%231.jpg')
  })

  test('#35 ScopedStorageAdapter refuses root deletion on empty/. paths and forwards listPage', async () => {
    const inner = new InMemoryStorageAdapter()
    await inner.write('tenant-1/keep.txt', 'data')
    ;(inner as any).listPage = async (p: string) => ({
      entries: [{ path: `${p}/keep.txt`, type: 'file' as const }],
      nextCursor: null,
    })

    const scoped = new ScopedStorageAdapter(inner, { scope: 'tenant-1' })
    await expect(scoped.deleteDirectory('')).rejects.toThrow(/scope root/i)
    await expect(scoped.deleteDirectory('.')).rejects.toThrow(/scope root/i)
    await expect(scoped.deleteFile('')).rejects.toThrow(/scope root/i)
    expect(await inner.fileExists('tenant-1/keep.txt')).toBe(true)

    const page = await scoped.listPage('')
    expect(page.entries).toEqual([{ path: 'keep.txt', type: 'file' }])
  })

  test('#28 & #38 Local/Bun streaming checksum and BunStorageAdapter.getStream honors AbortSignal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-bun-stream-'))
    try {
      const payload = 'hello streaming checksum and abort signal'
      writeFileSync(join(dir, 'sample.txt'), payload)

      const local = new LocalStorageAdapter({ root: dir })
      const bun = new BunStorageAdapter({ root: dir })
      const localHash = await local.checksum('sample.txt')
      const bunHash = await bun.checksum('sample.txt')
      expect(localHash).toBe(bunHash)
      expect(localHash).toHaveLength(64)

      // Pre-aborted signal rejects immediately
      const preAborted = new AbortController()
      preAborted.abort(new Error('already cancelled'))
      await expect(bun.getStream('sample.txt', { signal: preAborted.signal })).rejects.toThrow('already cancelled')

      // Mid-stream abort rejects reader
      const ac = new AbortController()
      const stream = await bun.getStream('sample.txt', { signal: ac.signal })
      const reader = stream.getReader()
      ac.abort(new Error('mid-flight cancel'))
      await expect(reader.read()).rejects.toThrow('mid-flight cancel')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
