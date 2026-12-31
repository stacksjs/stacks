import type { JobName } from '@stacksjs/queue'
import type { StorageAdapter } from '@stacksjs/storage'
import type { StorageMetadataStore, StorageTaskKind } from './file-metadata'
import { log } from '@stacksjs/logging'
import { isClean, malwareConfig, quarantine, scan } from '@stacksjs/malware'
import { runTask, StorageTaskSkipped } from './file-metadata'

/**
 * The work behind `ScanStorageFileJob` (stacksjs/stacks#3327), apart from the
 * job so it runs against any metadata store and dispatcher.
 */

export interface DeferredTask {
  kind: StorageTaskKind
  job: JobName
  payload: Record<string, unknown>
}

/** Thrown inside the task to record a detection as `failed` without a retry. */
class MalwareFound extends Error {
  constructor(detail: string) {
    super(`Malware detected: ${detail}`)
    this.name = 'MalwareFound'
  }
}

/**
 * Scan one stored file and record the verdict as its `scan` task. On a clean
 * verdict dispatch `then`; on a detection quarantine the file, delete it and
 * record every task in `then` as `skipped`. A scanner that could not answer
 * throws (after recording `failed`), so the queue retries.
 */
export async function scanStoredFile(
  store: StorageMetadataStore,
  adapter: StorageAdapter,
  disk: string,
  path: string,
  then: readonly DeferredTask[],
  dispatch: (job: JobName, payload: Record<string, unknown>) => Promise<void>,
): Promise<{ verdict: 'clean' | 'infected' | 'missing' }> {
  let detected = false
  let missing = false
  try {
    await runTask(store, disk, path, 'scan', async () => {
      if (!(await adapter.fileExists(path))) {
        missing = true
        throw new StorageTaskSkipped('The file is no longer on the disk.')
      }

      if (typeof adapter.getStream !== 'function')
        throw new Error(`Disk '${disk}' cannot stream files to the scanner.`)

      const result = await scan(await adapter.getStream(path))

      if (result.verdict === 'infected' || result.verdict === 'suspicious') {
        const record = await quarantine(await adapter.getStream(path), result, {
          surface: 'fileManager',
          originalName: path.split('/').pop(),
          intendedPath: `${disk}:${path}`,
        }).catch(() => null)
        await adapter.deleteFile(path)
        const detail = `${result.signature ?? result.verdict}${record ? ` (quarantine ${record.id})` : ''}`
        void Promise.resolve(log.warn(`[ScanStorageFile] removed ${disk}:${path}: ${detail}`)).catch(() => {})
        detected = true
        throw new MalwareFound(detail)
      }

      if (!isClean(result, malwareConfig().failClosed))
        throw new Error(`The scanner could not answer: ${result.error ?? 'unknown error'}`)

      return { verdict: result.verdict, driver: result.driver }
    })
  }
  catch (error) {
    if (!(error instanceof MalwareFound))
      throw error
  }

  if (detected || missing) {
    for (const task of then) {
      await store.writeTask(disk, path, {
        kind: task.kind,
        state: 'skipped',
        attempts: 0,
        error: detected ? 'The malware scan rejected this file.' : 'The file is no longer on the disk.',
        finishedAt: new Date().toISOString(),
      })
    }

    return { verdict: detected ? 'infected' : 'missing' }
  }

  for (const task of then) {
    try {
      await dispatch(task.job, task.payload)
    }
    catch (error) {
      await store.writeTask(disk, path, {
        kind: task.kind,
        state: 'failed',
        attempts: 0,
        error: (error as Error).message,
        finishedAt: new Date().toISOString(),
      })
    }
  }
  return { verdict: 'clean' }
}
