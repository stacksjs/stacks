import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { Storage } from '@stacksjs/storage'

/**
 * Scan a presigned upload waiting under the staging prefix and promote it to
 * its final key, or quarantine it (stacksjs/stacks#3326).
 *
 * Dispatch it with `{ disk, path }` from a confirm action, or from an S3
 * `ObjectCreated` notification on the staging prefix for promotion without a
 * client round trip. A scanner that could not answer leaves the upload staged
 * and throws, so the queue retries it.
 */
interface ScanStagedUploadPayload {
  disk?: string
  /** The staged path, e.g. `incoming/avatars/abc.png`. */
  path: string
}

export default new Job({
  name: 'ScanStagedUpload',
  description: 'Malware-scan a presigned upload and promote it (background)',
  queue: 'media',
  tries: 5,
  backoff: [10, 30, 90, 300],

  async handle(payload: ScanStagedUploadPayload) {
    if (!payload?.path)
      throw new Error('[ScanStagedUpload] payload.path is required')

    const result = await Storage.confirmUpload(payload.path, { disk: payload.disk })
    if (result.status === 'pending')
      throw new Error(`[ScanStagedUpload] ${payload.path} could not be scanned yet: ${result.scan?.error ?? 'scanner unavailable'}`)

    log.debug(`[ScanStagedUpload] ${payload.path}: ${result.status}`)
    return { status: result.status, path: result.path, quarantineId: result.quarantineId }
  },
})
