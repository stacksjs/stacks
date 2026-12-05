import { afterEach, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { InMemoryStorageAdapter } from '../src/adapters/memory'
import { resolveS3ClientOptions, S3StorageAdapter } from '../src/adapters/s3'
import { scoped } from '../src/adapters/scoped'
import {
  canonicalizedHeaders,
  canonicalizedResource,
  orderSasPermissions,
  serviceSasQuery,
  sharedKeyAuthorization,
  sharedKeyStringToSign,
} from '../src/azure-signing'
import { detectMimeFromMagicBytes } from '../src/mime-verify'
import { parseDiskPath, PathSanitizeError, sanitizePresignedDir, sanitizePresignedFilename } from '../src/path-sanitize'
import { signS3PresignedPost } from '../src/s3-presigned-post'
import {
  clearRevokedSignedStorageTokens,
  createSignedStorageToken,
  isSignedStorageTokenRevoked,
  revokeSignedStorageToken,
  verifySignedStorageToken,
} from '../src/signed-url'

describe('@stacksjs/storage hardening edge cases', () => {
  afterEach(() => {
    clearRevokedSignedStorageTokens()
  })

  test('S3 presigned POST enforces expiry/size bounds, blocks reserved field overrides, and signs valid SigV4 policy', () => {
    const creds = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', sessionToken: 'tok-1' }

    // Expiry bounds: [60, 7 days]
    expect(() => signS3PresignedPost({ bucket: 'b', region: 'us-east-1', credentials: creds, key: 'a.png', contentType: 'image/png', expiresIn: 59 })).toThrow(RangeError)
    expect(() => signS3PresignedPost({ bucket: 'b', region: 'us-east-1', credentials: creds, key: 'a.png', contentType: 'image/png', expiresIn: 7 * 86400 + 1 })).toThrow(RangeError)
    expect(() => signS3PresignedPost({ bucket: 'b', region: 'us-east-1', credentials: creds, key: 'a.png', contentType: 'image/png', expiresIn: Number.NaN })).toThrow(RangeError)

    // contentLengthRange bounds
    expect(() => signS3PresignedPost({
      bucket: 'b', region: 'us-east-1', credentials: creds, key: 'a.png', contentType: 'image/png', expiresIn: 300,
      contentLengthRange: { min: 100, max: 50 },
    })).toThrow(RangeError)
    expect(() => signS3PresignedPost({
      bucket: 'b', region: 'us-east-1', credentials: creds, key: 'a.png', contentType: 'image/png', expiresIn: 300,
      contentLengthRange: { min: -1, max: 50 },
    })).toThrow(RangeError)

    // Reserved field override blocked case-insensitively
    expect(() => signS3PresignedPost({
      bucket: 'b', region: 'us-east-1', credentials: creds, key: 'a.png', contentType: 'image/png', expiresIn: 300,
      fields: { 'X-Amz-Signature': 'forged' },
    })).toThrow(/cannot override/)
    expect(() => signS3PresignedPost({
      bucket: 'b', region: 'us-east-1', credentials: creds, key: 'a.png', contentType: 'image/png', expiresIn: 300,
      fields: { POLICY: 'forged' },
    })).toThrow(/cannot override/)

    // Valid policy with prefix, content-length-range, custom endpoint path-style & SigV4 verification
    const post = signS3PresignedPost({
      bucket: 'my-bucket',
      region: 'eu-west-1',
      endpoint: 'http://localhost:9000/s3/',
      usePathStyleEndpoint: true,
      credentials: creds,
      key: { startsWith: 'avatars/' },
      contentType: { startsWith: 'image/' },
      contentLengthRange: { min: 1, max: 1024 * 1024 },
      expiresIn: 600,
      fields: { 'x-amz-meta-owner': 'user-7' },
    })

    expect(post.url).toBe('http://localhost:9000/s3/my-bucket/')
    expect(post.fields.key).toBe('avatars/${filename}')
    expect(post.fields['x-amz-security-token']).toBe('tok-1')

    // Recompute HMAC-SHA256 SigV4 signature independently to verify correctness
    const policyB64 = post.fields.policy!
    const dateStamp = post.fields['x-amz-date']!.slice(0, 8)
    const kDate = createHmac('sha256', `AWS4${creds.secretAccessKey}`).update(dateStamp).digest()
    const kRegion = createHmac('sha256', kDate).update('eu-west-1').digest()
    const kService = createHmac('sha256', kRegion).update('s3').digest()
    const kSigning = createHmac('sha256', kService).update('aws4_request').digest()
    const expectedSig = createHmac('sha256', kSigning).update(policyB64).digest('hex')
    expect(post.fields['x-amz-signature']).toBe(expectedSig)

    const decoded = JSON.parse(Buffer.from(policyB64, 'base64').toString('utf8')) as { conditions: unknown[] }
    expect(decoded.conditions).toContainEqual(['content-length-range', 1, 1024 * 1024])
    expect(decoded.conditions).toContainEqual(['starts-with', '$key', 'avatars/'])
    expect(decoded.conditions).toContainEqual({ 'x-amz-meta-owner': 'user-7' })
  })

  test('S3StorageAdapter normalizes backslashes and double slashes consistently, blocks traversal, and preserves http:// endpoints', async () => {
    const writtenKeys: string[] = []
    const fakeClient = {
      putObject: async (args: { key: string }) => { writtenKeys.push(args.key) },
    }
    const s3NoPrefix = new S3StorageAdapter(fakeClient as never, { bucket: 'b' })
    const s3Prefixed = new S3StorageAdapter(fakeClient as never, { bucket: 'b', prefix: 'app' })

    await s3NoPrefix.write('dir\\sub//file.txt', 'hello')
    await s3NoPrefix.write('///leading//slash.txt', 'hi')
    await s3Prefixed.write('dir\\sub//file.txt', 'hello')
    expect(writtenKeys).toEqual(['dir/sub/file.txt', 'leading/slash.txt', 'app/dir/sub/file.txt'])

    await expect(s3NoPrefix.write('a\\..\\secret.txt', 'x')).rejects.toThrow(/traversal/)
    await expect(s3NoPrefix.write('bad\0.txt', 'x')).rejects.toThrow(/null/)

    // resolveS3ClientOptions keeps http:// (non-TLS MinIO) and strips https:// + trailing slashes
    expect(resolveS3ClientOptions({ endpoint: 'http://localhost:9000/', usePathStyleEndpoint: true })).toEqual({
      endpoint: 'http://localhost:9000',
      forcePathStyle: true,
    })
    expect(resolveS3ClientOptions({ endpoint: 'https://r2.example.com///' })).toEqual({
      endpoint: 'r2.example.com',
    })
    expect(resolveS3ClientOptions({})).toBeUndefined()
  })

  test('ScopedStorageAdapter isolates tenant paths, blocks backslash/absolute/traversal escapes, and unscopes listing results', async () => {
    const mem = new InMemoryStorageAdapter()
    const tenantA = scoped(mem, { scope: 'tenant-a' })
    const tenantB = scoped(mem, { scope: 'tenant-b' })

    expect(() => scoped(mem, { scope: '' })).toThrow(/required/)
    expect(() => scoped(mem, { scope: '../evil' })).toThrow(/disallowed/)

    await tenantA.write('docs\\nested//a.txt', 'secret-a')
    await tenantB.write('docs/a.txt', 'secret-b')

    expect(await tenantA.readToString('docs/nested/a.txt')).toBe('secret-a')
    expect(await tenantB.readToString('docs/a.txt')).toBe('secret-b')
    expect(await mem.readToString('tenant-a/docs/nested/a.txt')).toBe('secret-a')

    // Escapes rejected loudly
    for (const bad of ['../tenant-b/docs/a.txt', 'docs/../../tenant-b/a.txt', '/etc/passwd', '\\Windows\\System32', 'C:\\secret', 'bad\0.txt']) {
      await expect(tenantA.read(bad)).rejects.toThrow()
    }

    const listedFiles: string[] = []
    for await (const entry of tenantA.list('docs', { deep: true })) {
      expect(entry.path.startsWith('tenant-a/')).toBe(false)
      if (entry.type === 'file') listedFiles.push(entry.path)
    }
    expect(listedFiles).toEqual(['docs/nested/a.txt'])
  })

  test('signed storage tokens reject non-finite expiries, detect tampering/path mismatch, and enforce revocation', () => {
    expect(() => createSignedStorageToken('a.txt', { expiresIn: Number.NaN })).toThrow(RangeError)
    expect(() => createSignedStorageToken('a.txt', { expiresIn: Number.POSITIVE_INFINITY })).toThrow(RangeError)
    expect(() => createSignedStorageToken('a.txt', { expiresIn: new Date('not-a-date') })).toThrow(RangeError)

    const token = createSignedStorageToken('docs/report.pdf', { expiresIn: 300, disk: 'private' })
    const ok = verifySignedStorageToken(token, 'docs/report.pdf')
    expect(ok.valid).toBe(true)
    expect(ok.claims?.disk).toBe('private')

    // Path mismatch
    expect(verifySignedStorageToken(token, 'docs/other.pdf')).toEqual({ valid: false, reason: 'path_mismatch' })

    // Tampered signature. Every spelling of the last character is tried: it
    // carries two unused bits, so some of them decode to the very same bytes
    // and only refusing non-canonical encodings rejects those.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    for (const last of alphabet) {
      if (token.endsWith(last)) continue
      expect(verifySignedStorageToken(`${token.slice(0, -1)}${last}`, 'docs/report.pdf')).toEqual({ valid: false, reason: 'bad_signature' })
    }
    // Characters outside the alphabet are skipped by the decoder; they must not
    // yield a second valid spelling either.
    const [h, p, sig] = token.split('.')
    expect(verifySignedStorageToken(`${h}.${p}.${sig!.slice(0, 10)}!${sig!.slice(10)}`, 'docs/report.pdf')).toEqual({ valid: false, reason: 'bad_signature' })

    // Revocation
    const sigPart = token.split('.')[2]!
    revokeSignedStorageToken(token)
    expect(isSignedStorageTokenRevoked(sigPart)).toBe(true)
    expect(verifySignedStorageToken(token, 'docs/report.pdf')).toEqual({ valid: false, reason: 'revoked' })

    // Expired token
    const expired = createSignedStorageToken('old.txt', { expiresIn: -10 })
    expect(verifySignedStorageToken(expired, 'old.txt')).toEqual({ valid: false, reason: 'expired' })
  })

  test('detectMimeFromMagicBytes identifies real binary formats and rejects UTF-16LE BOM / invalid ZIP / short buffers', () => {
    expect(detectMimeFromMagicBytes(new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))).toBe('image/png')
    expect(detectMimeFromMagicBytes(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]))).toBe('image/jpeg')
    expect(detectMimeFromMagicBytes(new Uint8Array([0x50, 0x4B, 0x03, 0x04]))).toBe('application/zip')
    expect(detectMimeFromMagicBytes(new Uint8Array([0x50, 0x4B, 0x05, 0x06]))).toBe('application/zip')
    expect(detectMimeFromMagicBytes(new Uint8Array([0xFF, 0xFB, 0x90, 0x00]))).toBe('audio/mpeg')
    expect(detectMimeFromMagicBytes(new Uint8Array([0x49, 0x44, 0x33, 0x04]))).toBe('audio/mpeg')

    // Invalid ZIP combination PK\3\6 must NOT match application/zip
    expect(detectMimeFromMagicBytes(new Uint8Array([0x50, 0x4B, 0x03, 0x06]))).toBeNull()
    // UTF-16LE BOM ("H\0" in UTF-16LE: FF FE 48 00) must NOT be misidentified as MP3!
    expect(detectMimeFromMagicBytes(new Uint8Array([0xFF, 0xFE, 0x48, 0x00]))).toBeNull()
    // All-ones FF FF must NOT be misidentified as MP3
    expect(detectMimeFromMagicBytes(new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF]))).toBeNull()
    // Too short (< 4 bytes)
    expect(detectMimeFromMagicBytes(new Uint8Array([0xFF, 0xD8, 0xFF]))).toBeNull()
  })

  test('path-sanitize and azure-signing handle traversal, control chars, header canonicalization, and SAS permission ordering', () => {
    expect(sanitizePresignedDir('avatars/2026/')).toBe('avatars/2026')
    expect(sanitizePresignedDir('')).toBe('')
    expect(() => sanitizePresignedDir('/etc')).toThrow(PathSanitizeError)
    expect(() => sanitizePresignedDir('a/../b')).toThrow(PathSanitizeError)
    expect(() => sanitizePresignedDir('a//b')).toThrow(PathSanitizeError)
    expect(() => sanitizePresignedDir('a\r\nb')).toThrow(PathSanitizeError)
    expect(() => sanitizePresignedFilename('evil/file.png')).toThrow(PathSanitizeError)
    expect(() => sanitizePresignedFilename('a'.repeat(256))).toThrow(PathSanitizeError)

    expect(parseDiskPath('s3:uploads/a.jpg')).toEqual({ disk: 's3', path: 'uploads/a.jpg' })
    expect(() => parseDiskPath('s3:../secret')).toThrow(PathSanitizeError)
    expect(() => parseDiskPath('s3:/abs/path')).toThrow(PathSanitizeError)
    expect(() => parseDiskPath('s3:C:\\win')).toThrow(PathSanitizeError)
    expect(() => parseDiskPath('bad disk:a.txt')).toThrow(PathSanitizeError)

    // Azure canonicalized headers/resource, Content-Length: 0 omission, and SAS permission ordering
    expect(canonicalizedHeaders({
      'X-Ms-Version': '2021-08-06',
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-meta-note': 'hello   world\t ',
      'Content-Type': 'text/plain',
    })).toBe('x-ms-blob-type:BlockBlob\nx-ms-meta-note:hello world\nx-ms-version:2021-08-06\n')

    expect(canonicalizedResource('myacct', 'https://myacct.blob.core.windows.net/docs?include=snapshots&include=metadata&comp=list'))
      .toBe('/myacct/docs\ncomp:list\ninclude:metadata,snapshots')

    const sts = sharedKeyStringToSign('myacct', {
      method: 'put',
      url: 'https://myacct.blob.core.windows.net/docs/a.txt',
      headers: { 'Content-Length': '0', 'x-ms-date': 'Fri, 01 May 2026 00:00:00 GMT' },
    })
    // Line 4 (Content-Length) must be empty when '0'
    expect(sts.split('\n')[3]).toBe('')
    expect(sharedKeyAuthorization({ account: 'myacct', accountKey: Buffer.from('k'.repeat(32)).toString('base64') }, {
      method: 'GET',
      url: 'https://myacct.blob.core.windows.net/docs/a.txt',
      headers: {},
    })).toMatch(/^SharedKey myacct:[A-Za-z0-9+/]+=*$/)

    expect(orderSasPermissions('wdcrzzrr')).toBe('rcwd')
    const sas = serviceSasQuery(
      { account: 'myacct', accountKey: Buffer.from('k'.repeat(32)).toString('base64') },
      { container: 'docs', blob: 'a.txt', permissions: 'wr', expiresAt: new Date('2026-06-01T00:00:00.500Z') },
    )
    const params = new URLSearchParams(sas)
    expect(params.get('sp')).toBe('rw')
    expect(params.get('se')).toBe('2026-06-01T00:00:00Z')
    expect(params.get('sr')).toBe('b')
    expect(params.get('sig')).toBeTruthy()
  })
})
