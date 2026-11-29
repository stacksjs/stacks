---
name: stacks-storage
description: Use when working with file storage in Stacks - the Storage facade (put/get/delete/copy/move/list), StorageAdapter interface, local and S3 disk configurations, file uploads (UploadedFile class), file operations (read/write/copy/move/delete/hash/glob/zip), visibility management, checksums, MIME types, temporary URLs, or filesystem configuration. Covers @stacksjs/storage and config/filesystems.ts.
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

## Storage Facade (StorageManager)

### Completed local artifacts

Use `writeCompletedArtifact` from `@stacksjs/storage/completed-artifact-directory`
for a bounded, new local output directory containing data files and a JSON
completion manifest. Pass `(directory, [{ path, contents }], manifestJson)`;
optional `{ directories: ['images'] }` creates empty folders. It snapshots bytes,
validates paths/collisions/budgets, writes private exclusive files, syncs files
and directories, then hard-links the synced manifest to its completion name.
Read the package README for exact limits and failure behavior. Callers own
parent-directory authorization and domain validation. This is a local hard-link
and directory-fsync protocol, not a cloud-adapter transaction or tested hardware
power-loss guarantee.

For a durable ownership checkpoint before private bytes, use
`prepareCompletedArtifactDirectorySync(directory, entries, manifestJson, options)`
from the same subpath or package root. Its deeply frozen handle contains only
`receipt` and single-use `publishSync()`. Preparation exclusively creates and
syncs a private empty tree, then closes every descriptor. Persist the receipt
before calling the same live handle's publication method. The receipt records
canonical parent/tree/file identities and planned lengths/SHA-256; observed
file lengths are zero and `manifest.json` is absent. Planned metadata is not
completed content or a deletion receipt.

Pass plain data records/lists and unshared Uint8Array/Buffer views. Record/list
validation refuses proxies, getters, holes and hidden/symbol aliases without
executing caller code; byte views use intrinsic offsets rather than overrides.
Publication rechecks the empty tree and identities, writes/syncs
detached bytes, verifies readback hashes and exclusively links the registered
pending-manifest inode to completion. Every attempt consumes the handle, even
on error. Errors preserve state; JSON cannot rehydrate a writer. There is no
overwrite, arbitrary existing-directory writer or implicit cleanup.

Read the storage README's prepared-artifact section before integrating an
ownership ledger. It defines decimal-string identities, planned byte semantics,
birth-time availability, prepublication-only change time and legitimate link
transitions. Parent paths must already exist, belong to the operator and remain
controlled. Canonical ancestor aliases are allowed; final targets are exclusive.
Both calls block the isolate, including while holding any caller transaction.
Caps bound bytes/files rather than I/O duration; database contention and SQL/FS
atomicity remain caller concerns. The existing async writer keeps asynchronous
filesystem execution. Real process-interruption tests do not establish hardware
power-loss, hostile same-user race, deletion or media-erasure guarantees.

### Recoverable temporary workspaces

Use `TemporaryWorkspaceJournal` for workers that recover temporary directories after a process interruption. Keep its private journal outside job-controlled checkouts and separate it by stable worker and controller identity. `create(key)` returns a frozen live ownership handle; stop its resources, then call `complete(handle)` for normal disposal. A restarted instance cannot forge this capability from a listed record.

Both live completion and recovered retirement recheck the current mount table immediately before deletion. Nested mounts, including bind mounts on the same device, preserve the workspace and journal. Incomplete mount inspection also preserves them: recursive deletion can unlink mounted data before reporting that the mount point is busy.

Crash recovery uses `inspectRetirement(id, mayRetire)` for a read-only preview and `retire(id, mayRetire)` to apply the same checks. Both require an authoritative lifecycle decision and preserve changed, mounted or in-use directories. Age alone never authorizes deletion. `inspectTemporaryWorkspace` reports unavailable process visibility explicitly. Protected same-user peers can require privileged maintenance on Linux; never ignore permission errors. An already-privileged operator may set `ownerUid` to maintain an existing private journal belonging to that user. This does not create another user's workspaces or grant new privileges. Unsupported or incomplete inspection always preserves data.

```ts
import { TemporaryWorkspaceJournal } from '@stacksjs/storage'

const journal = new TemporaryWorkspaceJournal({ directory: privateJournalDirectory, temporaryRoot, prefix: 'worker-job-' })
const workspace = journal.create(jobId)
// Stop the live workspace's resources before normal disposal.
journal.complete(workspace)
// After restart, ask the controller about a recovered record.
await journal.retire(recovered.id, record => controllerConfirmsFinished(record.key))
```

The `Storage` singleton is a pre-instantiated `StorageManager`. It lazily builds its config from `@stacksjs/config` (which reads `config/filesystems.ts` and env vars).

### Directory mounts without retirement

Use `inspectDirectoryMounts(canonicalDirectory)` for read-only current-namespace
mount checks where legitimate readers may stay open. Supply an existing,
checked canonical directory. An unmounted result means only that the native
mount table did not reference that directory or a descendant. Unavailable,
unsupported, aliased or missing paths never return `unmounted: true`.

Keep `inspectTemporaryWorkspace` and journal retirement for deletion: they also
check process references and inspection permissions. Mount inspection alone
grants no ownership, quiescence or retirement authority and does not inspect
other namespaces or prevent later host changes.

### Basic Operations

```typescript
import { Storage } from '@stacksjs/storage'

// Write a file (to default disk)
await Storage.put('file.txt', 'Hello World')
await Storage.put('data.bin', new Uint8Array([1, 2, 3]))

// Read a file as string
const content = await Storage.get('file.txt')

// Check existence
const exists = await Storage.exists('file.txt')
const missing = await Storage.missing('file.txt')

// Delete
await Storage.delete('file.txt')

// Copy and move
await Storage.copy('source.txt', 'dest.txt')
await Storage.move('old.txt', 'new.txt')

// File info
const size = await Storage.size('file.txt')          // bytes
const modified = await Storage.lastModified('file.txt')  // ms timestamp
const mime = await Storage.mimeType('file.txt')
const hash = await Storage.checksum('file.txt', 'sha256')  // 'md5' | 'sha1' | 'sha256'

// Public URL
const url = await Storage.url('file.txt')

// Directories
await Storage.makeDirectory('uploads/images')
await Storage.deleteDirectory('uploads/old')

// List files (returns AsyncIterable<{ path, type }>)
for await (const entry of Storage.files('uploads/')) {
  console.log(entry.path, entry.type)  // 'file' or 'directory'
}

// Recursive listing
for await (const entry of Storage.allFiles('uploads/')) {
  console.log(entry.path)
}
```

### Using Named Disks

```typescript
// Use a specific disk
await Storage.disk('s3').write('uploads/file.txt', contents)
await Storage.disk('public').write('images/logo.png', imageData)
await Storage.disk('local').readToString('config.json')

// Disk instances are cached -- subsequent calls return the same adapter
```

### Configuring Disks

```typescript
// Initialize with custom config (overrides env-based config)
Storage.init({
  default: 's3',
  disks: {
    custom: { driver: 'local', root: '/custom/path' },
  },
})

// Add/update a disk at runtime
Storage.configure('backups', { driver: 's3', bucket: 'my-backups', region: 'eu-west-1' })

// Change default disk
Storage.setDefaultDisk('s3')

// Query configuration
Storage.getDefaultDisk()           // 'local'
Storage.getConfiguredDisks()       // ['local', 'public', 's3']
Storage.getDiskConfig('s3')        // S3DiskConfig object

// Reset all caches (useful for testing)
Storage.reset()
```

### Built-in Disk Configurations

The facade auto-configures these disks from `config/filesystems.ts`:

- **`local`** -- `driver: 'local'`, root: `<project>/storage/app`, visibility: from config (default `'private'`)
- **`public`** -- `driver: 'local'`, root: `<project>/public`, url: the application origin, visibility: `'public'`
- **`s3`** -- only added if `s3.bucket` is configured in filesystems config

## StorageAdapter Interface

All adapters implement this interface:

```typescript
interface StorageAdapter {
  write(path: string, contents: FileContents): Promise<PutResult>
  read(path: string): Promise<FileContents>
  readToString(path: string): Promise<string>
  readToBuffer(path: string): Promise<Buffer>
  readToUint8Array(path: string): Promise<Uint8Array>
  deleteFile(path: string): Promise<void>
  deleteDirectory(path: string): Promise<void>
  createDirectory(path: string): Promise<void>
  moveFile(from: string, to: string): Promise<void>
  copyFile(from: string, to: string): Promise<void>
  stat(path: string): Promise<StatEntry>
  list(path: string, options?: ListOptions): DirectoryListing  // AsyncIterable
  changeVisibility(path: string, visibility: Visibility): Promise<void>
  visibility(path: string): Promise<Visibility>
  fileExists(path: string): Promise<boolean>
  directoryExists(path: string): Promise<boolean>
  publicUrl(path: string, options?: PublicUrlOptions): Promise<string>
  temporaryUrl(path: string, options: TemporaryUrlOptions): Promise<string>
  checksum(path: string, options?: ChecksumOptions): Promise<string>
  mimeType(path: string, options?: MimeTypeOptions): Promise<string>
  lastModified(path: string): Promise<number>
  fileSize(path: string): Promise<number>
}
```

### Local Adapter (`LocalStorageAdapter`)

```typescript
import { createLocalStorage } from '@stacksjs/storage'

const local = createLocalStorage({ root: './storage' })
```

- Uses Node.js `fs/promises` for file operations
- Path traversal protection: throws if resolved path escapes the root directory
- `write()` auto-creates parent directories with `mkdir({ recursive: true })`
- `moveFile()` uses `fs.rename()`; `copyFile()` uses `fs.copyFile()`
- `checksum()` uses `Bun.CryptoHasher` (default algorithm: `sha256`)
- `temporaryUrl()` generates HMAC-signed URLs using `APP_KEY` env var
- `changeVisibility()` changes POSIX modes: public files/directories use 0644/0755, private use 0600/0700
- `visibility()` reads mode bits; a world-readable entry is public, other modes collapse to private
- MIME type detection is extension-based (supports txt, html, css, js, json, xml, pdf, zip, jpg, jpeg, png, gif, svg, mp4, mp3, wav)
- `list()` returns an async iterable; supports `deep: true` for recursive listing

### Memory adapter stream lifecycle

A move to the same normalized path is a no-op for an existing file, preserving
bytes, visibility and modification time. A missing source still throws.
`putStream` aborts pending reads promptly, cancels the reader and never publishes
partial contents. Stream writes release reader locks on success, failure and
abort. Existing destination contents survive a failed or aborted upload.

### S3 Adapter (`S3StorageAdapter`)

```typescript
import { createS3Storage, S3StorageAdapter } from '@stacksjs/storage'
import { S3Client } from '@stacksjs/ts-cloud'

const client = new S3Client('us-east-1')
const s3 = new S3StorageAdapter(client, { bucket: 'my-bucket', region: 'us-east-1', prefix: 'uploads/' })
```

- Uses `@stacksjs/ts-cloud` S3Client for AWS operations
- Supports key prefix: all paths are prefixed with `config.prefix`
- `write()` auto-detects MIME type from extension and sets `contentType`
- `createDirectory()` is a no-op (S3 directories are implicit)
- `moveFile()` = `copyFile()` + `deleteFile()`
- `deleteDirectory()` lists all objects with prefix and deletes them in bulk
- `temporaryUrl()` uses `client.getSignedUrl()` for pre-signed URLs
- `checksum()` downloads the file content and hashes with `Bun.CryptoHasher`
- `publicUrl()` defaults to `https://<bucket>.s3.<region>.amazonaws.com/<key>`
- `list()` supports pagination via continuation tokens; `deep: true` uses `listAllObjects()`
- `fileExists()` uses `headObject()` and catches 404/NoSuchKey/NotFound errors

Every S3-COMPATIBLE provider is an `s3` disk with a different endpoint, and has
a preset that fills it in: `r2Disk(bucket, accountId)`, `gcsDisk(bucket)`,
`filebaseDisk(bucket)`, `backblazeDisk(bucket, region)`,
`hetznerDisk(bucket, location)`. R2 additionally needs `url` set, because its
API host never serves public objects.

### Azure Adapter (`AzureBlobStorageAdapter`)

```typescript
import { azureDisk, AzureBlobStorageAdapter } from '@stacksjs/storage'

const azure = new AzureBlobStorageAdapter({
  account: 'mystorageaccount',
  accountKey: process.env.AZURE_STORAGE_ACCOUNT_KEY,
  container: 'uploads',
  prefix: 'tenant-7',
})
```

Its own driver rather than an `s3` disk with an endpoint, because Azure is the
one provider with no S3-compatible API.

- Speaks the blob REST API over `fetch`; no SDK, and no lazy-client dance
- Shared Key authorization for server-side calls, service SAS for signed URLs,
  both in `azure-signing.ts` and tested there directly
- `changeVisibility()` THROWS -- Azure has no per-blob ACL. Public access is a
  container property, so `visibility()` reports the container's level, and a
  per-object grant is `signedUrl()`
- `putStream()` stages blocks (Put Block) and commits one Put Block List, so the
  write is atomic; block ids are zero-padded to a fixed width because Azure
  rejects unequal-length ids
- `getStream()` is genuinely incremental, unlike the S3 adapter's buffered one
- `createDirectory()` is a no-op and `deleteDirectory()` deletes by prefix, same
  as S3
- `endpoint` defaults to `https://<account>.blob.core.windows.net`; point it at
  `http://127.0.0.1:10000/devstoreaccount1` for Azurite
- A `sasToken` disk can read and write but cannot sign URLs -- minting a SAS
  needs the account key, and re-serving the configured token would hand out its
  full grant

## File Uploads (UploadedFile)

```typescript
import { UploadedFile, uploadedFile, uploadedFiles } from '@stacksjs/storage'

// Create from native File object
const file = uploadedFile(nativeFile)
const files = uploadedFiles([file1, file2])

// Properties
file.name          // original filename
file.extension     // lowercase extension without dot
file.mimeType      // client MIME type
file.size          // size in bytes
file.file          // underlying File object

// Content access
const buffer = await file.arrayBuffer()
const bytes = await file.bytes()       // Uint8Array
const text = await file.text()

// Validation
file.isValid()     // size > 0
file.isImage()     // MIME starts with 'image/'
file.isVideo()     // MIME starts with 'video/'
file.isAudio()     // MIME starts with 'audio/'
file.isPdf()       // MIME is 'application/pdf'
file.isOneOf(['image/*', 'application/pdf'])  // wildcard match

// Name helpers
file.hashName()                    // UUID-based hash filename: 'a1b2c3d4...f5.jpg'
file.hashName('png')               // override extension: 'a1b2c3d4...f5.png'
file.getClientOriginalName()       // filename without extension
file.getClientOriginalExtension()  // same as .extension
file.getClientMimeType()           // same as .mimeType
file.getSize()                     // human-readable: '1.50 MB'

// Store to disk
const path = await file.store('uploads/avatars')            // default disk: 'local', hash name
const path = await file.store('uploads/', 's3')              // specify disk
const path = await file.storeAs('uploads/', 'avatar.jpg')    // specific name, 'local' disk
const path = await file.storeAs('uploads/', 'pic.jpg', 's3') // specific name, specific disk
const path = await file.storePublicly('images/')              // stores to 'public' disk
const path = await file.storePubliclyAs('images/', 'logo.png')

// Move (write to new location)
const path = await file.move('new/path/file.jpg', 'local')
```

`store()` generates a hash-based filename using `crypto.randomUUID()`. `storeAs()` validates the filename: rejects path traversal (`..`), forward slashes, and backslashes.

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

## Low-Level File Operations

### Read/Write Files

For user-selected local text, use
`readBoundedTextFile(path, { maxBytes })` from
`@stacksjs/storage/bounded-text-file`. Its standalone entrypoint avoids the
facade/config graph. It checks the opened descriptor, caps reads at the byte
limit plus one, strictly decodes UTF-8, rejects final symlinks and nonregular
files without waiting for FIFO writers, and closes its descriptor. Parent
directories are followed, so callers own path authorization. See the storage
package README for errors, platform requirements and concurrent-write limits.
`readTextFile`, `get` and disk readers do not provide these guarantees.

```typescript
import { readJsonFile, readTextFile, readPackageJson, writeFile, writeJsonFile, writeTextFile, put, get } from '@stacksjs/storage'

// JSON files (auto-detects indent and newline style)
const jsonFile = await readJsonFile('package.json')
// Returns { path, data (parsed), indent, newline }
await writeJsonFile(jsonFile)  // preserves formatting

// Package.json helper
const pkg = await readPackageJson('package.json')

// Text files
const textFile = await readTextFile('config.txt')
// Returns { path, data (string) }
await writeTextFile({ path: 'out.txt', data: 'content' })

// Bun.write shorthand
const bytes = await writeFile('output.txt', 'data')  // returns bytes written

// Simple put/get
put('file.txt', 'contents')          // sync write, auto-creates dirs
const content = await get('file.txt') // async read via Bun.file().text()
```

### Copy

```typescript
import { copy, copyFile, copyFolder } from '@stacksjs/storage'

copy('src.txt', 'dest.txt')                   // single file
copy(['a.txt', 'b.txt'], 'dest/')             // multiple files
copy('srcDir/', 'destDir/')                    // directory (recursive)
copy('srcDir/', 'destDir/', ['node_modules'])  // with exclusions
copyFile('src.txt', 'dest.txt')                // single file only
copyFolder('srcDir/', 'destDir/', ['dist'])     // directory with exclusions
```

### Move/Rename

```typescript
import { storage } from '@stacksjs/storage'

const result = await storage.move('old.txt', 'new.txt')                    // single file
const result = await storage.move(['a.txt', 'b.txt'], 'dest/')             // multiple files to directory
const result = await storage.move('old.txt', 'new.txt', { overwrite: true })

const result = await storage.rename('old.txt', 'new.txt')
// Returns Result<{ message: string }, Error>
```

Low-level storage.move/rename returns a Result; inspect an error result instead
of assuming an awaited call succeeded. The facade Storage.move targets a disk
and has a different void/error contract.

Overwrite retains native file/empty-directory rename and uses a recoverable
backup for directory/type replacements the OS refuses. Inspect
`StorageRenameRecoveryError` from `@stacksjs/storage/move` for lock, backup,
phase, original cause and recovery errors. An installed result can still report
cleanup failure. Read the storage README's recoverable-rename contract before
using this for complete generated bundles: callers validate content and control
the parents; two-step directory visibility is not atomic, and interrupted locks
are preserved for inspection rather than removed by age.

### Delete

```typescript
import { del, deleteFile, deleteFolder, deleteEmptyFolder, deleteEmptyFolders, deleteGlob, isDirectoryEmpty } from '@stacksjs/storage'

await del('path')                // auto-detects: file, folder, or glob
await deleteFile('file.txt')     // file only
await deleteFolder('dir/')       // recursive delete
await deleteEmptyFolder('dir/')  // only if empty
await deleteEmptyFolders('parent/')  // recursively delete all empty subdirs
await deleteGlob('dist/*')      // delete matching directories

const result = await isDirectoryEmpty('dir/')  // Result<boolean, Error>
```

All delete functions return `Result<string, Error>` using `@stacksjs/error-handling`.

### Glob

```typescript
import { glob, globSync } from '@stacksjs/storage'

const files = await glob('**/*.ts')
const files = await glob(['src/**/*.ts', 'tests/**/*.ts'])
const files = await glob('**/*.ts', {
  cwd: '/project',
  absolute: true,
  dot: true,         // include dotfiles
  onlyFiles: true,
})

// Sync version
const files = globSync('**/*.ts', { cwd: '/project' })
```

Uses `Bun.Glob` internally.

### Hash

```typescript
import { hashDirectory, hashPath, hashPaths } from '@stacksjs/storage'

const hash = hashDirectory('src/')                    // SHA-256 of all files
const hash = hashPath('src/index.ts')                 // SHA-256 of single file or directory
const hash = hashPaths(['src/', 'tests/'])            // combined SHA-256
const hash = hashPaths('src/index.ts')                // accepts single string too
```

All use `createHash('sha256')` from Node.js crypto.

### Zip/Compression

```typescript
import { zip, unzip, archive, unarchive, compress, decompress } from '@stacksjs/storage'
import { gzipSync, gunzipSync, deflateSync, inflateSync } from '@stacksjs/storage'

// Shell-based zip (via `zip -r` command)
await zip('src/', 'archive.zip')
await zip(['file1.txt', 'file2.txt'], 'archive.zip')
await zip('src/', 'archive.zip', { cwd: '/project' })
await unzip('archive.zip')
await unzip(['a.zip', 'b.zip'])

// Aliases
archive('src/')    // = zip
unarchive('a.zip') // = unzip
compress(['a', 'b'])  // = zip
decompress('a.zip')   // = unzip

// Bun-native compression (synchronous)
const compressed = gzipSync(data)          // Bun.gzipSync
const decompressed = gunzipSync(compressed) // Bun.gunzipSync
const deflated = deflateSync(data)         // Bun.deflateSync
const inflated = inflateSync(deflated)     // Bun.inflateSync
```

### In-memory ZIP (`zipEntries`)

`zip()` needs files on disk and the `zip` binary. To answer a request with an
archive built from data you already hold (an export, a bundle of generated
CSVs), use `zipEntries()`: it returns the archive's bytes and touches nothing on
disk.

```typescript
import { zipEntries } from '@stacksjs/storage'

const bytes = zipEntries([
  { name: 'members.csv', data: membersCsv },                 // string -> UTF-8
  { name: 'photos/logo.png', data: pngBytes },               // Uint8Array as is
  { name: 'README.txt', data: readme, date: exportedAt },    // per-entry timestamp
], { level: 6, date: new Date() })                           // both optional

return new Response(bytes, {
  headers: {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="export.zip"',
  },
})
```

- Each entry is deflated with Bun's raw DEFLATE when that is smaller, else stored; `level: 0` stores everything. CRC-32 per entry, UTF-8 names (flag bit 11), DOS timestamps (local time, 2-second steps, clamped to 1980-2107), files marked `-rw-r--r--`.
- `options.date` is the timestamp for entries without their own `date` (default now); fix it for byte-identical archives.
- Entry order is kept. It throws on a repeated name, a name that is empty, absolute (`/x`, `C:/x`), or has an empty, `.` or `..` part; backslashes become `/`. No directory entries: folders come from the paths.
- No ZIP64: more than 65,535 entries, or any entry, offset or the archive past 4 GB, throws. Everything is held in memory, so it is for downloads, not backups (use `zip()` there).

### Folder Utilities

```typescript
import { isFolder, isDir, doesFolderExist, createFolder, getFolders } from '@stacksjs/storage'

isFolder('/path')           // boolean, checks fs.statSync().isDirectory()
isDir('/path')              // alias for isFolder
doesFolderExist('/path')    // boolean, checks fs.existsSync()
await createFolder('dir/')  // mkdirSync with recursive: true
const dirs = getFolders('parent/')  // returns subdirectory names
```

### File Query Utilities

```typescript
import { doesExist, doesNotExist, hasFiles, getFiles, deleteFiles } from '@stacksjs/storage'

doesExist('/path')              // file or folder exists
doesNotExist('/path')           // neither file nor folder
hasFiles('dir/')                // directory has any entries
const files = getFiles('dir/')  // all files recursively
const files = getFiles('dir/', ['node_modules'])  // with exclusions
deleteFiles('dir/', ['keep.txt'])  // delete all except exclusions
```

Recursive deletion unlinks symlinks, including an explicit symlink root, without
traversing their targets. Listing skips root and descendant symlink entries and cycles. Symlink ancestors
below the longest cwd/temp anchor reject; platform aliases above it are accepted.
Exclusions protect paths.
Config updates copy own enumerable entries and preserve `__proto__` as data;
inherited fields/getters are not read.

### Config File Helper

```typescript
import { updateConfigFile } from '@stacksjs/storage'

await updateConfigFile('config.json', { key: 'newValue' })
// Reads, merges, writes JSON config file
```

## Types

```typescript
type FileContents = string | Buffer | Uint8Array | ReadableStream

enum Visibility {
  PUBLIC = 'public',
  PRIVATE = 'private',
}

interface StatEntry {
  path: string
  type: 'file' | 'directory'
  visibility: Visibility
  size: number
  lastModified: number        // milliseconds
  mimeType?: string
  metadata?: Record<string, any>
}

interface DirectoryEntry {
  path: string
  type: 'file' | 'directory'
}

interface DirectoryListing extends AsyncIterable<DirectoryEntry> {}

interface ListOptions {
  deep?: boolean
}

interface TemporaryUrlOptions {
  expiresIn: number | Date    // seconds or Date object
}

interface ChecksumOptions {
  algorithm?: 'md5' | 'sha1' | 'sha256'
}

// Filesystem config types
type FilesystemDriver = 'local' | 's3' | 'azure'
type DiskConfig = LocalDiskConfig | S3DiskConfig | AzureDiskConfig

interface LocalDiskConfig {
  driver: 'local'
  root: string
  url?: string
  visibility?: 'public' | 'private'
}

interface S3DiskConfig {
  driver: 's3'
  bucket: string
  region?: string
  prefix?: string
  endpoint?: string
  usePathStyleEndpoint?: boolean
  url?: string
  credentials?: { key: string; secret: string }
  visibility?: 'public' | 'private'
}

interface AzureDiskConfig {
  driver: 'azure'
  account: string
  container: string
  accountKey?: string
  sasToken?: string
  prefix?: string
  url?: string
  endpoint?: string
  visibility?: 'public' | 'private'
}

interface FilesystemConfig {
  default: string
  disks: Record<string, DiskConfig>
}
```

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
Azure containers must exist already. An adapter's optional streaming, signed
URL and presigned write methods must be checked before a generic call.
