import type { MalwareScanResult } from '@stacksjs/malware'
import type { StorageScanOption } from './scan'
import { basename, extname, join } from 'node:path'
import { rememberedVerdict, rememberVerdict, scan as malwareScan } from '@stacksjs/malware'
import { scanUploadBytes } from './scan'

export interface UploadedFileOptions {
  hashName?: boolean
}

export interface StoreOptions {
  /** Malware-scan before writing. Defaults to the `storage` switch in `config/malware.ts`. */
  scan?: StorageScanOption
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
