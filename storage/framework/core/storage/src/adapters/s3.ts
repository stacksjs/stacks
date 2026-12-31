import { directoryPageSize } from '../directory-page'
import { assertByteRange, rangeResponseBody } from '../byte-range'
import { encodeStoragePath } from '../filesystem-common'
import type { DirectoryPage, DirectoryPageOptions, DownloadResult, DownloadToOptions } from '../types'
import { Buffer } from 'node:buffer'
import type { S3Client } from '@stacksjs/ts-cloud'
import type {
  ChecksumOptions,
  DirectoryListing,
  FileContents,
  GetStreamOptions,
  ListOptions,
  MimeTypeOptions,
  PresignedUploadPolicy,
  PresignedUploadPolicyOptions,
  PresignedUploadUrl,
  PresignedUploadUrlOptions,
  PublicUrlOptions,
  PutResult,
  PutStreamOptions,
  SignedUrlOptions,
  StatEntry,
  StorageAdapter,
  StorageAdapterConfig,
  TemporaryUrlOptions,
  Visibility,
} from '../types'
import { extensionForContentType, mimeFromExtension } from '../mime-from-extension'
import { normalizeExpiryToMilliseconds } from '../types'
import { sanitizePresignedDir, sanitizePresignedFilename } from '../path-sanitize'
import { signS3PresignedPost, signS3PresignedPut } from '../s3-presigned-post'
import process from 'node:process'

const S3_MIN_PART_SIZE = 5 * 1024 * 1024
const S3_MAX_PART_SIZE = 5 * 1024 * 1024 * 1024
/** The most keys one DeleteObjects request may name; S3 refuses the whole request past it. */
const S3_MAX_DELETE_KEYS = 1000

/** S3 answered that there is no such object, as opposed to not answering. */
function isMissingObject(error: unknown): boolean {
  const { statusCode, code, message } = (error ?? {}) as { statusCode?: number, code?: string, message?: string }
  if (statusCode !== undefined)
    return statusCode === 404

  return ['NoSuchKey', 'NotFound'].some(name => code === name || message?.includes(name))
}

function clampPartSize(requested: number): number {
  if (!Number.isFinite(requested)) return S3_MIN_PART_SIZE

  return Math.max(S3_MIN_PART_SIZE, Math.min(Math.floor(requested), S3_MAX_PART_SIZE))
}

/**
 * Append-and-take byte buffer used by the multipart pipeline
 * (stacksjs/stacks#1886). Holds incoming chunks until they reach
 * the configured part size, then yields them as a single Uint8Array
 * via `take(n)` or `flush()`.
 */
class ChunkBuffer {
  private chunks: Uint8Array[] = []
  private total = 0
  constructor(_partSize: number) { /* size is advisory; the buffer grows as needed */ }
  get length(): number { return this.total }
  push(c: Uint8Array): void { this.chunks.push(c); this.total += c.length }
  take(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let written = 0

    while (written < n && this.chunks.length > 0) {
      const head = this.chunks[0]!
      const need = n - written

      if (head.length <= need) {
        out.set(head, written)
        written += head.length
        this.chunks.shift()
      }
      else {
        out.set(head.subarray(0, need), written)
        this.chunks[0] = head.subarray(need)
        written += need
      }
    }

    this.total -= n
    return out
  }
  flush(): Uint8Array {
    const out = new Uint8Array(this.total)
    let off = 0
    for (const c of this.chunks) { out.set(c, off); off += c.length }
    this.chunks = []
    this.total = 0
    return out
  }
}

/**
 * Has the promise already settled (either resolved or rejected)?
 * Used by the multipart pipeline to prune the `inflight` array
 * after `Promise.race` so it doesn't grow unbounded across the
 * upload's lifetime.
 */
async function isSettled(p: Promise<unknown>): Promise<boolean> {
  const sentinel = Symbol('pending')
  const result = await Promise.race([
    p.then(() => 'settled' as const, () => 'settled' as const),
    Promise.resolve(sentinel),
  ])
  return result !== sentinel
}

/**
 * Options for the ts-cloud S3 client. Mirrors ts-cloud's internal
 * `S3ClientOptions` (declared but not re-exported from its package root);
 * structural typing lets this satisfy the `S3Client` constructor's 3rd argument.
 */
interface S3ClientOptions {
  endpoint?: string
  forcePathStyle?: boolean
  credentials?: { accessKeyId: string, secretAccessKey: string, sessionToken?: string }
}

/**
 * Build ts-cloud `S3ClientOptions` from adapter config, or `undefined` for a
 * plain AWS S3 client. This is what routes the adapter to S3-compatible
 * providers - Filebase, Backblaze B2, Cloudflare R2, Hetzner Object Storage
 * (stacksjs/stacks#938, #1897, #1896).
 *
 * `https://` is stripped because it carries no information: ts-cloud's
 * `S3ClientOptions.endpoint` takes an "HTTP(S) endpoint origin or host", and a
 * bare host is served over TLS. `http://` is KEPT, because there it is the
 * only thing saying "not TLS". Stripping it too, as this used to, left
 * ts-cloud connecting to `https://localhost:9000` for a plain-http endpoint,
 * which simply fails: it made MinIO and every other local or self-hosted
 * S3 endpoint unreachable, and with them any offline test of this adapter.
 *
 * The trailing slash goes either way; ts-cloud joins paths itself.
 */
export function resolveS3ClientOptions(config: {
  endpoint?: string
  usePathStyleEndpoint?: boolean
  credentials?: { accessKeyId: string, secretAccessKey: string, sessionToken?: string }
}): S3ClientOptions | undefined {

  const options: S3ClientOptions = {}

  if (config.endpoint) {
    options.endpoint = config.endpoint
      .replace(/^https:\/\//i, '')
      .replace(/\/+$/, '')
  }

  if (config.usePathStyleEndpoint)
    options.forcePathStyle = true
  if (config.credentials)
    options.credentials = config.credentials
  return Object.keys(options).length > 0 ? options : undefined
}

/**
 * AWS S3 storage adapter using ts-cloud S3Client
 */
export class S3StorageAdapter implements StorageAdapter {
  private _client: S3Client | null
  private _clientPromise: Promise<S3Client> | null = null
  private bucket: string
  private prefix: string
  private region: string
  private endpoint?: string
  private usePathStyleEndpoint?: boolean
  /** Public base URL for {@link publicUrl}; see the note there. */
  private publicBaseUrl?: string
  /**
   * Caller-supplied credentials, kept so we can issue presigned POST
   * policies (which need access to the signing key — ts-cloud's
   * S3Client doesn't expose its own credentials via a public method).
   * When omitted at construction time, falls back to env vars at
   * sign time. See stacksjs/stacks#1888 Phase B.
   */
  private credentials?: StorageAdapterConfig['credentials']

  // Accepts a pre-built client (back-compat) or `null` to build one lazily
  // from `config.region` on first use. The lazy path keeps `@stacksjs/ts-cloud`
  // (and its AWS-shaped client) off the eager import graph of
  // `@stacksjs/storage`, which sits on the dev-server boot critical path.
  constructor(client: S3Client | null, config: StorageAdapterConfig) {
    this._client = client
    this.bucket = config.bucket || ''
    this.prefix = config.prefix || ''
    this.region = config.region || 'us-east-1'
    this.credentials = config.credentials
    this.endpoint = config.endpoint
    this.usePathStyleEndpoint = config.usePathStyleEndpoint
    this.publicBaseUrl = config.url?.replace(/\/+$/, '')

    if (!this.bucket) {
      throw new Error('S3 bucket name is required')
    }
  }

  private async getClient(): Promise<S3Client> {
    if (this._client)
      return this._client

    if (!this._clientPromise) {
      this._clientPromise = import('@stacksjs/ts-cloud/aws').then((cloud) => {
        this._client = new cloud.S3Client(
          this.region,
          undefined,
          resolveS3ClientOptions({ endpoint: this.endpoint, usePathStyleEndpoint: this.usePathStyleEndpoint, credentials: this.credentials }),
        )
        return this._client
      }).catch((err) => {
        // Never cache a failed import/init promise permanently
        this._clientPromise = null
        throw err
      })
    }
    return this._clientPromise
  }

  /**
   * Resolve credentials for SigV4 signing in the same order ts-cloud
   * does: explicit constructor config → env vars. Throws when neither
   * source supplies a key (the alternative would be silently signing
   * with an empty key and producing a URL S3 rejects).
   */
  private resolveCredentials(): NonNullable<StorageAdapterConfig['credentials']> {
    if (this.credentials?.accessKeyId && this.credentials.secretAccessKey)
      return this.credentials

    const accessKeyId = process.env.AWS_ACCESS_KEY_ID
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY
    const sessionToken = process.env.AWS_SESSION_TOKEN

    if (!accessKeyId || !secretAccessKey) {
      throw new Error(
        '[storage/s3] presignedUploadPolicy requires AWS credentials - '
        + 'pass them via S3DiskConfig.credentials or set AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY.',
      )
    }

    return { accessKeyId, secretAccessKey, sessionToken }
  }

  private prefixPath(path: string): string {
    if (path.includes('\0'))
      throw new Error('[storage/s3] Path must not contain null bytes')

    const slashed = path.replace(/\\/g, '/')
    const segments = slashed.split('/')
    if (segments.includes('..'))
      throw new Error(`[storage/s3] Path traversal ("..") is not permitted: ${path}`)

    const normalized = slashed.replace(/^\/+/, '').replace(/\/+/g, '/')
    if (!this.prefix)
      return normalized

    return `${this.prefix}/${normalized}`.replace(/\/+/g, '/')
  }

  private stripPrefix(path: string): string {
    if (!this.prefix)
      return path

    const prefixWithSlash = `${this.prefix}/`
    return path.startsWith(prefixWithSlash) ? path.slice(prefixWithSlash.length) : path
  }

  private async contentsToBuffer(contents: FileContents): Promise<Buffer> {
    if (typeof contents === 'string') {
      return Buffer.from(contents, 'utf8')
    }
    else if (contents instanceof Buffer) {
      return contents
    }
    else if (contents instanceof Uint8Array) {
      return Buffer.from(contents)
    }
    else {
      // ReadableStream — narrow to web-standard before consuming so a
      // Node `stream.Readable` (no `.getReader()`) fails with a clear
      // message instead of the confusing
      // `contents.getReader is not a function` late-throw
      // (stacksjs/stacks#1873 S-15).
      const stream = contents as unknown as { getReader?: ReadableStream['getReader'] }
      if (typeof stream.getReader !== 'function') {
        throw new TypeError(
          '[storage/s3] contents must be a web-standard ReadableStream '
          + '(with .getReader()), not a Node stream.Readable. '
          + 'Convert via Readable.toWeb(nodeStream) before passing.',
        )
      }

      const reader = (contents as ReadableStream<Uint8Array>).getReader()
      const chunks: Uint8Array[] = []

      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break

        if (value)
          chunks.push(value)
      }

      return Buffer.concat(chunks.map(c => Buffer.from(c)))
    }
  }

  async write(path: string, contents: FileContents): Promise<PutResult> {
    const key = this.prefixPath(path)
    const body = await this.contentsToBuffer(contents)
    const contentType = this.detectMimeType(path)

    // ts-cloud's putObject returns void today (the upstream SDK
    // surface doesn't expose the PutObject response shape yet).
    // We still report what we can compute locally — size + the
    // contentType we sent — and synthesize lastModified from wall
    // clock. ETag stays omitted until ts-cloud exposes the response.
    await (await this.getClient()).putObject({
      bucket: this.bucket,
      key,
      body,
      contentType,
    })

    return {
      path,
      size: body.length,
      contentType,
      lastModified: Date.now(),
    }
  }

  async read(path: string): Promise<FileContents> {
    const key = this.prefixPath(path)

    // `getObject` decodes the body as text. For anything that is not UTF-8 —
    // a PDF, an image, a zip — that decode is already lossy: every invalid
    // sequence becomes U+FFFD, and `Buffer.from(str)` then re-encodes those
    // replacement characters, so the bytes come back a different length and
    // the file is unopenable. A 400 MB PDF read this way lost its structure
    // entirely and no tool could find its page count.
    //
    // `getObjectBuffer` is not the fix: it wraps the same `getObject`, so the
    // decode has already happened by the time it calls `Buffer.from`.
    // `getObjectBytes` issues its own signed request and reads
    // `response.arrayBuffer()`, which is the only path here that preserves
    // bytes. A 400 MB PDF came back as 722 MB through the text path.
    const response = await (await this.getClient()).getObjectBytes(this.bucket, key)

    if (!response?.body) {
      throw new Error(`Failed to read file: ${path}`)
    }

    return Buffer.from(response.body)
  }

  /**
   * Read an S3 object as a stream (stacksjs/stacks#1886).
   *
   * **Today**: ts-cloud's `getObjectBuffer` returns the full body
   * as a single Buffer; we wrap that as a one-chunk
   * `ReadableStream<Uint8Array>` so the interface is uniform
   * across adapters. Memory budget is the full object size.
   *
   * **Tomorrow**: when ts-cloud exposes a true chunked-read API
   * (or we direct-import the AWS SDK's GetObject stream), this
   * implementation swaps to true chunked streaming without
   * changing the caller signature.
   */
  async getStream(path: string, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    // The response body itself, with back-pressure: the object is never held
    // in memory whole, so a file larger than the heap streams at flat memory
    // (stacksjs/stacks#3565). It used to go through `getObjectBuffer`.
    const key = this.prefixPath(path)
    const response = await (await this.getClient()).getObjectStream(this.bucket, key)
    if (!response?.body) throw new Error(`Failed to read file: ${path}`)

    return withAbort(response.body, options?.signal)
  }

  /**
   * Bytes `start` to `end` (inclusive; omit `end` for the rest) of an object,
   * as a stream: a ranged GET through a short-lived presigned URL, which every
   * S3-compatible store (AWS, R2, Hetzner) honours (stacksjs/stacks#3565).
   */
  async getRange(path: string, start: number, end?: number, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    assertByteRange(path, start, end)
    const url = (await this.getClient()).generatePresignedGetUrl(this.bucket, this.prefixPath(path), 300)
    const response = await fetch(url, { headers: { range: `bytes=${start}-${end ?? ''}` }, signal: options?.signal })
    return rangeResponseBody(response, path, start, end)
  }

  /**
   * Download an object to a local file at flat memory, optionally resuming a
   * previous partial download and verifying a digest (stacksjs/stacks#3565).
   *
   * Bytes land in `<localFile>.part` and the file is renamed into place only
   * once complete and verified. With `resume`, an existing `.part` is
   * continued from its length with a ranged request. With `expectedChecksum`,
   * a mismatch removes the partial file and throws a `ChecksumMismatchError`.
   */
  async downloadTo(path: string, localFile: string, options: DownloadToOptions = {}): Promise<DownloadResult> {
    const { createReadStream, createWriteStream } = await import('node:fs')
    const { rename, rm, stat } = await import('node:fs/promises')
    const algorithm = options.algorithm ?? 'sha256'
    const partFile = `${localFile}.part`
    const hasher = new Bun.CryptoHasher(algorithm)

    let offset = 0

    if (options.resume) {
      const existing = await stat(partFile).catch(() => null)

      if (existing?.isFile() && existing.size > 0) {
        offset = existing.size
        // The digest covers the whole file, so the part already on disk is
        // read back through the hasher first.
        for await (const chunk of createReadStream(partFile))
          hasher.update(chunk as Uint8Array)
      }
    }

    if (offset === 0)
      await rm(partFile, { force: true })

    const body = offset > 0 ? await this.getRange(path, offset, undefined, options) : await this.getStream(path, options)
    const out = createWriteStream(partFile, { flags: offset > 0 ? 'a' : 'w' })
    let bytes = offset
    const reader = body.getReader()

    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done)
          break

        hasher.update(value)
        bytes += value.byteLength

        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = (): void => { cleanup(); resolve() }
            const onError = (err: Error): void => { cleanup(); reject(err) }
            const onClose = (): void => { cleanup(); reject(new Error(`Write stream closed while downloading ${path}`)) }
            const cleanup = (): void => {
              out.off('drain', onDrain)
              out.off('error', onError)
              out.off('close', onClose)
            }
            out.once('drain', onDrain)
            out.once('error', onError)
            out.once('close', onClose)
          })
        }
      }

      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())))
    }
    catch (error) {
      await reader.cancel(error).catch(() => {})
      out.destroy()
      // A resumable download keeps what it has; anything else starts over.
      if (!options.resume)
        await rm(partFile, { force: true })
      throw error
    }
    finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }

    const checksum = hasher.digest('hex')

    if (options.expectedChecksum && checksum !== options.expectedChecksum.toLowerCase()) {
      await rm(partFile, { force: true })
      throw new ChecksumMismatchError(path, options.expectedChecksum, checksum)
    }

    await rename(partFile, localFile)
    return { path: localFile, bytes, checksum, resumedFrom: offset }
  }

  /**
   * Stream an upload to S3 with automatic single-PUT vs multipart
   * selection (stacksjs/stacks#1886). Small streams (≤ part size)
   * are buffered + sent via `putObject`; larger streams go through
   * the CreateMultipartUpload → UploadPart × N →
   * CompleteMultipartUpload pipeline so files up to 5 TB work.
   *
   * Part size defaults to 5 MiB (S3's minimum part size); cap at
   * 5 GiB. Concurrency defaults to 4 parts uploading in parallel.
   * Failed parts retry up to 3 times before the whole upload
   * aborts via `AbortMultipartUpload` so partial-upload
   * artifacts don't accrue storage charges.
   */
  async putStream(path: string, stream: ReadableStream<Uint8Array>, options?: PutStreamOptions): Promise<PutResult> {
    const key = this.prefixPath(path)
    const contentType = options?.contentType ?? this.detectMimeType(path)
    const partSize = clampPartSize(options?.partSize ?? 5 * 1024 * 1024)
    const concurrency = Math.max(1, Math.min(options?.concurrency ?? 4, 100))
    const maxRetries = Math.max(0, options?.maxRetries ?? 3)
    const signal = options?.signal
    // The whole object's digest, computed as the bytes go by
    // (stacksjs/stacks#3565). Each part is also checked against the MD5 the
    // store answers as its ETag, where it answers one.
    const wantDigest = Boolean(options?.checksum || options?.expectedChecksum)
    const hasher = wantDigest ? new Bun.CryptoHasher('sha256') : null
    const expected = options?.expectedChecksum?.toLowerCase()

    // Read enough to decide: small body (single PUT) or large (multipart).
    // We buffer up to one part's worth before committing — if the stream
    // closes within that window we avoid the multipart overhead.
    const reader = stream.getReader()
    let firstChunk: Uint8Array | null = null
    let firstDone = false
    {
      const buf = new ChunkBuffer(partSize)
      while (!firstDone && buf.length < partSize) {
        if (signal?.aborted) {
          try { reader.releaseLock() } catch { /* ignore */ }
          throw new Error('aborted')
        }

        const { value, done } = await reader.read()
        if (done) { firstDone = true; break }

        if (value) {
          hasher?.update(value)
          buf.push(value)
        }
      }
      firstChunk = buf.flush()
    }

    // Single-PUT path: stream fit inside one part.
    if (firstDone) {
      try { reader.releaseLock() } catch { /* ignore */ }
      const digest = hasher?.digest('hex')
      if (expected && digest !== expected)
        throw new ChecksumMismatchError(path, expected, digest!)

      await (await this.getClient()).putObject({
        bucket: this.bucket,
        key,
        body: Buffer.from(firstChunk!),
        contentType,
        ...(digest ? { metadata: { sha256: digest } } : {}),
      })
      if (wantDigest)
        await this.verifyStoredMd5(path, key, firstChunk!)
      return { path, size: firstChunk!.length, contentType, lastModified: Date.now(), ...(digest ? { checksum: digest } : {}) }
    }

    // Multipart path. Initiate, upload-with-bounded-concurrency,
    // complete. On any failure (including abort) we MUST issue
    // AbortMultipartUpload so the partial parts don't accrue
    // storage charges.
    // A digest known in advance is recorded on the object at initiation, so
    // `checksum(path, { fromMetadata: true })` can read it back.
    const { UploadId: uploadId } = await (await this.getClient()).createMultipartUpload(this.bucket, key, { contentType, ...(expected ? { metadata: { sha256: expected } } : {}) })
    const completedParts: Array<{ PartNumber: number, ETag: string }> = []
    let totalBytes = 0
    let partNumber = 1
    const MAX_S3_PARTS = 10_000
    const inflight = new Set<Promise<void>>()
    let firstPartError: unknown = null

    const uploadOne = async (body: Uint8Array, n: number): Promise<void> => {
      let attempt = 0

      while (true) {
        if (signal?.aborted) throw new Error('aborted')

        try {
          const { ETag } = await (await this.getClient()).uploadPart(this.bucket, key, uploadId, n, Buffer.from(body))
          // An ETag that is a plain MD5 must be this part's: anything else is
          // a part damaged on the way, sent again.
          if (wantDigest && !etagMatchesMd5(ETag, body))
            throw new Error(`Part ${n} of ${path} arrived damaged: its ETag does not match the bytes sent.`)

          completedParts.push({ PartNumber: n, ETag })
          totalBytes += body.length
          return
        }
        catch (err) {
          if (attempt >= maxRetries) throw err

          attempt += 1
        }
      }
    }

    const schedulePart = (body: Uint8Array): void => {
      if (partNumber > MAX_S3_PARTS) {
        throw new RangeError(
          `[storage/s3] S3 multipart uploads support at most ${MAX_S3_PARTS} parts; raise \`partSize\` above ${partSize} bytes.`,
        )
      }

      const n = partNumber++
      const p = uploadOne(body, n)
        .catch((err) => {
          if (firstPartError === null) firstPartError = err
        })
        .finally(() => {
          inflight.delete(p)
        })
      inflight.add(p)
    }

    try {
      // Submit the first chunk (already buffered).
      schedulePart(firstChunk!)
      firstChunk = null

      // Stream the rest, buffering to partSize before each upload.
      const buf = new ChunkBuffer(partSize)
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (firstPartError !== null) throw firstPartError
        if (signal?.aborted) throw new Error('aborted')

        const { value, done } = await reader.read()
        if (done) break

        if (value) {
          hasher?.update(value)
          buf.push(value)
        }

        while (buf.length >= partSize) {
          const part = buf.take(partSize)
          // Bound concurrency: wait for any in-flight task to finish before queuing the next.
          while (inflight.size >= concurrency) {
            await Promise.race(inflight)
            if (firstPartError !== null) throw firstPartError
          }

          schedulePart(part)
        }
      }

      try { reader.releaseLock() } catch { /* ignore */ }

      // Drain any trailing bytes < partSize as the final part.
      const tail = buf.flush()

      if (tail.length > 0) {
        while (inflight.size >= concurrency) {
          await Promise.race(inflight)
          if (firstPartError !== null) throw firstPartError
        }

        schedulePart(tail)
      }

      await Promise.all(inflight)
      if (firstPartError !== null) throw firstPartError

      const digest = hasher?.digest('hex')
      // Checked before completing, so a mismatch aborts and leaves no object.
      if (expected && digest !== expected)
        throw new ChecksumMismatchError(path, expected, digest!)

      completedParts.sort((a, b) => a.PartNumber - b.PartNumber)
      await (await this.getClient()).completeMultipartUpload(this.bucket, key, uploadId, completedParts)
      return { path, size: totalBytes, contentType, lastModified: Date.now(), ...(digest ? { checksum: digest } : {}) }
    }
    catch (err) {
      // Cancel reader and wait for in-flight part uploads to settle before
      // aborting the multipart upload so late parts cannot race the abort.
      await reader.cancel(err).catch(() => {})
      try { reader.releaseLock() } catch { /* ignore */ }
      await Promise.allSettled(inflight)
      // Best-effort abort. The error from abortMultipartUpload is
      // swallowed because the original error is more useful to
      // the caller.
      try { await (await this.getClient()).abortMultipartUpload(this.bucket, key, uploadId) }
      catch { /* best-effort */ }
      throw err
    }
  }

  /**
   * After a single PUT: the stored object's ETag must be the MD5 of what was
   * sent, where the store answers a plain MD5. A mismatch deletes the object.
   */
  private async verifyStoredMd5(path: string, key: string, body: Uint8Array): Promise<void> {
    const head = await (await this.getClient()).headObject(this.bucket, key)

    if (head && !etagMatchesMd5(head.ETag, body)) {
      await (await this.getClient()).deleteObject(this.bucket, key).catch(() => {})
      throw new Error(`${path} arrived damaged: the stored object's ETag does not match the bytes sent.`)
    }
  }

  async readToString(path: string): Promise<string> {
    const key = this.prefixPath(path)
    const response = await (await this.getClient()).getObject(this.bucket, key)

    if (!response) {
      throw new Error(`Failed to read file: ${path}`)
    }

    return response
  }

  async readToBuffer(path: string): Promise<Buffer> {
    const contents = await this.read(path)
    return contents as Buffer
  }

  async readToUint8Array(path: string): Promise<Uint8Array> {
    const buffer = await this.readToBuffer(path)
    return new Uint8Array(buffer)
  }

  async deleteFile(path: string): Promise<void> {
    const key = this.prefixPath(path)
    await (await this.getClient()).deleteObject(this.bucket, key)
  }

  async deleteDirectory(path: string): Promise<void> {
    const prefix = this.prefixPath(path).replace(/\/+$/, '')
    const normalizedPrefix = prefix ? `${prefix}/` : undefined

    const objects = await (await this.getClient()).listAllObjects({ bucket: this.bucket, prefix: normalizedPrefix })
    const keys = (objects as Array<{ Key?: string }>).map(obj => obj.Key).filter((k): k is string => typeof k === 'string')

    const client = await this.getClient()
    for (let start = 0; start < keys.length; start += S3_MAX_DELETE_KEYS)
      await client.deleteObjects(this.bucket, keys.slice(start, start + S3_MAX_DELETE_KEYS))
  }

  async createDirectory(_path: string): Promise<void> {
    // S3 doesn't have actual directories, they're implicit
  }

  async moveFile(from: string, to: string): Promise<void> {
    if (this.prefixPath(from) === this.prefixPath(to)) {
      return
    }

    await this.copyFile(from, to)
    await this.deleteFile(from)
  }

  async copyFile(from: string, to: string): Promise<void> {
    const fromKey = this.prefixPath(from)
    const toKey = this.prefixPath(to)

    await (await this.getClient()).copyObject({
      sourceBucket: this.bucket,
      sourceKey: fromKey,
      destinationBucket: this.bucket,
      destinationKey: toKey,
    })
  }

  async stat(path: string): Promise<StatEntry> {
    const key = this.prefixPath(path)

    const result = await (await this.getClient()).headObject(this.bucket, key)

    if (!result) {
      throw new Error(`File not found: ${path}`)
    }

    return {
      path,
      type: 'file',
      visibility: 'private' as Visibility,
      size: result.ContentLength || 0,
      lastModified: result.LastModified ? new Date(result.LastModified).getTime() : Date.now(),
      mimeType: result.ContentType,
    }
  }

  async listPage(path: string, options: DirectoryPageOptions = {}): Promise<DirectoryPage> {
    const prefix = this.prefixPath(path).replace(/\/+$/, '')
    const result = await (await this.getClient()).listObjects({
      bucket: this.bucket, prefix: prefix ? `${prefix}/` : undefined, delimiter: '/',
      maxKeys: directoryPageSize(options), continuationToken: options.cursor || undefined,
    })
    return {
      entries: [
        ...(result.objects || []).filter(obj => obj.Key !== `${prefix}/`).map(obj => ({ path: this.stripPrefix(obj.Key), type: 'file' as const })),
        ...(result.commonPrefixes || []).map(folder => ({ path: this.stripPrefix(folder.replace(/\/$/, '')), type: 'directory' as const })),
      ],
      nextCursor: result.nextContinuationToken || null,
    }
  }

  list(path: string, options: ListOptions = {}): DirectoryListing {
    return this.createAsyncIterator(path, options.deep || false)
  }

  private async *createAsyncIterator(path: string, deep: boolean): DirectoryListing {
    const prefix = this.prefixPath(path).replace(/\/+$/, '')
    const normalizedPrefix = prefix ? `${prefix}/` : undefined

    if (deep) {
      const objects = await (await this.getClient()).listAllObjects({ bucket: this.bucket, prefix: normalizedPrefix })

      for (const obj of objects) {
        yield {
          path: this.stripPrefix(obj.Key),
          type: 'file',
        }
      }
    }
    else {
      // One level: the objects directly under the prefix, and each folder
      // below it once, as S3's common prefixes. Without the delimiter this
      // listed every object in the subtree as if it sat at the top, and no
      // folder at all - unlike the local and memory disks, whose shallow list
      // is one directory.
      let continuationToken: string | undefined

      do {
        const result = await (await this.getClient()).listObjects({
          bucket: this.bucket,
          prefix: normalizedPrefix,
          delimiter: '/',
          continuationToken,
        })

        for (const obj of result.objects || []) {
          // The zero-byte marker some tools write for the folder itself.
          if (obj.Key === normalizedPrefix)
            continue

          yield {
            path: this.stripPrefix(obj.Key),
            type: 'file',
          }
        }

        for (const folder of result.commonPrefixes || []) {
          yield {
            path: this.stripPrefix(folder.replace(/\/$/, '')),
            type: 'directory',
          }
        }

        continuationToken = result.nextContinuationToken
      } while (continuationToken)
    }
  }

  /**
   * Translate the abstract "public / private" visibility into an S3
   * canned ACL via `putObjectAcl` (stacksjs/stacks#1873 S-4). Maps:
   *
   *  - public  → `'public-read'`
   *  - private → `'private'`
   *
   * **Bucket Object Ownership matters.** Modern S3 buckets default to
   * "Bucket Owner Enforced," which disables per-object ACLs entirely.
   * In that case, `putObjectAcl` returns `AccessControlListNotSupported`
   * — that's not our bug, but the error message AWS returns is opaque
   * (`"The bucket does not allow ACLs"`). Recommend bucket policies
   * + presigned URLs instead.
   *
   * Previously a silent no-op with a TODO comment, so callers thought
   * "I set the file public, why isn't it served?" was a config issue.
   */
  async changeVisibility(path: string, vis: Visibility): Promise<void> {
    const key = this.prefixPath(path)
    const acl = (vis === ('public' as Visibility)) ? 'public-read' : 'private'
    await (await this.getClient()).putObjectAcl(this.bucket, key, acl)
  }

  /**
   * Read back the ACL via `getObjectAcl` and detect whether any
   * `READ` grant is targeted at the `AllUsers` group — that's the
   * canonical "public" signal in S3. Anything else (private,
   * authenticated-read, custom user grants) collapses to `'private'`
   * because the facade only models the binary public/private split.
   *
   * ts-cloud returns the parsed `<AccessControlPolicy>` body, so grants live at
   * `AccessControlList.Grant`: one object for a single grant, an array for
   * several. This used to read the AWS SDK's `Grants` array, which that body
   * never has, so every object reported `'private'`.
   */
  async visibility(path: string): Promise<Visibility> {
    type Grant = { Grantee?: { URI?: string }, Permission?: string }
    const key = this.prefixPath(path)
    const acl = await (await this.getClient()).getObjectAcl(this.bucket, key)
    const grant = (acl as { AccessControlList?: { Grant?: Grant | Grant[] } } | undefined)?.AccessControlList?.Grant
    const grants = grant === undefined ? [] : Array.isArray(grant) ? grant : [grant]
    const isPublic = grants.some(g =>
      g.Grantee?.URI === 'http://acs.amazonaws.com/groups/global/AllUsers'
      && (g.Permission === 'READ' || g.Permission === 'FULL_CONTROL'),
    )
    return (isPublic ? 'public' : 'private') as Visibility
  }

  async fileExists(path: string): Promise<boolean> {
    const key = this.prefixPath(path)

    try {
      return !!await (await this.getClient()).headObject(this.bucket, key)
    }
    catch (error) {
      if (isMissingObject(error))
        return false
      // Not an answer. Read as "no", it has `put` overwrite a file it was told
      // to keep, and a gallery drop its pictures for as long as S3 is away.
      const refused = (error as { statusCode?: number }).statusCode === 403
      throw new Error(
        `Could not check whether ${path} exists: ${error instanceof Error ? error.message : String(error)}${refused ? ' (S3 also answers 403 for a file that is not there when the credentials lack s3:ListBucket.)' : ''}`,
        { cause: error },
      )
    }
  }

  async directoryExists(path: string): Promise<boolean> {
    const prefix = this.prefixPath(path)
    const result = await (await this.getClient()).listObjects({
      bucket: this.bucket,
      prefix: `${prefix}/`,
      maxKeys: 1,
    })

    return (result.objects || []).length > 0
  }

  /**
   * A public URL for an object.
   *
   * The AWS host is only ever built for a disk that is actually on AWS. It
   * used to be the unconditional fallback, so every S3-COMPATIBLE disk got a
   * URL naming a host that is not its own:
   *
   *   R2       -> https://assets.s3.auto.amazonaws.com/img/logo.png
   *   Hetzner  -> https://assets.s3.fsn1.amazonaws.com/img/logo.png
   *   Filebase -> https://assets.s3.us-east-1.amazonaws.com/img/logo.png
   *
   * None of those resolve to the object, and `s3.auto.amazonaws.com` is not
   * even a region that exists. The failure is silent: the string is
   * well-formed, so it goes straight into an <img src>, an email, or a
   * database column, and only shows up as a broken image for a viewer.
   *
   * Order: an explicit `domain`, then the disk's configured `url`, then a URL
   * derived from the endpoint, then the AWS host for a disk with no endpoint.
   *
   * Deriving rather than throwing, which was the first shape of this fix and
   * was wrong: `Storage.put()` returns a `url` on every upload, so throwing
   * here turns a bad URL into a failed upload — a worse regression than the
   * bug, on the more important operation. Storing the file is the point; the
   * URL is a convenience.
   *
   * Derivation is exactly right for the providers that serve objects from
   * their API host (Hetzner, MinIO, Filebase, Backblaze). It is not enough for
   * R2, which serves only from a mapped custom domain or `pub-<hash>.r2.dev` —
   * but the derived URL at least names the real bucket on the real service
   * rather than an unrelated one, and an R2 disk that wants public URLs has to
   * set `url` regardless. That is a property of R2, not something the
   * framework can invent.
   *
   * stacksjs/stacks#1896.
   */
  async publicUrl(path: string, options: PublicUrlOptions = {}): Promise<string> {
    const key = encodeStoragePath(this.prefixPath(path))
    const base = options.domain?.replace(/\/+$/, '') ?? this.publicBaseUrl

    if (base)
      return `${base}/${key}`

    if (this.endpoint)
      return `${this.endpointBaseUrl()}/${key}`

    return `https://${this.bucket}.s3.${this.region}.amazonaws.com/${key}`
  }

  /**
   * The bucket's base URL on a custom endpoint, in whichever addressing style
   * the disk is configured for — path-style puts the bucket after the host,
   * virtual-hosted puts it in front. Getting this backwards produces a URL
   * that resolves for one provider and 404s for another, so it follows the
   * same flag the client signs with.
   */
  private endpointBaseUrl(): string {
    const endpoint = this.endpoint!.replace(/\/+$/, '')
    const withScheme = /^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`

    if (this.usePathStyleEndpoint)
      return `${withScheme}/${this.bucket}`

    const url = new URL(withScheme)
    url.hostname = `${this.bucket}.${url.hostname}`
    return url.origin
  }

  async temporaryUrl(path: string, options: TemporaryUrlOptions): Promise<string> {
    const key = this.prefixPath(path)
    const expiresIn = Math.floor(normalizeExpiryToMilliseconds(options.expiresIn) / 1000)

    // S3 pre-signed URLs are clamped to [60s, 7 days]. Anything outside
    // that range is silently rejected by AWS at sign time and surfaces as
    // a 403 to the eventual viewer — better to fail loudly here so the
    // caller fixes their config.
    const MIN_EXPIRY = 60
    const MAX_EXPIRY = 7 * 24 * 60 * 60
    if (!Number.isFinite(expiresIn) || expiresIn < MIN_EXPIRY || expiresIn > MAX_EXPIRY) {
      throw new RangeError(`[storage/s3] temporaryUrl expiresIn must be between 60s and 7 days (got ${expiresIn}s)`)
    }

    return await (await this.getClient()).getSignedUrl({
      bucket: this.bucket,
      key,
      expiresIn,
      operation: 'getObject',
    })
  }

  /**
   * Generate an AWS-presigned GET URL for time-limited public access
   * to a private S3 object. Wraps `temporaryUrl` so callers can use
   * the unified `signedUrl` API across drivers — for S3 the
   * implementation is identical (presigned GET), the wrapper just
   * normalizes the options shape.
   *
   * @example
   * ```ts
   * const url = await Storage.disk('s3').signedUrl('reports/2024-01.pdf', {
   *   expiresIn: 3600, // 1 hour
   * })
   * ```
   */
  async signedUrl(path: string, options: SignedUrlOptions): Promise<string> {
    return this.temporaryUrl(path, { expiresIn: options.expiresIn })
  }

  /**
   * Mint a presigned PUT URL for direct browser-to-S3 uploads
   * (stacksjs/stacks#1856 Stage 6). Pairs with the `useDirectUpload`
   * frontend composable in `defaults/functions/uploads.ts`.
   *
   * Returns `{ url, path, key, contentType, maxBytes? }`. The browser
   * PUTs the bytes to `url` with `Content-Type: contentType`; the
   * server persists `key` alongside the user record once the upload
   * resolves.
   *
   * `maxBytes` is echoed back for the client to advise on size but is
   * NOT enforced by the signed URL itself — presigned PUTs can't carry
   * a Content-Length-Range condition (that's a presigned POST policy
   * thing). For untrusted clients, scan post-upload or fall back to a
   * server-proxied multipart endpoint.
   *
   * **Content-Type is caller-attested.** AWS only checks that the
   * PUT's `Content-Type` header matches what was signed — it never
   * inspects the bytes. A hostile caller can request `image/jpeg`,
   * receive a `.jpg`-suffixed key, then PUT executable bytes. Server
   * code MUST re-verify the actual MIME after the upload completes —
   * use `verifyUploadedMime(path, contentType)` for binary formats
   * (PNG/JPEG/GIF/WebP/PDF/MP4/etc.), or parse-validate for text
   * formats. See stacksjs/stacks#1873 S-3.
   */
  async presignedUploadUrl(options: PresignedUploadUrlOptions): Promise<PresignedUploadUrl> {
    if (!options.contentType)
      throw new Error('[storage/s3] presignedUploadUrl requires `contentType` - S3 signs against the exact header.')

    const expiresIn = Math.floor(options.expiresIn)
    const MIN_EXPIRY = 60
    const MAX_EXPIRY = 7 * 24 * 60 * 60
    if (!Number.isFinite(expiresIn) || expiresIn < MIN_EXPIRY || expiresIn > MAX_EXPIRY) {
      throw new RangeError(`[storage/s3] presignedUploadUrl expiresIn must be between 60s and 7 days (got ${expiresIn}s)`)
    }

    // Sanitize caller-controlled `dir` and `filename` BEFORE concatenation
    // (stacksjs/stacks#1873 S-1, S-2). Without this:
    //   - `dir: '../../sensitive'` escapes the configured prefix because
    //     S3 keys are opaque strings — there's no filesystem `..` to
    //     resolve against, so the bad segment lands verbatim in the key.
    //   - `filename: 'foo/bar.exe'` injects a separator that flips the
    //     "filename" into a sub-path the caller doesn't own, and the
    //     `.exe` extension overrides whatever extension contentType
    //     would have produced.
    // Both throw `PathSanitizeError` (a subclass of `Error`) so callers
    // can map them to 400s; the storage layer never sees the dangerous
    // shape.
    const safeDir = sanitizePresignedDir(options.dir)
    const safeFilename = options.filename !== undefined
      ? sanitizePresignedFilename(options.filename)
      : `${crypto.randomUUID().replace(/-/g, '')}${this.extensionForContentType(options.contentType)}`
    const path = safeDir ? `${safeDir}/${safeFilename}` : safeFilename
    const key = this.prefixPath(path)

    const client = await this.getClient()
    let url = await client.getSignedUrl({
      bucket: this.bucket,
      key,
      expiresIn,
      operation: 'putObject',
      contentType: options.contentType,
    } as Parameters<typeof client.getSignedUrl>[0] & { contentType?: string })

    // If the underlying S3 client returned a SigV4 URL that omitted `content-type`
    // from X-Amz-SignedHeaders, re-sign locally when credentials are available so
    // S3 enforces the exact Content-Type header on upload.
    try {
      const parsed = new URL(url)
      const signedHeaders = parsed.searchParams.get('X-Amz-SignedHeaders')

      if (signedHeaders && !signedHeaders.toLowerCase().split(';').includes('content-type')) {
        const creds = this.credentials?.accessKeyId && this.credentials.secretAccessKey
          ? this.credentials
          : (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
              ? {
                  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
                  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
                  sessionToken: process.env.AWS_SESSION_TOKEN,
                }
              : null)

        if (creds) {
          url = signS3PresignedPut({
            bucket: this.bucket,
            region: this.region,
            endpoint: this.endpoint,
            usePathStyleEndpoint: this.usePathStyleEndpoint,
            credentials: creds,
            key,
            contentType: options.contentType,
            expiresIn,
          })
        }
      }
    }
    catch {
      // Non-URL return from a test mock — keep as-is.
    }

    return {
      url,
      path,
      key,
      contentType: options.contentType,
      maxBytes: options.maxBytes,
    }
  }

  /**
   * Mint an S3 presigned-POST policy with server-side enforced
   * `Content-Length-Range` (stacksjs/stacks#1888 Phase B). The
   * companion to {@link presignedUploadUrl} — use this when you
   * genuinely need a max-size cap against an untrusted client,
   * since the PUT-form URL can't carry that condition.
   *
   * Browser-side: submit a multipart form to `url` with every
   * `fields` entry as a form field, then the file LAST under the
   * field name `'file'`. S3 rejects anything that violates the
   * embedded conditions before storing.
   *
   * @example
   * ```ts
   * const policy = await Storage.disk('s3').presignedUploadPolicy?.({
   *   key: { startsWith: 'avatars/' },
   *   contentType: { startsWith: 'image/' },
   *   contentLengthRange: { min: 0, max: 5 * 1024 * 1024 },
   *   expiresIn: 3600,
   * })
   * ```
   */
  async presignedUploadPolicy(options: PresignedUploadPolicyOptions): Promise<PresignedUploadPolicy> {
    const credentials = this.resolveCredentials()

    // Prefix the bucket prefix onto the policy's key so the upload
    // lands in the same namespace `put()` writes to. Both exact-key
    // and prefix forms get the same treatment.
    const scopedKey = typeof options.key === 'string'
      ? this.prefixPath(options.key)
      : { startsWith: this.prefixPath(options.key.startsWith) }

    return signS3PresignedPost({
      bucket: this.bucket,
      region: this.region,
      endpoint: this.endpoint,
      usePathStyleEndpoint: this.usePathStyleEndpoint,
      credentials,
      key: scopedKey,
      contentType: options.contentType,
      contentLengthRange: options.contentLengthRange,
      acl: options.acl,
      expiresIn: options.expiresIn,
      fields: options.fields,
    })
  }

  /** @see {@link extensionForContentType} - shared with the Azure adapter. */
  private extensionForContentType(contentType: string): string {
    return extensionForContentType(contentType)
  }

  async checksum(path: string, options: ChecksumOptions = {}): Promise<string> {
    const algorithm = options.algorithm || 'sha256'
    // The digest `putStream` recorded at upload, without downloading anything.
    if (options.fromMetadata) {
      const head = await (await this.getClient()).headObject(this.bucket, this.prefixPath(path))
      const stored = head?.Metadata?.[algorithm] ?? head?.Metadata?.[`x-amz-meta-${algorithm}`]
      if (stored)
        return stored
    }
    // Streamed, so an object larger than memory can be hashed (stacksjs/stacks#3565).
    const hasher = new Bun.CryptoHasher(algorithm)
    const reader = (await this.getStream(path)).getReader()

    for (;;) {
      const { value, done } = await reader.read()
      if (done)
        break

      hasher.update(value)
    }

    return hasher.digest('hex')
  }

  async mimeType(path: string, _options: MimeTypeOptions = {}): Promise<string> {
    const stats = await this.stat(path)
    return stats.mimeType || this.detectMimeType(path)
  }

  /** @see {@link mimeFromExtension} - shared with the other adapters. */
  private detectMimeType(path: string): string {
    return mimeFromExtension(path)
  }

  async lastModified(path: string): Promise<number> {
    const stats = await this.stat(path)
    return stats.lastModified
  }

  async fileSize(path: string): Promise<number> {
    const stats = await this.stat(path)
    return stats.size
  }
}

/**
 * Create an S3 storage adapter instance
 */
export function createS3Storage(client: S3Client | null, config: StorageAdapterConfig): S3StorageAdapter {
  return new S3StorageAdapter(client, config)
}

/** A download or upload whose bytes do not hash to the digest it was promised. */
export class ChecksumMismatchError extends Error {
  override readonly name = 'ChecksumMismatchError'
  constructor(readonly path: string, readonly expected: string, readonly actual: string) {
    super(`${path} failed verification: expected ${expected}, got ${actual}.`)
  }
}

/** Whether an ETag is the MD5 of `body`, or is not a plain MD5 at all (KMS, multipart-style) and so cannot say. */
function etagMatchesMd5(etag: string | undefined, body: Uint8Array): boolean {
  const plain = (etag ?? '').replace(/"/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(plain))
    return true

  return new Bun.CryptoHasher('md5').update(body).digest('hex') === plain
}

/** A stream that errors when `signal` aborts, cancelling the source. */
function withAbort(body: ReadableStream<Uint8Array>, signal?: AbortSignal): ReadableStream<Uint8Array> {
  if (!signal)
    return body

  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => {})
        controller.error(new Error('aborted'))
        return
      }

      const { value, done } = await reader.read()
      if (done)
        controller.close()
      else
        controller.enqueue(value)
    },
    cancel: reason => reader.cancel(reason),
  })
}
