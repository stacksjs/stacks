import type { SearchEngineDriver, SearchImportOptions, SearchImportResult } from '@stacksjs/types'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { createGunzip, createZstdDecompress } from 'node:zlib'

export type JsonlFileExtension =
  | '.jsonl'
  | '.ndjson'
  | '.jsonl.gz'
  | '.jsonl.zst'
  | '.jsonl.zstd'
  | '.ndjson.gz'
  | '.ndjson.zst'
  | '.ndjson.zstd'

// eslint-disable-next-line ts/no-empty-object-type
export type JsonlFilePath = `${string}${JsonlFileExtension}` | (string & {})

/**
 * A `.jsonl` file as a byte stream, decompressed on the fly when it ends in
 * `.zst` / `.zstd` or `.gz`. Read in chunks, never whole.
 */
export function jsonlFileStream(path: JsonlFilePath): ReadableStream<Uint8Array> {
  if (!/\.(?:jsonl|ndjson)(?:\.(?:zstd?|gz))?$/i.test(path))
    throw new TypeError(`[search] ${path}: expected a .jsonl or .ndjson file, optionally .zst or .gz compressed`)

  const source = createReadStream(path)
  let stream: Readable = source

  if (/\.zstd?$/i.test(path) || /\.gz$/i.test(path)) {
    const decompressor = /\.zstd?$/i.test(path) ? createZstdDecompress() : createGunzip()
    // Node `pipe()` does not propagate source errors; forward them so missing/unreadable
    // files reject the Web ReadableStream instead of crashing with an unhandled 'error' event.
    source.on('error', err => decompressor.destroy(err))
    decompressor.on('close', () => {
      if (!source.destroyed) source.destroy()
    })
    stream = source.pipe(decompressor)
  }

  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
}

/** Import a JSONL file (one document per line) into an index through the driver's streamed import. */
export async function importJsonlFile(
  driver: Pick<SearchEngineDriver, 'importDocuments'>,
  index: string,
  path: JsonlFilePath,
  options: SearchImportOptions = {},
): Promise<SearchImportResult> {
  return await driver.importDocuments(index, jsonlFileStream(path), options)
}
