/**
 * A reader for Apple's binary property lists (`bplist00`), the format of
 * chat.db's `chat.properties` - where Messages keeps a group's photo,
 * among other things. Read-only and dependency-free; returns plain values:
 * dictionaries as objects, arrays, strings, numbers, booleans, null, Dates
 * and `Uint8Array` for data. NSKeyedArchiver UIDs come back as `{ uid }`.
 */

export type PlistValue = null | boolean | number | bigint | string | Date | Uint8Array | { uid: number } | PlistValue[] | { [key: string]: PlistValue }

const APPLE_EPOCH_MS = 978_307_200_000

const MAX_BPLIST_OBJECTS = 100_000
const MAX_BPLIST_NODES = 100_000
const MAX_BPLIST_DEPTH = 64

export function parseBplist(bytes: Uint8Array): PlistValue {
  if (bytes.length < 40 || new TextDecoder().decode(bytes.subarray(0, 8)) !== 'bplist00')
    throw new Error('Not a binary property list')

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const trailer = bytes.length - 32
  const offsetSize = bytes[trailer + 6]!
  const refSize = bytes[trailer + 7]!
  const countBig = view.getBigUint64(trailer + 8)
  const topBig = view.getBigUint64(trailer + 16)
  const tableBig = view.getBigUint64(trailer + 24)

  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8)
    throw new Error('Invalid binary property list trailer sizes')
  if (countBig === 0n || countBig > BigInt(MAX_BPLIST_OBJECTS))
    throw new Error('Binary property list object count out of bounds')

  const count = Number(countBig)
  if (topBig >= countBig)
    throw new Error('Binary property list top object out of range')

  const top = Number(topBig)
  if (tableBig < 8n || tableBig > BigInt(trailer))
    throw new Error('Binary property list offset table out of range')

  const table = Number(tableBig)
  if (table + count * offsetSize > trailer)
    throw new Error('Binary property list offset table truncated')

  const assertRange = (start: number, byteLength: number): void => {
    if (
      !Number.isSafeInteger(start)
      || !Number.isSafeInteger(byteLength)
      || start < 8
      || byteLength < 0
      || start + byteLength > table
    ) {
      throw new Error('Binary property list object out of bounds')
    }
  }

  const uint = (at: number, size: number, limit = bytes.length): number => {
    if (size < 1 || size > 8 || at < 0 || at + size > limit)
      throw new Error('Binary property list integer out of bounds')

    let value = 0
    for (let i = 0; i < size; i++)
      value = value * 256 + bytes[at + i]!
    if (!Number.isSafeInteger(value))
      throw new Error('Binary property list integer overflow')

    return value
  }

  const offsetOf = (ref: number): number => {
    if (ref < 0 || ref >= count)
      throw new Error('Object reference out of range')

    const off = uint(table + ref * offsetSize, offsetSize, trailer)
    if (off < 8 || off >= table)
      throw new Error('Object offset out of range')

    return off
  }

  const seen = new Set<number>()
  let nodesVisited = 0
  const read = (ref: number, depth = 0): PlistValue => {
    if (depth > MAX_BPLIST_DEPTH)
      throw new Error('Binary property list exceeds maximum nesting depth')
    if (++nodesVisited > MAX_BPLIST_NODES)
      throw new Error('Binary property list exceeds maximum decoded node budget')
    if (seen.has(ref))
      throw new Error('Cyclic property list')

    seen.add(ref)

    try {
      return readAt(offsetOf(ref), depth)
    }
    finally {
      seen.delete(ref)
    }
  }

  /** The length nibble, or the int object after it when the nibble is 0xF. */
  const lengthAt = (at: number): { length: number, start: number } => {
    assertRange(at, 1)
    const nibble = bytes[at]! & 0x0F
    if (nibble !== 0x0F)
      return { length: nibble, start: at + 1 }

    assertRange(at + 1, 1)
    const intMarker = bytes[at + 1]!
    if ((intMarker >> 4) !== 0x1)
      throw new Error('Invalid extended length marker in binary property list')

    const exp = intMarker & 0x0F
    if (exp > 3)
      throw new Error('Binary property list length integer too large')

    const size = 1 << exp
    assertRange(at + 2, size)
    return { length: uint(at + 2, size, table), start: at + 2 + size }
  }

  const readAt = (at: number, depth: number): PlistValue => {
    assertRange(at, 1)
    const marker = bytes[at]!
    const type = marker >> 4

    switch (type) {
      case 0x0:
        return marker === 0x08 ? false : marker === 0x09 ? true : null
      case 0x1: {
        const exp = marker & 0x0F
        if (exp > 4)
          throw new Error('Invalid integer size in binary property list')
        const size = 1 << exp
        assertRange(at + 1, size)
        if (size === 8)
          return view.getBigInt64(at + 1)
        if (size === 16)
          return view.getBigInt64(at + 9)
        return uint(at + 1, size, table)
      }
      case 0x2: {
        const size = (marker & 0x0F) === 2 ? 4 : 8
        assertRange(at + 1, size)
        return size === 4 ? view.getFloat32(at + 1) : view.getFloat64(at + 1)
      }
      case 0x3:
        assertRange(at + 1, 8)
        return new Date(APPLE_EPOCH_MS + view.getFloat64(at + 1) * 1000)
      case 0x4: {
        const { length, start } = lengthAt(at)
        assertRange(start, length)
        return bytes.slice(start, start + length)
      }
      case 0x5: {
        const { length, start } = lengthAt(at)
        assertRange(start, length)
        return new TextDecoder('latin1').decode(bytes.subarray(start, start + length))
      }
      case 0x6: {
        const { length, start } = lengthAt(at)
        assertRange(start, length * 2)
        let text = ''
        for (let i = 0; i < length; i++)
          text += String.fromCharCode(view.getUint16(start + i * 2))
        return text
      }
      case 0x8: {
        const size = (marker & 0x0F) + 1
        assertRange(at + 1, size)
        return { uid: uint(at + 1, size, table) }
      }
      case 0xA: {
        const { length, start } = lengthAt(at)
        assertRange(start, length * refSize)
        return Array.from({ length }, (_, i) => read(uint(start + i * refSize, refSize, table), depth + 1))
      }
      case 0xD: {
        const { length, start } = lengthAt(at)
        assertRange(start, length * 2 * refSize)
        const out: { [key: string]: PlistValue } = {}
        for (let i = 0; i < length; i++) {
          const key = String(read(uint(start + i * refSize, refSize, table), depth + 1))
          const val = read(uint(start + (length + i) * refSize, refSize, table), depth + 1)
          Object.defineProperty(out, key, {
            value: val,
            enumerable: true,
            writable: true,
            configurable: true,
          })
        }
        return out
      }
      default:
        throw new Error(`Unsupported property list object 0x${marker.toString(16)}`)
    }
  }

  return read(top, 0)
}
