import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { Storage } from '@stacksjs/storage'
import { video } from '@stacksjs/video'
import { runTask } from '../Actions/Dashboard/Content/file-metadata'
import { databaseMetadataStore } from '../Actions/Dashboard/Content/file-metadata-store'
import { VARIANT_PREFIX } from './OptimizeStorageImageJob'

const MAX_VIDEO_SOURCE_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB

export function assertSafeStorageMediaPath(rawPath: string, jobName: string): string {
  if (!rawPath || typeof rawPath !== 'string')
    throw new Error(`[${jobName}] payload.path is required`)
  if (rawPath.includes('\0') || rawPath.includes('\\') || rawPath.startsWith('/'))
    throw new Error(`[${jobName}] Invalid storage path`)

  const segments = rawPath.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..'))
    throw new Error(`[${jobName}] Storage path must not contain traversal or empty segments`)

  return rawPath
}

async function stageStorageFileToDisk(
  adapter: ReturnType<typeof Storage.disk>,
  storagePath: string,
  destination: string,
  maxBytes: number,
  jobName: string,
): Promise<void> {
  if (typeof adapter.read === 'function') {
    const stream: unknown = await adapter.read(storagePath)

    if (stream && (Symbol.asyncIterator in Object(stream) || typeof (stream as { getReader?: unknown }).getReader === 'function')) {
      const ws = createWriteStream(destination)
      let total = 0

      try {
        if (typeof (stream as { getReader?: unknown }).getReader === 'function') {
          const reader = (stream as ReadableStream<Uint8Array>).getReader()

          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done)
                break

              total += value.byteLength
              if (total > maxBytes)
                throw new Error(`[${jobName}] Source file exceeds maximum allowed size (${maxBytes} bytes)`)

              if (!ws.write(value))
                await new Promise<void>(resolve => ws.once('drain', resolve))
            }
          }
          finally {
            reader.releaseLock()
          }
        }
        else {
          for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
            total += buf.byteLength
            if (total > maxBytes)
              throw new Error(`[${jobName}] Source file exceeds maximum allowed size (${maxBytes} bytes)`)

            if (!ws.write(buf))
              await new Promise<void>(resolve => ws.once('drain', resolve))
          }
        }

        await new Promise<void>((resolve, reject) => {
          ws.on('error', reject)
          ws.end(() => resolve())
        })

        return
      }
      catch (err) {
        ws.destroy()
        throw err
      }
    }
  }

  const buffer: Uint8Array = await adapter.readToBuffer(storagePath)
  if (buffer.byteLength > maxBytes)
    throw new Error(`[${jobName}] Source file exceeds maximum allowed size (${maxBytes} bytes)`)

  await writeFile(destination, buffer)
}

/**
 * Transcode an uploaded video to mp4 and HLS (stacksjs/stacks#2578).
 *
 * #2578 asked whether video was in scope at all, on the grounds that mp4 and
 * HLS mean ffmpeg - a heavyweight external binary, its licensing, and its
 * provisioning across every deploy target. That question is already answered
 * here: `@stacksjs/video` is built on `ts-videos`, which does the encoding
 * itself, so there is no external binary to provision and no licence to take a
 * view on. The decision the issue wanted made was made before it was written.
 *
 * Renditions and the HLS playlist go to the same disk under `.variants/`,
 * alongside the image variants and hidden from the listing for the same reason.
 *
 * The profile has to be supplied by the caller. `ts-videos` can inspect a file,
 * but the dashboard already knows the dimensions it needs from the upload, and
 * a job that guesses wrong builds a ladder nobody asked for.
 */
interface TranscodeStorageVideoPayload {
  disk: string
  path: string
  profile: Parameters<ReturnType<typeof video>['profile']>[0]
  /** Cap the ladder at this height. Omit for every rung up to the source. */
  maxHeight?: number
}

export default new Job({
  name: 'TranscodeStorageVideo',
  description: 'Transcode an uploaded video to mp4 and HLS (background)',
  queue: 'media',
  // Fewer tries than the image job: a transcode is minutes of CPU, and a video
  // that fails three times is not going to succeed on a fourth.
  tries: 2,
  backoff: [60, 300],

  async handle(payload: TranscodeStorageVideoPayload) {
    if (!payload?.disk || !payload?.path)
      throw new Error('[TranscodeStorageVideo] payload.disk and payload.path are required')
    if (!payload?.profile)
      throw new Error('[TranscodeStorageVideo] payload.profile is required - the ladder is derived from it')

    const safePath = assertSafeStorageMediaPath(payload.path, 'TranscodeStorageVideo')

    return await runTask(databaseMetadataStore, payload.disk, safePath, 'transcode', async () => {
      const adapter = Storage.disk(payload.disk)
      const staging = await mkdtemp(join(tmpdir(), 'stacks-transcode-'))

      try {
        const source = join(staging, basename(safePath))
        await stageStorageFileToDisk(adapter, safePath, source, MAX_VIDEO_SOURCE_BYTES, 'TranscodeStorageVideo')

        const delivery = await video(source)
          .profile(payload.profile)
          .ladder(payload.maxHeight ?? 'auto')
          .output(['mp4'])
          .streaming(['hls'])
          .process()

        // `files` is the whole delivery - renditions, playlists and segments -
        // keyed by its path within the output. Written one at a time rather
        // than in parallel: a transcode already saturated the box, and a
        // hundred concurrent uploads to object storage is how the last step of
        // a ten-minute job fails on a rate limit.
        const prefix = `${VARIANT_PREFIX}/${safePath}`

        for (const [name, bytes] of Object.entries(delivery.files)) {
          assertSafeStorageMediaPath(name, 'TranscodeStorageVideo')
          await adapter.write(`${prefix}/${name}`, bytes)
        }

        log.debug(`[TranscodeStorageVideo] ${safePath}: ${Object.keys(delivery.files).length} files`)

        return {
          files: Object.keys(delivery.files).length,
          renditions: delivery.derivatives.length,
        }
      }
      finally {
        await rm(staging, { force: true, recursive: true })
      }
    })
  },
})
