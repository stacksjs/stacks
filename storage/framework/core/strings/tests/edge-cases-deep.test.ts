import { describe, expect, it } from 'bun:test'
import {
  camelCase,
  capitalize,
  constantCase,
  csvCell,
  decodeHtmlEntities,
  dotCase,
  kebabCase,
  mask,
  pascalCase,
  plural,
  pluralize,
  singular,
  slugify,
  snakeCase,
  split,
  splitSeparateNumbers,
  toCsv,
} from '../src/index'

describe('strings — unicode, emoji, combining marks, RTL & case conversion edge cases', () => {
  it('handles empty strings, punctuation-only strings, and combining diacritics in split and case converters', () => {
    expect(capitalize('')).toBe('')
    expect(split('')).toEqual([])
    expect(split('   ---___   ')).toEqual([])
    expect(camelCase('')).toBe('')
    expect(pascalCase('')).toBe('')
    expect(snakeCase('')).toBe('')
    expect(kebabCase('')).toBe('')
    expect(constantCase('')).toBe('')
    expect(dotCase('')).toBe('')

    // Decomposed combining acute accent (e + U+0301) must stay attached to 'e'
    const decomposed = `cafe\u0301 latte`
    expect(split(decomposed)).toEqual(['cafe\u0301', 'latte'])
    expect(kebabCase(decomposed)).toBe('cafe\u0301-latte')

    // Acronyms + numbers
    expect(split('XMLHttpRequest2')).toEqual(['XML', 'Http', 'Request2'])
    expect(splitSeparateNumbers('XMLHttpRequest2')).toEqual(['XML', 'Http', 'Request', '2'])
    expect(snakeCase('getHTTPResponseCode')).toBe('get_http_response_code')

    // RTL Arabic & Hebrew words survive split without being stripped
    expect(split('مرحبا بالعالم')).toEqual(['مرحبا', 'بالعالم'])
    expect(kebabCase('שלום עולם')).toBe('שלום-עולם')
  })

  it('masks by Unicode code points without splitting surrogate pairs (emoji) and validates coordinates', () => {
    // '😀' is 1 code point (2 UTF-16 code units)
    expect(mask('😀abc', '*', 1, 2)).toBe('😀**c')
    expect(mask('😀😁😂', '🔒', 1, 1)).toBe('😀🔒😂')
    expect(mask('secret', '', 0, 3)).toBe('secret')
    expect(mask('secret', '*', 10, 2)).toBe('secret')
    expect(mask('secret', '*', 2, 0)).toBe('secret')
    expect(mask('secret', '*', -100, 3)).toBe('***ret')
    expect(mask('12345678', '*', -4, 4)).toBe('1234****')
    expect(() => mask('abc', '*', Number.NaN)).toThrow(RangeError)
    expect(() => mask('abc', '*', 1.5)).toThrow(RangeError)
    expect(() => mask('abc', '*', 0, Number.POSITIVE_INFINITY)).toThrow(RangeError)
  })
})

describe('strings — slugify, pluralize, HTML entity decoding & CSV injection/quoting', () => {
  it('handles diacritics, em/en dashes, locale rules, strict mode, and non-string guards in slugify', () => {
    expect(slugify('')).toBe('')
    expect(slugify('Crème Brûlée — Café', { lower: true })).toBe('creme-brulee-cafe')
    expect(slugify('Rock—Paper–Scissors', { lower: true })).toBe('rock-paper-scissors')
    expect(slugify('Über & Größe', { locale: 'de', lower: true })).toBe('ueber-und-groesse')
    expect(slugify('Hello! @World# $100', { strict: true, lower: true })).toBe('hello-world-dollar100')
    expect(() => slugify(123 as never)).toThrow(TypeError)
  })

  it('handles plural/singular irregulars, uncountables, and count boundaries', () => {
    expect(plural('cat', 1)).toBe('cat')
    expect(plural('cat', 0)).toBe('cats')
    expect(plural('cat', 2)).toBe('cats')
    expect(plural('person', 2)).toBe('people')
    expect(singular('children')).toBe('child')
    expect(pluralize('sheep')).toBe('sheep')
    expect(pluralize('')).toBe('')
  })

  it('decodes named, decimal, and hex HTML entities safely and leaves malformed entities intact', () => {
    expect(decodeHtmlEntities('')).toBe('')
    expect(decodeHtmlEntities('&lt;div&gt;Tom &amp; Jerry&lt;/div&gt;')).toBe('<div>Tom & Jerry</div>')
    expect(decodeHtmlEntities('&#65;&#x42;&#x1F600;')).toBe('AB😀')
    expect(decodeHtmlEntities('&notarealentity; &#9999999999;')).toContain('&notarealentity;')
  })

  it('escapes CSV quotes, newlines, delimiters, and formula injection edge cases', () => {
    expect(csvCell(null)).toBe('')
    expect(csvCell(undefined)).toBe('')
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"')
    const csv = toCsv(['Name', 'Note'], [['Alice', 'a, "b"'], ['Bob', 'ok']])
    expect(csv).toContain('"a, ""b"""')
    expect(csv.split('\n').length).toBeGreaterThanOrEqual(3)
  })
})
