import { describe, expect, it } from 'bun:test'
import {
  after,
  afterLast,
  apa,
  ascii,
  before,
  beforeLast,
  between,
  betweenFirst,
  camelCase,
  capitalize,
  csvCell,
  decodeHtmlEntities,
  deduplicate,
  detectIndent,
  excerpt,
  fromBase64,
  headline,
  inlineMarkdown,
  isISO8601,
  kebabCase,
  limit,
  markdown,
  padBoth,
  padLeft,
  padRight,
  pascalCase,
  password,
  plural,
  pluralize,
  random,
  replaceArray,
  replaceFirst,
  replaceLast,
  singular,
  slugify,
  snakeCase,
  squish,
  Stringable,
  substrCount,
  swapCase,
  take,
  titleCase,
  toBase64,
  transliterate,
  truncate,
  ulid,
  unwrap,
  words,
  wordWrap,
  wrap,
} from '../src/index'

describe('strings hardening — Unicode surrogate pairs, astral letters & case conversions', () => {
  it('capitalizes astral-plane Unicode letters without splitting surrogate pairs', () => {
    // Deseret Small Letter Long I (U+10428) -> Deseret Capital Letter Long I (U+10400)
    expect(capitalize('\u{10428}abc')).toBe('\u{10400}abc')
    expect(pascalCase('\u{10428}word \u{10429}test')).toBe('\u{10400}word\u{10401}test')
    expect(capitalize('😀HELLO')).toBe('😀hello')
  })

  it('handles acronyms, numbers, leading/trailing underscores, and mixed delimiters in case converters', () => {
    expect(snakeCase('XMLHttpRequest')).toBe('xml_http_request')
    expect(kebabCase('getURL2Id')).toBe('get-url2-id')
    expect(camelCase('__leading_and_trailing__')).toBe('leadingAndTrailing')
    expect(pascalCase('__foo_bar_2_baz__')).toBe('FooBar_2Baz')
    expect(camelCase('get_URL_2_id', { mergeAmbiguousCharacters: true })).toBe('getUrl2Id')
    expect(headline('XMLHttpRequest_v2-beta')).toBe('Xml Http Request V2 Beta')
    expect(swapCase('Hello 😀 WoRLd')).toBe('hELLO 😀 wOrlD')
    expect(titleCase('well—known: a guide to iOS and e.g. examples')).toBe('Well—Known: A Guide to iOS and E.g. Examples')
    expect(apa('the quick brown fox: a tale of well-known things in the night')).toBe('The Quick Brown Fox: A Tale of Well-Known Things in the Night')
  })

  it('preserves surrogate pairs in truncate, take, limit, padding, and random()', () => {
    expect(truncate('😀😁😂😃😄', 4, '…')).toBe('😀😁😂…')
    expect(truncate('hello world', 2, '...')).toBe('..')
    expect(truncate('hello', 0, '...')).toBe('')
    expect(truncate('hello', -5, '...')).toBe('')

    expect(take('😀😁😂😃', 2)).toBe('😀😁')
    expect(take('😀😁😂😃', -2)).toBe('😂😃')
    expect(take('😀😁😂😃', 0)).toBe('')

    expect(limit('😀😁😂😃😄', 3, '…')).toBe('😀😁😂…')
    expect(limit('hello world foo', 8, '...', true)).toBe('hello...')
    expect(limit('hello', Number.POSITIVE_INFINITY, '...')).toBe('hello')
    expect(limit('hello', Number.NaN, '...')).toBe('...')

    expect(padLeft('😀', 4, '🔥')).toBe('🔥🔥🔥😀')
    expect(padRight('😀', 4, '🔥')).toBe('😀🔥🔥🔥')
    expect(padBoth('😀', 5, '🔥')).toBe('🔥🔥😀🔥🔥')
    expect(padLeft('abc', Number.NaN, '*')).toBe('abc')
    expect(padRight('abc', 2, '')).toBe('abc')

    // random() with emoji dictionary must produce valid code points, never lone surrogates
    const emojiRand = random(8, '😀😁😂')
    const emojiChars = Array.from(emojiRand)
    expect(emojiChars).toHaveLength(8)
    for (const ch of emojiChars) {
      expect(['😀', '😁', '😂']).toContain(ch)
    }
    expect(random(Number.POSITIVE_INFINITY)).toBe('')
    expect(random(Number.NaN)).toBe('')
    expect(random(-3)).toBe('')
    expect(random(5, '')).toBe('')
  })
})

describe('strings hardening — Stringable trim/replace regex safety & replacement patterns', () => {
  it('treats hyphens and regex metacharacters literally in Stringable trim/ltrim/rtrim', () => {
    // Previously trim('z-a') threw SyntaxError: Range out of order in character class
    expect(Stringable.of('z-hello-a').trim('z-a').toString()).toBe('hello')
    // Previously trim('a-z') treated a-z as a regex range and stripped all lowercase letters
    expect(Stringable.of('a-hello-z').trim('a-z').toString()).toBe('hello')
    expect(Stringable.of('a-hello-z').ltrim('a-').toString()).toBe('hello-z')
    expect(Stringable.of('a-hello-z').rtrim('-z').toString()).toBe('a-hello')
    expect(Stringable.of('hello').trim('').toString()).toBe('hello')
    expect(Stringable.of('😀hello😀').trim('😀').toString()).toBe('hello')
  })

  it('does not corrupt surrogate pairs on empty string replace and handles substr by code point', () => {
    expect(Stringable.of('😀abc').replace('', 'X').toString()).toBe('😀abc')
    expect(Stringable.of('😀😁😂😃').substr(1, 2).toString()).toBe('😁😂')
    expect(Stringable.of('😀😁😂😃').substr(-2).toString()).toBe('😂😃')
    expect(Stringable.of('😀😁😂😃').length()).toBe(4)
  })

  it('handles special $ replacement sequences literally in deduplicate and slugify', () => {
    expect(deduplicate('$&$&$&', '$&')).toBe('$&')
    expect(deduplicate('$$$$', '$$')).toBe('$$')
    expect(deduplicate('a---b', '-')).toBe('a-b')

    expect(slugify('hello world', { replacement: '$&' })).toBe('hello$&world')
    expect(slugify('hello world', { replacement: '$$' })).toBe('hello$$world')
    expect(slugify('hello world', { locale: 'toString' })).toBe('hello-world')
    expect(slugify('hello world', { locale: 'constructor' })).toBe('hello-world')
    expect(ascii('café', 'toString')).toBe('cafe')
    expect(ascii('café', 'constructor')).toBe('cafe')
  })
})

describe('strings hardening — words, wordWrap, excerpt, password, markdown, pluralize & ReDoS safety', () => {
  it('handles NaN, Infinity, and zero boundaries safely in words(), wordWrap(), and password()', () => {
    expect(words('one two three', Number.POSITIVE_INFINITY)).toBe('one two three')
    expect(words('one two three', Number.NaN, '...')).toBe('...')
    expect(words('   ', 0, '...')).toBe('   ')
    expect(words('one two three', 2, '…')).toBe('one two…')

    expect(wordWrap('hello world', Number.POSITIVE_INFINITY, '<br>')).toBe('hello world')
    expect(wordWrap('ab cd', Number.NaN, '\n', true)).toBe('a\nb\nc\nd')
    expect(wordWrap('😀😁😂😃😄', 2, '\n', true)).toBe('😀😁\n😂😃\n😄')

    expect(password(Number.POSITIVE_INFINITY)).toBe('')
    expect(password(Number.NaN)).toBe('')
    expect(password(0)).toBe('')
    expect(() => password(8, false, false, false, false)).toThrow(RangeError)
  })

  it('handles excerpt with Unicode, regex metacharacters, empty phrase, and zero radius', () => {
    expect(excerpt('prefix (foo+bar) suffix', '(foo+bar)', { radius: 4, omission: '…' })).toBe('…fix (foo+bar) suf…')
    expect(excerpt('hello world', 'missing')).toBeNull()
    expect(excerpt('😀😁😂😃😄', '😂', { radius: 1, omission: '…' })).toBe('…😁😂😃…')
    expect(excerpt('abcdef', '', { radius: 3, omission: '…' })).toBe('abc…')
    expect(excerpt('ab', '', { radius: 5 })).toBe('ab')
  })

  it('handles substring extraction, replacement, base64, and transliteration edge cases', () => {
    expect(after('a:b:c', ':')).toBe('b:c')
    expect(afterLast('a:b:c', ':')).toBe('c')
    expect(before('a:b:c', ':')).toBe('a')
    expect(beforeLast('a:b:c', ':')).toBe('a:b')
    expect(between('[a][b]', '[', ']')).toBe('a][b')
    expect(betweenFirst('[a][b]', '[', ']')).toBe('a')
    expect(after('abc', '')).toBe('abc')
    expect(between('abc', '', ']')).toBe('abc')

    expect(wrap('hi', '[', ']')).toBe('[hi]')
    expect(unwrap('[hi]', '[', ']')).toBe('hi')
    expect(unwrap('hi', '[', ']')).toBe('hi')
    expect(squish('  \u00A0\u2003hello\t\n\u3000world  ')).toBe('hello world')

    expect(replaceFirst('a', 'X', 'aba')).toBe('Xba')
    expect(replaceLast('a', 'X', 'aba')).toBe('abX')
    expect(replaceArray('?', ['1', '2'], '? + ? = ?')).toBe('1 + 2 = ?')
    expect(substrCount('aaaa', 'aa')).toBe(2)
    expect(substrCount('aaaa', '')).toBe(0)
    expect(substrCount('hello world', 'o', -5)).toBe(1)

    const encoded = toBase64('café 😀')
    expect(fromBase64(encoded, true)).toBe('café 😀')
    expect(() => fromBase64('not!valid!base64', true)).toThrow()
    expect(transliterate('Über 東京', '_')).toBe('Uber __')
  })

  it('escapes HTML and blocks unsafe protocols in markdown/inlineMarkdown and CSV formula cells', () => {
    expect(inlineMarkdown('[click](javascript:alert(1))')).toBe('<a href="">click</a>')
    expect(inlineMarkdown('[click](vbscript:msgbox(1))')).toBe('<a href="">click</a>')
    expect(inlineMarkdown('[click](data:text/html,<script>alert(1)</script>)')).toBe('<a href="">click</a>')
    expect(inlineMarkdown('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(markdown('> **quote**')).toBe('<blockquote><p><strong>quote</strong></p></blockquote>')

    // CSV formula neutralization for string formulas, while preserving numeric negatives
    expect(csvCell('=SUM(A1:A2)')).toBe('\'=SUM(A1:A2)')
    expect(csvCell('+cmd|a')).toBe('\'+cmd|a')
    expect(csvCell('@cmd')).toBe('\'@cmd')
    expect(csvCell('-42')).toBe('\'-42')
    expect(csvCell(-42)).toBe('-42')
  })

  it('handles irregular plurals, case restoration, empty strings, and non-ReDoS long inputs', () => {
    expect(plural('octopus', 2)).toBe('octopuses')
    expect(plural('INDEX', 2)).toBe('INDICES')
    expect(plural('Child', 2)).toBe('Children')
    expect(singular('MICE')).toBe('MOUSE')
    expect(pluralize('criterion', { count: 2, inclusive: true })).toBe('2 criteria')
    expect(pluralize('criterion', { count: 1, inclusive: true })).toBe('1 criterion')
    expect(pluralize('', { count: 0 })).toBe('')
    expect(() => pluralize(123 as never)).toThrow(TypeError)

    // ReDoS safety: long repetitive strings complete well within milliseconds
    const start = performance.now()
    const longSpaces = `${' '.repeat(20_000)}a${' '.repeat(20_000)}`
    expect(squish(longSpaces)).toBe('a')
    const longRepeated = 'a'.repeat(50_000)
    expect(kebabCase(longRepeated)).toBe(longRepeated)
    expect(decodeHtmlEntities('&amp;'.repeat(5_000)).length).toBe(5_000)
    expect(isISO8601('2024-02-29')).toBe(true)
    expect(isISO8601('2024-02-30')).toBe(false)
    expect(isISO8601('1900-02-29')).toBe(false)
    expect(isISO8601('2000-02-29')).toBe(true)
    expect(detectIndent('  a\n    b\n  c').amount).toBe(2)
    expect(() => ulid(-1)).toThrow(RangeError)
    expect(() => ulid(Number.NaN)).toThrow(RangeError)
    expect(performance.now() - start).toBeLessThan(2000)
  })
})
