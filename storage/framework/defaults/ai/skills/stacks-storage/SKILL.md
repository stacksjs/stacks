---
name: stacks-storage
description: Use for file storage - Storage facade, local/S3 disks, UploadedFile, checksums, MIME, signed URLs, zip/glob. Covers @stacksjs/storage and config/filesystems.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Storage

File system abstraction with a Laravel-style Storage facade, local/S3/Azure adapters, file upload handling, and low-level file utilities.

## Key Paths
- Core package: `storage/framework/core/storage/src/`
- Storage facade: `storage/framework/core/storage/src/facade.ts`
- Uploaded file: `storage/framework/core/storage/src/uploaded-file.ts`
- Types: `storage/framework/core/storage/src/types.ts`
- Filesystem config types: `storage/framework/core/storage/src/types/filesystem.ts`
- Local adapter: `storage/framework/core/storage/src/adapters/local.ts`
- S3 adapter: `storage/framework/core/storage/src/adapters/s3.ts`
- Azure adapter: `storage/framework/core/storage/src/adapters/azure.ts`
- Azure request signing: `storage/framework/core/storage/src/azure-signing.ts`
- Memory adapter: `storage/framework/core/storage/src/adapters/memory.ts`
- Bun adapter: `storage/framework/core/storage/src/adapters/bun.ts`
- File utilities: `storage/framework/core/storage/src/files.ts`
- Bounded local text reads: `storage/framework/core/storage/src/bounded-text-file.ts`
- Completed local artifacts: `storage/framework/core/storage/src/completed-artifact-directory.ts`
- Folder utilities: `storage/framework/core/storage/src/folders.ts`
- Copy: `storage/framework/core/storage/src/copy.ts`
- Move: `storage/framework/core/storage/src/move.ts`
- Delete: `storage/framework/core/storage/src/delete.ts`
- Hash: `storage/framework/core/storage/src/hash.ts`
- Glob: `storage/framework/core/storage/src/glob.ts`
- Zip: `storage/framework/core/storage/src/zip.ts`
- Helpers: `storage/framework/core/storage/src/helpers.ts`
- Configuration: `config/filesystems.ts`

## Package Exports

```typescript
// Storage facade (Laravel-style)
import { Storage, StorageManager } from '@stacksjs/storage'

// File uploads
import { UploadedFile, uploadedFile, uploadedFiles } from '@stacksjs/storage'

// Adapters
import { createLocalStorage, LocalStorageAdapter } from '@stacksjs/storage'
import { createS3Storage, S3StorageAdapter } from '@stacksjs/storage'

// Config helpers
import { localDisk, s3Disk, azureDisk, r2Disk, gcsDisk, filebaseDisk, backblazeDisk, hetznerDisk, configFromEnv } from '@stacksjs/storage'

// Types
import type { StorageAdapter, FileContents, StatEntry, DirectoryEntry, DirectoryListing } from '@stacksjs/storage'
import type { ListOptions, PublicUrlOptions, TemporaryUrlOptions, ChecksumOptions, MimeTypeOptions } from '@stacksjs/storage'
import type { DiskConfig, FilesystemConfig, LocalDiskConfig, S3DiskConfig } from '@stacksjs/storage'
import { Visibility, createDirectoryListing, normalizeExpiryToMilliseconds, normalizeExpiryToDate, isFile, isDirectory } from '@stacksjs/storage'

// Low-level file operations
import { copy, copyFile, copyFolder } from '@stacksjs/storage'
import { storage } from '@stacksjs/storage' // storage.move, storage.rename
import { del, deleteFile, deleteFolder, deleteEmptyFolder, deleteEmptyFolders, deleteGlob, isDirectoryEmpty } from '@stacksjs/storage'
import { readJsonFile, readPackageJson, readTextFile, writeFile, writeJsonFile, writeTextFile, put, get, getFiles, deleteFiles, hasFiles } from '@stacksjs/storage'
import { isFolder, isDir, doesFolderExist, createFolder, getFolders } from '@stacksjs/storage'
import { glob, globSync } from '@stacksjs/storage'
import { hashDirectory, hashPath, hashPaths } from '@stacksjs/storage'
import { zip, unzip, archive, unarchive, compress, decompress, gzipSync, gunzipSync, deflateSync, inflateSync, zipEntries } from '@stacksjs/storage'
import type { ZipEntriesOptions, ZipEntry } from '@stacksjs/storage'
import * as storage from '@stacksjs/storage'
```

## Malware scanning on every write

Storage scans user bytes through `@stacksjs/malware` before they reach a disk (see the `stacks-malware` skill for drivers and config). The `storage` switch in `config/malware.ts` sets the default; it is on.

- `Storage.put(file, opts)` scans the original bytes, before `transform`, and throws `MalwareDetectedError` (status 422, neutral message, signature on `.signature`) after quarantining, or `MalwareScanError` (503) when the scanner cannot answer and `failClosed` is on. Nothing is written in either case. The result carries `scan` (the verdict). `scan: false` skips it.
- `UploadedFile.store`, `storeAs`, `storePublicly`, `storePubliclyAs` and `move` take a trailing `{ scan }` option and scan the same way. `file.scan()` returns the verdict without storing; the verdict is remembered, so validation (`file().clean()`), `scan()` and a later store scan the file once.
- `Storage.putStream(path, stream, { disk, scan })` splits the stream in lockstep between the disk and the scanner, writes under `.scanning/` and moves to `path` only on a clean verdict. A slow scanner slows the upload; memory stays at a few chunks. Promotion is `moveFile`: a rename locally, a copy plus delete on S3 and Azure (one extra request; S3 objects over 5 GB need a multipart copy). `Storage.disk(name).putStream()` is the raw adapter and does not scan.
- `Storage.disk(name).write()` is the raw adapter too: write request bytes with `Storage.writeScanned(path, bytes, { disk, surface })` instead, which scans first. A test fails on any new raw write in the defaults that is not allowlisted with a reason.
- Validation can refuse first: `schema.file().maxBytes(n).mime(['image/png']).clean()` sniffs the bytes against the allowed types (`verifyUploadedMime`'s detector) and scans them; the verdict carries over to `Storage.put`, so the file is scanned once.

### Presigned uploads: stage, scan, promote

While scanning is on, `Storage.presignedUploadUrl()` and `Storage.presignedUploadPolicy()` sign a key under the staging prefix (`incoming/`, `malware.staging.prefix`) instead of the final key, and return `pending: true` plus `finalPath` (`finalKey` for policies). Nothing hands out a URL for a staged object.

```typescript
// presign action
const signed = await Storage.presignedUploadUrl({ disk: 's3', contentType, expiresIn: 300, dir: 'avatars' })
return { url: signed.url, path: signed.path, contentType, pending: signed.pending }

// confirm action, after the browser's PUT (or dispatch ScanStagedUploadJob with { disk, path })
const result = await Storage.confirmUpload(path, { disk: 's3' })
// { status: 'clean', path: 'avatars/…', url } | { status: 'rejected', quarantineId } | { status: 'pending' } (scanner down, retry)

await Storage.uploadStatus(path, { disk: 's3' }) // 'pending' | 'clean' | 'rejected' | 'missing', read from the disk
await Storage.pruneStagedUploads({ disk: 's3', olderThanMs: 86_400_000 }) // or an S3 lifecycle rule on incoming/
```

`useDirectUpload({ presignEndpoint, confirmEndpoint })` calls the confirm endpoint after the PUT and returns the final path and URL only for a clean upload. For promotion without a client confirm, send S3 `s3:ObjectCreated:*` events for the staging prefix to a queue that dispatches `ScanStagedUploadJob`. Give the staging prefix a lifecycle rule (expire after one day) so abandoned uploads do not accumulate.

## Uploads in parts (upload sessions)

For files too large or too precious for one request: a phone clip on a gym's
wifi, anything behind a gateway with a body limit. The client announces the
file, sends parts of 8 MiB that are each retried alone, and a part that
arrived is never sent again, even after the page reloads.

```ts
import { createUploadSessions, UploadSessionError } from '@stacksjs/storage'

const uploads = createUploadSessions({
  directory: storagePath('app/upload-sessions'), // local, private to this process
  maxBytes: 2 * 1024 ** 3,
})

// One action answers all four routes (POST /uploads, GET and DELETE /uploads/{id},
// PUT /uploads/{id}/parts/{index}), told apart by method and the captured params:
export default new Action({
  name: 'UploadSessions',
  handle: async request => handleUploadSessionRequest(request, uploads, {
    owner: (await authUser(request))?.id,
    accept: file => /\.(mp4|mov|webm)$/i.test(file.name) ? null : 'Choose a video.',
  }),
})

// In the action that uses the file, whichever way it came (whole, or as a session):
const upload = await receiveUpload(request, { owner: user.id, sessions: uploads, field: 'video' })
if (!upload) return response.json({ error: 'Send a video' }, 422)
// upload.path for a session (on this machine), upload.blob either way
await Storage.putStream(key, upload.blob.stream(), { contentType }) // scanned; Storage.disk().putStream() is not
await upload.discard()
```

The lower-level calls (`begin`, `status`, `receive`, `complete`, `abort`) are
there for anything the handler does not cover.

- Every call names the `owner` given at `begin`; anyone else gets `not-found`,
  the same as an id that never existed. `UploadSessionError` carries the HTTP
  `status` to answer with (404, 409 incomplete, 413, 422, 429).
- A part must be exactly `partBytes` (the last one, the remainder). Sending one
  again replaces it, so a retry after a timeout is safe. `complete` is safe to
  repeat too.
- Parts live on this machine's filesystem, not on a disk: an object store
  cannot append, and consumers need a path. With several servers, share the
  directory or pin a session to one of them.
- Run `uploads.prune()` from the scheduler; unfinished sessions go after
  `ttlSeconds` (a day by default). `maxOpenPerOwner` caps what one account can
  leave lying around.
- Browser side: `sendUpload(path, file, { field, fields, transport, onProgress,
  signal })` from `@stacksjs/browser` sends a file of up to 8 MiB whole and a
  larger one in parts, then posts the action `upload` (the session id) with
  the same fields; `receiveUpload` reads either. Under it, `uploadInParts(file,
  { endpoint, transport, onProgress, signal, resumeKey })` speaks exactly these routes, retries
  each part with a growing pause, honours `Retry-After`, and with
  `resumeKey: uploadResumeKey(file, purpose)` continues a file picked again.
  Route bodies are `{ upload: <session view> }`.

Source: core/storage/src/upload-sessions.ts, core/browser/src/utils/uploads.ts.
Tests: core/storage/tests/upload-sessions.test.ts, core/browser/tests/uploads.test.ts.

## Serving large files (`locateFile`)

Do not read a video or an archive into memory to answer a request: a player
asks for `Range: bytes=0-1` first. `locateFile(path, { disks, expiresIn })`
answers `{ kind: 'file', file }` (a lazy `Bun.file` on a local disk, which
`videoFileResponse` in `@stacksjs/video` slices) or `{ kind: 'url', url }` (a
temporary URL on an object store, to redirect to), trying each disk in order
and passing over one that throws. `localDiskRoot(disk)` is the root a local
disk keeps files under, or null for a store.

## Config Helpers

```typescript
import { localDisk, s3Disk, configFromEnv } from '@stacksjs/storage'

// Create a local disk config
const disk = localDisk('/storage/app', { visibility: 'public', url: '/storage' })

// Create an S3 disk config (region defaults to AWS_DEFAULT_REGION env or 'us-east-1')
const disk = s3Disk('my-bucket', { region: 'eu-west-1', prefix: 'uploads/' })

// Build config from environment variables
// Reads: FILESYSTEM_DISK, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_DEFAULT_REGION, AWS_BUCKET, AWS_ENDPOINT, AWS_URL, AWS_USE_PATH_STYLE_ENDPOINT
const config = configFromEnv({ default: 'local' })
```

## config/filesystems.ts

```typescript
{
  driver: (env.STORAGE_DRIVER || 'bun') as any,  // 'local' | 'bun' | 's3' | 'memory'
  root: env.STORAGE_ROOT || process.cwd(),
  s3: {
    bucket: env.AWS_S3_BUCKET || '',
    region: env.AWS_REGION || 'us-east-1',
    prefix: env.AWS_S3_PREFIX || '',
    credentials: env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY }
      : undefined,
  },
  publicUrl: {
    domain: env.STORAGE_PUBLIC_URL || env.APP_URL || 'http://localhost',
  },
  defaultVisibility: 'private',
} satisfies FilesystemsConfig
```

## Disclosed References

Load these reference files only when the task touches their scope:

- [Storage Facade, Adapters, Uploads, and Low-Level File Operations](references/facade-and-operations.md) - StorageManager methods, StorageAdapter interface, UploadedFile, low-level file operations, and types (Storage Facade (StorageManager), StorageAdapter Interface, File Uploads (UploadedFile), Low-Level File Operations, Types).

## Gotchas
- The default is the local disk. filesystems.driver names a configured disk, not an adapter; facade drivers are local, s3 and azure
- The `local` disk root is `<project>/storage/app`, not the project root
- The public disk root is `<project>/public`, served from the application origin, with no /storage prefix
- S3 disk is only added if `s3.bucket` is configured
- `list()` returns an `AsyncIterable` -- use `for await` to iterate
- `checksum()` defaults to `sha256` in both adapters (not `md5`)
- `temporaryUrl()` on local adapter generates HMAC-signed URLs using `APP_KEY` env var
- `temporaryUrl()` on S3 adapter uses pre-signed URLs via `getSignedUrl()`
- `LocalStorageAdapter` prevents path traversal -- throws if resolved path escapes the root
- `S3StorageAdapter` requires a bucket name -- throws on construction if missing
- Local uses POSIX permissions; S3 uses provider ACL operations. Azure refuses per-object visibility changes because visibility belongs to its container
- Query visibility through the adapter; a generated publicUrl does not by itself grant public read access
- The `Storage` singleton is pre-instantiated -- use `Storage.reset()` to clear caches for testing
- `UploadedFile.storeAs()` rejects filenames containing `..`, `/`, or `\` to prevent path traversal
- `UploadedFile.hashName()` is cached -- calling it multiple times returns the same hash
- Low-level operations (`copy`, `move`, `delete*`, etc.) use synchronous `fs` methods, while the Storage facade uses async operations
- `zip()` and `unzip()` shell out to the `zip`/`unzip` commands -- they require these tools to be installed on the system
- `zipEntries()` is the in-memory alternative: no binary, no disk, returns a `Uint8Array` (no ZIP64, so it refuses 65,535+ entries or 4 GB)
- `STORAGE_DRIVER` env var controls the driver selection in `config/filesystems.ts`

## Upload, stream and signed-link workflows

Read [UPLOADS-AND-DISKS.md](UPLOADS-AND-DISKS.md) when implementing uploads,
direct-to-provider writes, signed downloads, tenant scoping, large file streams
or cross-disk transfers. It covers the facade/adapter distinction and the limits
that change application behavior.

## Provider evidence

The capability registry in `core/config/src/capabilities.ts` marks local
and memory supported; S3, Azure and Bun adapter parity are partial. S3/Azure
tests prove signing/request construction, not a live provider round-trip.
`ensureBucket/ensureConfiguredBuckets` provisions S3-compatible buckets;
Azure containers must exist already. On AWS a bucket `ensureBucket` creates
gets a policy that denies requests made without TLS, and the call throws if
that policy cannot be written; a bucket that was already there keeps the
policy it has. An adapter's optional streaming, signed
URL and presigned write methods must be checked before a generic call.
