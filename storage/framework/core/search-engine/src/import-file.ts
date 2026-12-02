import type { SearchEngineDriver, SearchImportOptions, SearchImportResult } from '@stacksjs/types'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { createGunzip, createZstdDecompress } from 'node:zlib'

/**
 * A `.jsonl` file as a byte stream, decompressed on the fly when it ends in
 * `.zst` / `.zstd` or `.gz`. Read in chunks, never whole.
 */
export function jsonlFileStream(path: string): ReadableStream<Uint8Array> {
  if (!/\.(?:jsonl|ndjson)(?:\.(?:zstd?|gz))?$/i.test(path))
    throw new TypeError(`[search] ${path}: expected a .jsonl or .ndjson file, optionally .zst or .gz compressed`)
  let stream: Readable = createReadStream(path)
  if (/\.zstd?$/i.test(path)) stream = stream.pipe(createZstdDecompress())
  else if (/\.gz$/i.test(path)) stream = stream.pipe(createGunzip())
  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
}

/** Import a JSONL file (one document per line) into an index through the driver's streamed import. */
export async function importJsonlFile(
  driver: Pick<SearchEngineDriver, 'importDocuments'>,
  index: string,
  path: string,
  options: SearchImportOptions = {},
): Promise<SearchImportResult> {
  return await driver.importDocuments(index, jsonlFileStream(path), options)
}
