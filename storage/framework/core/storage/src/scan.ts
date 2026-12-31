/**
 * The one place storage asks `@stacksjs/malware` for a verdict, so every
 * write path (`Storage.put`, `UploadedFile.store*`, `putStream`, presigned
 * promotion) scans the same way and an upload is scanned once.
 */

import type { AssertCleanOptions, MalwareScanResult, ScanInput } from '@stacksjs/malware'
import { assertClean, scanEnabled } from '@stacksjs/malware'

/** `true`/`false`, or scan options for this one write. */
export type StorageScanOption = boolean | Omit<AssertCleanOptions, 'surface' | 'file'>

export interface ScanContext {
  /** The upload object, so a verdict from validation is reused. */
  file?: object
  originalName?: string
  intendedPath?: string
}

/** Whether a write with this option scans. Undefined follows `config/malware.ts`. */
export function shouldScan(option: StorageScanOption | undefined): boolean {
  if (option === false) return false
  if (option === undefined) return scanEnabled('storage')

  return true
}

/**
 * Scan bytes headed for a disk. Returns the verdict, or `undefined` when
 * scanning is off. Throws `MalwareDetectedError` (after quarantining) or
 * `MalwareScanError` instead of returning anything unsafe.
 */
export async function scanUploadBytes(input: ScanInput, option: StorageScanOption | undefined, context: ScanContext = {}): Promise<MalwareScanResult | undefined> {
  if (!shouldScan(option)) return undefined

  const extra = typeof option === 'object' ? option : {}
  return assertClean(input, {
    originalName: context.originalName,
    intendedPath: context.intendedPath,
    ...extra,
    file: context.file,
    // An explicit `scan: true` scans even when the storage surface is off.
    surface: option === undefined ? 'storage' : undefined,
  })
}
