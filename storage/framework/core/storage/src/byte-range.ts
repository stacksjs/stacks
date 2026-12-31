/** Refuses a range no file can have. Offsets are whole bytes, and `end` is inclusive. */
export function assertByteRange(path: string, start: number, end?: number): void {
  if (!Number.isInteger(start) || start < 0 || (end !== undefined && (!Number.isInteger(end) || end < start)))
    throw new RangeError(`Invalid byte range ${start}-${end ?? ''} for ${path}`)
}

export function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength)
        controller.enqueue(bytes)
      controller.close()
    },
  })
}

/** The part of bytes already in memory, for a driver that cannot ask its store for a part. */
export function bytesInRange(bytes: Uint8Array, start: number, end?: number): ReadableStream<Uint8Array> {
  return bytesStream(bytes.slice(start, end === undefined ? undefined : end + 1))
}

/**
 * The body of the answer to a request with a `Range`. A start past the end of
 * the file is an empty stream, as it is on a local disk, and a store that
 * ignored the range is an error rather than the wrong bytes.
 */
export async function rangeResponseBody(response: Response, path: string, start: number, end?: number): Promise<ReadableStream<Uint8Array>> {
  if (response.status === 206 && response.body)
    return response.body
  // A store may answer a range that covers the whole file with the whole file.
  const size = Number(response.headers.get('content-length') ?? Number.NaN)
  if (response.status === 200 && response.body && start === 0 && (end === undefined || size <= end + 1))
    return response.body

  await response.body?.cancel().catch(() => {})
  if (response.status === 416)
    return bytesStream(new Uint8Array())
  if (response.status === 200)
    throw new Error(`The storage provider ignored the byte range for ${path}.`)

  throw new Error(`Failed to read ${path} (bytes ${start}-${end ?? ''}): HTTP ${response.status}`)
}
