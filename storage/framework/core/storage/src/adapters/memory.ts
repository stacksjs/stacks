import { Buffer } from 'node:buffer'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import process from 'node:process'
import type {
  ChecksumOptions,
  DirectoryEntry,
  DirectoryListing,
  FileContents,
  GetStreamOptions,
  ListOptions,
  MimeTypeOptions,
  PublicUrlOptions,
  PutResult,
  PutStreamOptions,
  SignedUrlOptions,
  StatEntry,
  StorageAdapter,
  TemporaryUrlOptions,
  Visibility,
} from '../types'
import { assertByteRange, bytesInRange } from '../byte-range'
import { publicUrlFor } from '../filesystem-common'
import { mimeFromExtension } from '../mime-from-extension'
import { createDirectoryListing, normalizeExpiryToDate } from '../types'

interface MemoryFile {
  contents: Uint8Array
  visibility: Visibility
  mimeType: string
  lastModified: number
}

export interface InMemoryStorageOptions {
  /** Optional base URL for signed URLs (defaults to `memory://`). */
  baseUrl?: string
  /** Optional HMAC-SHA256 secret (falls back to `APP_KEY`, then a per-process ephemeral key). */
  secret?: string
}

export interface SignedMemoryUrlVerification {
  valid: boolean
  path?: string
  expires?: number
  reason?: 'malformed' | 'bad_signature' | 'expired'
}

let ephemeralMemorySigningSecret: string | undefined

function resolveMemorySigningSecret(explicitSecret?: string): string {
  if (explicitSecret && explicitSecret.length > 0)
    return explicitSecret

  const envKey = process.env.APP_KEY?.trim()
  if (envKey && envKey.length > 0)
    return envKey

  if (!ephemeralMemorySigningSecret) {
    ephemeralMemorySigningSecret = randomBytes(32).toString('hex')
  }

  return ephemeralMemorySigningSecret
}

function encodePathSegments(path: string): string {
  return path
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
}

function decodePathSegments(rawPath: string): string {
  return rawPath
    .replace(/^\/+/, '')
    .split('/')
    .map(segment => decodeURIComponent(segment))
    .join('/')
}

function computeMemorySignature(signedPath: string, expires: number, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${signedPath}:${expires}`)
    .digest('hex')
}

/**
 * Verify an HMAC-SHA256 signed URL produced by `InMemoryStorageAdapter.signedUrl()`
 * or `Storage.fake()` + `Storage.temporaryUrl()`.
 */
export function verifySignedMemoryUrl(
  url: string,
  secret?: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): SignedMemoryUrlVerification {
  if (typeof url !== 'string' || url.length === 0)
    return { valid: false, reason: 'malformed' }

  let rawPath: string
  let params: URLSearchParams

  if (url.startsWith('memory://')) {
    const rest = url.slice('memory://'.length)
    const qIdx = rest.indexOf('?')
    if (qIdx === -1)
      return { valid: false, reason: 'malformed' }

    rawPath = rest.slice(0, qIdx)
    params = new URLSearchParams(rest.slice(qIdx + 1))
  }
  else {
    try {
      const parsed = new URL(url)
      rawPath = parsed.pathname.replace(/^\/+/, '')
      params = parsed.searchParams
    }
    catch {
      return { valid: false, reason: 'malformed' }
    }
  }

  const expiresRaw = params.get('expires')
  const signature = params.get('signature')
  if (!expiresRaw || !signature || !/^\d+$/.test(expiresRaw))
    return { valid: false, reason: 'malformed' }

  const expires = Number(expiresRaw)
  if (!Number.isSafeInteger(expires))
    return { valid: false, reason: 'malformed' }

  let decodedPath: string

  try {
    decodedPath = decodePathSegments(rawPath)
  }
  catch {
    return { valid: false, reason: 'malformed' }
  }

  const resolvedSecret = resolveMemorySigningSecret(secret)
  const expectedSig = computeMemorySignature(decodedPath, expires, resolvedSecret)
  const expectedBuf = Buffer.from(expectedSig, 'utf8')
  const providedBuf = Buffer.from(signature, 'utf8')

  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'bad_signature' }
  }

  if (nowSeconds >= expires) {
    return { valid: false, path: decodedPath, expires, reason: 'expired' }
  }

  return { valid: true, path: decodedPath, expires }
}

/**
 * In-memory storage adapter for testing and temporary storage
 */
export class InMemoryStorageAdapter implements StorageAdapter {
  protected files: Map<string, MemoryFile>
  protected directories: Set<string>
  protected baseUrl?: string
  protected signingSecret?: string

  constructor(options: InMemoryStorageOptions = {}) {
    this.files = new Map()
    this.directories = new Set()
    this.directories.add('') // Root directory
    this.baseUrl = options.baseUrl
    this.signingSecret = options.secret
  }

  protected normalizePath(path: string): string {
    if (path.includes('\0'))
      throw new Error(`Invalid storage path: '${path}' contains a null byte`)

    const cleaned = path.replace(/^\/+/, '').replace(/\/+$/, '')
    if (!cleaned)
      return ''

    const segments: string[] = []

    for (const part of cleaned.split('/')) {
      if (part === '' || part === '.')
        continue

      if (part === '..') {
        if (segments.length === 0)
          throw new Error(`Path traversal detected: '${path}' resolves outside storage root`)

        segments.pop()
        continue
      }

      segments.push(part)
    }

    return segments.join('/')
  }

  private getDirectoryPath(path: string): string {
    const parts = path.split('/').filter(Boolean)
    parts.pop() // Remove filename
    return parts.join('/')
  }

  private async contentsToUint8Array(contents: FileContents, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted()

    if (typeof contents === 'string') {
      return new TextEncoder().encode(contents)
    }
    else if (contents instanceof Buffer) {
      return new Uint8Array(contents)
    }
    else if (contents instanceof Uint8Array) {
      return new Uint8Array(contents)
    }
    else {
      // Web-standard ReadableStream only — see s3.ts:contentsToBuffer
      // (stacksjs/stacks#1873 S-15) for the same guard.
      const stream = contents as unknown as { getReader?: ReadableStream['getReader'] }
      if (typeof stream.getReader !== 'function') {
        throw new TypeError(
          '[storage/memory] contents must be a web-standard ReadableStream '
          + '(with .getReader()), not a Node stream.Readable. '
          + 'Convert via Readable.toWeb(nodeStream) before passing.',
        )
      }

      const reader = (contents as ReadableStream<Uint8Array>).getReader()
      const chunks: Uint8Array[] = []
      const abort = () => { void reader.cancel(signal?.reason).catch(() => {}) }
      signal?.addEventListener('abort', abort, { once: true })

      try {
        if (signal?.aborted) abort()

        while (true) {
          signal?.throwIfAborted()
          const { done, value } = await reader.read()
          signal?.throwIfAborted()
          if (done) break

          if (value) chunks.push(new Uint8Array(value))
        }
      }
      finally {
        signal?.removeEventListener('abort', abort)
        reader.releaseLock()
      }

      const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
      const result = new Uint8Array(totalLength)
      let offset = 0

      for (const chunk of chunks) {
        result.set(chunk, offset)
        offset += chunk.length
      }

      return result
    }
  }

  async write(path: string, contents: FileContents): Promise<PutResult> {
    return this.store(path, contents, false)
  }

  async writeIfAbsent(path: string, contents: FileContents): Promise<PutResult> {
    return this.store(path, contents, true)
  }

  private async store(path: string, contents: FileContents, exclusive: boolean): Promise<PutResult> {
    const normalized = this.normalizePath(path)
    const dirPath = this.getDirectoryPath(normalized)

    // Ensure parent directory exists
    if (dirPath) {
      await this.createDirectory(dirPath)
    }

    const data = await this.contentsToUint8Array(contents)
    const lastModified = Date.now()
    const mimeType = this.detectMimeType(normalized)

    if (exclusive && (this.files.has(normalized) || this.directories.has(normalized)))
      throw new Error(`File already exists: ${path}`)

    this.files.set(normalized, {
      contents: data,
      visibility: 'private' as Visibility,
      mimeType,
      lastModified,
    })

    // Return the same metadata we stored — caller can use the
    // returned size + lastModified without a separate stat() round-
    // trip (stacksjs/stacks#1888 S-8).
    return {
      path: normalized,
      size: data.length,
      contentType: mimeType,
      lastModified,
    }
  }

  async read(path: string): Promise<FileContents> {
    const normalized = this.normalizePath(path)
    const file = this.files.get(normalized)

    if (!file) {
      throw new Error(`File not found: ${path}`)
    }

    return new Uint8Array(file.contents)
  }

  /**
   * Single-chunk stream wrapping the stored bytes
   * (stacksjs/stacks#1886). The memory driver isn't a real
   * streaming source — the whole file is already in memory by
   * definition — so callers that expect partial reads will see
   * one chunk, then `done: true`. Useful for cross-driver
   * stream-piping where one side genuinely streams.
   */
  async getStream(path: string, _options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    const normalized = this.normalizePath(path)
    const file = this.files.get(normalized)
    if (!file) throw new Error(`File not found: ${path}`)

    const bytes = new Uint8Array(file.contents)
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
  }

  async getRange(path: string, start: number, end?: number, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    assertByteRange(path, start, end)
    options?.signal?.throwIfAborted()
    return bytesInRange(await this.readToUint8Array(path), start, end)
  }

  /**
   * Consume a stream into the in-memory store
   * (stacksjs/stacks#1886). Aborts via `options.signal` close the
   * stream and discard any buffered chunks. The whole file ends
   * up in memory — this driver is for tests + dev; production
   * uploads should target a real disk.
   */
  async putStream(path: string, stream: ReadableStream<Uint8Array>, options?: PutStreamOptions): Promise<PutResult> {
    const normalized = this.normalizePath(path)
    const dirPath = this.getDirectoryPath(normalized)
    if (dirPath) await this.createDirectory(dirPath)

    const data = await this.contentsToUint8Array(stream, options?.signal)
    options?.signal?.throwIfAborted()

    const lastModified = Date.now()
    const mimeType = options?.contentType ?? this.detectMimeType(normalized)
    this.files.set(normalized, {
      contents: data,
      visibility: 'private' as Visibility,
      mimeType,
      lastModified,
    })
    return { path: normalized, size: data.length, contentType: mimeType, lastModified }
  }

  async readToString(path: string): Promise<string> {
    const data = await this.read(path)
    return new TextDecoder().decode(data as Uint8Array)
  }

  async readToBuffer(path: string): Promise<Buffer> {
    const data = await this.read(path)
    return Buffer.from(data as Uint8Array)
  }

  async readToUint8Array(path: string): Promise<Uint8Array> {
    const data = await this.read(path)
    return data as Uint8Array
  }

  /** Detect replacements even when both writes have identical size and time. */
  fileUnchanged(path: string): () => boolean {
    const key = this.normalizePath(path)
    const original = this.files.get(key)
    return () => original !== undefined && this.files.get(key) === original
  }

  async deleteFile(path: string): Promise<void> {
    // A file already gone is deleted, as on S3, which this disk stands in
    // for in tests: it threw here, so a test passed against an error the
    // real disk never raises.
    this.files.delete(this.normalizePath(path))
  }

  async deleteDirectory(path: string): Promise<void> {
    const normalized = this.normalizePath(path)
    if (!normalized)
      throw new Error('[storage/memory] Refusing to delete the storage root directory')
    if (this.files.has(normalized))
      throw new Error(`Not a directory: ${path}`)

    const prefix = `${normalized}/`

    // Delete all files in directory
    for (const filePath of this.files.keys()) {
      if (filePath === normalized || filePath.startsWith(prefix)) {
        this.files.delete(filePath)
      }
    }

    // Delete all subdirectories
    for (const dir of this.directories) {
      if (dir === normalized || dir.startsWith(prefix)) {
        this.directories.delete(dir)
      }
    }
  }

  async createDirectory(path: string): Promise<void> {
    const normalized = this.normalizePath(path)

    if (!normalized)
      return

    // Create all parent directories
    const parts = normalized.split('/').filter(Boolean)
    let current = ''

    for (const part of parts) {
      current = current ? `${current}/${part}` : part
      this.directories.add(current)
    }
  }

  async moveFile(from: string, to: string): Promise<void> {
    const normalizedFrom = this.normalizePath(from)
    const normalizedTo = this.normalizePath(to)

    const file = this.files.get(normalizedFrom)

    if (!file) {
      throw new Error(`File not found: ${from}`)
    }

    if (normalizedFrom === normalizedTo) return

    // Ensure destination directory exists
    const toDir = this.getDirectoryPath(normalizedTo)

    if (toDir) {
      await this.createDirectory(toDir)
    }

    this.files.set(normalizedTo, { ...file, lastModified: Date.now() })
    this.files.delete(normalizedFrom)
  }

  async copyFile(from: string, to: string): Promise<void> {
    const normalizedFrom = this.normalizePath(from)
    const normalizedTo = this.normalizePath(to)

    const file = this.files.get(normalizedFrom)

    if (!file) {
      throw new Error(`File not found: ${from}`)
    }

    // Ensure destination directory exists
    const toDir = this.getDirectoryPath(normalizedTo)

    if (toDir) {
      await this.createDirectory(toDir)
    }

    // Create a copy of the contents
    const contentsCopy = new Uint8Array(file.contents)

    this.files.set(normalizedTo, {
      ...file,
      contents: contentsCopy,
      lastModified: Date.now(),
    })
  }

  async stat(path: string): Promise<StatEntry> {
    const normalized = this.normalizePath(path)

    // Check if it's a file
    const file = this.files.get(normalized)

    if (file) {
      return {
        path: normalized,
        type: 'file',
        visibility: file.visibility,
        size: file.contents.length,
        lastModified: file.lastModified,
        mimeType: file.mimeType,
      }
    }

    // Check if it's a directory
    if (this.directories.has(normalized) || normalized === '') {
      return {
        path: normalized,
        type: 'directory',
        visibility: 'private' as Visibility,
        size: 0,
        lastModified: Date.now(),
      }
    }

    throw new Error(`Path not found: ${path}`)
  }

  list(path: string, options: ListOptions = {}): DirectoryListing {
    return this.createAsyncIterator(path, options.deep || false)
  }

  private async *createAsyncIterator(path: string, deep: boolean): DirectoryListing {
    const normalized = this.normalizePath(path)
    const prefix = normalized ? `${normalized}/` : ''
    const entries: DirectoryEntry[] = []
    const seen = new Set<string>()

    // List files
    for (const [filePath] of this.files) {
      if (filePath.startsWith(prefix) || prefix === '') {
        const relativePath = prefix ? filePath.slice(prefix.length) : filePath

        if (!deep) {
          // Only include direct children
          const parts = relativePath.split('/').filter(Boolean)

          if (parts.length === 1) {
            entries.push({
              path: filePath,
              type: 'file',
            })
          }
        }
        else {
          // Include all descendants
          entries.push({
            path: filePath,
            type: 'file',
          })
        }
      }
    }

    // List directories
    for (const dir of this.directories) {
      if ((dir.startsWith(prefix) || prefix === '') && dir !== normalized) {
        const relativePath = prefix ? dir.slice(prefix.length) : dir

        if (!deep) {
          // Only include direct children
          const parts = relativePath.split('/').filter(Boolean)

          if (parts.length === 1 && !seen.has(dir)) {
            entries.push({
              path: dir,
              type: 'directory',
            })
            seen.add(dir)
          }
        }
        else if (!seen.has(dir)) {
          // Include all descendants
          entries.push({
            path: dir,
            type: 'directory',
          })
          seen.add(dir)
        }
      }
    }

    yield* createDirectoryListing(entries)
  }

  async changeVisibility(path: string, visibility: Visibility): Promise<void> {
    const normalized = this.normalizePath(path)
    const file = this.files.get(normalized)

    if (!file) {
      throw new Error(`File not found: ${path}`)
    }

    file.visibility = visibility
  }

  async visibility(path: string): Promise<Visibility> {
    const normalized = this.normalizePath(path)
    const file = this.files.get(normalized)

    if (!file) {
      throw new Error(`File not found: ${path}`)
    }

    return file.visibility
  }

  async fileExists(path: string): Promise<boolean> {
    const normalized = this.normalizePath(path)
    return this.files.has(normalized)
  }

  async directoryExists(path: string): Promise<boolean> {
    const normalized = this.normalizePath(path)
    return this.directories.has(normalized) || normalized === ''
  }

  async publicUrl(path: string, options: PublicUrlOptions = {}): Promise<string> {
    // The local disk's URL exactly: explicit domain, else APP_URL, else
    // localhost, with each path segment encoded and a scheme-less host read as
    // https. Built here by hand, a fake disk gave `/John Doe.png` and relative
    // `stacks.localhost/...` URLs that no real disk produces, so tests asserted
    // what production never serves.
    return publicUrlFor(this.normalizePath(path), { domain: options.domain || undefined })
  }

  async temporaryUrl(path: string, options: TemporaryUrlOptions): Promise<string> {
    return this.signedUrl(path, { expiresIn: options.expiresIn })
  }

  /**
   * Generate an HMAC-SHA256 signed URL for an in-memory file so
   * `Storage.fake()` + `Storage.temporaryUrl()` / `signedUrl()` work seamlessly in tests.
   *
   * Verify with {@link verifySignedMemoryUrl}.
   *
   * @example
   * ```ts
   * const url = await Storage.fake().signedUrl('reports/q1.pdf', { expiresIn: 60 })
   * // → memory://reports/q1.pdf?expires=...&signature=...
   * ```
   */
  async signedUrl(path: string, options: SignedUrlOptions): Promise<string> {
    const normalized = this.normalizePath(path)
    const expiry = normalizeExpiryToDate(options.expiresIn)
    const expires = Math.floor(expiry.getTime() / 1000)
    const secret = resolveMemorySigningSecret(this.signingSecret)
    const configuredBase = (options.baseUrl ?? this.baseUrl)?.replace(/\/+$/, '')

    if (configuredBase) {
      let signedPath = normalized

      try {
        const parsedBase = new URL(configuredBase)
        const basePath = parsedBase.pathname.replace(/^\/+|\/+$/g, '')

        if (basePath) {
          signedPath = normalized ? `${basePath}/${normalized}` : basePath
        }
      }
      catch {
        // Non-standard baseUrl; sign normalized path directly.
      }

      const signature = computeMemorySignature(signedPath, expires, secret)
      const encoded = encodePathSegments(normalized)
      return `${configuredBase}/${encoded}?expires=${expires}&signature=${signature}`
    }

    const signature = computeMemorySignature(normalized, expires, secret)
    const encoded = encodePathSegments(normalized)
    return `memory://${encoded}?expires=${expires}&signature=${signature}`
  }

  async checksum(path: string, options: ChecksumOptions = {}): Promise<string> {
    const algorithm = options.algorithm || 'sha256'
    const data = await this.readToUint8Array(path)

    const hasher = new Bun.CryptoHasher(algorithm)
    hasher.update(data)
    return hasher.digest('hex')
  }

  async mimeType(path: string, _options: MimeTypeOptions = {}): Promise<string> {
    const normalized = this.normalizePath(path)
    const file = this.files.get(normalized)

    if (!file) {
      throw new Error(`File not found: ${path}`)
    }

    return file.mimeType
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

  /**
   * Clear all files and directories (useful for testing)
   */
  clear(): void {
    this.files.clear()
    this.directories.clear()
    this.directories.add('') // Keep root
  }
}

/**
 * Create an in-memory storage adapter instance
 */
export function createMemoryStorage(options?: InMemoryStorageOptions): InMemoryStorageAdapter {
  return new InMemoryStorageAdapter(options)
}
