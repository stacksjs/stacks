import type { Buffer } from 'node:buffer'

/**
 * File contents can be a string, Buffer, Uint8Array, or ReadableStream
 */
export type FileContents = string | Buffer | Uint8Array | ReadableStream

/**
 * Visibility options for files
 */
export type Visibility = 'public' | 'private'

/**
 * File stat entry information
 */
export interface StatEntry {
  path: string
  type: 'file' | 'directory'
  visibility: Visibility
  size: number
  lastModified: number
  mimeType?: string
  metadata?: Record<string, unknown>
}

/**
 * Directory listing entry
 */
export interface DirectoryEntry {
  path: string
  type: 'file' | 'directory'
}

/**
 * Directory listing iterator
 */
export interface DirectoryListing extends AsyncIterable<DirectoryEntry> {
  [Symbol.asyncIterator](): AsyncIterator<DirectoryEntry>
}

/**
 * Options for generating public URLs
 */
export interface PublicUrlOptions {
  domain?: string
}

/**
 * Options for generating temporary URLs
 */
export interface TemporaryUrlOptions {
  expiresIn: number | Date
}

/**
 * Checksum algorithm options
 */
export interface ChecksumOptions {
  algorithm?: 'md5' | 'sha1' | 'sha256'
}

/**
 * MIME type detection options
 */
export interface MimeTypeOptions {
  useExtension?: boolean
}

export interface StorageOptions {
  /**
   * **Default Disk**
   *
   * Which disk `Storage.disk()` returns when called with no name.
   *
   * A DISK name, not an adapter name - `buildConfig()` in the storage facade
   * assigns this straight to `config.default` and then looks it up in
   * `config.disks`. The union used to be `'s3' | 'efs' | 'local' | 'bun' |
   * 'memory'`, which is a list of adapters, and two of those are not disks at
   * all. The scaffolded config picked `'bun'` from it, so `Storage.disk()` threw
   * `Disk [bun] is not configured. Available: local, public` in a stock app -
   * with an `as any` in `config/filesystems.ts` standing exactly where the
   * mismatch would otherwise have been reported.
   *
   * `s3` exists as a disk only when `s3.bucket` is configured.
   *
   * @default 'local'
   * @see https://stacksjs.com/docs/storage
   */
  // eslint-disable-next-line ts/no-empty-object-type
  driver: 'local' | 'public' | 's3' | 'gcs' | 'sftp' | 'azure' | (string & {})

  /**
   * **Root Directory**
   *
   * Root directory for local and bun drivers.
   *
   * @default process.cwd()
   */
  root?: string

  /**
   * **S3 Configuration**
   */
  s3?: {
    /**
     * S3 bucket name
     */
    bucket: string

    /**
     * S3 region
     *
     * @default 'us-east-1'
     */
    region?: string

    /**
     * Key prefix for all S3 objects
     */
    prefix?: string

    /**
     * AWS credentials
     */
    credentials?: {
      accessKeyId: string
      secretAccessKey: string
    }

    /**
     * Custom endpoint (for S3-compatible services)
     */
    endpoint?: string

    /**
     * Force path-style addressing (`host/bucket/key`) instead of
     * virtual-hosted-style (`bucket.host/key`).
     *
     * Required by several S3-compatible providers, Hetzner Object Storage and
     * MinIO among them. Leave unset for AWS S3.
     */
    usePathStyleEndpoint?: boolean
  }

  /**
   * **Named Disks**
   *
   * Disks of your own, each `Storage.disk(name)`. Use them for a second bucket,
   * or for one in another region than `s3`:
   *
   * @example
   * ```ts
   * disks: {
   *   backups: { driver: 's3', bucket: 'my-backups', region: 'eu-central-1' },
   *   media: r2Disk('media', accountId),
   * }
   * ```
   *
   * A disk with no `credentials` uses the ambient ones, as `s3` does. A
   * relative `root` of a local disk is resolved against `root` above.
   */
  disks?: Record<string, FilesystemsDisk | undefined>

  /**
   * **Google Cloud Storage Configuration**
   */
  gcs?: {
    /** GCS bucket name */
    bucket: string
    /** Key prefix for all GCS objects */
    prefix?: string
    /** Service account credentials */
    credentials?: {
      clientEmail: string
      privateKey: string
      tokenUri?: string
      projectId?: string
    }
    /** Pre-minted OAuth2 access token */
    accessToken?: string
    /** OAuth2 scope */
    scope?: string
    /** Public base URL override */
    url?: string
    /** Custom GCS API endpoint */
    endpoint?: string
  }

  /**
   * **SFTP Configuration**
   */
  sftp?: {
    /** SFTP server hostname */
    host?: string
    /** SFTP server port (default: 22) */
    port?: number
    /** SSH username */
    username?: string
    /** SSH password (when not using key-based auth) */
    password?: string
    /** Path to an SSH private key file */
    privateKeyPath?: string
    /** Remote root directory */
    root?: string
    /** Optional relative prefix beneath root */
    prefix?: string
    /** Public base URL */
    url?: string
    /** StrictHostKeyChecking policy */
    strictHostKeyChecking?: 'yes' | 'no' | 'accept-new'
    /** Default visibility for newly written files */
    visibility?: Visibility
  }

  /**
   * **Azure Blob Storage Configuration**
   */
  azure?: {
    /** Storage account name */
    account: string
    /** Base64 account key */
    accountKey?: string
    /** Pre-minted SAS token */
    sasToken?: string
    /** Blob container name */
    container: string
    /** Key prefix for all blobs */
    prefix?: string
    /** Public base URL override */
    url?: string
    /** Custom Blob service endpoint (e.g. Azurite) */
    endpoint?: string
  }

  /**
   * **Public URL Configuration**
   */
  publicUrl?: {
    /**
     * Domain for public URLs
     *
     * @default 'http://localhost'
     */
    domain?: string
  }

  /**
   * **Default Visibility**
   *
   * @default 'private'
   */
  defaultVisibility?: Visibility
}

/** A named S3 disk, or one on any service that speaks the S3 API. */
export interface FilesystemsS3Disk {
  driver: 's3'
  bucket: string
  /** @default 'us-east-1' */
  region?: string
  /** Key prefix for every object on the disk */
  prefix?: string
  /** Custom endpoint, for an S3-compatible service */
  endpoint?: string
  /** Path-style addressing (`host/bucket/key`), which Hetzner and MinIO need. Off by default. */
  usePathStyleEndpoint?: boolean
  /** Public base URL */
  url?: string
  visibility?: Visibility
  /** Default: the ambient AWS credentials. The `key`/`secret` form is what `r2Disk()` and the other helpers write. */
  credentials?: { accessKeyId: string, secretAccessKey: string } | { key: string, secret: string }
}

/** A named directory on this machine. */
export interface FilesystemsLocalDisk {
  driver: 'local'
  /** Relative to the `root` of the filesystem configuration */
  root: string
  /** Public base URL */
  url?: string
  visibility?: Visibility
}

/** A named disk on Azure, Google Cloud Storage or SFTP, with the options of `azure`, `gcs` or `sftp`. */
export type FilesystemsOtherDisk = { visibility?: Visibility } & (
  | ({ driver: 'azure' } & NonNullable<StorageOptions['azure']>)
  | ({ driver: 'gcs' } & NonNullable<StorageOptions['gcs']>)
  | ({ driver: 'sftp' } & NonNullable<StorageOptions['sftp']>)
)

/** One entry of `disks` in config/filesystems.ts. */
export type FilesystemsDisk = FilesystemsS3Disk | FilesystemsLocalDisk | FilesystemsOtherDisk

export type StorageConfig = Partial<StorageOptions>

/**
 * Filesystem configuration (Laravel-style alias)
 */
export type FilesystemsConfig = StorageConfig

export interface StorageListOptions {
  deep: boolean
}

export interface StorageDriver {
  list: (path: string, options?: StorageListOptions) => DirectoryListing
  changeVisibility: (path: string, visibility: Visibility) => Promise<void>
  visibility: (path: string) => Promise<Visibility>
  fileExists: (path: string) => Promise<boolean>
  directoryExists: (path: string) => Promise<boolean>
  publicUrl: (path: string, options: PublicUrlOptions) => Promise<string>
  temporaryUrl: (path: string, options: TemporaryUrlOptions) => Promise<string>
  checksum: (path: string, options: ChecksumOptions) => Promise<string>
  mimeType: (path: string, options: MimeTypeOptions) => Promise<string>
  lastModified: (path: string) => Promise<number>
  fileSize: (path: string) => Promise<number>
  read: (path: string) => Promise<FileContents>
  readToString: (path: string) => Promise<string>
  readToBuffer: (path: string) => Promise<Buffer>
  readToUint8Array: (path: string) => Promise<Uint8Array>
  deleteFile: (path: string) => Promise<void>
  copyFile: (from: string, to: string) => Promise<void>
  moveFile: (from: string, to: string) => Promise<void>
  stat: (path: string) => Promise<StatEntry>
  createDirectory: (path: string) => Promise<void>
  write: (path: string, contents: FileContents) => Promise<void>
}
