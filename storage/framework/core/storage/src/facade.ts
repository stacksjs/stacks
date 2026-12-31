/**
 * Storage Facade
 *
 * Laravel-style storage management with support for multiple disk drivers.
 * Configure disks via config/storage.ts or environment variables.
 *
 * @example
 * ```ts
 * // Use default disk
 * await Storage.put('file.txt', 'Hello World')
 *
 * // Use specific disk
 * await Storage.disk('s3').put('uploads/file.txt', contents)
 *
 * // Get file from public disk
 * const content = await Storage.disk('public').get('images/logo.png')
 * ```
 */

import { posix, resolve } from 'node:path'
import process from 'node:process'
import { filesystems, app as appConfig } from '@stacksjs/config'
import type { GetStreamOptions, PresignedUploadPolicyOptions, PresignedUploadUrlOptions, PutResult, SignedUrlOptions, StatEntry, StorageAdapter } from './types'
import { AzureBlobStorageAdapter } from './adapters/azure'
import { GcsStorageAdapter } from './adapters/gcs'
import { createLocalStorage, LocalStorageAdapter } from './adapters/local'
import { InMemoryStorageAdapter } from './adapters/memory'
import { S3StorageAdapter } from './adapters/s3'
import { SftpStorageAdapter } from './adapters/sftp'
import { FakeStorageDisk } from './fake'
import { mimeFromExtension } from './mime-from-extension'
import { namedDisks } from './named-disks'
import { parseDiskPath } from './path-sanitize'
import type { MalwareScanResult, MalwareSurface } from '@stacksjs/malware'
import { assertClean, quarantineRoot } from '@stacksjs/malware'
import { putUploadedFile } from './put-file'
import { scanningPutStream, type ScannedPutStreamOptions } from './scan-stream'
import type { StorageScanOption } from './scan'
import { confirmStagedUpload, pruneStagedUploads, stagedPresignedUploadPolicy, stagedPresignedUploadUrl, stagedUploadStatus } from './staged-uploads'
import type { ConfirmUploadResult, StagedUploadPolicy, StagedUploadUrl, UploadStatus } from './staged-uploads'
import type { PutFileOptions, UploadedFileLike } from './put-file'
import type {
  AzureDiskConfig,
  DiskConfig,
  DiskName,
  DiskPathRef,
  FilesystemConfig,
  GcsDiskConfig,
  LocalDiskConfig,
  S3DiskConfig,
  SftpDiskConfig,
} from './types/filesystem'
import { Visibility } from './types'

// =============================================================================
// Configuration Builder
// =============================================================================

/**
 * Build filesystem config from @stacksjs/config
 * Called lazily to ensure config is loaded
 */
function buildConfig(): FilesystemConfig {
  const cwd = process.cwd()
  const rootDir = filesystems.root || cwd
  const s3Config = filesystems.s3
  const appUrl = (appConfig?.url || '').replace(/\/$/, '')

  const config: FilesystemConfig = {
    default: filesystems.driver || 'local',

    disks: {
      // Local disk - private storage
      local: {
        driver: 'local',
        root: resolve(rootDir, 'storage/app'),
        visibility: filesystems.defaultVisibility || 'private',
      },

      // Public disk - web accessible
      public: {
        driver: 'local',
        root: resolve(rootDir, 'public'),
        // This disk writes directly under `<project>/public`, so its URL base
        // is the application origin. `/storage` is only correct for the
        // Laravel-style `storage/app/public` symlink layout, which Stacks does
        // not use for this disk.
        url: appUrl || '/',
        visibility: 'public',
      },

      // Private quarantine disk - holds refused uploads under sha256, never public
      quarantine: {
        driver: 'local',
        root: quarantineRoot(),
        visibility: 'private',
      },
    },
  }

  // Add S3 disk if configured
  if (s3Config?.bucket) {
    config.disks.s3 = {
      driver: 's3',
      bucket: s3Config.bucket,
      region: s3Config.region || 'us-east-1',
      prefix: s3Config.prefix,
      endpoint: s3Config.endpoint,
      url: filesystems.publicUrl?.domain,
      // The configured value wins; `!!endpoint` is only the default.
      //
      // `s3.usePathStyleEndpoint` is documented on `FilesystemsConfig` and was
      // never read here, so setting it had no effect and every custom endpoint
      // got path-style forced on it. That is right for Hetzner and MinIO and
      // wrong for Filebase, R2 and GCS - and it made the two ways of
      // configuring one provider disagree: `filebaseDisk()` leaves the flag
      // unset (virtual-hosted), while the same provider configured through
      // `config/filesystems.ts` got path-style (stacksjs/stacks#266).
      usePathStyleEndpoint: s3Config.usePathStyleEndpoint ?? !!s3Config.endpoint,
      visibility: filesystems.defaultVisibility || 'private',
      credentials: s3Config.credentials
        ? { key: s3Config.credentials.accessKeyId, secret: s3Config.credentials.secretAccessKey }
        : undefined,
    }
  }

  // The app's own disks last, so one it names `s3` or `public` is the one it gets.
  Object.assign(config.disks, namedDisks(filesystems.disks, { root: rootDir, visibility: filesystems.defaultVisibility }))

  return config
}

// =============================================================================
// Storage Manager
// =============================================================================

/** Whether two storage-relative paths name the same object: `a/./b` and `a//b` are `a/b`. */
function sameStoragePath(a: string, b: string): boolean {
  return posix.normalize(a.replace(/\\/g, '/')) === posix.normalize(b.replace(/\\/g, '/'))
}

class StorageManager {
  private _config: FilesystemConfig | null = null
  private disks: Map<string, StorageAdapter> = new Map()
  private customConfig: Partial<FilesystemConfig> | null = null
  private fakedDisks: Map<string, FakeStorageDisk> = new Map()
  private savedDisks: Map<string, StorageAdapter | undefined> = new Map()

  /**
   * Get config lazily to ensure env vars are loaded
   */
  private get config(): FilesystemConfig {
    if (!this._config) {
      const builtConfig = buildConfig()
      this._config = this.customConfig
        ? {
            default: this.customConfig.default || builtConfig.default,
            disks: { ...builtConfig.disks, ...this.customConfig.disks },
          }
        : builtConfig
    }

    return this._config
  }

  /**
   * Initialize with custom config (optional)
   * Call this early if you need to override env-based config
   */
  init(config: Partial<FilesystemConfig>): this {
    this.customConfig = config
    this._config = null // Reset so it rebuilds on next access
    this.disks.clear()
    return this
  }

  /**
   * Get a disk instance by name. The `name` autocompletes to the keys
   * of an augmented `KnownDisks` interface (stacksjs/stacks#1924) while
   * still accepting any string for unregistered disks.
   */
  disk(name?: DiskName): StorageAdapter {
    const diskName = name || this.config.default

    // Return cached disk
    if (this.disks.has(diskName)) {
      return this.disks.get(diskName)!
    }

    const diskConfig = this.config.disks[diskName]

    if (!diskConfig) {
      const available = Object.keys(this.config.disks).join(', ')

      /*
       * The s3 case is called out by name because it is the one that reads as a
       * bug in the caller rather than in configuration: `s3` is a legal value
       * for `filesystems.driver`, and the disk is built only when a bucket is
       * set - so asking for it without one produced "not configured" about a
       * disk the config plainly names.
       */
      const hint = diskName === 's3'
        ? ' Set `filesystems.s3.bucket` in config/filesystems.ts - the s3 disk is only built once a bucket is configured.'
        : name === undefined
          ? ' This is the DEFAULT disk, from `filesystems.driver`; it has to name one of the disks above.'
          : ''

      throw new Error(`Disk [${diskName}] is not configured. Available: ${available}.${hint}`)
    }

    const adapter = this.createAdapter(diskName, diskConfig)
    this.disks.set(diskName, adapter)

    return adapter
  }

  /**
   * Create a storage adapter from config
   */
  private createAdapter(name: string, config: DiskConfig): StorageAdapter {
    switch (config.driver) {
      case 'local':
        return this.createLocalAdapter(name, config)
      case 's3':
        return this.createS3Adapter(name, config)
      case 'azure':
        return this.createAzureAdapter(config)
      case 'gcs':
        return this.createGcsAdapter(config)
      case 'sftp':
        return this.createSftpAdapter(config)
      default:
        throw new Error(`Unsupported driver: ${(config as { driver?: unknown }).driver}`)
    }
  }

  private createLocalAdapter(name: string, config: LocalDiskConfig): StorageAdapter {
    return createLocalStorage({ root: config.root, url: config.url, disk: name })
  }

  private createS3Adapter(_name: string, config: S3DiskConfig): StorageAdapter {
    // Pass `null` — the adapter builds its S3 client lazily from the region,
    // so `@stacksjs/ts-cloud` is not loaded until an S3 disk is actually used.
    // The constructed adapter is cached per disk name in `this.disks`.
    return new S3StorageAdapter(null, {
      bucket: config.bucket,
      region: config.region,
      prefix: config.prefix,
      endpoint: config.endpoint,
      usePathStyleEndpoint: config.usePathStyleEndpoint,
      // The disk's public base URL. Required for `publicUrl()` on any
      // S3-compatible provider, since the AWS host is only right for AWS
      // (stacksjs/stacks#1896).
      url: config.url,
      // S3DiskConfig uses { key, secret }; the adapter/ts-cloud client use
      // { accessKeyId, secretAccessKey }. Map so S3-compatible providers whose
      // keys aren't in the AWS env chain still authenticate (stacksjs/stacks#1897).
      credentials: config.credentials
        ? { accessKeyId: config.credentials.key, secretAccessKey: config.credentials.secret }
        : undefined,
    })
  }

  /**
   * Build the Azure disk (stacksjs/stacks#1896).
   *
   * The adapter has no lazy-client dance like the S3 one: it speaks the blob
   * REST API over `fetch`, so there is no SDK to keep off the boot graph.
   */
  private createAzureAdapter(config: AzureDiskConfig): StorageAdapter {
    return new AzureBlobStorageAdapter({
      account: config.account,
      accountKey: config.accountKey,
      sasToken: config.sasToken,
      container: config.container,
      prefix: config.prefix,
      url: config.url,
      endpoint: config.endpoint,
    })
  }

  private createGcsAdapter(config: GcsDiskConfig): StorageAdapter {
    return new GcsStorageAdapter({
      bucket: config.bucket,
      prefix: config.prefix,
      credentials: config.credentials,
      accessToken: config.accessToken,
      url: config.url,
      endpoint: config.endpoint,
    })
  }

  private createSftpAdapter(config: SftpDiskConfig): StorageAdapter {
    return new SftpStorageAdapter({
      host: config.host,
      port: config.port,
      username: config.username,
      privateKeyPath: config.privateKeyPath,
      root: config.root,
      prefix: config.prefix,
      url: config.url,
      strictHostKeyChecking: config.strictHostKeyChecking,
      visibility: config.visibility === 'public' ? Visibility.PUBLIC : Visibility.PRIVATE,
    })
  }

  // ===========================================================================
  // Testing / Fake Disks
  // ===========================================================================

  /**
   * Swap a named disk (or the default disk) with a fresh, isolated in-memory
   * {@link FakeStorageDisk}. Calling `fake()` again for the same disk replaces
   * it with an empty fake disk so each test starts cleanly.
   */
  fake(disk?: DiskName): FakeStorageDisk {
    const diskName = disk || this.config.default

    if (!this.fakedDisks.has(diskName)) {
      this.savedDisks.set(diskName, this.disks.get(diskName))
    }

    const fakeDisk = new FakeStorageDisk()
    this.fakedDisks.set(diskName, fakeDisk)
    this.disks.set(diskName, fakeDisk)
    return fakeDisk
  }

  /**
   * Swap a named disk (or the default disk) with an in-memory
   * {@link FakeStorageDisk} that persists across repeated `persistentFake()`
   * calls until `restore()` is invoked.
   */
  persistentFake(disk?: DiskName): FakeStorageDisk {
    const diskName = disk || this.config.default
    const existing = this.fakedDisks.get(diskName)

    if (existing) {
      this.disks.set(diskName, existing)
      return existing
    }

    this.savedDisks.set(diskName, this.disks.get(diskName))
    const fakeDisk = new FakeStorageDisk()
    this.fakedDisks.set(diskName, fakeDisk)
    this.disks.set(diskName, fakeDisk)
    return fakeDisk
  }

  /**
   * Restore a previously faked disk (or all faked disks when `disk` is omitted).
   */
  restore(disk?: DiskName): this {
    if (disk) {
      if (this.fakedDisks.has(disk)) {
        const previous = this.savedDisks.get(disk)

        if (previous) {
          this.disks.set(disk, previous)
        }
        else {
          this.disks.delete(disk)
        }

        this.fakedDisks.delete(disk)
        this.savedDisks.delete(disk)
      }

      return this
    }

    for (const [name] of this.fakedDisks) {
      const previous = this.savedDisks.get(name)

      if (previous) {
        this.disks.set(name, previous)
      }
      else {
        this.disks.delete(name)
      }
    }

    this.fakedDisks.clear()
    this.savedDisks.clear()
    return this
  }

  // ===========================================================================
  // Convenience Methods
  // ===========================================================================

  /**
   * Write contents to the default disk at the given path. The original
   * low-level overload — `Storage.put('logs/today.txt', text)` — stays
   * as-is for code that already has a path + bytes.
   */
  async put(path: string, contents: string | Uint8Array | Buffer): Promise<PutResult>
  /**
   * Write an `UploadedFile` (typically `req.file('avatar')` or one entry
   * from `req.files`) to a disk and return both the storage path and the
   * resulting public URL. Derives a safe filename so callers don't have
   * to write the same uuid + extension boilerplate in every upload
   * action. See stacksjs/stacks#1856.
   *
   * @example
   * ```ts
   * const file = req.file('avatar')!
   * const { path, url, size, etag } = await Storage.put(file, { disk: 'public', dir: 'avatars' })
   * await db.updateTable('users').set({ avatar: url, avatar_size: size }).where('id', '=', userId).execute()
   * ```
   */
  async put(file: UploadedFileLike, opts?: PutFileOptions): Promise<PutResult & { url: string, scan?: MalwareScanResult }>
  async put(
    pathOrFile: string | UploadedFileLike,
    contentsOrOpts?: string | Uint8Array | Buffer | PutFileOptions,
  ): Promise<PutResult | (PutResult & { url: string, scan?: MalwareScanResult })> {
    if (typeof pathOrFile === 'string') {
      // `write()` now returns PutResult with size/lastModified/contentType
      // captured at the adapter (stacksjs/stacks#1888 S-8) — callers
      // that want to record metadata against a domain model no longer
      // need a follow-up `stat()` round-trip.
      return this.disk().write(pathOrFile, contentsOrOpts as string | Uint8Array | Buffer)
    }
    const opts = (contentsOrOpts as PutFileOptions | undefined) ?? {}
    return putUploadedFile(this, pathOrFile, opts)
  }

  /**
   * Return the full {@link StatEntry} for a file (size, mime,
   * lastModified, visibility, etc.) — convenience wrapper around the
   * existing per-adapter `stat()`. Use this for callers that need
   * multiple pieces of metadata in one round-trip; the granular
   * `size()` / `mimeType()` / `lastModified()` helpers stay for code
   * that just wants one field.
   *
   * stacksjs/stacks#1888 S-8.
   */
  async stat(path: string): Promise<StatEntry> {
    return this.disk().stat(path)
  }

  /**
   * Read a file as a web-standard `ReadableStream<Uint8Array>`
   * (stacksjs/stacks#1886). Use this when the file might be too
   * large to fit in memory — local / bun adapters stream from disk
   * chunk-by-chunk; S3 currently buffers (single chunk) pending
   * upstream chunked-read support.
   *
   * @example
   * ```ts
   * const stream = await Storage.getStream('exports/big.csv')
   * for await (const chunk of stream) {
   *   // process bytes
   * }
   * ```
   */
  async getStream(path: string, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    const adapter = this.disk()
    if (typeof adapter.getStream !== 'function') {
      throw new Error(`[storage] disk '${this.config.default}' does not support getStream - adapter is missing the optional method`)
    }

    return adapter.getStream(path, options)
  }

  /**
   * Stream a `ReadableStream<Uint8Array>` into the configured
   * disk (stacksjs/stacks#1886). S3 automatically uses multipart
   * upload for streams larger than `options.partSize` (default 5
   * MiB), so files up to 5 TB work without buffering the whole
   * body in memory.
   *
   * @example
   * ```ts
   * // Pipe a fetch response straight to S3
   * const res = await fetch(remoteUrl)
   * if (res.body)
   *   await Storage.putStream('imports/data.csv', res.body)
   *
   * // Cross-disk pipe (combines #1888 with this PR)
   * const src = await Storage.disk('local').getStream('big.csv')
   * await Storage.disk('s3').putStream('archive/big.csv', src, {
   *   partSize: 10 * 1024 * 1024, // 10 MiB parts for big files
   * })
   * ```
   *
   * The stream is malware-scanned on the way in (stacksjs/stacks#3325):
   * it lands under `.scanning/` and moves to `path` only on a clean
   * verdict. `scan: false` skips that; `disk` picks a disk other than the
   * default. `Storage.disk(name).putStream()` talks to the adapter directly
   * and does not scan.
   */
  async putStream(path: string, stream: ReadableStream<Uint8Array>, options?: ScannedPutStreamOptions & { disk?: DiskName }): Promise<PutResult> {
    const { disk, ...rest } = options ?? {}
    const name = disk ?? this.config.default
    const adapter = this.disk(name)
    if (typeof adapter.putStream !== 'function') {
      throw new Error(`[storage] disk '${name}' does not support putStream - adapter is missing the optional method`)
    }

    return scanningPutStream(adapter, path, stream, rest, { disk: name })
  }

  /**
   * Copy a file across disks using the `<disk>:<path>` reference form
   * (stacksjs/stacks#1888 S-7). Same-disk copies use the adapter's
   * native `copyFile()`. Cross-disk copies stream the contents from
   * source to destination through a buffer.
   *
   * @example
   * ```ts
   * await Storage.copyAcross('s3:user-uploads/foo.jpg', 'local:processed/foo.jpg')
   * await Storage.copyAcross('s3:src/bar.bin', 's3:dest/bar.bin') // native CopyObject path
   * ```
   *
   * Future enhancement: same-bucket s3→s3 copies should issue
   * CopyObject (no transit) — tracked alongside the streaming work
   * in #1886.
   */
  async copyAcross(source: DiskPathRef, dest: DiskPathRef): Promise<PutResult> {
    return this.transfer(source, dest, 'copy')
  }

  private async transferResult(disk: StorageAdapter, path: string): Promise<PutResult> {
    const entry = await disk.stat(path)
    return { path, size: entry.size, contentType: entry.mimeType, lastModified: entry.lastModified }
  }

  private async copyBetween(srcDisk: StorageAdapter, from: string, dstDisk: StorageAdapter, to: string): Promise<PutResult> {
    if (typeof srcDisk.getStream === 'function' && typeof dstDisk.putStream === 'function') {
      const stream = await srcDisk.getStream(from)
      return dstDisk.putStream(to, stream)
    }

    const contents = await srcDisk.read(from)
    return dstDisk.write(to, contents)
  }

  /**
   * Move a file across disks. Equivalent to `copyAcross()` followed
   * by deleting the source. Source delete is best-effort with a
   * thrown error — the destination write is the commit point, so a
   * dest-write failure aborts; a source-delete failure surfaces but
   * the file has already been copied.
   *
   * @example
   * ```ts
   * await Storage.moveAcross('s3:user-uploads/foo.jpg', 'r2:archive/foo.jpg')
   * ```
   */
  async moveAcross(source: DiskPathRef, dest: DiskPathRef): Promise<PutResult> {
    return this.transfer(source, dest, 'move')
  }

  private async transfer(source: string, dest: string, operation: 'move' | 'copy'): Promise<PutResult> {
    const src = parseDiskPath(source)
    const dst = parseDiskPath(dest)
    const srcDisk = this.disk(src.disk)
    const dstDisk = this.disk(dst.disk)

    if (srcDisk === dstDisk) {
      if (!sameStoragePath(src.path, dst.path)) {
        if (operation === 'move')
          await srcDisk.moveFile(src.path, dst.path)
        else
          await srcDisk.copyFile(src.path, dst.path)
      }

      return this.transferResult(dstDisk, dst.path)
    }

    // Different disk names can point at the very same directory entry.
    const from = srcDisk instanceof LocalStorageAdapter ? srcDisk.fileIdentity(src.path) : undefined

    if (from && dstDisk instanceof LocalStorageAdapter) {
      const to = dstDisk.fileIdentity(dst.path)
      if (to && from.dev === to.dev && from.ino === to.ino)
        return this.transferResult(dstDisk, dst.path)
    }

    const unchanged = operation === 'move' && srcDisk instanceof InMemoryStorageAdapter
      ? srcDisk.fileUnchanged(src.path)
      : undefined
    const result = await this.copyBetween(srcDisk, src.path, dstDisk, dst.path)

    if (operation === 'move') {
      // The transfer can take minutes. Don't unlink a new upload that
      // appeared at the same path while we were waiting for the other disk.
      if (unchanged && !unchanged())
        throw new Error(`Move source changed during transfer: ${source}`)

      if (srcDisk instanceof LocalStorageAdapter) {
        const current = srcDisk.fileIdentity(src.path)
        if (!from || !current || current.dev !== from.dev || current.ino !== from.ino || current.ctimeNs !== from.ctimeNs)
          throw new Error(`Move source changed during transfer: ${source}`)
      }

      await srcDisk.deleteFile(src.path)
    }

    return result
  }

  async get(path: string): Promise<string> {
    return this.disk().readToString(path)
  }

  async exists(path: string): Promise<boolean> {
    return this.disk().fileExists(path)
  }

  async missing(path: string): Promise<boolean> {
    return !(await this.exists(path))
  }

  async delete(path: string): Promise<void> {
    return this.disk().deleteFile(path)
  }

  async copy(from: string, to: string): Promise<void> {
    return this.disk().copyFile(from, to)
  }

  async move(from: string, to: string): Promise<void> {
    return this.disk().moveFile(from, to)
  }

  async url(path: string): Promise<string> {
    return this.disk().publicUrl(path)
  }

  /**
   * Generate a time-limited signed URL for the given path on the
   * default disk. Useful for granting external/anonymous access to
   * private files (download links, embeddable images, report exports)
   * without making them publicly listable.
   *
   * Throws if the underlying adapter doesn't support signed URLs
   * (e.g. the in-memory mock).
   *
   * @example
   * ```ts
   * // Grant 1-hour access to a private upload
   * const url = await Storage.signedUrl('uploads/2024/report.pdf', {
   *   expiresIn: 3600,
   * })
   *
   * // Or pick a specific disk
   * const url = await Storage.disk('s3').signedUrl('private/keys.json', {
   *   expiresIn: 60,
   * })
   * ```
   */
  async signedUrl(path: string, options: SignedUrlOptions): Promise<string> {
    const adapter = this.disk(options.disk)
    if (typeof adapter.signedUrl !== 'function') {
      throw new Error(`[storage] disk '${options.disk ?? this.config.default}' does not support signedUrl`)
    }

    return adapter.signedUrl(path, options)
  }

  /**
   * Laravel-style alias for {@link signedUrl}. Accepts either a expiry value
   * (`number` in seconds or `Date`) or a full {@link SignedUrlOptions} object.
   */
  async temporaryUrl(
    path: string,
    expiresAtOrOptions: number | Date | SignedUrlOptions,
    extraOptions?: Omit<SignedUrlOptions, 'expiresIn'>,
  ): Promise<string> {
    const normalized: SignedUrlOptions = (typeof expiresAtOrOptions === 'object' && !(expiresAtOrOptions instanceof Date))
      ? { ...expiresAtOrOptions, ...extraOptions }
      : { expiresIn: expiresAtOrOptions, ...extraOptions }

    const adapter = this.disk(normalized.disk)
    if (typeof adapter.signedUrl === 'function') {
      return adapter.signedUrl(path, normalized)
    }

    return adapter.temporaryUrl(path, { expiresIn: normalized.expiresIn })
  }

  /**
   * Laravel-style alias for {@link presignedUploadUrl}. Accepts either:
   *  - `(path, expiresAtOrOptions)` where `expiresAtOrOptions` is seconds, a `Date`, or partial options
   *  - `(options)` matching {@link presignedUploadUrl}
   */
  async temporaryUploadUrl(
    pathOrOptions: string | (PresignedUploadUrlOptions & { scan?: StorageScanOption, disk?: DiskName }),
    expiresAtOrOptions?: number | Date | (Partial<PresignedUploadUrlOptions> & { scan?: StorageScanOption, disk?: DiskName }),
  ): Promise<StagedUploadUrl> {
    if (typeof pathOrOptions !== 'string') {
      return this.presignedUploadUrl(pathOrOptions)
    }

    const cleanPath = pathOrOptions.replace(/^\/+/, '')
    const lastSlash = cleanPath.lastIndexOf('/')
    const dir = lastSlash === -1 ? undefined : cleanPath.slice(0, lastSlash)
    const filename = lastSlash === -1 ? cleanPath : cleanPath.slice(lastSlash + 1)
    const inferredMime = mimeFromExtension(cleanPath)

    let expiresIn = 300
    let extra: Partial<PresignedUploadUrlOptions> & { scan?: StorageScanOption, disk?: DiskName } = {}

    if (typeof expiresAtOrOptions === 'number') {
      expiresIn = expiresAtOrOptions
    }
    else if (expiresAtOrOptions instanceof Date) {
      expiresIn = Math.max(1, Math.round((expiresAtOrOptions.getTime() - Date.now()) / 1000))
    }
    else if (expiresAtOrOptions && typeof expiresAtOrOptions === 'object') {
      extra = expiresAtOrOptions

      if (expiresAtOrOptions.expiresIn !== undefined) {
        expiresIn = expiresAtOrOptions.expiresIn
      }
    }

    return this.presignedUploadUrl({
      contentType: extra.contentType || inferredMime,
      expiresIn,
      dir: extra.dir ?? dir,
      filename: extra.filename ?? (filename || undefined),
      maxBytes: extra.maxBytes,
      scan: extra.scan,
      disk: extra.disk,
    })
  }

  /**
   * Mint a presigned URL the browser can PUT to directly, bypassing
   * the app server (stacksjs/stacks#1856 Stage 6). Use with the
   * `useDirectUpload({ presignEndpoint })` frontend composable.
   *
   * Only adapters that can serve URLs (S3, etc.) implement this — the
   * local-disk and in-memory adapters throw a clear "not supported"
   * error rather than returning a useless localhost URL.
   *
   * @example
   * ```ts
   * // In a `/api/me/avatar/presign` action:
   * const { url, path } = await Storage.disk('s3').presignedUploadUrl({
   *   contentType: req.body.contentType,
   *   expiresIn: 60,
   *   dir: 'avatars',
   * })
   * return { url, path }
   * ```
   */
  async presignedUploadUrl(options: PresignedUploadUrlOptions & { scan?: StorageScanOption, disk?: DiskName }): Promise<StagedUploadUrl> {
    const { disk, ...rest } = options
    const adapter = this.disk(disk)
    if (typeof adapter.presignedUploadUrl !== 'function') {
      throw new Error(`[storage] disk '${disk ?? this.config.default}' does not support presignedUploadUrl - only S3-style adapters do. Use \`Storage.put(file, opts)\` for local/proxied uploads.`)
    }
    // While scanning is on the URL targets the staging prefix; the upload
    // becomes usable only after `confirmUpload()` (stacksjs/stacks#3326).
    return stagedPresignedUploadUrl(adapter, rest)
  }

  /**
   * Mint an S3 presigned-POST policy with server-side
   * `Content-Length-Range` enforcement (stacksjs/stacks#1888
   * Phase B). The browser POSTs a multipart form (not a PUT body),
   * and S3 rejects anything that violates the embedded conditions
   * before storing — the missing maxBytes-enforcement piece called
   * out by the original S-12 doc-only fix.
   *
   * Currently S3-only; other adapters throw a clear error. Use
   * `presignedUploadUrl()` for the PUT-form (no size enforcement)
   * or `Storage.put(file, opts)` for server-proxied uploads.
   *
   * @example
   * ```ts
   * const policy = await Storage.presignedUploadPolicy({
   *   key: { startsWith: 'avatars/' },
   *   contentType: { startsWith: 'image/' },
   *   contentLengthRange: { min: 0, max: 5 * 1024 * 1024 },
   *   expiresIn: 3600,
   * })
   *
   * // Frontend:
   * const fd = new FormData()
   * Object.entries(policy.fields).forEach(([k, v]) => fd.append(k, v))
   * fd.append('file', file)   // MUST be last
   * await fetch(policy.url, { method: 'POST', body: fd })
   * ```
   */
  async presignedUploadPolicy(options: PresignedUploadPolicyOptions & { scan?: StorageScanOption, disk?: DiskName }): Promise<StagedUploadPolicy> {
    const { disk, ...rest } = options
    const adapter = this.disk(disk)
    if (typeof adapter.presignedUploadPolicy !== 'function') {
      throw new Error(`[storage] disk '${disk ?? this.config.default}' does not support presignedUploadPolicy - S3-only. Use \`presignedUploadUrl\` for the PUT-form, or \`Storage.put(file, opts)\` for server-proxied uploads.`)
    }

    return stagedPresignedUploadPolicy(adapter, rest)
  }

  /**
   * Scan a presigned upload that landed under the staging prefix, then
   * promote it to its final key (clean) or quarantine it (detected). Returns
   * the final URL only after promotion. Idempotent.
   *
   * @example
   * ```ts
   * const { url, path } = await Storage.presignedUploadUrl({ contentType, expiresIn: 300, dir: 'avatars' })
   * // ... the browser PUTs to `url`, then calls back:
   * const result = await Storage.confirmUpload(path) // { status: 'clean', path: 'avatars/…', url }
   * ```
   */
  async confirmUpload(stagedPath: string, options: { disk?: DiskName } = {}): Promise<ConfirmUploadResult> {
    const name = options.disk ?? this.config.default
    return confirmStagedUpload(this.disk(name), stagedPath, { disk: name })
  }

  /**
   * Write bytes that came from outside (a request body, an attachment) after
   * a malware scan (stacksjs/stacks#3328). The raw `disk().write()` does not
   * scan; this is what to call instead. Throws `MalwareDetectedError` (after
   * quarantining) or `MalwareScanError`, and writes nothing, unless clean.
   *
   * @example
   * ```ts
   * await Storage.writeScanned(path, bytes, { disk: 'local', surface: 'forms', originalName: 'shot.png' })
   * ```
   */
  async writeScanned(
    path: string,
    bytes: Uint8Array,
    options: { disk?: DiskName, surface?: MalwareSurface, originalName?: string, context?: Record<string, unknown> } = {},
  ): Promise<PutResult & { scan: MalwareScanResult }> {
    const name = options.disk ?? this.config.default
    const scan = await assertClean(bytes, {
      surface: options.surface,
      originalName: options.originalName,
      intendedPath: `${name}:${path}`,
      context: options.context,
    })
    const written = await this.disk(name).write(path, bytes)
    return { ...written, scan }
  }

  /** `pending`, `clean`, `rejected` or `missing` for a staged upload. */
  async uploadStatus(stagedPath: string, options: { disk?: DiskName } = {}): Promise<UploadStatus> {
    return stagedUploadStatus(this.disk(options.disk), stagedPath)
  }

  /** Delete unconfirmed staged uploads older than `olderThanMs` (default a day). */
  async pruneStagedUploads(options: { disk?: DiskName, olderThanMs?: number } = {}): Promise<number> {
    return pruneStagedUploads(this.disk(options.disk), options.olderThanMs)
  }

  async size(path: string): Promise<number> {
    return this.disk().fileSize(path)
  }

  async lastModified(path: string): Promise<number> {
    return this.disk().lastModified(path)
  }

  async mimeType(path: string): Promise<string> {
    return this.disk().mimeType(path)
  }

  async checksum(path: string, algorithm?: 'md5' | 'sha1' | 'sha256'): Promise<string> {
    return this.disk().checksum(path, { algorithm })
  }

  async makeDirectory(path: string): Promise<void> {
    return this.disk().createDirectory(path)
  }

  async deleteDirectory(path: string): Promise<void> {
    return this.disk().deleteDirectory(path)
  }

  files(path: string = ''): AsyncIterable<{ path: string; type: 'file' | 'directory' }> {
    return this.disk().list(path)
  }

  allFiles(path: string = ''): AsyncIterable<{ path: string; type: 'file' | 'directory' }> {
    return this.disk().list(path, { deep: true })
  }

  // ===========================================================================
  // Configuration Methods
  // ===========================================================================

  configure(name: DiskName, config: DiskConfig): this {
    // Ensure config is loaded
    const currentConfig = this.config
    currentConfig.disks[name] = config
    // Dropping the cached adapter also drops its lazily-built S3 client.
    this.disks.delete(name)
    return this
  }

  setDefaultDisk(name: DiskName): this {
    if (!this.config.disks[name]) {
      throw new Error(`Disk [${name}] is not configured`)
    }

    this.config.default = name
    return this
  }

  getDiskConfig(name?: DiskName): DiskConfig | undefined {
    return this.config.disks[name || this.config.default]
  }

  getConfiguredDisks(): DiskName[] {
    return Object.keys(this.config.disks) as DiskName[]
  }

  getDefaultDisk(): DiskName {
    return this.config.default as DiskName
  }

  /**
   * Reset the storage manager (useful for testing)
   */
  reset(): this {
    this._config = null
    this.customConfig = null
    this.disks.clear()
    this.fakedDisks.clear()
    this.savedDisks.clear()
    return this
  }
}

// =============================================================================
// Exports
// =============================================================================

export const Storage: StorageManager = new StorageManager()
export { FakeStorageDisk, StorageManager }

export type {
  AzureDiskConfig,
  DiskConfig,
  DiskPathRef,
  FilesystemConfig,
  GcsDiskConfig,
  LocalDiskConfig,
  S3DiskConfig,
  SftpDiskConfig,
} from './types/filesystem'
