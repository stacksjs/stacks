import type { SearchImportSource } from '@stacksjs/types'

const MAX_IMPORT_LINE_BYTES = 16 * 1024 * 1024

/** Documents from either source: objects as they are, or NDJSON lines parsed one at a time. */
export async function* documentsFrom(source: SearchImportSource, driver: 'typesense' | 'zig-search'): AsyncGenerator<{ doc?: Record<string, unknown>, line: number, error?: string }> {
  let line = 0

  if (source instanceof ReadableStream) {
    const decoder = new TextDecoder()
    let buffered = ''
    const parse = (text: string) => {
      line++
      if (text.trim() === '') return undefined

      try {
        const doc = JSON.parse(text)
        if (!doc || typeof doc !== 'object' || Array.isArray(doc))
          return { line, error: 'not a JSON object' }

        return { doc: doc as Record<string, unknown>, line }
      }
      catch (error) {
        return { line, error: `invalid JSON: ${(error as Error).message}` }
      }
    }

    for await (const chunk of source as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true })
      if (buffered.length > MAX_IMPORT_LINE_BYTES)
        throw new Error(`[search/${driver}] NDJSON import line exceeds maximum length of ${MAX_IMPORT_LINE_BYTES} bytes`)

      let newline = buffered.indexOf('\n')

      while (newline !== -1) {
        const entry = parse(buffered.slice(0, newline).replace(/\r$/, ''))
        buffered = buffered.slice(newline + 1)
        if (entry) yield entry
        newline = buffered.indexOf('\n')
      }

      if (buffered.length > MAX_IMPORT_LINE_BYTES)
        throw new Error(`[search/${driver}] NDJSON import line exceeds maximum length of ${MAX_IMPORT_LINE_BYTES} bytes`)
    }

    buffered += decoder.decode()

    if (buffered.length > 0) {
      const entry = parse(buffered)
      if (entry) yield entry
    }

    return
  }

  for await (const doc of source as AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>) {
    line++
    if (!doc || typeof doc !== 'object' || Array.isArray(doc))
      yield { line, error: 'not a document object' }
    else
      yield { doc, line }
  }
}
