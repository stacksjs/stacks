/**
 * Presigned uploads that are scanned before anyone can use them
 * (stacksjs/stacks#3326).
 *
 * A browser that PUTs or POSTs straight to S3 never passes its bytes through
 * the app, so the app cannot scan them on the way in. Instead, while scanning
 * is on, presigned URLs and POST policies point at a staging prefix
 * (`incoming/` by default) rather than the final key. The upload is unusable
 * there: nothing hands out its URL. `Storage.confirmUpload(stagedPath)` (or
 * the `ScanStagedUploadJob` queue job) streams the staged object through
 * `@stacksjs/malware`, then promotes it to the final key on a clean verdict,
 * or quarantines it and leaves a rejection marker.
 *
 * `Storage.uploadStatus(stagedPath)` answers `pending`, `clean`, `rejected`
 * or `missing`, from what is on the disk, so a client can poll it from any
 * process.
 *
 * Abandoned uploads: give the staging prefix a lifecycle rule (S3: expire
 * objects under `incoming/` after a day) or run
 * `Storage.pruneStagedUploads()` on a schedule.
 *
 * Promotion without a client confirm: point an S3 event notification for
 * `s3:ObjectCreated:*` under the staging prefix at a queue or Lambda that
 * dispatches `ScanStagedUploadJob` with `{ disk, path }`.
 */

import { createHash, randomUUID } from 'node:crypto'
import type { MalwareScanResult } from '@stacksjs/malware'
import type { PresignedUploadPolicy, PresignedUploadPolicyOptions, PresignedUploadUrl, PresignedUploadUrlOptions, StorageAdapter } from './types'
import { isClean, malwareConfig, quarantine, scan } from '@stacksjs/malware'
import { log } from '@stacksjs/logging'
import { shouldScan, type StorageScanOption } from './scan'

export type UploadStatus = 'pending' | 'clean' | 'rejected' | 'missing'

export interface StagedUploadUrl extends PresignedUploadUrl {
  /** Where the file will live once a clean scan promotes it. */
  finalPath: string
  /** True while the upload waits under the staging prefix for a scan. */
  pending: boolean
}

export interface StagedUploadPolicy extends PresignedUploadPolicy {
  /** The final key (or key prefix) after promotion. */
  finalKey: string
  pending: boolean
}

export interface ConfirmUploadResult {
  status: UploadStatus
  /** The final path, once promoted. */
  path?: string
  /** The final URL, once promoted. Never set for an unscanned object. */
  url?: string
  scan?: MalwareScanResult
  quarantineId?: string
}

/** The staging prefix with exactly one trailing slash, e.g. `incoming/`. */
export function stagingPrefix(): string {
  const prefix = (malwareConfig().staging.prefix || 'incoming/').replace(/^\/+/, '').replace(/\/*$/, '/')
  return prefix === '/' ? 'incoming/' : prefix
}

const REJECTED_DIR = '.rejected'
const SCANNING_DIR = '.scanning'

/** The final path a staged path promotes to. */
export function finalPathFor(stagedPath: string): string {
  const prefix = stagingPrefix()
  if (!stagedPath.startsWith(prefix))
    throw new Error(`[storage] '${stagedPath}' is not a staged upload (expected it under '${prefix}')`)

  const rest = stagedPath.slice(prefix.length)

  if (
    !rest
    || rest.includes('\0')
    || rest.includes('\\')
    || rest.startsWith(`${REJECTED_DIR}/`)
    || rest.startsWith(`${SCANNING_DIR}/`)
    || rest.split(/[/\\]/).some(seg => seg === '.' || seg === '..')
  ) {
    throw new Error(`[storage] '${stagedPath}' is not a staged upload`)
  }

  return rest
}

function rejectionMarker(stagedPath: string): string {
  return `${stagingPrefix()}${REJECTED_DIR}/${finalPathFor(stagedPath)}.json`
}

function scanningDirFor(stagedPath: string): string {
  const hash = createHash('sha256').update(finalPathFor(stagedPath), 'utf8').digest('hex')
  return `${stagingPrefix()}${SCANNING_DIR}/${hash}`
}

function scanningPathFor(stagedPath: string): string {
  // Append an unpredictable random UUID so a client holding a presigned URL or
  // POST policy can never guess and overwrite the locked object mid-scan.
  return `${scanningDirFor(stagedPath)}/${randomUUID()}`
}

export async function stagedPresignedUploadUrl(adapter: StorageAdapter, options: PresignedUploadUrlOptions & { scan?: StorageScanOption }): Promise<StagedUploadUrl> {
  if (typeof adapter.presignedUploadUrl !== 'function')
    throw new Error('[storage] this disk does not support presignedUploadUrl - only S3-style adapters do')

  const { scan: scanOption, ...rest } = options

  if (!shouldScan(scanOption)) {
    const direct = await adapter.presignedUploadUrl(rest)
    return { ...direct, finalPath: direct.path, pending: false }
  }

  const prefix = stagingPrefix().replace(/\/$/, '')
  const staged = await adapter.presignedUploadUrl({ ...rest, dir: rest.dir ? `${prefix}/${rest.dir}` : prefix })
  return { ...staged, finalPath: finalPathFor(staged.path), pending: true }
}

export async function stagedPresignedUploadPolicy(adapter: StorageAdapter, options: PresignedUploadPolicyOptions & { scan?: StorageScanOption }): Promise<StagedUploadPolicy> {
  if (typeof adapter.presignedUploadPolicy !== 'function')
    throw new Error('[storage] this disk does not support presignedUploadPolicy - S3-only')

  const { scan: scanOption, ...rest } = options
  const original = typeof rest.key === 'string' ? rest.key : rest.key.startsWith

  if (!shouldScan(scanOption)) {
    const direct = await adapter.presignedUploadPolicy(rest)
    return { ...direct, finalKey: original, pending: false }
  }

  if (original.includes('\0') || original.includes('\\') || original.split(/[/\\]/).some(seg => seg === '.' || seg === '..'))
    throw new Error('[storage] presigned policy keys must not contain `..` or backslashes')

  const prefix = stagingPrefix()
  const clean = original.replace(/^\/+/, '')
  const firstSegment = clean.split('/')[0] ?? ''
  if (firstSegment === SCANNING_DIR || firstSegment === REJECTED_DIR)
    throw new Error(`[storage] presigned policy keys must not target reserved staging directories (${SCANNING_DIR}/ or ${REJECTED_DIR}/)`)
  if (typeof rest.key !== 'string' && clean === '')
    throw new Error('[storage] staged presigned upload policies with startsWith require a non-empty sub-prefix so internal .scanning/.rejected directories are not writable')

  const key = typeof rest.key === 'string' ? `${prefix}${clean}` : { startsWith: `${prefix}${clean}` }
  const policy = await adapter.presignedUploadPolicy({ ...rest, key })
  return { ...policy, finalKey: clean, pending: true }
}

/**
 * Scan a staged upload and promote it or quarantine it. Safe to call twice:
 * an upload already promoted or rejected reports its status again.
 */
export async function confirmStagedUpload(adapter: StorageAdapter, stagedPath: string, context: { disk?: string } = {}): Promise<ConfirmUploadResult> {
  const finalPath = finalPathFor(stagedPath)

  if (!(await adapter.fileExists(stagedPath))) {
    const status = await stagedUploadStatus(adapter, stagedPath)
    return status === 'clean'
      ? { status, path: finalPath, url: await adapter.publicUrl(finalPath) }
      : { status }
  }

  if (typeof adapter.getStream !== 'function')
    throw new Error('[storage] confirmUpload needs a disk that supports getStream')

  // Move the staged upload to a private, deterministic scanning key before
  // scanning so a client with an unexpired presigned URL cannot swap clean
  // bytes for malware between scan and promotion (TOCTOU) AND concurrent
  // `stagedUploadStatus()` calls observe `'pending'` rather than `'missing'`
  // or a stale `'clean'` for an older object at `finalPath`.
  const lockedPath = scanningPathFor(stagedPath)
  await adapter.moveFile(stagedPath, lockedPath)

  let result: MalwareScanResult

  try {
    result = await scan(await adapter.getStream(lockedPath))
  }
  catch (error) {
    await adapter.moveFile(lockedPath, stagedPath).catch(() => {})
    throw error
  }

  if (result.verdict === 'infected' || result.verdict === 'suspicious') {
    let quarantineId: string | undefined

    try {
      const record = await quarantine(await adapter.getStream(lockedPath), result, {
        surface: 'storage',
        originalName: finalPath.split('/').pop(),
        intendedPath: `${context.disk ?? 'disk'}:${finalPath}`,
      })
      quarantineId = record?.id
    }
    catch (error) {
      void Promise.resolve(log.error(`[storage] could not quarantine staged upload ${stagedPath}: ${(error as Error).message}`)).catch(() => {})
    }

    await adapter.write(rejectionMarker(stagedPath), JSON.stringify({
      rejectedAt: new Date().toISOString(),
      verdict: result.verdict,
      quarantineId,
    }))
    await adapter.deleteFile(lockedPath)
    void Promise.resolve(log.warn(`[malware] refused staged upload ${stagedPath}: ${result.signature ?? result.verdict}`)).catch(() => {})
    return { status: 'rejected', scan: result, quarantineId }
  }

  if (!isClean(result, malwareConfig().failClosed)) {
    // The scanner could not answer: move it back to stagedPath so a retry can scan it.
    await adapter.moveFile(lockedPath, stagedPath).catch(() => {})
    void Promise.resolve(log.error(`[malware] staged upload ${stagedPath} not scanned: ${result.error}`)).catch(() => {})
    return { status: 'pending', scan: result }
  }

  await adapter.moveFile(lockedPath, finalPath)
  return { status: 'clean', path: finalPath, url: await adapter.publicUrl(finalPath), scan: result }
}

/** Where a staged upload stands, read from the disk. */
export async function stagedUploadStatus(adapter: StorageAdapter, stagedPath: string): Promise<UploadStatus> {
  const finalPath = finalPathFor(stagedPath)
  if (await adapter.fileExists(rejectionMarker(stagedPath))) return 'rejected'

  const scanDir = `${scanningDirFor(stagedPath)}/`

  try {
    for await (const entry of adapter.list(scanDir, { deep: false })) {
      if (entry.type === 'file') return 'pending'
    }
  }
  catch {
    // Fall through if directory listing is unavailable on a custom adapter
  }

  if (await adapter.fileExists(stagedPath)) return 'pending'
  if (await adapter.fileExists(finalPath)) return 'clean'

  return 'missing'
}

/** Delete staged uploads nobody confirmed, older than `olderThanMs` (default a day). */
export async function pruneStagedUploads(adapter: StorageAdapter, olderThanMs: number = 24 * 60 * 60 * 1000): Promise<number> {
  const cutoff = Date.now() - olderThanMs
  const prefix = stagingPrefix()
  let removed = 0

  for await (const entry of adapter.list(prefix, { deep: true })) {
    if (entry.type !== 'file') continue

    const path = entry.path.startsWith(prefix) ? entry.path : `${prefix}${entry.path}`

    try {
      if ((await adapter.lastModified(path)) < cutoff) {
        await adapter.deleteFile(path)
        removed++
      }
    }
    catch {}
  }

  return removed
}
