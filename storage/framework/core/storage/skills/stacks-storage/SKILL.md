---
name: stacks-storage
description: Use for file storage - Storage facade, local/S3 disks, uploads, MIME, signed URLs.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Storage

Laravel-style `Storage` facade with local/S3/Azure/memory/Bun adapters, automatic malware scanning on writes, staged presigned uploads, resumable chunked upload sessions, `locateFile` streaming, and low-level fs/zip helpers.

## Key Paths

- Core package: `storage/framework/core/storage/src/` (`facade.ts`, `uploaded-file.ts`, `upload-sessions.ts`, `types.ts`, `types/filesystem.ts`, `adapters/{local,s3,azure,memory,bun}.ts`, `azure-signing.ts`, `files.ts`, `bounded-text-file.ts`, `completed-artifact-directory.ts`, `folders.ts`, `copy.ts`, `move.ts`, `delete.ts`, `hash.ts`, `glob.ts`, `zip.ts`, `helpers.ts`)
- Configuration: `config/filesystems.ts` (`STORAGE_DRIVER`, `AWS_S3_BUCKET`, `STORAGE_PUBLIC_URL`)

## Core Workflows

- **Scanned writes (default on via `config/malware.ts`):** use `Storage.put(file, opts)`, `Storage.putStream(path, stream, { disk, scan })`, `Storage.writeScanned(path, bytes, { disk, surface })`, or `UploadedFile.store*()`. Raw `Storage.disk(name).write()` / `.putStream()` skip scanning.
- **Presigned direct uploads:** `Storage.presignedUploadUrl()` / `presignedUploadPolicy()` stage under `incoming/`, then promote with `Storage.confirmUpload(path, { disk })` (or `ScanStagedUploadJob`); browser helper `useDirectUpload()`.
- **Large resumable uploads (>8 MiB):** `createUploadSessions()`, `handleUploadSessionRequest()`, `receiveUpload()`, and browser `sendUpload()` / `uploadInParts()` (`@stacksjs/browser`).
- **Large file serving:** `locateFile(path, { disks, expiresIn })` returns lazy `Bun.file` (for `Range` responses via `videoFileResponse`) or a temporary signed redirect URL.

## When to Read References

- [references/uploads-malware-and-sessions.md](references/uploads-malware-and-sessions.md) - Full exports, malware scan contracts (`MalwareDetectedError` / `MalwareScanError`), presigned upload staging, chunked upload sessions, `locateFile`, `localDisk`/`s3Disk`/`configFromEnv`, `config/filesystems.ts`, and `ensureBucket` TLS policy behavior.
- [references/facade-and-operations.md](references/facade-and-operations.md) - `StorageManager` methods, `StorageAdapter` interface, `UploadedFile`, low-level file operations, and types.
- [UPLOADS-AND-DISKS.md](UPLOADS-AND-DISKS.md) - Direct-to-provider writes, signed downloads, tenant scoping, large streams, and cross-disk transfers.

## Gotchas

- Default disk is `local` (`<project>/storage/app`, not project root); `public` disk root is `<project>/public` (served from app origin with no `/storage` prefix). `filesystems.driver` names a configured disk; facade adapters are `local`, `s3`, `azure`. S3 disk registers only when `s3.bucket` is set.
- `Storage.list()` returns an `AsyncIterable` (`for await`); `checksum()` defaults to `sha256` (not `md5`).
- `temporaryUrl()` signs local URLs with HMAC using `APP_KEY` and S3 URLs via `getSignedUrl()`. Query visibility through the adapter - a `publicUrl` does not grant public read access; Azure forbids per-object visibility changes.
- `LocalStorageAdapter` blocks path traversal; `UploadedFile.storeAs()` rejects `..`, `/`, `\`; `UploadedFile.hashName()` caches its hash; `S3StorageAdapter` throws without a bucket.
- `Storage` is a pre-instantiated singleton - call `Storage.reset()` between tests.
- Low-level fs helpers (`copy`, `move`, `delete*`) are synchronous `fs`, while the `Storage` facade is async.
- `zip()`/`unzip()` shell out to system binaries; `zipEntries()` is the pure in-memory `Uint8Array` alternative (no ZIP64: refuses >=65,535 entries or 4 GB).
