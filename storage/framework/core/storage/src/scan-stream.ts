/**
 * `putStream` with a malware scan in the middle (stacksjs/stacks#3325).
 *
 * The incoming stream is split in lockstep: one branch goes to the adapter's
 * `putStream` under a temporary key, the other to `@stacksjs/malware`. The
 * next chunk is read from the source only once both branches have taken the
 * previous one, so a slow scanner slows the upload instead of growing memory
 * (`ReadableStream.tee()` would buffer the slower branch without limit).
 *
 * Only a final verdict promotes the temporary object to the requested path.
 * Promotion is the adapter's `moveFile`: a rename on local and Bun disks, a
 * pointer move on the memory disk, and a server-side copy plus delete on S3
 * and Azure, which costs one extra request and, for objects over 5 GB on S3,
 * a multipart copy. The object at the final path never holds unscanned bytes.
 */

import type { MalwareScanResult } from '@stacksjs/malware'
import type { StorageScanOption } from './scan'
import type { PutResult, PutStreamOptions, StorageAdapter } from './types'
import { isClean, malwareConfig, MalwareDetectedError, MalwareScanError, quarantine, scan } from '@stacksjs/malware'
import { log } from '@stacksjs/logging'
import { shouldScan } from './scan'

type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

/** Where streamed uploads wait for their verdict, at the disk root. */
export const SCAN_STAGING_DIR = '.scanning'

export interface ScannedPutStreamOptions extends PutStreamOptions {
  /** Malware-scan the stream. Defaults to the `storage` switch in `config/malware.ts`. */
  scan?: StorageScanOption
}

/**
 * Split a stream into two that advance together. Each output has no queue of
 * its own; at most one chunk is held between them. Cancelling one output lets
 * the other run on alone; cancelling both cancels the source.
 */
export function lockstepTee(source: ReadableStream<Uint8Array>): [ReadableStream<Uint8Array>, ReadableStream<Uint8Array>] {
  const reader = source.getReader()
  const next = [0, 0] // index of the chunk each branch wants next
  const cancelled = [false, false]
  let current: { n: number, result: ReadResult } | null = null
  let reading: Promise<void> | null = null
  let lastRead = -1
  let failure: unknown = null
  let wake: Array<() => void> = []

  const notify = (): void => {
    const waiters = wake
    wake = []
    for (const w of waiters) w()
  }

  const consumedBy = (branch: number, n: number): boolean => cancelled[branch] === true || (next[branch] ?? 0) > n

  async function chunk(branch: number): Promise<ReadResult> {
    const k = next[branch] ?? 0

    while (true) {
      if (cancelled[branch]) return { done: true, value: undefined }
      if (failure) throw failure
      if (current && current.n === k) return current.result

      if (!reading && k === lastRead + 1 && consumedBy(0, lastRead) && consumedBy(1, lastRead)) {
        reading = (async () => {
          try {
            const result = await reader.read()
            lastRead++
            current = { n: lastRead, result }
          }
          catch (error) {
            failure = error
          }
          finally {
            reading = null
            notify()
          }
        })()
      }

      await new Promise<void>(resolve => wake.push(resolve))
    }
  }

  const branch = (i: number): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await chunk(i)

      if (result.done) {
        next[i] = (next[i] ?? 0) + 1
        notify()
        controller.close()
        return
      }

      next[i] = (next[i] ?? 0) + 1
      controller.enqueue(result.value)
      notify()
    },
    async cancel(reason) {
      cancelled[i] = true
      notify()
      if (cancelled[0] && cancelled[1]) await reader.cancel(reason).catch(() => {})
    },
  }, { highWaterMark: 0 })

  return [branch(0), branch(1)]
}

function stagingKey(path: string): string {
  const name = path.split('/').pop() || 'upload'
  return `${SCAN_STAGING_DIR}/${crypto.randomUUID()}-${name.replace(/[^\w.-]/g, '_')}`
}

async function discard(adapter: StorageAdapter, key: string): Promise<void> {
  try {
    if (await adapter.fileExists(key)) await adapter.deleteFile(key)
  }
  catch (error) {
    void Promise.resolve(log.warn(`[storage] could not delete staged upload ${key}: ${(error as Error).message}`)).catch(() => {})
  }
}

/**
 * Stream into `adapter` at `path`, scanning on the way. Throws
 * `MalwareDetectedError` (after quarantining the staged bytes) or
 * `MalwareScanError` and leaves nothing at `path`; on a clean verdict returns
 * the adapter's result for `path` plus the verdict.
 */
export async function scanningPutStream(
  adapter: StorageAdapter,
  path: string,
  stream: ReadableStream<Uint8Array>,
  options: ScannedPutStreamOptions = {},
  context: { disk?: string } = {},
): Promise<PutResult & { scan?: MalwareScanResult }> {
  if (typeof adapter.putStream !== 'function')
    throw new Error('[storage] this disk does not support putStream - adapter is missing the optional method')

  const { scan: scanOption, ...putOptions } = options
  if (!shouldScan(scanOption)) return adapter.putStream(path, stream, putOptions)

  const scanOptions = typeof scanOption === 'object' ? scanOption : {}
  const staged = stagingKey(path)
  const [toDisk, toScanner] = lockstepTee(stream)

  // If either side fails, the other must not wait on it forever.
  const aborter = new AbortController()
  const onAbort = (): void => aborter.abort(putOptions.signal?.reason)
  if (putOptions.signal) {
    if (putOptions.signal.aborted) aborter.abort(putOptions.signal.reason)
    else putOptions.signal.addEventListener('abort', onAbort, { once: true })
  }

  let written: PromiseSettledResult<PutResult>
  let result: PromiseSettledResult<MalwareScanResult>
  try {
    const write = adapter.putStream(staged, toDisk, { ...putOptions, signal: aborter.signal })
      .catch(async (error: unknown) => {
        await toDisk.cancel(error).catch(() => {})
        throw error
      })
    const verdict = scan(toScanner, scanOptions)
      .then(async (r) => {
        // Release the scanner branch immediately once scan() finishes so an
        // early return (maxBytes / signature hit / error) cannot deadlock toDisk.
        await toScanner.cancel().catch(() => {})
        if (r.verdict === 'error' && malwareConfig().failClosed)
          aborter.abort(new MalwareScanError(r, { surface: 'storage' }))
        return r
      })
      .catch(async (error: unknown) => {
        await toScanner.cancel(error).catch(() => {})
        if (malwareConfig().failClosed)
          aborter.abort(error)
        throw error
      })

    ;[written, result] = await Promise.allSettled([write, verdict])
  }
  finally {
    putOptions.signal?.removeEventListener('abort', onAbort)
  }
  const scanned: MalwareScanResult = result.status === 'fulfilled'
    ? result.value
    : { verdict: 'error', error: String(result.reason), driver: 'unknown', durationMs: 0 }

  if (written.status === 'rejected') {
    await discard(adapter, staged)
    if (scanned.verdict === 'error' && aborter.signal.aborted && !putOptions.signal?.aborted)
      throw new MalwareScanError(scanned, { surface: 'storage' })

    throw written.reason
  }

  if (scanned.verdict === 'infected' || scanned.verdict === 'suspicious') {
    let quarantineId: string | undefined

    if (scanOptions.quarantine !== false && typeof adapter.getStream === 'function') {
      try {
        const record = await quarantine(await adapter.getStream(staged), scanned, {
          surface: 'storage',
          originalName: scanOptions.originalName ?? path.split('/').pop(),
          intendedPath: `${context.disk ?? 'disk'}:${path}`,
          context: scanOptions.context,
        })
        quarantineId = record?.id
      }
      catch (error) {
        void Promise.resolve(log.error(`[storage] could not quarantine a detected upload: ${(error as Error).message}`)).catch(() => {})
      }
    }

    await discard(adapter, staged)
    void Promise.resolve(log.warn(`[malware] refused stream to ${path}: ${scanned.signature ?? scanned.verdict}${quarantineId ? ` (quarantine ${quarantineId})` : ''}`)).catch(() => {})
    throw new MalwareDetectedError(scanned, { surface: 'storage', quarantineId, intendedPath: `${context.disk ?? 'disk'}:${path}` })
  }

  if (!isClean(scanned, malwareConfig().failClosed)) {
    await discard(adapter, staged)
    void Promise.resolve(log.error(`[malware] stream to ${path} not scanned: ${scanned.error}`)).catch(() => {})
    throw new MalwareScanError(scanned, { surface: 'storage' })
  }

  try {
    await adapter.moveFile(staged, path)
  }
  catch (error) {
    await discard(adapter, staged)
    throw error
  }
  return { ...written.value, path, scan: scanned }
}
