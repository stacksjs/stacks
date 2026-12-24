import { describe, expect, test } from 'bun:test'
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
  test('accepts allowlisted unique params and rejects unknown or duplicate params', () => {
    const query = parseStrictQuery('https://example.test/items?limit=25&cursor=10', ['limit', 'cursor'])
    expect(query.limit).toBe('25')
    expect(query.cursor).toBe('10')

    expect(() => parseStrictQuery('https://example.test/items?unknown=1', ['limit'])).toThrow(StrictQueryError)
    expect(() => parseStrictQuery('https://example.test/items?limit=1&limit=2', ['limit'])).toThrow(StrictQueryError)
  })

  test('parses strict integers with bounds and rejects malformed strings', () => {
    expect(parseStrictIntegerParam('42', { name: 'limit', min: 1, max: 100 })).toBe(42)
    expect(parseStrictIntegerParam(undefined, { name: 'limit', fallback: 20 })).toBe(20)
    expect(() => parseStrictIntegerParam('', { name: 'limit' })).toThrow(StrictQueryError)
    expect(() => parseStrictIntegerParam('1e2', { name: 'limit' })).toThrow(StrictQueryError)
    expect(() => parseStrictIntegerParam('101', { name: 'limit', min: 1, max: 100 })).toThrow(StrictQueryError)
  })
})
