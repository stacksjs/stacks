import { describe, expect, it } from 'bun:test'
import { S3StorageAdapter } from '../src/adapters/s3'

/**
 * In-process S3-compatible HTTP wire server verifying SigV4 signing headers
 * and end-to-end object lifecycle (PUT, GET, HEAD, ListObjectsV2, DELETE)
 * through S3StorageAdapter over real loopback HTTP.
 */
function startS3WireServer() {
  const objects = new Map<string, { body: Uint8Array, contentType: string, lastModified: string, etag: string }>()
  const seenAuthHeaders: string[] = []

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const auth = req.headers.get('authorization') ?? ''
      if (auth)
        seenAuthHeaders.push(auth)

      // Path-style URLs: /<bucket>/<key...>
      const parts = url.pathname.replace(/^\/+/, '').split('/')
      const key = decodeURIComponent(parts.slice(1).join('/'))

      // ListObjectsV2: GET /<bucket>?list-type=2
      if (req.method === 'GET' && (url.searchParams.get('list-type') === '2' || !key)) {
        const prefix = url.searchParams.get('prefix') ?? ''
        const matching = [...objects.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
        const contentsXml = matching.map(([k, v]) =>
          `<Contents><Key>${k}</Key><LastModified>${v.lastModified}</LastModified><ETag>${v.etag}</ETag><Size>${v.body.byteLength}</Size></Contents>`,
        ).join('')
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>test-bucket</Name><KeyCount>${matching.length}</KeyCount><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`,
          { status: 200, headers: { 'Content-Type': 'application/xml' } },
        )
      }

      if (req.method === 'PUT') {
        const body = new Uint8Array(await req.arrayBuffer())
        const etag = `"${Bun.hash(body).toString(16)}"`
        objects.set(key, {
          body,
          contentType: req.headers.get('content-type') || 'application/octet-stream',
          lastModified: new Date().toUTCString(),
          etag,
        })
        return new Response(null, { status: 200, headers: { ETag: etag } })
      }

      if (req.method === 'HEAD') {
        const obj = objects.get(key)
        if (!obj)
          return new Response(null, { status: 404 })
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Length': String(obj.body.byteLength),
            'Content-Type': obj.contentType,
            'Last-Modified': obj.lastModified,
            'ETag': obj.etag,
          },
        })
      }

      if (req.method === 'GET') {
        const obj = objects.get(key)
        if (!obj)
          return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'Content-Type': 'application/xml' } })
        return new Response(obj.body, {
          status: 200,
          headers: {
            'Content-Type': obj.contentType,
            'Content-Length': String(obj.body.byteLength),
            'Last-Modified': obj.lastModified,
            'ETag': obj.etag,
          },
        })
      }

      if (req.method === 'DELETE') {
        objects.delete(key)
        return new Response(null, { status: 204 })
      }

      return new Response('Method Not Allowed', { status: 405 })
    },
  })

  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    seenAuthHeaders,
    stop: () => server.stop(true),
  }
}

describe('S3StorageAdapter wire-level round trip', () => {
  it('writes, reads, stats, lists, and deletes objects with AWS4-HMAC-SHA256 signing', async () => {
    const wire = startS3WireServer()
    try {
      const adapter = new S3StorageAdapter(null, {
        bucket: 'test-bucket',
        region: 'us-east-1',
        endpoint: wire.endpoint,
        usePathStyleEndpoint: true,
        credentials: {
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        },
      })

      await adapter.write('uploads/hello.txt', 'hello stacks beta', { mimeType: 'text/plain' })
      expect(await adapter.fileExists('uploads/hello.txt')).toBe(true)
      expect(await adapter.readToString('uploads/hello.txt')).toBe('hello stacks beta')
      expect(await adapter.fileSize('uploads/hello.txt')).toBe(17)

      const entries: string[] = []
      for await (const entry of adapter.list('uploads', { deep: true }))
        entries.push(entry.path)
      expect(entries).toContain('uploads/hello.txt')

      await adapter.deleteFile('uploads/hello.txt')
      expect(await adapter.fileExists('uploads/hello.txt')).toBe(false)

      // Confirm requests actually carried SigV4 auth headers over HTTP
      expect(wire.seenAuthHeaders.length).toBeGreaterThan(0)
      expect(wire.seenAuthHeaders.every(h => h.startsWith('AWS4-HMAC-SHA256 '))).toBe(true)
    }
    finally {
      wire.stop()
    }
  })
})
