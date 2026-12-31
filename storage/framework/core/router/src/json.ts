import { Buffer } from 'node:buffer'

export interface JsonParseOptions {
  /** Refuse ambiguous object members, including escaped spellings of the same key. */
  rejectDuplicateKeys?: boolean
}

/**
 * Count the UTF-8 byte length of a JSON-quoted string without allocating a
 * serialized copy. Returns `Buffer.byteLength` plus quotes and escapes.
 */
export function quotedJsonStringBytes(value: string): number {
  let bytes = 2

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0x22 || code === 0x5C || code === 0x08 || code === 0x0C || code === 0x0A || code === 0x0D || code === 0x09)
      bytes += 2
    else if (code < 0x20)
      bytes += 6
    else if (code < 0x80)
      bytes += 1
    else if (code < 0x800)
      bytes += 2
    else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xDC00 && value.charCodeAt(i + 1) <= 0xDFFF) {
      bytes += 4
      i++
    }
    else
      bytes += 3
  }

  return bytes
}

/**
 * Parse a UTF-8 JSON string only if its encoded byte length fits within
 * `maxBytes`. Throws `RangeError` if the limit is exceeded.
 */
export function parseBoundedJson(text: string, maxBytes: number, options: JsonParseOptions = {}): unknown {
  if (typeof text !== 'string')
    throw new TypeError('JSON text must be a string')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new RangeError('maxBytes must be a positive safe integer')
  if (Buffer.byteLength(text, 'utf-8') > maxBytes)
    throw new RangeError(`JSON exceeds ${maxBytes} bytes`)

  return parseJsonText(text, options)
}

/** Parse already-decoded JSON. Callers reading a wire body must enforce its byte/UTF-8 limits first. */
export function parseJsonText(text: string, options: JsonParseOptions = {}): unknown {
  if (typeof text !== 'string') throw new TypeError('JSON text must be a string')

  const result: unknown = JSON.parse(text)
  if (!options.rejectDuplicateKeys)
    return result

  // JSON.parse has validated the grammar. Only object-key identity remains to
  // check; an iterative scan avoids recursing through attacker-controlled depth.
  const containers: Array<Set<string> | null> = []

  for (let position = 0; position < text.length; position++) {
    const character = text[position]
    if (character === '{') containers.push(new Set())
    else if (character === '[') containers.push(null)
    else if (character === '}' || character === ']') containers.pop()
    else if (character === '"') {
      const start = position

      while (++position < text.length) {
        if (text[position] === '\\') position++
        else if (text[position] === '"') break
      }

      let next = position + 1
      while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] !== ':') continue

      const keys = containers.at(-1)
      if (!keys) throw new SyntaxError('Invalid JSON object key')

      const key = JSON.parse(text.slice(start, position + 1)) as string
      if (keys.has(key)) throw new SyntaxError('Duplicate JSON object key')

      keys.add(key)
    }
  }

  return result
}
