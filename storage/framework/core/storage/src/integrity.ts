import { createHash } from 'node:crypto'
import { Storage } from './facade'

/**
 * Assert that a storage disk is private (not named `'public'` and not configured
 * with `visibility: 'public'`). Throws if the disk would expose private tenant files.
 */
export function assertPrivateDisk(disk?: string): string {
  const name = disk || Storage.getDefaultDisk()
  if (name === 'public')
    throw new Error(`Storage disk "${name}" is public and cannot store private files.`)
  const cfg = Storage.getDiskConfig(name)
  if (cfg?.visibility === 'public')
    throw new Error(`Storage disk "${name}" has visibility "public" and cannot store private files.`)
  return name
}

export interface IntegrityResult {
  bytes: number
  sha256: string
}

/**
 * Write a stream or byte payload to a private disk while computing SHA-256 and
 * enforcing a hard byte ceiling without requiring multiple full copies in RAM.
 */
export async function writeWithIntegrity(
  disk: string,
  key: string,
  source: Uint8Array | ReadableStream<Uint8Array>,
  options: { maxBytes: number, contentType?: string },
): Promise<IntegrityResult> {
  assertPrivateDisk(disk)
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)
    throw new RangeError('maxBytes must be a positive safe integer')

  const hash = createHash('sha256')
  let total = 0
  let payload: Uint8Array

  if (source instanceof Uint8Array) {
    if (source.byteLength > options.maxBytes)
      throw new Error(`Payload exceeds maximum size of ${options.maxBytes} bytes.`)
    hash.update(source)
    total = source.byteLength
    payload = source
  }
  else {
    const chunks: Uint8Array[] = []
    const reader = source.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        total += value.byteLength
        if (total > options.maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`Payload exceeds maximum size of ${options.maxBytes} bytes.`)
        }
        hash.update(value)
        chunks.push(value)
      }
    }
    finally {
      reader.releaseLock()
    }
    payload = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      payload.set(chunk, offset)
      offset += chunk.byteLength
    }
  }

  const sha256 = hash.digest('hex')
  await Storage.disk(disk).put(key, payload, options.contentType ? { contentType: options.contentType } : undefined)
  return { bytes: total, sha256 }
}
