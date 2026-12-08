import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryStorageAdapter } from '../src/adapters/memory'
import { localDirectoryPage } from '../src/directory-page'
import { writeAtomically } from '../src/filesystem-common'
import { signS3PresignedPut } from '../src/s3-presigned-post'
import { lockstepTee } from '../src/scan-stream'
import { createSignedStorageToken, revokeSignedStorageToken, verifySignedStorageToken } from '../src/signed-url'
import { stagedPresignedUploadPolicy } from '../src/staged-uploads'
import { serveFile } from '../src/static-serve'
import { createTusHandler, MemoryTusUploadStore, S3MultipartTusUploadStore } from '../src/tus'
import { createUploadSessions } from '../src/upload-sessions'
import { unzip } from '../src/zip'

describe('Wave 3 storage uploads, TUS, scanning, zip, signed-url, static-serve hardening', () => {
  test('#5 stagedPresignedUploadPolicy blocks empty startsWith and reserved .scanning/.rejected prefixes', async () => {
    const adapter = new InMemoryStorageAdapter()
    ;(adapter as any).presignedUploadPolicy = async (opts: any) => ({ url: 'https://s3.test', fields: { key: typeof opts.key === 'string' ? opts.key : opts.key.startsWith }, expiresAt: new Date() })

    await expect(stagedPresignedUploadPolicy(adapter, {
      key: { startsWith: '' },
      contentType: 'image/png',
      expiresIn: 60,
      scan: true,
    })).rejects.toThrow(/non-empty sub-prefix/i)

    await expect(stagedPresignedUploadPolicy(adapter, {
      key: '.scanning/hijack',
      contentType: 'image/png',
      expiresIn: 60,
      scan: true,
    })).rejects.toThrow(/reserved staging/i)

    await expect(stagedPresignedUploadPolicy(adapter, {
      key: { startsWith: '.rejected/' },
      contentType: 'image/png',
      expiresIn: 60,
      scan: true,
    })).rejects.toThrow(/reserved staging/i)
  })

  test('#9 lockstepTee does not deadlock when one branch cancels early', async () => {
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5, 6])]
    let idx = 0
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < chunks.length) controller.enqueue(chunks[idx++]!)
        else controller.close()
      },
    })
    const [b0, b1] = lockstepTee(source)
    const r0 = b0.getReader()
    const r1 = b1.getReader()

    expect((await r0.read()).value).toEqual(new Uint8Array([1, 2]))
    expect((await r1.read()).value).toEqual(new Uint8Array([1, 2]))
    await r1.cancel('early exit')

    const rest: number[] = []
    while (true) {
      const next = await r0.read()
      if (next.done) break
      rest.push(...next.value)
    }
    expect(rest).toEqual([3, 4, 5, 6])
  })

  test('#10 S3MultipartTusUploadStore preserves buffered chunks when uploadPart fails and succeeds on retry', async () => {
    let attempts = 0
    const uploadedParts: Uint8Array[] = []
    const store = new S3MultipartTusUploadStore({
      bucket: 'b',
      minPartSize: 5,
      client: {
        async createMultipartUpload() { return { uploadId: 'u1' } },
        async uploadPart({ body }) {
          attempts++
          if (attempts === 1) throw new Error('Transient S3 503')
          uploadedParts.push(new Uint8Array(body))
          return { etag: `"etag-${attempts}"` }
        },
        async completeMultipartUpload() {},
        async abortMultipartUpload() {},
      },
    })

    await store.create({ id: 'up1', length: 6, metadata: {}, createdAt: 1000, expiresAt: 999999 })
    // Chunk 1 (3 bytes) buffered without flushing
    await store.append('up1', 0, new Uint8Array([1, 2, 3]))
    // Chunk 2 (3 bytes) triggers flush -> fails transiently on attempt 1
    await expect(store.append('up1', 3, new Uint8Array([4, 5, 6]))).rejects.toThrow('Transient S3 503')
    // Retry chunk 2 at same offset 3 -> must include BOTH chunk 1 and chunk 2 (all 6 bytes!)
    const updated = await store.append('up1', 3, new Uint8Array([4, 5, 6]))
    expect(updated.offset).toBe(6)
    expect(uploadedParts).toHaveLength(1)
    expect(Array.from(uploadedParts[0]!)).toEqual([1, 2, 3, 4, 5, 6])
  })

  test('#11 TUS handler rejects X-HTTP-Method-Override on GET/HEAD and serializes DELETE', async () => {
    const store = new MemoryTusUploadStore()
    const handler = createTusHandler({ store, pathPrefix: '/files' })

    // Create upload
    const createRes = await handler(new Request('http://localhost/files', {
      method: 'POST',
      headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': '5' },
    }))
    expect(createRes.status).toBe(201)
    const location = createRes.headers.get('Location')!

    // Attempt GET with X-HTTP-Method-Override: DELETE -> must NOT delete (returns 405)
    const spoofRes = await handler(new Request(location, {
      method: 'GET',
      headers: { 'Tus-Resumable': '1.0.0', 'X-HTTP-Method-Override': 'DELETE' },
    }))
    expect(spoofRes.status).toBe(405)

    // Upload still exists
    const headRes = await handler(new Request(location, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': '1.0.0' },
    }))
    expect(headRes.status).toBe(200)

    // POST with X-HTTP-Method-Override: DELETE works per TUS spec
    const delRes = await handler(new Request(location, {
      method: 'POST',
      headers: { 'Tus-Resumable': '1.0.0', 'X-HTTP-Method-Override': 'DELETE' },
    }))
    expect(delRes.status).toBe(204)
  })

  test('#12 unzip rejects zip-slip traversal paths and symlink entries before extracting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-zipslip-'))
    try {
      const evilZip = join(dir, 'evil.zip')
      const gen = Bun.spawnSync(['python3', '-c', `
import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as zf:
    zf.writestr('../escape.txt', 'pwned')
`, evilZip])
      expect(gen.exitCode).toBe(0)
      const dest = join(dir, 'out')
      mkdirSync(dest, { recursive: true })
      await expect(unzip(evilZip, { cwd: dest })).rejects.toThrow(/unsafe entry path/i)

      const symZip = join(dir, 'sym.zip')
      const genSym = Bun.spawnSync(['python3', '-c', `
import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as zf:
    zi = zipfile.ZipInfo('evil-link')
    zi.create_system = 3
    zi.external_attr = (0o120777 << 16)
    zf.writestr(zi, '/etc/passwd')
`, symZip])
      expect(genSym.exitCode).toBe(0)
      await expect(unzip(symZip, { cwd: dest })).rejects.toThrow(/symlink/i)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#17 signS3PresignedPut encodes RFC 3986 reserved chars and rejects CRLF header injection', () => {
    const url = signS3PresignedPut({
      bucket: 'my-bucket',
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      key: "photos/bob's (1)!.png",
      contentType: 'image/png',
      expiresIn: 300,
    })
    expect(url).toContain("bob%27s%20%281%29%21.png")

    expect(() => signS3PresignedPut({
      bucket: 'my-bucket',
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      key: 'a.png',
      contentType: 'image/png\r\nx-amz-acl:public-read',
      expiresIn: 300,
    })).toThrow(/CR, LF/i)
  })

  test('#20 localDirectoryPage hashes cursor identity so server paths are not leaked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-dirpage-secret-path-'))
    try {
      writeFileSync(join(dir, 'a.txt'), 'a')
      writeFileSync(join(dir, 'b.txt'), 'b')
      writeFileSync(join(dir, 'c.txt'), 'c')
      const page1 = await localDirectoryPage(dir, 'files', { limit: 1 })
      expect(page1.nextCursor).not.toBeNull()
      const decoded = Buffer.from(page1.nextCursor!, 'base64url').toString('utf8')
      expect(decoded).not.toContain(dir)
      expect(decoded).not.toContain('w3-dirpage-secret-path')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#31 upload-sessions enforces maxOpenPerOwner under concurrent begin() calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-upsess-'))
    try {
      const sessions = createUploadSessions({ directory: dir, maxBytes: 1024, maxOpenPerOwner: 2 })
      const results = await Promise.allSettled([
        sessions.begin({ owner: 'u1', name: 'a.bin', size: 10 }),
        sessions.begin({ owner: 'u1', name: 'b.bin', size: 10 }),
        sessions.begin({ owner: 'u1', name: 'c.bin', size: 10 }),
        sessions.begin({ owner: 'u1', name: 'd.bin', size: 10 }),
      ])
      const fulfilled = results.filter(r => r.status === 'fulfilled')
      const rejected = results.filter(r => r.status === 'rejected')
      expect(fulfilled).toHaveLength(2)
      expect(rejected).toHaveLength(2)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#33 writeAtomically refuses symlinks and strips suid/sgid/sticky mode bits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-atomic-'))
    try {
      const target = join(dir, 'target.txt')
      const link = join(dir, 'link.txt')
      writeFileSync(target, 'orig')
      symlinkSync(target, link)
      await expect(writeAtomically(link, async (tmp) => { writeFileSync(tmp, 'new') })).rejects.toThrow(/symlink/i)

      const regular = join(dir, 'regular.txt')
      writeFileSync(regular, 'a')
      chmodSync(regular, 0o1644)
      await writeAtomically(regular, async (tmp) => { writeFileSync(tmp, 'b') })
      const mode = (await Bun.file(regular).stat()).mode & 0o7777
      expect(mode & 0o7000).toBe(0)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#34 serveFile returns 404 for directories and omits body on HEAD', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'w3-serve-'))
    try {
      const file = join(dir, 'hello.txt')
      writeFileSync(file, 'hello world')

      const dirRes = await serveFile(new Request('http://localhost/dir'), dir)
      expect(dirRes.status).toBe(404)

      const headRes = await serveFile(new Request('http://localhost/hello.txt', { method: 'HEAD' }), file)
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('Content-Length')).toBe('11')
      expect(await headRes.text()).toBe('')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#39 signed-url fails closed when APP_ENV/NODE_ENV/APP_URL/APP_KEY are all unset and ignores malformed revocations', () => {
    const origEnv = {
      APP_KEY: process.env.APP_KEY,
      APP_ENV: process.env.APP_ENV,
      NODE_ENV: process.env.NODE_ENV,
      APP_URL: process.env.APP_URL,
    }
    try {
      delete process.env.APP_KEY
      delete process.env.APP_ENV
      delete process.env.NODE_ENV
      delete process.env.APP_URL
      expect(() => createSignedStorageToken('secret.pdf', { expiresIn: 60 })).toThrow(/APP_KEY/i)

      process.env.APP_KEY = 'wave3-signed-url-test-key-32-bytes!!'
      // Malformed / invalid 3-part tokens are ignored without filling revocation capacity
      revokeSignedStorageToken('not-valid')
      revokeSignedStorageToken('a.b.c')
      const valid = createSignedStorageToken('ok.pdf', { expiresIn: 60 })
      expect(verifySignedStorageToken(valid, 'ok.pdf').valid).toBe(true)
    }
    finally {
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
