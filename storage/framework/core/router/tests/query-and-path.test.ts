import { describe, expect, test } from 'bun:test'
import { parseBoundedJson, quotedJsonStringBytes } from '../src/json'
import { normalizeRequestPath } from '../src/path-sanitize'
import { parseStrictIntegerParam, parseStrictQuery, StrictQueryError } from '../src/query'

describe('normalizeRequestPath', () => {
  test('collapses repeated slashes and resolves dot segments', () => {
    expect(normalizeRequestPath('//api//dashboard')).toBe('/api/dashboard')
    expect(normalizeRequestPath('/./dashboard')).toBe('/dashboard')
    expect(normalizeRequestPath('/public/../dashboard')).toBe('/dashboard')
    expect(normalizeRequestPath('/api/%64ashboard')).toBe('/api/dashboard')
  })

  test('returns null on malformed percent-encoding, null bytes, or backslashes', () => {
    expect(normalizeRequestPath('')).toBeNull()
    expect(normalizeRequestPath('/%E0%A4%A')).toBeNull()
    expect(normalizeRequestPath('/api%00/dashboard')).toBeNull()
    expect(normalizeRequestPath('/api\\dashboard')).toBeNull()
  })
})

describe('parseStrictQuery & parseStrictIntegerParam', () => {
  test('accepts allowlisted unique params and rejects unknown, duplicate, or malformed queries', () => {
    const query = parseStrictQuery('https://example.test/items?limit=25&cursor=10', ['limit', 'cursor'])
    expect(query.limit).toBe('25')
    expect(query.cursor).toBe('10')

    expect(() => parseStrictQuery('https://example.test/items?unknown=1', ['limit'])).toThrow(StrictQueryError)
    expect(() => parseStrictQuery('https://example.test/items?limit=1&limit=2', ['limit'])).toThrow(StrictQueryError)
    expect(() => parseStrictQuery('https://example.test/items?', ['limit'])).toThrow(StrictQueryError)
    expect(() => parseStrictQuery('https://example.test/items?limit=1&', ['limit'])).toThrow(StrictQueryError)
    expect(() => parseStrictQuery('https://example.test/items?limit=1&&cursor=2', ['limit', 'cursor'])).toThrow(StrictQueryError)
    expect(() => parseStrictQuery('https://example.test/items?limit', ['limit'])).toThrow(StrictQueryError)
    expect(() => parseStrictQuery('https://example.test/items?limit=%ZZ', ['limit'])).toThrow(StrictQueryError)
  })

  test('parses strict canonical integers with bounds and rejects leading zeros or malformed strings', () => {
    expect(parseStrictIntegerParam('0', { name: 'after', min: 0, max: 100 })).toBe(0)
    expect(parseStrictIntegerParam('42', { name: 'limit', min: 1, max: 100 })).toBe(42)
    expect(parseStrictIntegerParam('-5', { name: 'offset', min: -10, max: 10 })).toBe(-5)
    expect(parseStrictIntegerParam(undefined, { name: 'limit', fallback: 20 })).toBe(20)
    expect(() => parseStrictIntegerParam('', { name: 'limit' })).toThrow(StrictQueryError)
    expect(() => parseStrictIntegerParam('01', { name: 'limit' })).toThrow(StrictQueryError)
    expect(() => parseStrictIntegerParam('-0', { name: 'limit' })).toThrow(StrictQueryError)
    expect(() => parseStrictIntegerParam('1e2', { name: 'limit' })).toThrow(StrictQueryError)
    expect(() => parseStrictIntegerParam('101', { name: 'limit', min: 1, max: 100 })).toThrow(StrictQueryError)
  })

  test('parseBoundedJson and quotedJsonStringBytes bound UTF-8 payloads accurately', () => {
    expect(parseBoundedJson('{"a":1}', 16)).toEqual({ a: 1 })
    expect(() => parseBoundedJson('{"a":1}', 4)).toThrow(RangeError)
    expect(() => parseBoundedJson('{"a":1,"a":2}', 64, { rejectDuplicateKeys: true })).toThrow(SyntaxError)
    expect(quotedJsonStringBytes('hello')).toBe(7)
    expect(quotedJsonStringBytes('a"b\nc')).toBe(9)
  })
})
