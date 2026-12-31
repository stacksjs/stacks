/**
 * Standard tus 1.0.0 Resumable Upload Protocol + Pluggable Stores (Memory, Local, S3 Multipart).
 *
 * Implements the tus 1.0.0 core protocol plus the `creation`, `expiration`,
 * `termination`, and `checksum` (SHA-256) extensions as a standard Web Fetch
 * `(request: Request) => Promise<Response>` handler.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { sanitizePresignedFilename } from './path-sanitize'

const DEFAULT_MAX_UPLOADS = 10_000

/** How much of a PATCH is held in memory before it goes to the store. */
const APPEND_BYTES = 8 * 1024 * 1024
/**
 * The least that is left for the append after it. S3 refuses a part under
 * 5 MiB unless it is the last, so a PATCH must not end in a crumb.
 */
const MIN_TAIL_BYTES = 5 * 1024 * 1024
/** S3 takes at most 10,000 parts, so a very large upload goes in larger ones. */
const MAX_APPENDS = 9_000

/** How often the local store looks for expired uploads while it takes new ones. */
const LOCAL_PRUNE_INTERVAL_MS = 10 * 60_000

async function runExclusive<T>(locks: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate, () => gate)
  locks.set(key, tail)
  await prev.catch(() => {})

  try {
    return await fn()
  }
  finally {
    release()

    if (locks.get(key) === tail) {
      locks.delete(key)
    }
  }
}

/**
 * Read a body of at most `maxBytes` and answer what is left of it at the end,
 * or null when it is longer. With `flush`, bytes are handed over along the way
 * once `flushBytes` of them are held; without, the whole body is held. What
 * completes the body is always left for the caller, so a body that turns out
 * too long is never handed over in full.
 */
async function readBoundedBody(
  request: Request,
  maxBytes: number,
  flushBytes = Number.POSITIVE_INFINITY,
  flush?: (bytes: Uint8Array) => Promise<void>,
): Promise<Uint8Array | null> {
  const contentLength = request.headers.get('Content-Length')

  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    const declared = Number(contentLength.trim())

    if (declared > maxBytes) {
      await request.body?.cancel().catch(() => {})
      return null
    }
  }

  if (!request.body) {
    return new Uint8Array(0)
  }

  const reader = request.body.getReader()
  let chunks: Uint8Array[] = []
  let held = 0
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      total += value.byteLength

      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }

      chunks.push(new Uint8Array(value))
      held += value.byteLength

      while (flush && held >= flushBytes + MIN_TAIL_BYTES) {
        const bytes = concatChunks(chunks, held)
        await flush(bytes.subarray(0, flushBytes))
        chunks = [bytes.subarray(flushBytes)]
        held -= flushBytes
      }
    }
  }
  catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }
  finally {
    reader.releaseLock()
  }

  return concatChunks(chunks, held)
}

export const TUS_VERSION = '1.0.0'
export const TUS_EXTENSIONS = 'creation,expiration,termination,checksum'
export const TUS_CHECKSUM_ALGORITHM = 'sha256'
export const TUS_PATCH_CONTENT_TYPE = 'application/offset+octet-stream'

const SAFE_UPLOAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export interface TusUpload {
  id: string
  offset: number
  length: number
  metadata: Record<string, string>
  createdAt: number
  expiresAt: number
  completed: boolean
  /** Destination key/path when finalized into S3 or a configured Storage disk. */
  storageKey?: string
  /**
   * `false` from creation until every byte has arrived, the file is in its
   * storage disk and `onUploadComplete` has run. An upload that has all its
   * bytes and is still `false` failed on the way, and is tried again.
   */
  settled?: boolean
  /** The finished file was copied to a storage disk, so the store's own copy is spare. */
  copied?: boolean
}

export interface TusCreateInput {
  id: string
  length: number
  metadata: Record<string, string>
  createdAt: number
  expiresAt: number
}

export class TusStoreError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'TusStoreError'
    this.status = status
  }
}

export interface TusUploadStore {
  create: (input: TusCreateInput) => Promise<TusUpload>
  get: (id: string) => Promise<TusUpload | null>
  append: (id: string, offset: number, chunk: Uint8Array) => Promise<TusUpload>
  finalize?: (id: string) => Promise<TusUpload>
  /**
   * Record that the upload was stored and announced ({@link TusUpload.settled}).
   * A store that starts uploads at `settled: false` must implement this. One
   * without it is still retried after a failure, until the process restarts.
   * `copied` says that a storage disk has the file, so a store that would
   * otherwise keep the only copy may drop its own once the upload expires.
   */
  settle?: (id: string, outcome?: { copied: boolean }) => Promise<void>
  terminate: (id: string) => Promise<boolean>
  read?: (id: string) => Promise<Uint8Array | null>
  readStream?: (id: string) => Promise<ReadableStream<Uint8Array> | null>
  pruneExpired?: (now?: number) => Promise<number>
}

export interface TusStorageTarget {
  put?: (path: string, content: Uint8Array | string | ReadableStream<Uint8Array>, options?: Record<string, unknown>) => Promise<unknown>
  putStream?: (path: string, stream: ReadableStream<Uint8Array>, options?: Record<string, unknown>) => Promise<unknown>
}

export interface TusHandlerOptions {
  /** Upload backing store. Defaults to a new `MemoryTusUploadStore`. */
  store?: TusUploadStore
  /** Optional Storage disk to persist completed uploads into. */
  storage?: TusStorageTarget
  /** Optional function to map a completed upload to a storage key (defaults to `metadata.filename || id`). */
  storageKey?: (upload: TusUpload) => string
  /** URL path prefix where tus requests are mounted (default: `'/uploads'`). */
  pathPrefix?: string
  /** Maximum permitted upload length in bytes. Rejects larger uploads with `413`. */
  maxSize?: number
  /** Expiration TTL in milliseconds from creation (default: 24 hours). */
  ttlMs?: number
  /** Custom ID generator (defaults to 32-char random hex). */
  generateId?: () => string
  /** Deterministic clock override for tests. */
  now?: () => number
  /** Hook invoked once an upload reaches `offset === length` and is finalized. */
  onUploadComplete?: (upload: TusUpload, context: { request: Request, store: TusUploadStore }) => void | Promise<void>
}

/**
 * Parse a `tus` `Upload-Metadata` header (`key base64value, key2 base64value2`).
 * Throws `TusStoreError(400)` if the header is malformed.
 */
export function parseTusMetadata(header: string | null): Record<string, string> {
  const result: Record<string, string> = {}
  if (!header || !header.trim()) return result

  const pairs = header.split(',')

  for (const rawPair of pairs) {
    const trimmed = rawPair.trim()
    if (!trimmed) continue

    const spaceIdx = trimmed.indexOf(' ')

    if (spaceIdx === -1) {
      if (!/^[\x21-\x7E]+$/.test(trimmed)) {
        throw new TusStoreError(400, `Invalid Upload-Metadata key "${trimmed}"`)
      }

      result[trimmed] = ''
      continue
    }

    const key = trimmed.slice(0, spaceIdx)
    const encodedVal = trimmed.slice(spaceIdx + 1).trim()
    if (!key || !/^[\x21-\x7E]+$/.test(key) || encodedVal.includes(' ')) {
      throw new TusStoreError(400, `Malformed Upload-Metadata entry "${trimmed}"`)
    }

    if (!BASE64_RE.test(encodedVal)) {
      throw new TusStoreError(400, `Invalid base64 in Upload-Metadata for key "${key}"`)
    }

    result[key] = Buffer.from(encodedVal, 'base64').toString('utf8')
  }

  return result
}

/**
 * Encode key/value metadata pairs into a valid tus `Upload-Metadata` header value.
 */
export function encodeTusMetadata(metadata: Record<string, string>): string {
  const parts: string[] = []

  for (const [key, value] of Object.entries(metadata)) {
    if (!value) parts.push(key)
    else parts.push(`${key} ${Buffer.from(value, 'utf8').toString('base64')}`)
  }

  return parts.join(',')
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength === totalLength) {
    return chunks[0]!
  }

  const out = new Uint8Array(totalLength)
  let pos = 0

  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.byteLength
  }

  return out
}

function verifySha256Checksum(header: string, chunk: Uint8Array): void {
  const parts = header.trim().split(/\s+/)
  if (parts.length !== 2) {
    throw new TusStoreError(400, 'Malformed Upload-Checksum header')
  }

  const [algorithm, expectedB64] = parts as [string, string]
  if (algorithm.toLowerCase() !== TUS_CHECKSUM_ALGORITHM) {
    throw new TusStoreError(400, `Unsupported checksum algorithm "${algorithm}"; supported: ${TUS_CHECKSUM_ALGORITHM}`)
  }

  const actualB64 = createHash('sha256').update(chunk).digest('base64')
  const expectedBuf = Buffer.from(expectedB64, 'utf8')
  const actualBuf = Buffer.from(actualB64, 'utf8')
  if (expectedBuf.byteLength !== actualBuf.byteLength || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new TusStoreError(460, 'Checksum Mismatch')
  }
}

function assertSafeUploadId(id: string): void {
  if (!SAFE_UPLOAD_ID_RE.test(id)) {
    throw new TusStoreError(404, 'Upload not found')
  }
}

/**
 * In-memory `TusUploadStore` ideal for tests and ephemeral single-process setups.
 */
export class MemoryTusUploadStore implements TusUploadStore {
  private readonly uploads = new Map<string, { meta: TusUpload, chunks: Uint8Array[] }>()
  private readonly maxUploads: number
  private lastPrunedAt = 0

  constructor(options?: { maxUploads?: number }) {
    this.maxUploads = Math.max(1, Math.floor(options?.maxUploads ?? DEFAULT_MAX_UPLOADS))
  }

  async create(input: TusCreateInput): Promise<TusUpload> {
    assertSafeUploadId(input.id)

    if (this.uploads.size >= this.maxUploads || input.createdAt - this.lastPrunedAt >= 60_000) {
      this.lastPrunedAt = input.createdAt
      await this.pruneExpired(input.createdAt)
    }

    if (this.uploads.size >= this.maxUploads) {
      throw new TusStoreError(507, 'Upload store capacity reached')
    }

    const meta: TusUpload = {
      id: input.id,
      offset: 0,
      length: input.length,
      metadata: { ...input.metadata },
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      completed: input.length === 0,
      settled: false,
    }
    this.uploads.set(input.id, { meta, chunks: [] })
    return { ...meta, metadata: { ...meta.metadata } }
  }

  async get(id: string): Promise<TusUpload | null> {
    const entry = this.uploads.get(id)
    if (!entry) return null

    return { ...entry.meta, metadata: { ...entry.meta.metadata } }
  }

  async append(id: string, offset: number, chunk: Uint8Array): Promise<TusUpload> {
    const entry = this.uploads.get(id)
    if (!entry) throw new TusStoreError(404, 'Upload not found')

    if (entry.meta.offset !== offset) {
      throw new TusStoreError(409, `Offset mismatch: expected ${entry.meta.offset}, received ${offset}`)
    }

    if (entry.meta.offset + chunk.byteLength > entry.meta.length) {
      throw new TusStoreError(409, 'Chunk exceeds declared Upload-Length')
    }

    if (chunk.byteLength > 0) {
      entry.chunks.push(new Uint8Array(chunk))
      entry.meta.offset += chunk.byteLength
    }

    if (entry.meta.offset === entry.meta.length) {
      entry.meta.completed = true
    }

    return { ...entry.meta, metadata: { ...entry.meta.metadata } }
  }

  async finalize(id: string): Promise<TusUpload> {
    const entry = this.uploads.get(id)
    if (!entry) throw new TusStoreError(404, 'Upload not found')

    entry.meta.completed = true
    return { ...entry.meta, metadata: { ...entry.meta.metadata } }
  }

  async settle(id: string): Promise<void> {
    const entry = this.uploads.get(id)
    if (entry) entry.meta.settled = true
  }

  async terminate(id: string): Promise<boolean> {
    return this.uploads.delete(id)
  }

  async read(id: string): Promise<Uint8Array | null> {
    const entry = this.uploads.get(id)
    if (!entry) return null

    return concatChunks(entry.chunks, entry.meta.offset)
  }

  async readStream(id: string): Promise<ReadableStream<Uint8Array> | null> {
    const entry = this.uploads.get(id)
    if (!entry) return null

    const snapshot = entry.chunks.map(c => new Uint8Array(c))
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of snapshot) controller.enqueue(c)
        controller.close()
      },
    })
  }

  async pruneExpired(now: number = Date.now()): Promise<number> {
    let removed = 0
    for (const [id, entry] of this.uploads) {
      if (entry.meta.expiresAt <= now) {
        this.uploads.delete(id)
        removed++
      }
    }
    return removed
  }
}

export interface LocalTusUploadStoreOptions {
  /** Local filesystem directory where upload metadata and byte files are stored. */
  directory: string
}

/**
 * Filesystem-backed `TusUploadStore`. Writes chunks directly at their exact byte
 * offset in `<directory>/<id>.bin` and persists metadata atomically in `<directory>/<id>.json`.
 */
export class LocalTusUploadStore implements TusUploadStore {
  private readonly directory: string
  private readonly locks = new Map<string, Promise<unknown>>()
  private lastPrunedAt = 0

  constructor(options: LocalTusUploadStoreOptions) {
    this.directory = options.directory
  }

  private metaPath(id: string): string {
    return join(this.directory, `${id}.json`)
  }

  private dataPath(id: string): string {
    return join(this.directory, `${id}.bin`)
  }

  private async writeMeta(upload: TusUpload): Promise<void> {
    const tmp = join(this.directory, `${upload.id}.${randomBytes(4).toString('hex')}.tmp`)
    await Bun.write(tmp, JSON.stringify(upload))
    await rename(tmp, this.metaPath(upload.id))
  }

  async create(input: TusCreateInput): Promise<TusUpload> {
    assertSafeUploadId(input.id)
    await mkdir(this.directory, { recursive: true })

    if (input.createdAt - this.lastPrunedAt >= LOCAL_PRUNE_INTERVAL_MS) {
      this.lastPrunedAt = input.createdAt
      await this.pruneExpired(input.createdAt)
    }

    const upload: TusUpload = {
      id: input.id,
      offset: 0,
      length: input.length,
      metadata: { ...input.metadata },
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      completed: input.length === 0,
      settled: false,
      storageKey: this.dataPath(input.id),
    }
    await Bun.write(this.dataPath(input.id), new Uint8Array(0))
    await this.writeMeta(upload)
    return { ...upload, metadata: { ...upload.metadata } }
  }

  async get(id: string): Promise<TusUpload | null> {
    if (!SAFE_UPLOAD_ID_RE.test(id)) return null

    const file = Bun.file(this.metaPath(id))
    if (!await file.exists()) return null

    const parsed = await file.json().catch(() => null) as TusUpload | null
    return parsed ? { ...parsed, metadata: { ...parsed.metadata } } : null
  }

  async append(id: string, offset: number, chunk: Uint8Array): Promise<TusUpload> {
    assertSafeUploadId(id)
    return runExclusive(this.locks, id, async () => {
      const upload = await this.get(id)
      if (!upload) throw new TusStoreError(404, 'Upload not found')

      if (upload.offset !== offset) {
        throw new TusStoreError(409, `Offset mismatch: expected ${upload.offset}, received ${offset}`)
      }

      if (upload.offset + chunk.byteLength > upload.length) {
        throw new TusStoreError(409, 'Chunk exceeds declared Upload-Length')
      }

      if (chunk.byteLength > 0) {
        const handle = await open(this.dataPath(id), 'r+')

        try {
          // One write may take only part of the bytes.
          for (let written = 0; written < chunk.byteLength;)
            written += (await handle.write(chunk, written, chunk.byteLength - written, offset + written)).bytesWritten
        }
        finally {
          await handle.close()
        }

        upload.offset += chunk.byteLength
      }

      if (upload.offset === upload.length) {
        upload.completed = true
      }

      await this.writeMeta(upload)
      return { ...upload, metadata: { ...upload.metadata } }
    })
  }

  async finalize(id: string): Promise<TusUpload> {
    assertSafeUploadId(id)
    return runExclusive(this.locks, id, async () => {
      const upload = await this.get(id)
      if (!upload) throw new TusStoreError(404, 'Upload not found')

      upload.completed = true
      await this.writeMeta(upload)
      return { ...upload, metadata: { ...upload.metadata } }
    })
  }

  async settle(id: string, outcome?: { copied: boolean }): Promise<void> {
    assertSafeUploadId(id)
    await runExclusive(this.locks, id, async () => {
      const upload = await this.get(id)
      if (upload) await this.writeMeta({ ...upload, settled: true, ...(outcome?.copied ? { copied: true } : {}) })
    })
  }

  async terminate(id: string): Promise<boolean> {
    if (!SAFE_UPLOAD_ID_RE.test(id)) return false

    return runExclusive(this.locks, id, async () => {
      const existed = await Bun.file(this.metaPath(id)).exists()
      await rm(this.metaPath(id), { force: true })
      await rm(this.dataPath(id), { force: true })
      return existed
    })
  }

  async read(id: string): Promise<Uint8Array | null> {
    if (!SAFE_UPLOAD_ID_RE.test(id)) return null

    const file = Bun.file(this.dataPath(id))
    if (!await file.exists()) return null

    return new Uint8Array(await file.arrayBuffer())
  }

  async readStream(id: string): Promise<ReadableStream<Uint8Array> | null> {
    if (!SAFE_UPLOAD_ID_RE.test(id)) return null

    const file = Bun.file(this.dataPath(id))
    if (!await file.exists()) return null

    return file.stream() as ReadableStream<Uint8Array>
  }

  /**
   * Remove expired uploads: those never finished, and those a storage disk has
   * a copy of. A finished upload whose only file is the one in this directory
   * is that file's home, and stays until it is terminated.
   */
  async pruneExpired(now: number = Date.now()): Promise<number> {
    const names = await readdir(this.directory).catch(() => [] as string[])
    let removed = 0
    for (const name of names) {
      if (!name.endsWith('.json')) continue

      const id = name.slice(0, -5)
      const upload = await this.get(id)

      if (upload && upload.expiresAt <= now && (!upload.completed || upload.copied)) {
        await this.terminate(id)
        removed++
      }
    }
    return removed
  }
}

export interface S3MultipartClient {
  createMultipartUpload: (params: {
    bucket: string
    key: string
    contentType?: string
    metadata?: Record<string, string>
  }) => Promise<{ uploadId: string }>
  uploadPart: (params: {
    bucket: string
    key: string
    uploadId: string
    partNumber: number
    body: Uint8Array
  }) => Promise<{ etag: string }>
  completeMultipartUpload: (params: {
    bucket: string
    key: string
    uploadId: string
    parts: Array<{ partNumber: number, etag: string }>
  }) => Promise<{ location?: string, etag?: string }>
  abortMultipartUpload: (params: {
    bucket: string
    key: string
    uploadId: string
  }) => Promise<void>
}

export interface S3MultipartTusUploadStoreOptions {
  /** Injectable S3 multipart client implementation. */
  client: S3MultipartClient
  /** Destination S3 bucket name. */
  bucket: string
  /** Optional object key prefix (e.g. `'uploads/'`). */
  keyPrefix?: string
  /** Custom object key generator (defaults to `<keyPrefix><id>` or `<keyPrefix><id>/<filename>`). */
  keyFor?: (input: TusCreateInput) => string
  /**
   * Optional minimum part size in bytes to buffer before calling `uploadPart`
   * (e.g. `5 * 1024 * 1024` for S3's 5 MiB minimum non-final part rule).
   * Defaults to `0` (upload each PATCH chunk directly as a part).
   */
  minPartSize?: number
  /** Maximum number of concurrent tracked multipart uploads in memory (default: 10_000). */
  maxUploads?: number
}

interface S3UploadState {
  meta: TusUpload
  uploadId: string
  key: string
  parts: Array<{ partNumber: number, etag: string }>
  nextPartNumber: number
  pendingChunks: Uint8Array[]
  pendingBytes: number
  aborted: boolean
}

/**
 * S3 Multipart `TusUploadStore` delegating CreateMultipartUpload / UploadPart /
 * CompleteMultipartUpload / AbortMultipartUpload via an injectable `S3MultipartClient`.
 */
export class S3MultipartTusUploadStore implements TusUploadStore {
  private readonly client: S3MultipartClient
  private readonly bucket: string
  private readonly keyPrefix: string
  private readonly keyFor?: (input: TusCreateInput) => string
  private readonly minPartSize: number
  private readonly maxUploads: number
  private readonly uploads = new Map<string, S3UploadState>()
  private readonly locks = new Map<string, Promise<unknown>>()
  private lastPrunedAt = 0

  constructor(options: S3MultipartTusUploadStoreOptions) {
    this.client = options.client
    this.bucket = options.bucket
    this.keyPrefix = options.keyPrefix ? options.keyPrefix.replace(/^\/+/, '').replace(/\/?$/, '/') : ''
    this.keyFor = options.keyFor
    this.minPartSize = Math.max(0, Math.floor(options.minPartSize ?? 0))
    this.maxUploads = Math.max(1, Math.floor(options.maxUploads ?? DEFAULT_MAX_UPLOADS))
  }

  private resolveKey(input: TusCreateInput): string {
    if (this.keyFor) return this.keyFor(input)

    const filename = input.metadata.filename
      ? input.metadata.filename.replace(/[/\\]+/g, '_').replace(/^\.+/, '')
      : ''
    return filename ? `${this.keyPrefix}${input.id}/${filename}` : `${this.keyPrefix}${input.id}`
  }

  private async flushBuffer(state: S3UploadState): Promise<void> {
    if (state.pendingBytes === 0) return

    const body = concatChunks(state.pendingChunks, state.pendingBytes)
    const partNumber = state.nextPartNumber
    const { etag } = await this.client.uploadPart({
      bucket: this.bucket,
      key: state.key,
      uploadId: state.uploadId,
      partNumber,
      body,
    })
    // Commit buffer clear and part advancement ONLY after S3 accepts the part
    // so a transient uploadPart failure never silently drops buffered chunks.
    state.pendingChunks = []
    state.pendingBytes = 0
    state.nextPartNumber = partNumber + 1
    state.parts.push({ partNumber, etag })
  }

  async create(input: TusCreateInput): Promise<TusUpload> {
    assertSafeUploadId(input.id)

    if (this.uploads.size >= this.maxUploads || input.createdAt - this.lastPrunedAt >= 60_000) {
      this.lastPrunedAt = input.createdAt
      await this.pruneExpired(input.createdAt)
    }

    if (this.uploads.size >= this.maxUploads) {
      throw new TusStoreError(507, 'Upload store capacity reached')
    }

    const key = this.resolveKey(input)
    const contentType = input.metadata.filetype || input.metadata['content-type'] || undefined
    const { uploadId } = await this.client.createMultipartUpload({
      bucket: this.bucket,
      key,
      contentType,
      metadata: { ...input.metadata },
    })

    const meta: TusUpload = {
      id: input.id,
      offset: 0,
      length: input.length,
      metadata: { ...input.metadata },
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      completed: false,
      settled: false,
      storageKey: key,
    }

    this.uploads.set(input.id, {
      meta,
      uploadId,
      key,
      parts: [],
      nextPartNumber: 1,
      pendingChunks: [],
      pendingBytes: 0,
      aborted: false,
    })

    return { ...meta, metadata: { ...meta.metadata } }
  }

  async get(id: string): Promise<TusUpload | null> {
    const state = this.uploads.get(id)
    if (!state) return null

    return { ...state.meta, metadata: { ...state.meta.metadata } }
  }

  async append(id: string, offset: number, chunk: Uint8Array): Promise<TusUpload> {
    return runExclusive(this.locks, id, async () => {
      const state = this.uploads.get(id)
      if (!state) throw new TusStoreError(404, 'Upload not found')

      if (state.meta.offset !== offset) {
        throw new TusStoreError(409, `Offset mismatch: expected ${state.meta.offset}, received ${offset}`)
      }

      if (state.meta.offset + chunk.byteLength > state.meta.length) {
        throw new TusStoreError(409, 'Chunk exceeds declared Upload-Length')
      }

      if (chunk.byteLength > 0) {
        const copy = new Uint8Array(chunk)

        if (this.minPartSize > 0) {
          const prevChunksLen = state.pendingChunks.length
          const prevPendingBytes = state.pendingBytes
          state.pendingChunks.push(copy)
          state.pendingBytes += copy.byteLength

          if (state.pendingBytes >= this.minPartSize) {
            try {
              await this.flushBuffer(state)
            }
            catch (err) {
              // Roll back the failed chunk so a client retry at this offset does not duplicate or lose data.
              state.pendingChunks.length = prevChunksLen
              state.pendingBytes = prevPendingBytes
              throw err
            }
          }
        }
        else {
          const partNumber = state.nextPartNumber
          const { etag } = await this.client.uploadPart({
            bucket: this.bucket,
            key: state.key,
            uploadId: state.uploadId,
            partNumber,
            body: copy,
          })
          state.nextPartNumber = partNumber + 1
          state.parts.push({ partNumber, etag })
        }

        state.meta.offset += chunk.byteLength
      }

      return { ...state.meta, metadata: { ...state.meta.metadata } }
    })
  }

  async finalize(id: string): Promise<TusUpload> {
    return runExclusive(this.locks, id, async () => {
      const state = this.uploads.get(id)
      if (!state) throw new TusStoreError(404, 'Upload not found')

      if (state.meta.completed) {
        return { ...state.meta, metadata: { ...state.meta.metadata } }
      }

      await this.flushBuffer(state)

      // S3 CompleteMultipartUpload requires at least one part (even for 0-byte objects).
      if (state.parts.length === 0) {
        const partNumber = state.nextPartNumber++
        const { etag } = await this.client.uploadPart({
          bucket: this.bucket,
          key: state.key,
          uploadId: state.uploadId,
          partNumber,
          body: new Uint8Array(0),
        })
        state.parts.push({ partNumber, etag })
      }

      await this.client.completeMultipartUpload({
        bucket: this.bucket,
        key: state.key,
        uploadId: state.uploadId,
        parts: [...state.parts].sort((a, b) => a.partNumber - b.partNumber),
      })

      state.meta.completed = true
      return { ...state.meta, metadata: { ...state.meta.metadata } }
    })
  }

  async settle(id: string): Promise<void> {
    const state = this.uploads.get(id)
    if (state) state.meta.settled = true
  }

  async terminate(id: string): Promise<boolean> {
    return runExclusive(this.locks, id, async () => {
      const state = this.uploads.get(id)
      if (!state) return false

      this.uploads.delete(id)

      if (!state.meta.completed && !state.aborted) {
        state.aborted = true
        await this.client.abortMultipartUpload({
          bucket: this.bucket,
          key: state.key,
          uploadId: state.uploadId,
        })
      }

      return true
    })
  }

  async pruneExpired(now: number = Date.now()): Promise<number> {
    let removed = 0
    for (const [id, state] of this.uploads) {
      if (state.meta.expiresAt <= now) {
        await this.terminate(id)
        removed++
      }
    }
    return removed
  }
}

function normalizePathPrefix(prefix?: string): string {
  const raw = (prefix ?? '/uploads').trim()
  const withLead = raw.startsWith('/') ? raw : `/${raw}`
  return withLead.length > 1 ? withLead.replace(/\/+$/, '') : withLead
}

function extractUploadId(pathname: string, prefix: string): { isCollection: boolean, id: string | null } {
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (cleanPath === prefix) {
    return { isCollection: true, id: null }
  }

  const matchPrefix = prefix === '/' ? '/' : `${prefix}/`
  if (!cleanPath.startsWith(matchPrefix)) {
    return { isCollection: false, id: null }
  }

  const rest = cleanPath.slice(matchPrefix.length)
  if (!rest || rest.includes('/')) {
    return { isCollection: false, id: null }
  }

  let decoded: string

  try {
    decoded = decodeURIComponent(rest)
  }
  catch {
    return { isCollection: false, id: null }
  }

  if (!SAFE_UPLOAD_ID_RE.test(decoded)) {
    return { isCollection: false, id: null }
  }

  return { isCollection: false, id: decoded }
}

function baseTusHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers(extra)
  headers.set('Tus-Resumable', TUS_VERSION)
  return headers
}

/**
 * Create a standards-compliant `tus` 1.0.0 Fetch handler (`(request: Request) => Promise<Response>`).
 *
 * Supports:
 * - `OPTIONS` capability discovery (`creation`, `expiration`, `termination`, `checksum`)
 * - `POST` upload creation (`Upload-Length`, `Upload-Metadata`, `Tus-Max-Size` enforcement)
 * - `HEAD` offset & length inspection (`Cache-Control: no-store`, `404`/`410` handling)
 * - `PATCH` chunk upload (`application/offset+octet-stream`, `Upload-Offset`, `Upload-Checksum: sha256 <b64>`)
 * - `DELETE` upload termination & cleanup
 */
export function createTusHandler(options: TusHandlerOptions = {}): (request: Request) => Promise<Response> {
  const store: TusUploadStore = options.store ?? new MemoryTusUploadStore()
  const pathPrefix = normalizePathPrefix(options.pathPrefix)
  const ttlMs = Math.max(1000, Math.floor(options.ttlMs ?? 24 * 60 * 60 * 1000))
  const maxSize = options.maxSize
  const generateId = options.generateId ?? (() => randomBytes(16).toString('hex'))
  const now = options.now ?? (() => Date.now())

  const requestLocks = new Map<string, Promise<unknown>>()

  const defaultSafeStorageKey = (upload: TusUpload): string => {
    const rawFilename = upload.metadata.filename

    if (rawFilename) {
      try {
        const base = rawFilename.split(/[/\\]/).pop() ?? ''
        const safe = sanitizePresignedFilename(base)
        if (safe) return `${upload.id}/${safe}`
      }
      catch {
        // Fall back to upload.id when client-supplied filename is unsafe.
      }
    }

    return upload.id
  }

  /** The upload as stored on the disk, or null when there is no disk that takes it. */
  const copyToStorage = async (upload: TusUpload): Promise<TusUpload | null> => {
    if (!options.storage) return null

    const key = options.storageKey
      ? options.storageKey(upload)
      : defaultSafeStorageKey(upload)

    if (typeof options.storage.putStream === 'function' && typeof store.readStream === 'function') {
      const stream = await store.readStream(upload.id)

      if (stream) {
        await options.storage.putStream(key, stream, {
          contentType: upload.metadata.filetype || upload.metadata['content-type'],
          metadata: upload.metadata,
        })
        return { ...upload, storageKey: key }
      }
    }

    if (typeof options.storage.put === 'function' && typeof store.read === 'function') {
      const bytes = await store.read(upload.id)

      if (bytes) {
        await options.storage.put(key, bytes, {
          contentType: upload.metadata.filetype || upload.metadata['content-type'],
          metadata: upload.metadata,
        })
        return { ...upload, storageKey: key }
      }
    }

    return null
  }

  // Uploads whose completion failed here, with the copy that did reach storage,
  // so that a retry does not store it a second time.
  const unsettled = new Map<string, { upload: TusUpload, copied: boolean } | null>()

  const needsSettling = (upload: TusUpload): boolean =>
    upload.offset === upload.length && (upload.settled === false || unsettled.has(upload.id))

  /** Hand a complete upload over: assemble it, store it, announce it. */
  const settleUpload = async (id: string, request: Request, known: TusUpload): Promise<TusUpload> => {
    let stored = unsettled.get(id) ?? null
    unsettled.set(id, stored)

    if (!stored) {
      const finalized = typeof store.finalize === 'function' ? await store.finalize(id) : known
      const copy = await copyToStorage(finalized)
      stored = { upload: copy ?? finalized, copied: copy !== null }
      unsettled.set(id, stored)
    }

    if (options.onUploadComplete) {
      await options.onUploadComplete(stored.upload, { request, store })
    }

    await store.settle?.(id, { copied: stored.copied })
    unsettled.delete(id)
    return stored.upload
  }

  /** A finished upload may be the only copy of its file: asking about it must not delete it. */
  const dropExpired = async (upload: TusUpload): Promise<void> => {
    unsettled.delete(upload.id)
    if (!upload.completed || upload.copied)
      await store.terminate(upload.id).catch(() => {})
  }

  return async function handleTusRequest(request: Request): Promise<Response> {
    const rawMethod = request.method.toUpperCase()
    const override = rawMethod === 'POST' ? request.headers.get('X-HTTP-Method-Override')?.trim().toUpperCase() : undefined
    const allowedOverrides = new Set(['PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
    const method = (override && allowedOverrides.has(override)) ? override : rawMethod
    const url = new URL(request.url)

    // OPTIONS: capability advertisement (no Tus-Resumable header required by spec)
    if (method === 'OPTIONS') {
      const headers = baseTusHeaders({
        'Tus-Version': TUS_VERSION,
        'Tus-Extension': TUS_EXTENSIONS,
        'Tus-Checksum-Algorithm': TUS_CHECKSUM_ALGORITHM,
      })

      if (maxSize !== undefined) {
        headers.set('Tus-Max-Size', String(maxSize))
      }

      return new Response(null, { status: 204, headers })
    }

    // All non-OPTIONS requests MUST declare Tus-Resumable: 1.0.0
    const clientVersion = request.headers.get('Tus-Resumable')
    if (clientVersion !== TUS_VERSION) {
      return new Response('Unsupported Tus-Resumable version', {
        status: 412,
        headers: { 'Tus-Version': TUS_VERSION },
      })
    }

    const { isCollection, id } = extractUploadId(url.pathname, pathPrefix)

    try {
      // POST <prefix>: create upload
      if (method === 'POST') {
        if (!isCollection) {
          return new Response('Not Found', { status: 404, headers: baseTusHeaders() })
        }

        const rawLength = request.headers.get('Upload-Length')
        if (rawLength === null || !/^\d+$/.test(rawLength.trim())) {
          return new Response('Missing or invalid Upload-Length header', {
            status: 400,
            headers: baseTusHeaders(),
          })
        }

        const length = Number(rawLength.trim())
        if (!Number.isSafeInteger(length) || length < 0) {
          return new Response('Invalid Upload-Length', { status: 400, headers: baseTusHeaders() })
        }

        if (maxSize !== undefined && length > maxSize) {
          return new Response(`Upload exceeds maximum allowed size of ${maxSize} bytes`, {
            status: 413,
            headers: baseTusHeaders({ 'Tus-Max-Size': String(maxSize) }),
          })
        }

        const metadata = parseTusMetadata(request.headers.get('Upload-Metadata'))
        const uploadId = generateId()
        const createdAt = now()
        const expiresAt = createdAt + ttlMs

        let upload = await store.create({
          id: uploadId,
          length,
          metadata,
          createdAt,
          expiresAt,
        })

        if (length === 0) {
          try {
            upload = await settleUpload(uploadId, request, upload)
          }
          catch (error) {
            // The client never learns this upload's address, so it starts over.
            unsettled.delete(uploadId)
            await store.terminate(uploadId).catch(() => {})
            throw error
          }
        }

        const locationPath = pathPrefix === '/' ? `/${uploadId}` : `${pathPrefix}/${uploadId}`
        const location = `${url.origin}${locationPath}`
        return new Response(null, {
          status: 201,
          headers: baseTusHeaders({
            'Location': location,
            'Upload-Offset': String(upload.offset),
            'Upload-Expires': new Date(upload.expiresAt).toUTCString(),
          }),
        })
      }

      if (!id) {
        return new Response('Not Found', { status: 404, headers: baseTusHeaders() })
      }

      // HEAD <prefix>/<id>: query upload status
      if (method === 'HEAD') {
        let upload = await store.get(id)
        if (!upload) {
          return new Response(null, { status: 404, headers: baseTusHeaders() })
        }

        if (now() > upload.expiresAt) {
          await dropExpired(upload)
          return new Response(null, { status: 410, headers: baseTusHeaders() })
        }
        // A client that lost the answer to its last PATCH asks for the offset,
        // and takes a full one to mean it is done. Finish first, or fail.
        if (needsSettling(upload)) {
          upload = await runExclusive(requestLocks, id, async () => {
            const current = await store.get(id)
            return current && needsSettling(current) ? await settleUpload(id, request, current) : current
          })
          if (!upload) {
            return new Response(null, { status: 404, headers: baseTusHeaders() })
          }
        }

        const headers = baseTusHeaders({
          'Upload-Offset': String(upload.offset),
          'Upload-Length': String(upload.length),
          'Upload-Expires': new Date(upload.expiresAt).toUTCString(),
          'Cache-Control': 'no-store',
        })
        const encodedMeta = encodeTusMetadata(upload.metadata)
        if (encodedMeta) headers.set('Upload-Metadata', encodedMeta)
        return new Response(null, { status: 200, headers })
      }

      // PATCH <prefix>/<id>: upload chunk
      if (method === 'PATCH') {
        const contentType = (request.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase()
        if (contentType !== TUS_PATCH_CONTENT_TYPE) {
          return new Response(`Content-Type must be ${TUS_PATCH_CONTENT_TYPE}`, {
            status: 415,
            headers: baseTusHeaders(),
          })
        }

        const rawOffset = request.headers.get('Upload-Offset')
        if (rawOffset === null || !/^\d+$/.test(rawOffset.trim())) {
          return new Response('Missing or invalid Upload-Offset header', {
            status: 400,
            headers: baseTusHeaders(),
          })
        }

        const requestOffset = Number(rawOffset.trim())

        return await runExclusive(requestLocks, id, async () => {
          const existing = await store.get(id)
          if (!existing) {
            return new Response('Upload not found', { status: 404, headers: baseTusHeaders() })
          }

          if (now() > existing.expiresAt) {
            await dropExpired(existing)
            return new Response('Upload expired', { status: 410, headers: baseTusHeaders() })
          }

          if (existing.offset !== requestOffset) {
            return new Response('Upload-Offset conflict', {
              status: 409,
              headers: baseTusHeaders({ 'Upload-Offset': String(existing.offset) }),
            })
          }

          const remaining = existing.length - existing.offset
          const checksumHeader = request.headers.get('Upload-Checksum')
          let offset = existing.offset
          // Clients send a whole file in one PATCH unless told otherwise, so it
          // goes to the store in pieces. A cut connection then keeps what
          // arrived. A body with a checksum is stored whole or not at all.
          const chunk = checksumHeader
            ? await readBoundedBody(request, remaining)
            : await readBoundedBody(request, remaining, Math.max(APPEND_BYTES, Math.ceil(existing.length / MAX_APPENDS)), async (bytes) => {
                offset = (await store.append(id, offset, bytes)).offset
              })

          if (chunk === null) {
            return new Response('Upload chunk exceeds declared Upload-Length', {
              status: 409,
              headers: baseTusHeaders({ 'Upload-Offset': String(offset) }),
            })
          }

          if (checksumHeader) {
            verifySha256Checksum(checksumHeader, chunk)
          }

          const wasCompleted = existing.completed
          let updated = await store.append(id, offset, chunk)

          if (needsSettling(updated) || (!wasCompleted && updated.offset === updated.length)) {
            updated = await settleUpload(id, request, updated)
          }

          return new Response(null, {
            status: 204,
            headers: baseTusHeaders({
              'Upload-Offset': String(updated.offset),
              'Upload-Expires': new Date(updated.expiresAt).toUTCString(),
            }),
          })
        })
      }

      // DELETE <prefix>/<id>: terminate upload (serialized against concurrent PATCH/finalize)
      if (method === 'DELETE') {
        return await runExclusive(requestLocks, id, async () => {
          const removed = await store.terminate(id)
          unsettled.delete(id)

          if (!removed) {
            return new Response('Upload not found', { status: 404, headers: baseTusHeaders() })
          }

          return new Response(null, { status: 204, headers: baseTusHeaders() })
        })
      }

      return new Response('Method Not Allowed', { status: 405, headers: baseTusHeaders() })
    }
    catch (err) {
      if (err instanceof TusStoreError) {
        return new Response(err.message, {
          status: err.status,
          headers: baseTusHeaders(),
        })
      }

      throw err
    }
  }
}
