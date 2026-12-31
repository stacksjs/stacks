import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { assertByteRange, rangeResponseBody } from '../byte-range'
import { extensionForContentType, mimeFromExtension } from '../mime-from-extension'
import { sanitizePresignedDir, sanitizePresignedFilename } from '../path-sanitize'
import {
  type ChecksumOptions,
  createDirectoryListing,
  type DirectoryEntry,
  type DirectoryListing,
  type DirectoryPage,
  type DirectoryPageOptions,
  type FileContents,
  type GetStreamOptions,
  type ListOptions,
  type MimeTypeOptions,
  normalizeExpiryToMilliseconds,
  type PresignedUploadUrl,
  type PresignedUploadUrlOptions,
  type PublicUrlOptions,
  type PutResult,
  type PutStreamOptions,
  type SignedUrlOptions,
  type StatEntry,
  type StorageAdapter,
  type TemporaryUrlOptions,
  Visibility,
} from '../types'

export interface GcsServiceAccountCredentials {
  clientEmail: string
  privateKey: string
  tokenUri?: string
  projectId?: string
}

export interface GcsStorageConfig {
  /** GCS bucket name. */
  bucket: string
  /** Optional object key prefix (all operations are scoped under this prefix). */
  prefix?: string
  /** Service account credentials (JSON key fields). */
  credentials?: GcsServiceAccountCredentials
  /** Pre-minted OAuth2 access token (alternative to service account JWT exchange). */
  accessToken?: string
  /** OAuth2 scope (defaults to `https://www.googleapis.com/auth/devstorage.full_control`). */
  scope?: string
  /** Public base URL override (CDN or custom domain). */
  url?: string
  /** Base GCS API endpoint (defaults to `https://storage.googleapis.com`). */
  endpoint?: string
  /** Injectable `fetch` implementation for offline testing or custom transports. */
  fetch?: typeof globalThis.fetch
}

interface GcsObjectMetadata {
  name: string
  size?: string
  contentType?: string
  updated?: string
  timeCreated?: string
  etag?: string
  md5Hash?: string
  metadata?: Record<string, string>
}

interface GcsListResponse {
  items?: GcsObjectMetadata[]
  prefixes?: string[]
  nextPageToken?: string
}

interface CachedToken {
  accessToken: string
  expiresAtMs: number
}

const DEFAULT_GCS_ENDPOINT = 'https://storage.googleapis.com'
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/devstorage.full_control'
const MAX_V4_EXPIRY_SECONDS = 7 * 24 * 60 * 60

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '')
  const buf = Buffer.from(cleaned, 'base64')
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function encodeObjectPathPreservingSlashes(objectName: string): string {
  return objectName
    .split('/')
    .map(segment => encodeRfc3986(segment))
    .join('/')
}

function formatGcsDateStamp(date: Date): { dateStamp: string, isoTimestamp: string } {
  const yyyy = date.getUTCFullYear().toString().padStart(4, '0')
  const mm = (date.getUTCMonth() + 1).toString().padStart(2, '0')
  const dd = date.getUTCDate().toString().padStart(2, '0')
  const hh = date.getUTCHours().toString().padStart(2, '0')
  const min = date.getUTCMinutes().toString().padStart(2, '0')
  const ss = date.getUTCSeconds().toString().padStart(2, '0')
  return {
    dateStamp: `${yyyy}${mm}${dd}`,
    isoTimestamp: `${yyyy}${mm}${dd}T${hh}${min}${ss}Z`,
  }
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource)
  return Buffer.from(digest).toString('hex')
}

async function contentsToUint8Array(contents: FileContents, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted()

  if (typeof contents === 'string') {
    return new TextEncoder().encode(contents)
  }

  if (contents instanceof Uint8Array) {
    return new Uint8Array(contents)
  }

  const stream = contents as unknown as { getReader?: ReadableStream['getReader'] }
  if (typeof stream.getReader !== 'function') {
    throw new TypeError('[storage/gcs] contents must be a string, Uint8Array, Buffer, or web ReadableStream')
  }

  const reader = (contents as ReadableStream<Uint8Array>).getReader()
  const chunks: Uint8Array[] = []

  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break

      if (value) chunks.push(new Uint8Array(value))
    }
  }
  finally {
    reader.releaseLock()
  }

  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }

  return out
}

/**
 * Native Google Cloud Storage adapter speaking the GCS JSON API v1
 * with RS256 Service Account OAuth2 JWT token exchange and V4 Signed URLs.
 */
export class GcsStorageAdapter implements StorageAdapter {
  private readonly bucket: string
  private readonly prefix: string
  private readonly credentials?: GcsServiceAccountCredentials
  private readonly staticAccessToken?: string
  private readonly scope: string
  private readonly publicBaseUrl?: string
  private readonly endpoint: string
  private readonly fetchImpl: typeof globalThis.fetch

  private importedKeyPromise: Promise<CryptoKey> | null = null
  private cachedToken: CachedToken | null = null

  constructor(config: GcsStorageConfig) {
    if (!config.bucket) {
      throw new Error('[storage/gcs] bucket is required')
    }

    this.bucket = config.bucket
    this.prefix = (config.prefix || '').replace(/^\/+/, '').replace(/\/+$/, '')
    this.credentials = config.credentials
    this.staticAccessToken = config.accessToken
    this.scope = config.scope || DEFAULT_SCOPE
    this.publicBaseUrl = config.url?.replace(/\/+$/, '')
    this.endpoint = (config.endpoint || DEFAULT_GCS_ENDPOINT).replace(/\/+$/, '')
    this.fetchImpl = config.fetch || globalThis.fetch
  }

  private normalizePath(path: string): string {
    if (path.includes('\0') || path.includes('\\') || /[\x01-\x1F\x7F]/.test(path)) {
      throw new Error(`[storage/gcs] Invalid path: ${path}`)
    }

    if (path.split('/').includes('..')) {
      throw new Error(`[storage/gcs] Path traversal ("..") is not permitted: ${path}`)
    }

    return path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/+/g, '/')
  }

  private toObjectName(path: string): string {
    const clean = this.normalizePath(path)
    if (!this.prefix) return clean

    return clean ? `${this.prefix}/${clean}` : this.prefix
  }

  private fromObjectName(objectName: string): string {
    const clean = this.normalizePath(objectName)
    if (!this.prefix) return clean
    if (clean === this.prefix) return ''

    if (clean.startsWith(`${this.prefix}/`)) {
      return clean.slice(this.prefix.length + 1)
    }

    return clean
  }

  private tokenExchangePromise?: Promise<string>
  private readonly requestTimeoutMs = 30_000

  private async importPrivateKey(): Promise<CryptoKey> {
    if (!this.credentials?.privateKey) {
      throw new Error('[storage/gcs] Service account privateKey is required for RS256 signing')
    }

    if (!this.importedKeyPromise) {
      this.importedKeyPromise = Promise.resolve().then(() => {
        const keyData = pemToArrayBuffer(this.credentials!.privateKey)
        return crypto.subtle.importKey(
          'pkcs8',
          keyData,
          { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
          false,
          ['sign'],
        )
      }).catch((err) => {
        // Never cache a failed import promise permanently
        this.importedKeyPromise = null
        throw err
      })
    }
    return this.importedKeyPromise
  }

  private async signRsaSha256(data: string): Promise<Uint8Array> {
    const key = await this.importPrivateKey()
    const sig = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      key,
      new TextEncoder().encode(data),
    )
    return new Uint8Array(sig)
  }

  /**
   * Obtain an OAuth2 Bearer access token via RS256 JWT assertion exchange
   * (cached until 60 seconds prior to expiry, coalescing concurrent refreshes).
   */
  async getAccessToken(): Promise<string> {
    if (this.staticAccessToken) {
      return this.staticAccessToken
    }

    const nowMs = Date.now()
    if (this.cachedToken && this.cachedToken.expiresAtMs - 60_000 > nowMs) {
      return this.cachedToken.accessToken
    }

    if (this.tokenExchangePromise) {
      return this.tokenExchangePromise
    }

    if (!this.credentials?.clientEmail || !this.credentials?.privateKey) {
      throw new Error('[storage/gcs] credentials.clientEmail and credentials.privateKey (or accessToken) are required')
    }

    this.tokenExchangePromise = (async () => {
      const tokenUri = this.credentials!.tokenUri || DEFAULT_TOKEN_URI
      const nowSec = Math.floor(nowMs / 1000)
      const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
      const claims = base64UrlEncode(JSON.stringify({
        iss: this.credentials!.clientEmail,
        scope: this.scope,
        aud: tokenUri,
        iat: nowSec,
        exp: nowSec + 3600,
      }))
      const signingInput = `${header}.${claims}`
      const signature = base64UrlEncode(await this.signRsaSha256(signingInput))
      const assertion = `${signingInput}.${signature}`

      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      })

      const res = await this.fetchWithTimeout(tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      })

      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`[storage/gcs] OAuth2 token exchange failed (${res.status}): ${text}`)
      }

      const json = await res.json() as { access_token?: string, expires_in?: number }
      if (!json.access_token) {
        throw new Error('[storage/gcs] OAuth2 token response missing access_token')
      }

      this.cachedToken = {
        accessToken: json.access_token,
        expiresAtMs: nowMs + (json.expires_in ?? 3600) * 1000,
      }

      return json.access_token
    })().finally(() => {
      this.tokenExchangePromise = undefined
    })

    return this.tokenExchangePromise
  }

  private async fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`GCS request timed out after ${this.requestTimeoutMs}ms`, 'TimeoutError'))
    }, this.requestTimeoutMs)
    const externalSignal = init.signal
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason)
    }

    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer)
        controller.abort(externalSignal.reason)
      }
      else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal })
    }
    finally {
      // Clear connect/header timer once response headers arrive so streaming downloads are never killed mid-body
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }

  private async gcsRequest(
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const token = await this.getAccessToken()
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    return this.fetchWithTimeout(url, { ...init, headers })
  }

  private objectApiUrl(objectName: string, query?: Record<string, string>): string {
    const encodedBucket = encodeURIComponent(this.bucket)
    const encodedObject = encodeURIComponent(objectName)
    const base = `${this.endpoint}/storage/v1/b/${encodedBucket}/o/${encodedObject}`
    if (!query || Object.keys(query).length === 0) return base

    const qs = new URLSearchParams(query).toString()
    return `${base}?${qs}`
  }

  async write(path: string, contents: FileContents): Promise<PutResult> {
    const normalized = this.normalizePath(path)
    const objectName = this.toObjectName(normalized)
    const data = await contentsToUint8Array(contents)
    const contentType = mimeFromExtension(normalized)

    const uploadUrl = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`
    const res = await this.gcsRequest(uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(data.byteLength),
      },
      body: data as BodyInit,
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to write '${path}' (${res.status}): ${errText}`)
    }

    const meta = await res.json().catch(() => ({})) as GcsObjectMetadata
    return {
      path: normalized,
      size: meta.size ? Number(meta.size) : data.byteLength,
      contentType: meta.contentType || contentType,
      lastModified: meta.updated ? Date.parse(meta.updated) : Date.now(),
      etag: meta.etag,
    }
  }

  async read(path: string): Promise<Uint8Array> {
    return this.readToUint8Array(path)
  }

  async readToUint8Array(path: string): Promise<Uint8Array> {
    const objectName = this.toObjectName(path)
    const res = await this.gcsRequest(this.objectApiUrl(objectName, { alt: 'media' }), {
      method: 'GET',
    })

    if (res.status === 404) {
      throw new Error(`File not found: ${path}`)
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to read '${path}' (${res.status}): ${errText}`)
    }

    return new Uint8Array(await res.arrayBuffer())
  }

  async readToString(path: string): Promise<string> {
    const bytes = await this.readToUint8Array(path)
    return new TextDecoder().decode(bytes)
  }

  async readToBuffer(path: string): Promise<Buffer> {
    const bytes = await this.readToUint8Array(path)
    return Buffer.from(bytes)
  }

  async getStream(path: string, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    const objectName = this.toObjectName(path)
    const res = await this.gcsRequest(this.objectApiUrl(objectName, { alt: 'media' }), {
      method: 'GET',
      signal: options?.signal,
    })

    if (res.status === 404) {
      throw new Error(`File not found: ${path}`)
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to stream '${path}' (${res.status}): ${errText}`)
    }

    if (res.body) {
      return res.body as ReadableStream<Uint8Array>
    }

    const bytes = new Uint8Array(await res.arrayBuffer())
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
  }

  async getRange(path: string, start: number, end?: number, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    assertByteRange(path, start, end)
    const res = await this.gcsRequest(this.objectApiUrl(this.toObjectName(path), { alt: 'media' }), {
      method: 'GET',
      headers: { Range: `bytes=${start}-${end ?? ''}` },
      signal: options?.signal,
    })
    if (res.status === 404)
      throw new Error(`File not found: ${path}`)

    return rangeResponseBody(res, path, start, end)
  }

  async putStream(path: string, stream: ReadableStream<Uint8Array>, options?: PutStreamOptions): Promise<PutResult> {
    const data = await contentsToUint8Array(stream, options?.signal)
    const normalized = this.normalizePath(path)
    const objectName = this.toObjectName(normalized)
    const contentType = options?.contentType || mimeFromExtension(normalized)

    const uploadUrl = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`
    const res = await this.gcsRequest(uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(data.byteLength),
      },
      body: data as BodyInit,
      signal: options?.signal,
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to stream write '${path}' (${res.status}): ${errText}`)
    }

    const meta = await res.json().catch(() => ({})) as GcsObjectMetadata
    return {
      path: normalized,
      size: meta.size ? Number(meta.size) : data.byteLength,
      contentType: meta.contentType || contentType,
      lastModified: meta.updated ? Date.parse(meta.updated) : Date.now(),
      etag: meta.etag,
    }
  }

  async deleteFile(path: string): Promise<void> {
    const objectName = this.toObjectName(path)
    const res = await this.gcsRequest(this.objectApiUrl(objectName), { method: 'DELETE' })
    if (res.status === 404) return

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to delete '${path}' (${res.status}): ${errText}`)
    }
  }

  async deleteDirectory(path: string): Promise<void> {
    const filePaths: string[] = []

    for await (const entry of this.list(path, { deep: true })) {
      if (entry.type === 'file') {
        filePaths.push(entry.path)
      }
    }
    // Delete files with bounded concurrency instead of sequential N+1 round-trips
    const DELETE_CONCURRENCY = 16

    for (let i = 0; i < filePaths.length; i += DELETE_CONCURRENCY) {
      await Promise.all(filePaths.slice(i, i + DELETE_CONCURRENCY).map(p => this.deleteFile(p)))
    }
    // Also attempt removing a folder marker object if present
    const normalized = this.normalizePath(path)

    if (normalized) {
      const markerName = `${this.toObjectName(normalized)}/`
      const res = await this.gcsRequest(this.objectApiUrl(markerName), { method: 'DELETE' })

      if (!res.ok && res.status !== 404) {
        const errText = await res.text().catch(() => '')
        throw new Error(`[storage/gcs] Failed to delete directory marker '${path}' (${res.status}): ${errText}`)
      }
    }
  }

  async createDirectory(path: string): Promise<void> {
    const normalized = this.normalizePath(path)
    if (!normalized) return

    const markerName = `${this.toObjectName(normalized)}/`
    const uploadUrl = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?uploadType=media&name=${encodeURIComponent(markerName)}`
    const res = await this.gcsRequest(uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-directory',
        'Content-Length': '0',
      },
      body: new Uint8Array(0),
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to create directory '${path}' (${res.status}): ${errText}`)
    }
  }

  async copyFile(from: string, to: string): Promise<void> {
    const srcName = this.toObjectName(from)
    const dstName = this.toObjectName(to)
    if (srcName === dstName) return

    const url = `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(srcName)}/copyTo/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(dstName)}`
    const res = await this.gcsRequest(url, { method: 'POST' })
    if (res.status === 404) {
      throw new Error(`Source file not found: ${from}`)
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to copy '${from}' to '${to}' (${res.status}): ${errText}`)
    }
  }

  async moveFile(from: string, to: string): Promise<void> {
    const srcName = this.toObjectName(from)
    const dstName = this.toObjectName(to)
    if (srcName === dstName) return

    await this.copyFile(from, to)
    await this.deleteFile(from)
  }

  private async fetchMetadata(path: string): Promise<GcsObjectMetadata | null> {
    const objectName = this.toObjectName(path)
    const res = await this.gcsRequest(this.objectApiUrl(objectName), { method: 'GET' })
    if (res.status === 404) return null

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to stat '${path}' (${res.status}): ${errText}`)
    }

    return await res.json() as GcsObjectMetadata
  }

  async stat(path: string): Promise<StatEntry> {
    const normalized = this.normalizePath(path)
    const meta = await this.fetchMetadata(normalized)
    if (!meta) {
      throw new Error(`File not found: ${path}`)
    }

    return {
      path: normalized,
      type: meta.name.endsWith('/') ? 'directory' : 'file',
      visibility: Visibility.PRIVATE,
      size: meta.size ? Number(meta.size) : 0,
      lastModified: meta.updated ? Date.parse(meta.updated) : (meta.timeCreated ? Date.parse(meta.timeCreated) : Date.now()),
      mimeType: meta.contentType || mimeFromExtension(normalized),
      metadata: {
        etag: meta.etag,
        md5Hash: meta.md5Hash,
        ...meta.metadata,
      },
    }
  }

  async listPage(path: string, options: DirectoryPageOptions = {}): Promise<DirectoryPage> {
    const normalized = this.normalizePath(path)
    const fullPrefix = this.toObjectName(normalized)
    const queryPrefix = fullPrefix ? `${fullPrefix}/` : ''

    const params = new URLSearchParams()
    if (queryPrefix) params.set('prefix', queryPrefix)
    params.set('delimiter', '/')
    if (options.limit) params.set('maxResults', String(options.limit))
    if (options.cursor) params.set('pageToken', options.cursor)

    const url = `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${params.toString()}`
    const res = await this.gcsRequest(url, { method: 'GET' })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to list '${path}' (${res.status}): ${errText}`)
    }

    const body = await res.json() as GcsListResponse
    const entries: DirectoryEntry[] = []

    for (const dirPrefix of body.prefixes ?? []) {
      const rel = this.fromObjectName(dirPrefix)
      if (rel) entries.push({ path: rel, type: 'directory' })
    }

    for (const item of body.items ?? []) {
      if (item.name === queryPrefix || item.name.endsWith('/')) continue

      const rel = this.fromObjectName(item.name)
      if (rel) entries.push({ path: rel, type: 'file' })
    }

    return {
      entries,
      nextCursor: body.nextPageToken ?? null,
    }
  }

  list(path: string, options?: ListOptions): DirectoryListing {
    const deep = options?.deep ?? false
    const normalized = this.normalizePath(path)
    const fullPrefix = this.toObjectName(normalized)
    const queryPrefix = fullPrefix ? `${fullPrefix}/` : ''

    const self = this

    async function* iterate(): AsyncGenerator<DirectoryEntry> {
      let pageToken: string | undefined

      do {
        const params = new URLSearchParams()
        if (queryPrefix) params.set('prefix', queryPrefix)
        if (!deep) params.set('delimiter', '/')
        if (pageToken) params.set('pageToken', pageToken)

        const url = `${self.endpoint}/storage/v1/b/${encodeURIComponent(self.bucket)}/o?${params.toString()}`
        const res = await self.gcsRequest(url, { method: 'GET' })

        if (!res.ok) {
          const errText = await res.text().catch(() => '')
          throw new Error(`[storage/gcs] Failed to list '${path}' (${res.status}): ${errText}`)
        }

        const body = await res.json() as GcsListResponse

        for (const dirPrefix of body.prefixes ?? []) {
          const rel = self.fromObjectName(dirPrefix)
          if (rel) yield { path: rel, type: 'directory' }
        }

        for (const item of body.items ?? []) {
          if (item.name === queryPrefix || item.name.endsWith('/')) continue

          const rel = self.fromObjectName(item.name)
          if (rel) yield { path: rel, type: 'file' }
        }

        pageToken = body.nextPageToken
      } while (pageToken)
    }

    return {
      [Symbol.asyncIterator]: () => iterate(),
    }
  }

  async changeVisibility(path: string, visibility: Visibility): Promise<void> {
    const objectName = this.toObjectName(path)
    const aclBase = `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(objectName)}/acl`

    if (visibility === Visibility.PUBLIC) {
      const res = await this.gcsRequest(aclBase, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity: 'allUsers', role: 'READER' }),
      })

      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        throw new Error(`[storage/gcs] Failed to make '${path}' public (${res.status}): ${errText}`)
      }
    }
    else {
      const res = await this.gcsRequest(`${aclBase}/allUsers`, { method: 'DELETE' })

      if (!res.ok && res.status !== 404) {
        const errText = await res.text().catch(() => '')
        throw new Error(`[storage/gcs] Failed to make '${path}' private (${res.status}): ${errText}`)
      }
    }
  }

  async visibility(path: string): Promise<Visibility> {
    const objectName = this.toObjectName(path)
    const aclUrl = `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(objectName)}/acl/allUsers`
    const res = await this.gcsRequest(aclUrl, { method: 'GET' })
    if (res.status === 404) return Visibility.PRIVATE

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`[storage/gcs] Failed to check visibility for '${path}' (${res.status}): ${errText}`)
    }

    return Visibility.PUBLIC
  }

  async fileExists(path: string): Promise<boolean> {
    const meta = await this.fetchMetadata(path)
    return meta !== null && !meta.name.endsWith('/')
  }

  async directoryExists(path: string): Promise<boolean> {
    const normalized = this.normalizePath(path)
    if (!normalized) return true

    const page = await this.listPage(normalized, { limit: 1 })
    if (page.entries.length > 0) return true

    const markerName = `${this.toObjectName(normalized)}/`
    const res = await this.gcsRequest(this.objectApiUrl(markerName), { method: 'GET' })
    return res.ok
  }

  async publicUrl(path: string, options?: PublicUrlOptions): Promise<string> {
    const objectName = this.toObjectName(path)
    const encodedPath = encodeObjectPathPreservingSlashes(objectName)

    if (options?.domain) {
      const base = options.domain.replace(/\/+$/, '')
      return `${base}/${encodedPath}`
    }

    if (this.publicBaseUrl) {
      return `${this.publicBaseUrl}/${encodedPath}`
    }

    return `${this.endpoint}/${encodeURIComponent(this.bucket)}/${encodedPath}`
  }

  /**
   * Generate a Google Cloud Storage V4 Signed URL (GOOG4-RSA-SHA256).
   */
  async createV4SignedUrl(options: {
    objectName: string
    method: 'GET' | 'PUT' | 'HEAD' | 'DELETE'
    expiresInSeconds: number
    contentType?: string
    now?: Date
  }): Promise<string> {

    if (!this.credentials?.clientEmail || !this.credentials?.privateKey) {
      throw new Error('[storage/gcs] Service account credentials are required to generate V4 signed URLs')
    }

    const expires = Math.max(1, Math.min(Math.round(options.expiresInSeconds), MAX_V4_EXPIRY_SECONDS))
    const now = options.now ?? new Date()
    const { dateStamp, isoTimestamp } = formatGcsDateStamp(now)
    const credentialScope = `${dateStamp}/auto/storage/goog4_request`
    const credential = `${this.credentials.clientEmail}/${credentialScope}`

    const endpointUrl = new URL(this.endpoint)
    const host = endpointUrl.host
    const canonicalUri = `/${encodeURIComponent(this.bucket)}/${encodeObjectPathPreservingSlashes(options.objectName)}`

    const headerMap: Record<string, string> = { host }

    if (options.contentType !== undefined) {
      if (/[\r\n\0]/.test(options.contentType))
        throw new Error('[storage/gcs] signed URL contentType must not contain CR, LF, or null bytes')

      const normalizedType = options.contentType.trim().replace(/[ \t]+/g, ' ')
      if (!normalizedType)
        throw new Error('[storage/gcs] signed URL contentType must not be empty')

      headerMap['content-type'] = normalizedType
    }

    const sortedHeaderKeys = Object.keys(headerMap).sort()
    const signedHeaders = sortedHeaderKeys.join(';')
    const canonicalHeaders = sortedHeaderKeys.map(k => `${k}:${headerMap[k]}\n`).join('')

    const queryPairs: Array<[string, string]> = [
      ['X-Goog-Algorithm', 'GOOG4-RSA-SHA256'],
      ['X-Goog-Credential', credential],
      ['X-Goog-Date', isoTimestamp],
      ['X-Goog-Expires', String(expires)],
      ['X-Goog-SignedHeaders', signedHeaders],
    ]
    queryPairs.sort((a, b) => a[0].localeCompare(b[0]))
    const canonicalQueryString = queryPairs
      .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
      .join('&')

    const canonicalRequest = [
      options.method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      'UNSIGNED-PAYLOAD',
    ].join('\n')

    const hashedCanonicalRequest = await sha256Hex(canonicalRequest)
    const stringToSign = [
      'GOOG4-RSA-SHA256',
      isoTimestamp,
      credentialScope,
      hashedCanonicalRequest,
    ].join('\n')

    const signatureBytes = await this.signRsaSha256(stringToSign)
    const signatureHex = Buffer.from(signatureBytes).toString('hex')

    return `${this.endpoint}${canonicalUri}?${canonicalQueryString}&X-Goog-Signature=${signatureHex}`
  }

  async signedUrl(path: string, options: SignedUrlOptions): Promise<string> {
    const expiresMs = normalizeExpiryToMilliseconds(options.expiresIn)
    const expiresSeconds = Math.max(1, Math.round(expiresMs / 1000))
    return this.createV4SignedUrl({
      objectName: this.toObjectName(path),
      method: 'GET',
      expiresInSeconds: expiresSeconds,
    })
  }

  async temporaryUrl(path: string, options: TemporaryUrlOptions): Promise<string> {
    return this.signedUrl(path, { expiresIn: options.expiresIn })
  }

  async presignedUploadUrl(options: PresignedUploadUrlOptions): Promise<PresignedUploadUrl> {
    const ext = extensionForContentType(options.contentType) || '.bin'
    const safeFilename = options.filename !== undefined
      ? sanitizePresignedFilename(options.filename)
      : `${randomUUID()}${ext}`
    const safeDir = sanitizePresignedDir(options.dir)
    const relPath = safeDir ? `${safeDir}/${safeFilename}` : safeFilename
    const objectName = this.toObjectName(relPath)

    const url = await this.createV4SignedUrl({
      objectName,
      method: 'PUT',
      expiresInSeconds: options.expiresIn,
      contentType: options.contentType,
    })

    return {
      url,
      path: relPath,
      key: objectName,
      contentType: options.contentType,
      maxBytes: options.maxBytes,
    }
  }

  async checksum(path: string, options?: ChecksumOptions): Promise<string> {
    const algo = options?.algorithm || 'sha256'
    const stream = await this.getStream(path)
    const hasher = createHash(algo)
    const reader = stream.getReader()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        if (value) hasher.update(value)
      }
    }
    finally {
      reader.releaseLock()
    }

    return hasher.digest('hex')
  }

  async mimeType(path: string, options?: MimeTypeOptions): Promise<string> {
    if (options?.useExtension) {
      return mimeFromExtension(path)
    }

    const stats = await this.stat(path)
    return stats.mimeType || mimeFromExtension(path)
  }

  async lastModified(path: string): Promise<number> {
    const stats = await this.stat(path)
    return stats.lastModified
  }

  async fileSize(path: string): Promise<number> {
    const stats = await this.stat(path)
    return stats.size
  }

  // Expose helper for testing/inspection
  public clearTokenCache(): void {
    this.cachedToken = null
  }
}

export function createGcsStorage(config: GcsStorageConfig): GcsStorageAdapter {
  return new GcsStorageAdapter(config)
}

export { createDirectoryListing }
