import { Job } from '@stacksjs/queue'
import { Storage } from '@stacksjs/storage'
import { databaseMetadataStore } from '../Actions/Dashboard/Content/file-metadata-store'
import type { DeferredTask } from '../Actions/Dashboard/Content/file-scan'
import { scanStoredFile } from '../Actions/Dashboard/Content/file-scan'

/**
 * Malware-scan a stored file and record the verdict as its `scan` task
 * (stacksjs/stacks#3327).
 *
 * `Storage.put` already scans uploads synchronously; this covers files that
 * arrive by other paths (a re-run, a promoted presigned upload, a file written
 * by a worker) and makes the result durable, next to optimize, transcode, tag
 * and preview. The other tasks for the file wait for it: they arrive in
 * `then`, and are dispatched on a clean verdict or recorded `skipped` on a
 * detection. A detected file is quarantined and removed from the disk.
 */
interface ScanStorageFilePayload {
  disk: string
  path: string
  /** Tasks to dispatch once the file is clean. */
  then?: DeferredTask[]
}

export default new Job({
  name: 'ScanStorageFile',
  description: 'Malware-scan a stored file and record the verdict (background)',
  queue: 'media',
  tries: 5,
  backoff: [10, 30, 90, 300],

  async handle(payload: ScanStorageFilePayload) {
    if (!payload?.disk || !payload?.path)
      throw new Error('[ScanStorageFile] payload.disk and payload.path are required')

    return await scanStoredFile(
      databaseMetadataStore,
      Storage.disk(payload.disk),
      payload.disk,
      payload.path,
      payload.then ?? [],
      async (job, data) => {
        const { Jobs } = await import('@stacksjs/queue')
        await Jobs.dispatch(job, data)
      },
    )
  },
})
