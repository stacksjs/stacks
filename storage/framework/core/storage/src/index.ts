export * from './copy'
export * from './delete'
export * from './files'
export * from './bounded-text-file'
export * from './private-file'
export * from './completed-artifact-directory'
export * from './folders'
export * from './fs'
export * from './temporary-workspaces'
export * from './glob'
export * from './hash'
export * from './helpers'
export * as storage from './storage'
export * from './zip'
export { ensureBucket, ensureConfiguredBuckets } from './provision'
export type { ProvisionOptions, ProvisionResult } from './provision'

// Storage adapters and types
export * from './adapters'
export * from './types'
export * from './drivers'

// Static asset serving with ETag/Last-Modified/Cache-Control
export { serveFile } from './static-serve'
export type { ServeFileOptions } from './static-serve'

// Laravel-style Storage facade and UploadedFile
export { FakeStorageDisk, Storage, StorageManager } from './facade'
export type { AzureDiskConfig, DiskConfig, FilesystemConfig, GcsDiskConfig, LocalDiskConfig, S3DiskConfig, SftpDiskConfig } from './facade'
export type { FilenameStrategy, PutFileOptions, UploadedFileLike } from './put-file'
export { FileValidationError, UploadedFile, uploadedFile, uploadedFiles, type FileValidationErrorCode, type FileValidationResult, type FileValidationRules, type StoreOptions } from './uploaded-file'
export { lockstepTee, SCAN_STAGING_DIR, scanningPutStream, type ScannedPutStreamOptions } from './scan-stream'
export { confirmStagedUpload, finalPathFor, pruneStagedUploads, stagedPresignedUploadPolicy, stagedPresignedUploadUrl, stagedUploadStatus, stagingPrefix, type ConfirmUploadResult, type StagedUploadPolicy, type StagedUploadUrl, type UploadStatus } from './staged-uploads'
export { scanUploadBytes, shouldScan, type ScanContext, type StorageScanOption } from './scan'
export { isMalwareRefusal, MalwareDetectedError, MalwareScanError } from '@stacksjs/malware'

// Uploads that arrive in parts and survive a dropped connection.
export { createUploadSessions, handleUploadSessionRequest, receiveUpload, uploadSessionResponse, UploadSessionError } from './upload-sessions'
export type { BeginUpload, CompletedUpload, ReceivedUpload, ReceiveUploadOptions, UploadRouteOptions, UploadRouteRequest, UploadSessionErrorCode, UploadSessions, UploadSessionsOptions, UploadSessionView } from './upload-sessions'

// Standard tus 1.0.0 resumable uploads + S3 multipart store.
export {
  createTusHandler,
  encodeTusMetadata,
  LocalTusUploadStore,
  MemoryTusUploadStore,
  parseTusMetadata,
  S3MultipartTusUploadStore,
  TUS_CHECKSUM_ALGORITHM,
  TUS_EXTENSIONS,
  TUS_PATCH_CONTENT_TYPE,
  TUS_VERSION,
  TusStoreError,
} from './tus'
export type {
  LocalTusUploadStoreOptions,
  S3MultipartClient,
  S3MultipartTusUploadStoreOptions,
  TusCreateInput,
  TusHandlerOptions,
  TusStorageTarget,
  TusUpload,
  TusUploadStore,
} from './tus'

// Where a stored file can be served from without reading it: a lazy local file, or a temporary URL.
export { localDiskRoot, locateFile } from './locate'
export type { LocatedFile, LocateOptions } from './locate'

// Filesystem type helpers
export { azureDisk, backblazeDisk, configFromEnv, filebaseDisk, gcsDisk, hetznerDisk, localDisk, nativeGcsDisk, r2Disk, s3Disk, sftpDisk } from './types/filesystem'
// Disk-name autocomplete: userland augments `KnownDisks` to get
// completion on `Storage.disk('…')` (stacksjs/stacks#1924).
// Declared here at the package entry so `declare module '@stacksjs/storage'`
// merges into the exact interface that `DiskName` and `Storage.disk()` read.
// eslint-disable-next-line ts/no-empty-object-type
export interface KnownDisks {}
export type { BuiltinDiskName, DiskName, DiskPathRef } from './types/filesystem'

// Signed-URL helpers (used by Storage.disk('local').signedUrl())
export {
  clearRevokedSignedStorageTokens,
  createSignedStorageToken,
  isSignedStorageTokenRevoked,
  revokeSignedStorageToken,
  verifySignedStorageToken,
} from './signed-url'
export type { SignedTokenVerification } from './signed-url'
export type { SignedUrlOptions } from './types'

// Path-sanitization helpers (used internally by S3 presignedUploadUrl;
// also re-exported so user code can pre-validate input from request
// bodies and surface 400s with a clean `PathSanitizeError`.)
export { parseDiskPath, PathSanitizeError, sanitizePresignedDir, sanitizePresignedFilename } from './path-sanitize'
export type { ParsedDiskPath } from './path-sanitize'

// MIME re-verification — server-side check that uploaded bytes match
// the claimed content type. Run this after a presigned upload
// completes since `Content-Type` on a presigned PUT is caller-attested.
export { fileInfo, fileInfoFromBytes, fileKind, isPreviewable, resolveMime } from './file-info'
export type { FileInfo, FileKind, ImageInfo } from './file-info'
export { detectMimeFromMagicBytes, verifyUploadedMime } from './mime-verify'
export type { MimeVerifyResult } from './mime-verify'

// S3 presigned-POST policy signer (stacksjs/stacks#1888 Phase B).
// Exposed as a standalone for callers that have their own S3 client
// and just need the policy-signing logic; the Storage facade wraps
// it as `presignedUploadPolicy()`.
export { signS3PresignedPost } from './s3-presigned-post'
export type { S3PresignedPostInput, S3PresignedPostResult } from './s3-presigned-post'
export type {
  GetStreamOptions,
  PresignedUploadPolicy,
  PresignedUploadPolicyOptions,
  PutResult,
  PutStreamOptions,
} from './types'

export { DirectoryListingChangedError } from './directory-page'
export { assertPrivateDisk, writeWithIntegrity } from './integrity'
export type { IntegrityResult } from './integrity'
