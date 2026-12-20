import { afterEach, describe, expect, it } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  createGcsStorage,
  createSftpStorage,
  FakeStorageDisk,
  GcsStorageAdapter,
  type SftpClientTransport,
  type SftpDirEntry,
  type SftpStat,
  SftpStorageAdapter,
  Storage,
  Visibility,
} from '../src'

/** Generate an ephemeral RSA-2048 PKCS#8 keypair for offline RS256 JWT & GCS V4 signing tests. */
function makeTestRsaKeyPair(): { privateKeyPem: string, publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return { privateKeyPem: privateKey, publicKeyPem: publicKey }
}

/** In-memory SftpClientTransport for deterministic SFTP adapter tests. */
class MockSftpClient implements SftpClientTransport {
  files = new Map<string, { data: Uint8Array, mode: number, lastModified: number }>()
  dirs = new Set<string>(['/'])
  closed = false

  async readFile(remotePath: string): Promise<Uint8Array> {
    const f = this.files.get(remotePath)
    if (!f) throw new Error(`ENOENT: ${remotePath}`)
    return new Uint8Array(f.data)
  }

  async writeFile(remotePath: string, data: Uint8Array, mode = 0o600): Promise<void> {
    const parent = remotePath.slice(0, remotePath.lastIndexOf('/')) || '/'
    await this.mkdir(parent, true)
    this.files.set(remotePath, { data: new Uint8Array(data), mode, lastModified: Date.now() })
  }

  async deleteFile(remotePath: string): Promise<void> {
    this.files.delete(remotePath)
  }

  async mkdir(remotePath: string, recursive = true): Promise<void> {
    const parts = remotePath.split('/').filter(Boolean)
    if (!recursive) {
      this.dirs.add(remotePath)
      return
    }
    let current = ''
    for (const part of parts) {
      current += `/${part}`
      this.dirs.add(current)
    }
  }

  async rmdir(remotePath: string, recursive = true): Promise<void> {
    const prefix = remotePath.endsWith('/') ? remotePath : `${remotePath}/`
    if (recursive) {
      for (const k of [...this.files.keys()]) {
        if (k.startsWith(prefix)) this.files.delete(k)
      }
      for (const d of [...this.dirs]) {
        if (d === remotePath || d.startsWith(prefix)) this.dirs.delete(d)
      }
    }
    else {
      this.dirs.delete(remotePath)
    }
  }

  async rename(fromPath: string, toPath: string): Promise<void> {
    const f = this.files.get(fromPath)
    if (!f) throw new Error(`ENOENT: ${fromPath}`)
    this.files.set(toPath, f)
    this.files.delete(fromPath)
  }

  async stat(remotePath: string): Promise<SftpStat | null> {
    const f = this.files.get(remotePath)
    if (f) {
      return { type: 'file', size: f.data.byteLength, lastModified: f.lastModified, mode: f.mode }
    }
    if (this.dirs.has(remotePath)) {
      return { type: 'directory', size: 0, lastModified: Date.now(), mode: 0o755 }
    }
    return null
  }

  async readdir(remotePath: string): Promise<SftpDirEntry[]> {
    const prefix = remotePath === '/' ? '/' : `${remotePath}/`
    const seen = new Map<string, SftpDirEntry>()

    for (const [filePath, f] of this.files.entries()) {
      if (!filePath.startsWith(prefix)) continue
      const rest = filePath.slice(prefix.length)
      if (!rest.includes('/')) {
        seen.set(rest, { name: rest, type: 'file', size: f.data.byteLength, lastModified: f.lastModified, mode: f.mode })
      }
      else {
        const dirName = rest.split('/')[0]
        if (!seen.has(dirName)) seen.set(dirName, { name: dirName, type: 'directory' })
      }
    }
    for (const d of this.dirs) {
      if (d === remotePath || !d.startsWith(prefix)) continue
      const rest = d.slice(prefix.length)
      if (rest && !rest.includes('/') && !seen.has(rest)) {
        seen.set(rest, { name: rest, type: 'directory' })
      }
    }

    return [...seen.values()]
  }

  async chmod(remotePath: string, mode: number): Promise<void> {
    const f = this.files.get(remotePath)
    if (!f) throw new Error(`ENOENT: ${remotePath}`)
    f.mode = mode
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

describe('Storage: fake / persistentFake / restore & assertions', () => {
  afterEach(() => {
    Storage.restore()
  })

  it('Storage.fake() isolates writes in memory and clears on repeated calls', async () => {
    const fake1 = Storage.fake('avatars')
    expect(fake1).toBeInstanceOf(FakeStorageDisk)

    await Storage.disk('avatars').write('u1/photo.png', 'png-bytes')
    await Storage.disk('avatars').write('u1/thumb.png', 'thumb-bytes')
    await Storage.disk('avatars').write('u2/photo.png', 'u2-bytes')

    fake1.assertExists('u1/photo.png')
    fake1.assertExists('u1/photo.png', 'png-bytes')
    fake1.assertExists(['u1/photo.png', 'u1/thumb.png'])
    fake1.assertMissing('u1/missing.png')
    fake1.assertMissing(['u1/missing.png', 'u3/none.png'])
    fake1.assertCount('u1', 2)
    fake1.assertCount('', 3, { deep: true })
    fake1.assertDirectoryEmpty('empty-dir')

    expect(() => fake1.assertExists('nope.txt')).toThrow(/Unable to find/)
    expect(() => fake1.assertMissing('u1/photo.png')).toThrow(/Found unexpected file/)
    expect(() => fake1.assertDirectoryEmpty('u1')).toThrow(/is not empty/)
    expect(() => fake1.assertCount('u1', 5)).toThrow(/Expected 5 file/)

    // Calling Storage.fake('avatars') again clears state
    const fake2 = Storage.fake('avatars')
    fake2.assertDirectoryEmpty()
    fake2.assertMissing('u1/photo.png')
  })

  it('Storage.persistentFake() preserves state across repeated calls until restore()', async () => {
    const p1 = Storage.persistentFake('docs')
    await p1.put('readme.md', '# Hello')

    const p2 = Storage.persistentFake('docs')
    expect(p2).toBe(p1)
    p2.assertExists('readme.md', '# Hello')

    Storage.restore('docs')
    // After restore, calling persistentFake creates a fresh empty fake
    const p3 = Storage.persistentFake('docs')
    expect(p3).not.toBe(p1)
    p3.assertMissing('readme.md')
  })

  it('Storage.fake() works on the default disk and restores cleanly', async () => {
    const fakeDefault = Storage.fake()
    await Storage.put('hello.txt', 'world')
    fakeDefault.assertExists('hello.txt', 'world')
    expect(await Storage.get('hello.txt')).toBe('world')

    Storage.restore()
    expect(Storage.disk()).not.toBe(fakeDefault)
  })
})

describe('Storage: temporaryUrl & temporaryUploadUrl facade aliases', () => {
  afterEach(() => {
    Storage.restore()
    Storage.reset()
  })

  it('delegates temporaryUrl and temporaryUploadUrl to underlying adapter', async () => {
    const { privateKeyPem } = makeTestRsaKeyPair()
    Storage.configure('gcs-test', {
      driver: 'gcs',
      bucket: 'my-bucket',
      credentials: {
        clientEmail: 'svc@my-project.iam.gserviceaccount.com',
        privateKey: privateKeyPem,
      },
    })
    Storage.setDefaultDisk('gcs-test')

    const readUrl = await Storage.temporaryUrl('reports/q4.pdf', 600)
    expect(readUrl).toContain('https://storage.googleapis.com/my-bucket/reports/q4.pdf?')
    expect(readUrl).toContain('X-Goog-Algorithm=GOOG4-RSA-SHA256')
    expect(readUrl).toContain('X-Goog-Expires=600')
    expect(readUrl).toContain('X-Goog-Signature=')

    const futureDate = new Date(Date.now() + 900_000)
    const readUrlDate = await Storage.temporaryUrl('reports/q4.pdf', futureDate)
    expect(readUrlDate).toContain('X-Goog-Algorithm=GOOG4-RSA-SHA256')

    const upload = await Storage.temporaryUploadUrl('uploads/avatar.png', {
      expiresIn: 300,
      contentType: 'image/png',
      scan: false,
    })
    expect(upload.url).toContain('https://storage.googleapis.com/my-bucket/uploads/avatar.png?')
    expect(upload.url).toContain('X-Goog-SignedHeaders=content-type%3Bhost')
    expect(upload.path).toBe('uploads/avatar.png')
    expect(upload.contentType).toBe('image/png')
  })
})

describe('Storage: Native GCS Adapter (JSON API v1, RS256 OAuth2, V4 Signed URLs)', () => {
  it('exchanges RS256 service account JWT for OAuth2 token, caches it, and performs CRUD + list + copy/move + ACL', async () => {
    const { privateKeyPem } = makeTestRsaKeyPair()
    const objects = new Map<string, { data: Uint8Array, contentType: string, updated: string, publicRead: boolean }>()
    let tokenExchanges = 0
    let lastAssertion = ''

    const mockFetch: typeof globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method || 'GET').toUpperCase()

      // OAuth2 token endpoint
      if (urlStr === 'https://oauth2.googleapis.com/token') {
        tokenExchanges++
        const params = new URLSearchParams(String(init?.body || ''))
        expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
        lastAssertion = params.get('assertion') || ''
        return new Response(JSON.stringify({ access_token: 'ya29.mock-token', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      // All GCS API calls must include Bearer token
      const headers = new Headers(init?.headers)
      expect(headers.get('Authorization')).toBe('Bearer ya29.mock-token')

      const parsed = new URL(urlStr)

      // Upload endpoint
      if (parsed.pathname.startsWith('/upload/storage/v1/b/test-bucket/o') && method === 'POST') {
        const name = parsed.searchParams.get('name')!
        const buf = new Uint8Array(await new Response(init?.body).arrayBuffer())
        const contentType = headers.get('Content-Type') || 'application/octet-stream'
        const updated = new Date().toISOString()
        objects.set(name, { data: buf, contentType, updated, publicRead: false })
        return new Response(JSON.stringify({
          name,
          size: String(buf.byteLength),
          contentType,
          updated,
          etag: `"etag-${name}"`,
        }), { status: 200 })
      }

      // CopyTo endpoint
      const copyMatch = parsed.pathname.match(/^\/storage\/v1\/b\/test-bucket\/o\/([^/]+)\/copyTo\/b\/test-bucket\/o\/([^/]+)$/)
      if (copyMatch && method === 'POST') {
        const src = decodeURIComponent(copyMatch[1])
        const dst = decodeURIComponent(copyMatch[2])
        const entry = objects.get(src)
        if (!entry) return new Response('Not Found', { status: 404 })
        objects.set(dst, { ...entry, data: new Uint8Array(entry.data), updated: new Date().toISOString() })
        return new Response(JSON.stringify({ name: dst }), { status: 200 })
      }

      // ACL endpoints
      const aclAllUsersMatch = parsed.pathname.match(/^\/storage\/v1\/b\/test-bucket\/o\/([^/]+)\/acl\/allUsers$/)
      if (aclAllUsersMatch) {
        const name = decodeURIComponent(aclAllUsersMatch[1])
        const entry = objects.get(name)
        if (!entry) return new Response('Not Found', { status: 404 })
        if (method === 'GET') {
          return entry.publicRead
            ? new Response(JSON.stringify({ entity: 'allUsers', role: 'READER' }), { status: 200 })
            : new Response('Not Found', { status: 404 })
        }
        if (method === 'DELETE') {
          entry.publicRead = false
          return new Response('', { status: 204 })
        }
      }

      const aclMatch = parsed.pathname.match(/^\/storage\/v1\/b\/test-bucket\/o\/([^/]+)\/acl$/)
      if (aclMatch && method === 'POST') {
        const name = decodeURIComponent(aclMatch[1])
        const entry = objects.get(name)
        if (!entry) return new Response('Not Found', { status: 404 })
        entry.publicRead = true
        return new Response(JSON.stringify({ entity: 'allUsers', role: 'READER' }), { status: 200 })
      }

      // List objects endpoint
      if (parsed.pathname === '/storage/v1/b/test-bucket/o' && method === 'GET') {
        const prefix = parsed.searchParams.get('prefix') || ''
        const delimiter = parsed.searchParams.get('delimiter') || ''
        const items: Array<{ name: string, size: string }> = []
        const prefixes = new Set<string>()
        for (const [key, val] of objects.entries()) {
          if (!key.startsWith(prefix)) continue
          const rest = key.slice(prefix.length)
          if (delimiter && rest.includes(delimiter)) {
            prefixes.add(prefix + rest.split(delimiter)[0] + delimiter)
          }
          else {
            items.push({ name: key, size: String(val.data.byteLength) })
          }
        }
        return new Response(JSON.stringify({ items, prefixes: [...prefixes] }), { status: 200 })
      }

      // Object GET / DELETE
      const objMatch = parsed.pathname.match(/^\/storage\/v1\/b\/test-bucket\/o\/([^/]+)$/)
      if (objMatch) {
        const name = decodeURIComponent(objMatch[1])
        const entry = objects.get(name)
        if (method === 'DELETE') {
          if (!entry) return new Response('Not Found', { status: 404 })
          objects.delete(name)
          return new Response('', { status: 204 })
        }
        if (method === 'GET') {
          if (!entry) return new Response('Not Found', { status: 404 })
          if (parsed.searchParams.get('alt') === 'media') {
            return new Response(entry.data, { status: 200, headers: { 'Content-Type': entry.contentType } })
          }
          return new Response(JSON.stringify({
            name,
            size: String(entry.data.byteLength),
            contentType: entry.contentType,
            updated: entry.updated,
          }), { status: 200 })
        }
      }

      return new Response(`Unhandled mock URL: ${method} ${urlStr}`, { status: 500 })
    }) as typeof globalThis.fetch

    const gcs = createGcsStorage({
      bucket: 'test-bucket',
      prefix: 'tenant-a',
      credentials: {
        clientEmail: 'worker@demo.iam.gserviceaccount.com',
        privateKey: privateKeyPem,
      },
      fetch: mockFetch,
    })

    expect(gcs).toBeInstanceOf(GcsStorageAdapter)

    const putRes = await gcs.write('notes/hello.txt', 'Hello GCS!')
    expect(putRes.path).toBe('notes/hello.txt')
    expect(putRes.size).toBe(10)
    expect(tokenExchanges).toBe(1)
    expect(lastAssertion.split('.')).toHaveLength(3)

    expect(await gcs.readToString('notes/hello.txt')).toBe('Hello GCS!')
    expect(await gcs.fileExists('notes/hello.txt')).toBe(true)
    expect(await gcs.fileExists('notes/nope.txt')).toBe(false)
    // Token was cached across requests
    expect(tokenExchanges).toBe(1)

    // Copy & move
    await gcs.copyFile('notes/hello.txt', 'notes/copy.txt')
    expect(await gcs.readToString('notes/copy.txt')).toBe('Hello GCS!')
    await gcs.moveFile('notes/copy.txt', 'archive/moved.txt')
    expect(await gcs.fileExists('notes/copy.txt')).toBe(false)
    expect(await gcs.fileExists('archive/moved.txt')).toBe(true)

    // Visibility / ACL
    expect(await gcs.visibility('notes/hello.txt')).toBe(Visibility.PRIVATE)
    await gcs.changeVisibility('notes/hello.txt', Visibility.PUBLIC)
    expect(await gcs.visibility('notes/hello.txt')).toBe(Visibility.PUBLIC)

    // Listing (shallow and deep)
    const shallow: string[] = []
    for await (const entry of gcs.list('')) {
      shallow.push(`${entry.type}:${entry.path}`)
    }
    expect(shallow).toContain('directory:notes')
    expect(shallow).toContain('directory:archive')

    const deep: string[] = []
    for await (const entry of gcs.list('', { deep: true })) {
      deep.push(entry.path)
    }
    expect(deep).toContain('notes/hello.txt')
    expect(deep).toContain('archive/moved.txt')

    // V4 Signed URL
    const signed = await gcs.signedUrl('notes/hello.txt', { expiresIn: 120 })
    const parsedSigned = new URL(signed)
    expect(parsedSigned.pathname).toBe('/test-bucket/tenant-a/notes/hello.txt')
    expect(parsedSigned.searchParams.get('X-Goog-Algorithm')).toBe('GOOG4-RSA-SHA256')
    expect(parsedSigned.searchParams.get('X-Goog-Expires')).toBe('120')
    expect(parsedSigned.searchParams.get('X-Goog-Signature')).toMatch(/^[0-9a-f]{512}$/)

    // Delete & checksum
    const sha = await gcs.checksum('notes/hello.txt', { algorithm: 'sha256' })
    expect(sha).toHaveLength(64)
    await gcs.deleteFile('notes/hello.txt')
    expect(await gcs.fileExists('notes/hello.txt')).toBe(false)
  })
})

describe('Storage: SFTP Adapter (pluggable transport, prefixing, CRUD, visibility)', () => {
  it('supports write, read, copy, move, delete, stat, list, visibility, and prefix containment', async () => {
    const client = new MockSftpClient()
    const sftp = createSftpStorage({
      root: '/srv/uploads',
      prefix: 'app',
      url: 'https://files.example.com',
      client,
    })

    expect(sftp).toBeInstanceOf(SftpStorageAdapter)

    const putRes = await sftp.write('invoices/2026/inv-1.txt', 'Amount: $42')
    expect(putRes.path).toBe('invoices/2026/inv-1.txt')
    expect(putRes.size).toBe(11)
    expect(client.files.has('/srv/uploads/app/invoices/2026/inv-1.txt')).toBe(true)

    expect(await sftp.readToString('invoices/2026/inv-1.txt')).toBe('Amount: $42')
    expect(await sftp.fileExists('invoices/2026/inv-1.txt')).toBe(true)
    expect(await sftp.directoryExists('invoices/2026')).toBe(true)

    // Visibility maps to POSIX permissions (0o600 private vs 0o644 public)
    expect(await sftp.visibility('invoices/2026/inv-1.txt')).toBe(Visibility.PRIVATE)
    await sftp.changeVisibility('invoices/2026/inv-1.txt', Visibility.PUBLIC)
    expect(await sftp.visibility('invoices/2026/inv-1.txt')).toBe(Visibility.PUBLIC)

    // Copy & move
    await sftp.copyFile('invoices/2026/inv-1.txt', 'invoices/2026/inv-2.txt')
    expect(await sftp.readToString('invoices/2026/inv-2.txt')).toBe('Amount: $42')
    await sftp.moveFile('invoices/2026/inv-2.txt', 'archive/inv-2.txt')
    expect(await sftp.fileExists('invoices/2026/inv-2.txt')).toBe(false)
    expect(await sftp.fileExists('archive/inv-2.txt')).toBe(true)

    // Listing
    const entries: string[] = []
    for await (const entry of sftp.list('', { deep: true })) {
      entries.push(`${entry.type}:${entry.path}`)
    }
    expect(entries).toContain('file:invoices/2026/inv-1.txt')
    expect(entries).toContain('file:archive/inv-2.txt')

    // Public URL & checksum & stat
    expect(await sftp.publicUrl('archive/inv-2.txt')).toBe('https://files.example.com/archive/inv-2.txt')
    expect(await sftp.publicUrl('docs/my photo #1.jpg')).toBe('https://files.example.com/docs/my%20photo%20%231.jpg')
    expect((await sftp.stat('archive/inv-2.txt')).size).toBe(11)
    expect(await sftp.checksum('archive/inv-2.txt')).toHaveLength(64)

    // Delete file & directory
    await sftp.deleteFile('archive/inv-2.txt')
    expect(await sftp.fileExists('archive/inv-2.txt')).toBe(false)
    await sftp.deleteDirectory('invoices')
    expect(await sftp.fileExists('invoices/2026/inv-1.txt')).toBe(false)

    await sftp.close()
    expect(client.closed).toBe(true)
  })
})
