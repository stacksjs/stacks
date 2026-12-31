import type { MalwareScanResult } from '@stacksjs/malware'
import type { StorageScanOption } from './scan'
import { basename, extname, join } from 'node:path'
import { rememberedVerdict, rememberVerdict, scan as malwareScan } from '@stacksjs/malware'
import { detectMimeFromMagicBytes } from './mime-verify'
import { scanUploadBytes } from './scan'

export interface UploadedFileOptions {
  hashName?: boolean
}

export interface StoreOptions {
  /** Malware-scan before writing. Defaults to the `storage` switch in `config/malware.ts`. */
  scan?: StorageScanOption
}

export type FileValidationErrorCode = 'empty' | 'too_large' | 'invalid_mime' | 'invalid_extension' | 'not_image'

export interface FileValidationRules {
  /** Maximum file size in bytes. */
  maxBytes?: number
  /** Maximum file size in kilobytes (1024 bytes). */
  maxKb?: number
  /** Allowed MIME types (supports wildcard categories like `image/*`). Verified against magic bytes when known. */
  mimes?: readonly string[]
  /** Allowed file extensions without leading dot (e.g. `['jpg', 'jpeg', 'png', 'webp']`). */
  extensions?: readonly string[]
  /** Require the file to be a valid image verified by magic bytes (`jpeg`, `png`, `webp`, `gif`, `avif`). */
  image?: boolean
  /** Allow 0-byte files. Defaults to `false`. */
  allowEmpty?: boolean
}

export type FileValidationResult =
  | { ok: true, mime: string, bytes: Uint8Array }
  | { ok: false, code: FileValidationErrorCode, message: string }

export class FileValidationError extends Error {
  readonly code: FileValidationErrorCode
  readonly status = 422

  constructor(code: FileValidationErrorCode, message: string) {
    super(message)
    this.name = 'FileValidationError'
    this.code = code
  }
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])

function mimeMatchesList(mime: string, allowed: readonly string[]): boolean {
  return allowed.some((pattern) => {
    if (pattern.endsWith('/*'))
      return mime.startsWith(`${pattern.slice(0, -2)}/`)

    return mime === pattern
  })
}

const SAFE_EXTENSION_RE = /^[a-z0-9]+$/
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/

export class UploadedFile {
  private _file: File
  private _hash: string | null = null

  constructor(file: File) {
    this._file = file
  }

  /** Get the original file name */
  get name(): string {
    return this._file.name
  }

  /** Get the file extension */
  get extension(): string {
    const raw = extname(this._file.name).slice(1).toLowerCase()
    return SAFE_EXTENSION_RE.test(raw) ? raw : ''
  }

  /** Get the client MIME type */
  get mimeType(): string {
    return this._file.type
  }

  /** Get the file size in bytes */
  get size(): number {
    return this._file.size
  }

  /** Get the underlying File object */
  get file(): File {
    return this._file
  }

  /** Generate a hash-based filename */
  hashName(extension?: string): string {
    // Only the random part is kept, as Laravel does: caching the whole name
    // made `hashName('webp')` after `store()` answer `<hash>.png`.
    this._hash ??= crypto.randomUUID().replace(/-/g, '').slice(0, 32)
    const candidate = extension !== undefined ? extension.replace(/^\.+/, '').toLowerCase() : this.extension
    const ext = SAFE_EXTENSION_RE.test(candidate) ? candidate : ''
    return ext ? `${this._hash}.${ext}` : this._hash
  }

  /** Get the file contents as ArrayBuffer */
  async arrayBuffer(): Promise<ArrayBuffer> {
    return this._file.arrayBuffer()
  }

  /** Get the file contents as Uint8Array */
  async bytes(): Promise<Uint8Array> {
    const buffer = await this._file.arrayBuffer()
    return new Uint8Array(buffer)
  }

  /**
   * Detect the MIME type from magic bytes first (preventing spoofed client
   * Content-Type headers), falling back to the client MIME when no binary
   * signature matches (e.g. JSON, CSV, KML, plain text).
   */
  async detectMimeType(): Promise<string> {
    const contents = await this.bytes()
    return detectMimeFromMagicBytes(contents) ?? (this._file.type || 'application/octet-stream')
  }

  /**
   * Validate size, magic-byte MIME, extension, and image rules without throwing.
   */
  async check(rules: FileValidationRules = {}): Promise<FileValidationResult> {
    if (!rules.allowEmpty && this._file.size === 0)
      return { ok: false, code: 'empty', message: 'The uploaded file is empty.' }

    const maxBytes = rules.maxBytes ?? (rules.maxKb !== undefined ? Math.floor(rules.maxKb * 1024) : undefined)
    if (maxBytes !== undefined && this._file.size > maxBytes)
      return { ok: false, code: 'too_large', message: `The uploaded file exceeds the maximum size of ${maxBytes} bytes.` }

    if (rules.extensions && rules.extensions.length > 0) {
      const normalized = rules.extensions.map(ext => ext.replace(/^\.+/, '').toLowerCase())
      if (!this.extension || !normalized.includes(this.extension))
        return { ok: false, code: 'invalid_extension', message: `File extension .${this.extension || '(none)'} is not allowed.` }
    }

    const bytes = await this.bytes()
    const detected = detectMimeFromMagicBytes(bytes)
    const mime = detected ?? (this._file.type || 'application/octet-stream')

    if (rules.image && (!detected || !IMAGE_MIMES.has(detected)))
      return { ok: false, code: 'not_image', message: 'The uploaded file is not a valid image.' }

    if (rules.mimes && rules.mimes.length > 0) {
      // Binary signatures take precedence over client claims; when a signature
      // is recognized, it must match the allowed list.
      const effectiveMime = detected ?? this._file.type
      if (!effectiveMime || !mimeMatchesList(effectiveMime, rules.mimes))
        return { ok: false, code: 'invalid_mime', message: `File media type ${effectiveMime || 'unknown'} is not allowed.` }
    }

    return { ok: true, mime, bytes }
  }

  /**
   * Validate the uploaded file against Laravel-style rules, throwing a
   * `FileValidationError` (HTTP 422) if any rule fails.
   */
  async validate(rules: FileValidationRules = {}): Promise<{ mime: string, bytes: Uint8Array }> {
    const result = await this.check(rules)
    if (!result.ok)
      throw new FileValidationError(result.code, result.message)
    return { mime: result.mime, bytes: result.bytes }
  }

  /**
   * Validate, malware-scan, and store the uploaded file in one step.
   */
  async storeValidated(
    path: string = '',
    rules: FileValidationRules = {},
    disk: string = 'local',
    options: StoreOptions = {},
  ): Promise<{ path: string, mime: string, size: number }> {
    const { mime, bytes } = await this.validate(rules)
    const safeDir = this.sanitizeDirectory(path)
    const filename = this.hashName()
    const fullPath = safeDir ? join(safeDir, filename) : filename
    await scanUploadBytes(bytes, options.scan, { file: this, originalName: this.name, intendedPath: `${disk}:${fullPath}` })
    const { Storage } = await import('./facade')
    await Storage.disk(disk).write(fullPath, bytes)
    return { path: fullPath, mime, size: bytes.byteLength }
  }

  /** Get the file contents as text */
  async text(): Promise<string> {
    return this._file.text()
  }

  /**
   * Scan the file for malware without storing it, for callers that decide
   * themselves. The verdict is remembered, so a later `store()` or
   * `Storage.put()` of this file does not scan again.
   */
  async scan(): Promise<MalwareScanResult> {
    const remembered = rememberedVerdict(this)
    if (remembered) return remembered

    const result = await malwareScan(this._file)
    rememberVerdict(this, result)
    return result
  }

  /** Scan then write, the one path every store method takes. */
  private async writeTo(disk: string, fullPath: string, options: StoreOptions): Promise<void> {
    const contents = await this.bytes()
    await scanUploadBytes(contents, options.scan, { file: this, originalName: this.name, intendedPath: `${disk}:${fullPath}` })
    const { Storage } = await import('./facade')
    await Storage.disk(disk).write(fullPath, contents)
  }

  /** Check if the file is valid (has size) */
  isValid(): boolean {
    return this._file.size > 0
  }

  private sanitizeDirectory(path: string): string {
    if (!path)
      return ''
    if (CONTROL_CHAR_RE.test(path) || path.includes('..') || path.includes('\\') || path.startsWith('/'))
      throw new Error('Invalid upload directory: path traversal or absolute path detected')

    return path
  }

  /**
   * Store the file to a disk
   * @param path Directory path or full path
   * @param disk Disk name (default: 'local')
   * @returns The stored path
   */
  async store(path: string = '', disk: string = 'local', options: StoreOptions = {}): Promise<string> {
    const safeDir = this.sanitizeDirectory(path)
    const filename = this.hashName()
    const fullPath = safeDir ? join(safeDir, filename) : filename
    await this.writeTo(disk, fullPath, options)
    return fullPath
  }

  /**
   * Store the file with a specific name
   * @param path Directory path
   * @param name Filename (without path)
   * @param disk Disk name (default: 'local')
   * @returns The stored path
   */
  async storeAs(path: string, name: string, disk: string = 'local', options: StoreOptions = {}): Promise<string> {
    const safeDir = this.sanitizeDirectory(path)

    if (!name || name === '.' || name === '..' || CONTROL_CHAR_RE.test(name) || name.includes('..') || name.includes('/') || name.includes('\\')) {
      throw new Error('Invalid filename: path traversal, control characters, or directory separator detected')
    }

    const sanitizedName = basename(name)
    const fullPath = safeDir ? join(safeDir, sanitizedName) : sanitizedName
    await this.writeTo(disk, fullPath, options)
    return fullPath
  }

  /**
   * Store the file publicly (to public disk)
   * @param path Directory path
   * @returns The stored path
   */
  async storePublicly(path: string = '', options: StoreOptions = {}): Promise<string> {
    return this.store(path, 'public', options)
  }

  /**
   * Store the file publicly with a specific name
   * @param path Directory path
   * @param name Filename
   * @returns The stored path
   */
  async storePubliclyAs(path: string, name: string, options: StoreOptions = {}): Promise<string> {
    return this.storeAs(path, name, 'public', options)
  }

  /**
   * Move the file to a new location
   * @param path Full destination path
   * @param disk Disk name
   */
  async move(path: string, disk: string = 'local', options: StoreOptions = {}): Promise<string> {
    const safePath = this.sanitizeDirectory(path)
    if (!safePath || safePath === '.' || safePath.endsWith('/')) {
      throw new Error('Invalid destination path')
    }

    await this.writeTo(disk, safePath, options)
    return safePath
  }

  /** Get the original filename without extension */
  getClientOriginalName(): string {
    return basename(this._file.name, extname(this._file.name))
  }

  /** Get the original extension */
  getClientOriginalExtension(): string {
    return this.extension
  }

  /** Get the client MIME type */
  getClientMimeType(): string {
    return this._file.type
  }

  /** Get human-readable size */
  getSize(): string {
    const bytes = this._file.size
    if (bytes < 1024) return `${bytes} B`
    // Compare the rounded value, so 1,048,575 bytes is 1.00 MB, not 1024.00 KB.
    const units = ['KB', 'MB', 'GB'] as const
    let value = bytes / 1024
    let unit = 0

    while (unit < units.length - 1 && Number(value.toFixed(2)) >= 1024) {
      value /= 1024
      unit++
    }

    return `${value.toFixed(2)} ${units[unit]}`
  }

  /** Check if file matches any of the given MIME types */
  isOneOf(mimeTypes: string[]): boolean {
    return mimeTypes.some(type => {
      if (type.endsWith('/*')) {
        const category = type.slice(0, -2)
        return this._file.type.startsWith(`${category}/`)
      }

      return this._file.type === type
    })
  }

  /** Check if file is an image */
  isImage(): boolean {
    return this._file.type.startsWith('image/')
  }

  /** Check if file is a video */
  isVideo(): boolean {
    return this._file.type.startsWith('video/')
  }

  /** Check if file is audio */
  isAudio(): boolean {
    return this._file.type.startsWith('audio/')
  }

  /** Check if file is a PDF */
  isPdf(): boolean {
    return this._file.type === 'application/pdf'
  }
}

/**
 * Create UploadedFile from native File
 */
export function uploadedFile(file: File): UploadedFile {
  return new UploadedFile(file)
}

/**
 * Create multiple UploadedFiles from native Files
 */
export function uploadedFiles(files: File[]): UploadedFile[] {
  return files.map(f => new UploadedFile(f))
}
