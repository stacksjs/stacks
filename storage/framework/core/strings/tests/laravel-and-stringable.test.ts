import { describe, expect, test } from 'bun:test'
import {
  after,
  afterLast,
  apa,
  ascii,
  before,
  beforeLast,
  between,
  betweenFirst,
  chopEnd,
  chopStart,
  deduplicate,
  excerpt,
  fromBase64,
  headline,
  inlineMarkdown,
  isJson,
  isUlid,
  isUrl,
  isUuid,
  limit,
  markdown,
  numbers,
  orderedUuid,
  padBoth,
  padLeft,
  padRight,
  password,
  replaceArray,
  replaceFirst,
  replaceLast,
  squish,
  Str,
  str,
  Stringable,
  stringable,
  substrCount,
  take,
  toBase64,
  transliterate,
  ulid,
  unwrap,
  uuid,
  uuid7,
  words,
  wordWrap,
  wrap,
} from '../src'

describe('Laravel Str helpers', () => {
  describe('ULID, UUID & validators', () => {
    test('ulid() generates valid 26-char Crockford Base32 monotonically sortable IDs', () => {
      const a = ulid()
      const b = ulid()
      expect(a.length).toBe(26)
      expect(isUlid(a)).toBe(true)
      expect(isUlid(b)).toBe(true)
      expect(a < b).toBe(true)

      const fixed = ulid(1700000000000)
      expect(isUlid(fixed)).toBe(true)
      expect(Str.isUlid('not-a-ulid')).toBe(false)
      expect(Str.isUlid('80000000000000000000000000')).toBe(false) // first char > 7 overflows 48 bits
      expect(Str.isUlid('01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(true)
    })

    test('uuid(), uuid7(), orderedUuid(), isUuid()', () => {
      const v4 = uuid()
      const v7a = uuid7(1700000000000)
      const v7b = uuid7(1700000005000)
      const ordered = orderedUuid()

      expect(isUuid(v4)).toBe(true)
      expect(v4[14]).toBe('4')
      expect(isUuid(v7a)).toBe(true)
      expect(v7a[14]).toBe('7')
      expect(v7a < v7b).toBe(true)
      expect(isUuid(ordered)).toBe(true)
      expect(Str.isUuid('not-a-uuid')).toBe(false)
    })

    test('isJson() and isUrl()', () => {
      expect(isJson('{"a":1}')).toBe(true)
      expect(isJson('[1,2,3]')).toBe(true)
      expect(isJson('')).toBe(false)
      expect(isJson('{invalid}')).toBe(false)

      expect(isUrl('https://stacksjs.com/docs')).toBe(true)
      expect(isUrl('http://localhost:3000')).toBe(true)
      expect(isUrl('ftp://example.com')).toBe(false)
      expect(isUrl('ftp://example.com', ['ftp'])).toBe(true)
      expect(Str.isUrl('not a url')).toBe(false)
    })
  })

  describe('whitespace, wrap, unwrap & chop', () => {
    test('squish() trims and collapses ASCII and Unicode whitespace', () => {
      expect(squish('   hello   \t\n  world   ')).toBe('hello world')
      expect(Str.squish('\u00A0\u200B  stacks \uFEFF  framework  ')).toBe('stacks framework')
    })

    test('deduplicate() collapses repeated characters', () => {
      expect(deduplicate('The   Stacks   Framework')).toBe('The Stacks Framework')
      expect(deduplicate('/some//odd//path/', '/')).toBe('/some/odd/path/')
      expect(Str.deduplicate('a---b___c', ['-', '_'])).toBe('a-b_c')
    })

    test('wrap() and unwrap()', () => {
      expect(wrap('Stacks', '"')).toBe('"Stacks"')
      expect(wrap('is', 'This ', ' awesome!')).toBe('This is awesome!')
      expect(unwrap('"Stacks"', '"')).toBe('Stacks')
      expect(unwrap('{foo: "bar"}', '{', '}')).toBe('foo: "bar"')
      expect(unwrap('plain', '"')).toBe('plain')
    })

    test('chopStart() and chopEnd()', () => {
      expect(chopStart('https://stacksjs.com', 'https://')).toBe('stacksjs.com')
      expect(chopStart('http://stacksjs.com', ['https://', 'http://'])).toBe('stacksjs.com')
      expect(chopStart('https://https://x', 'https://')).toBe('https://x') // only once
      expect(chopEnd('app/Models/User.ts', '.ts')).toBe('app/Models/User')
      expect(chopEnd('file.test.ts', ['.js', '.ts'])).toBe('file.test')
    })
  })

  describe('after, before, between', () => {
    test('after / afterLast / before / beforeLast / between / betweenFirst', () => {
      expect(after('This is my name', 'This is')).toBe(' my name')
      expect(after('This is my name', 'missing')).toBe('This is my name')
      expect(afterLast('App\\Http\\Controllers\\Controller', '\\')).toBe('Controller')
      expect(before('This is my name', 'my name')).toBe('This is ')
      expect(beforeLast('This is my name', 'is')).toBe('This ')
      expect(between('[a] bc [d]', '[', ']')).toBe('a] bc [d')
      expect(betweenFirst('[a] bc [d]', '[', ']')).toBe('a')
    })
  })

  describe('limit, words, take, wordWrap & padding', () => {
    test('limit(), words(), take()', () => {
      expect(limit('The quick brown fox jumps over the lazy dog', 20)).toBe('The quick brown fox...')
      expect(limit('The quick brown fox', 12, '...', true)).toBe('The quick...')
      expect(limit('Short', 20)).toBe('Short')
      expect(limit('😀😁😂😃😄', 3, '!')).toBe('😀😁😂!')

      expect(words('Perfectly balanced, as all things should be.', 3, ' >>>')).toBe('Perfectly balanced, as >>>')
      expect(words('Two words', 5)).toBe('Two words')

      expect(take('Build something amazing!', 5)).toBe('Build')
      expect(take('Build something amazing!', -8)).toBe('amazing!')
      expect(take('😀😁😂', 2)).toBe('😀😁')
    })

    test('wordWrap()', () => {
      expect(wordWrap('The quick brown fox jumped over the lazy dog.', 20, '<br />')).toBe(
        'The quick brown fox<br />jumped over the lazy<br />dog.',
      )
      expect(wordWrap('supercalifragilistic', 5, '\n', true)).toBe('super\ncalif\nragil\nistic')
    })

    test('padLeft(), padRight(), padBoth()', () => {
      expect(padLeft('James', 10, '-=')).toBe('-=-=-James')
      expect(padRight('James', 10, '-')).toBe('James-----')
      expect(padBoth('James', 10, '_')).toBe('__James___')
      expect(padBoth('James', 3, '_')).toBe('James')
    })
  })

  describe('replaceFirst, replaceLast, replaceArray, substrCount, numbers, base64, mask', () => {
    test('targeted replacements and substrCount', () => {
      expect(replaceFirst('the', 'a', 'the quick brown fox jumps over the lazy dog')).toBe(
        'a quick brown fox jumps over the lazy dog',
      )
      expect(replaceLast('the', 'a', 'the quick brown fox jumps over the lazy dog')).toBe(
        'the quick brown fox jumps over a lazy dog',
      )
      expect(replaceArray('?', ['8:30', '9:00'], 'The event will take place between ? and ?')).toBe(
        'The event will take place between 8:30 and 9:00',
      )
      expect(replaceArray('?', ['one'], '? and ?')).toBe('one and ?')

      expect(substrCount('If you like ice cream, you will like snow cones.', 'like')).toBe(2)
      expect(substrCount('If you like ice cream, you will like snow cones.', 'like', 10)).toBe(1)
      expect(substrCount('aaaa', 'aa')).toBe(2)
    })

    test('numbers(), toBase64(), fromBase64(), Str.mask()', () => {
      expect(numbers('(555) 123-4567 ext. 89')).toBe('555123456789')
      const encoded = toBase64('Hello, 世界! 🚀')
      expect(fromBase64(encoded)).toBe('Hello, 世界! 🚀')
      expect(fromBase64(encoded, true)).toBe('Hello, 世界! 🚀')
      expect(() => fromBase64('!!!not-base64!!!', true)).toThrow()
      expect(Str.mask('taylor@example.com', '*', 3)).toBe('tay***************')
    })
  })

  describe('headline, apa, excerpt, ascii, transliterate, markdown, password', () => {
    test('headline() and apa()', () => {
      expect(headline('steve_jobs')).toBe('Steve Jobs')
      expect(headline('EmailNotificationSent')).toBe('Email Notification Sent')
      expect(headline('kebab-case-title')).toBe('Kebab Case Title')

      expect(apa('creating a project with stacks: a guide to the future')).toBe(
        'Creating a Project With Stacks: A Guide to the Future',
      )
      expect(apa('self-report of a long-term study')).toBe('Self-Report of a Long-Term Study')
    })

    test('excerpt()', () => {
      expect(excerpt('This is my name', 'my', { radius: 3 })).toBe('...is my na...')
      expect(excerpt('This is my name', 'is', { radius: 100 })).toBe('This is my name')
      expect(excerpt('This is my name', 'missing')).toBeNull()
      expect(excerpt('Hello world from Stacks', '', { radius: 5 })).toBe('Hello...')
    })

    test('ascii() and transliterate()', () => {
      expect(ascii('û')).toBe('u')
      expect(ascii('Ümlaut & Café', 'de')).toBe('UEmlaut und Cafe')
      expect(transliterate('Café — 東京')).toBe('Cafe ? ??')
      expect(transliterate('Café', '')).toBe('Cafe')
      // ASCII symbols are kept; only the locale map may respell them.
      expect(ascii('Tom & Jerry')).toBe('Tom & Jerry')
      expect(ascii('$100 < 5% | ok')).toBe('$100 < 5% | ok')
      expect(transliterate('50% | 3 > 2 & Café')).toBe('50% | 3 > 2 & Cafe')
    })

    test('markdown() and inlineMarkdown() render safe HTML and sanitize XSS', () => {
      const md = [
        '# Hello **World**',
        '',
        'Check [Stacks](https://stacksjs.com) and [bad](javascript:alert(1)).',
        '',
        '- First `code`',
        '- Second *italic* and ~~strike~~',
        '',
        '```ts',
        'const x = 1 < 2',
        '```',
      ].join('\n')

      const rendered = markdown(md)
      expect(rendered).toContain('<h1>Hello <strong>World</strong></h1>')
      expect(rendered).toContain('<a href="https://stacksjs.com">Stacks</a>')
      expect(rendered).toContain('<a href="">bad</a>')
      expect(rendered).not.toContain('javascript:')
      expect(rendered).toContain('<ul><li>First <code>code</code></li><li>Second <em>italic</em> and <del>strike</del></li></ul>')
      expect(rendered).toContain('<pre><code class="language-ts">const x = 1 &lt; 2</code></pre>')

      expect(markdown('<script>alert(1)</script>')).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>')
      expect(inlineMarkdown('**Stacks** is *fast*')).toBe('<strong>Stacks</strong> is <em>fast</em>')
    })

    test('password() generates cryptographically strong passwords respecting character classes', () => {
      const p1 = password(32)
      expect(p1.length).toBe(32)
      expect(/[a-z]/.test(p1)).toBe(true)
      expect(/[A-Z]/.test(p1)).toBe(true)
      expect(/\d/.test(p1)).toBe(true)
      expect(/[^a-zA-Z0-9\s]/.test(p1)).toBe(true)

      const digitsOnly = password(20, false, true, false, false)
      expect(digitsOnly).toMatch(/^\d{20}$/)

      const withSpaces = password(24, true, false, false, true)
      expect(withSpaces).toContain(' ')
      expect(withSpaces.length).toBe(24)

      expect(() => password(10, false, false, false, false)).toThrow(RangeError)
    })
  })
})

describe('Stringable & Str.of()', () => {
  test('chains transformations immutably', () => {
    const original = Str.of('  hello_world_from_stacks  ')
    const transformed = original
      .squish()
      .headline()
      .replace('Stacks', 'StacksJS')
      .append('!')
      .wrap('[', ']')

    expect(original.value()).toBe('  hello_world_from_stacks  ')
    expect(transformed.toString()).toBe('[Hello World From StacksJS!]')
    expect(transformed).toBeInstanceOf(Stringable)
    expect(stringable('abc').upper().value()).toBe('ABC')
    expect(str.of('user').plural().pascal().value()).toBe('Users')
  })

  test('supports when, unless, tap, pipe, and empty checks', () => {
    let tapped = ''
    const result = Str.of('stacks')
      .when(true, s => s.upper())
      .when(false, s => s.append(' NO'), s => s.append(' framework'))
      .unless(false, s => s.title())
      .tap(s => { tapped = s.value() })
      .pipe(s => s.slug())

    expect(tapped).toBe('STACKS Framework')
    expect(result.value()).toBe('stacks-framework')

    expect(Str.of('').isEmpty()).toBe(true)
    expect(Str.of('').isNotEmpty()).toBe(false)
    expect(Str.of('').whenEmpty(() => 'default').value()).toBe('default')
    expect(Str.of('😀abc').length()).toBe(4)
  })

  test('supports type conversions and JSON serialization', () => {
    expect(Str.of('42').toInteger()).toBe(42)
    expect(Str.of('ff').toInteger(16)).toBe(255)
    expect(Str.of('3.14159').toFloat()).toBeCloseTo(3.14159)
    expect(Str.of('true').toBoolean()).toBe(true)
    expect(Str.of('1').toBoolean()).toBe(true)
    expect(Str.of('yes').toBoolean()).toBe(true)
    expect(Str.of('false').toBoolean()).toBe(false)
    expect(JSON.stringify({ name: Str.of('Ada') })).toBe('{"name":"Ada"}')
  })

  test('exposes Laravel helpers and inspectors fluently', () => {
    const id = Str.uuid()
    expect(Str.of(id).isUuid()).toBe(true)
    expect(Str.of(Str.ulid()).isUlid()).toBe(true)
    expect(Str.of('{"ok":true}').isJson()).toBe(true)
    expect(Str.of('https://stacksjs.com').isUrl()).toBe(true)
    expect(Str.of('a-b-c').after('-').before('-').value()).toBe('b')
    expect(Str.of('hello').toBase64().fromBase64().value()).toBe('hello')
    expect(Str.of('(123) 456').numbers().mask('*', 2, 2).value()).toBe('12**56')
    expect(Str.of('**bold**').inlineMarkdown().value()).toBe('<strong>bold</strong>')
  })
})

test('Stringable.explode keeps the rest of the string in the last part, as PHP does', () => {
  expect(Str.of('a,b,c').explode(',')).toEqual(['a', 'b', 'c'])
  expect(Str.of('a,b,c').explode(',', 2)).toEqual(['a', 'b,c'])
  expect(Str.of('a,b,c').explode(',', 5)).toEqual(['a', 'b', 'c'])
  expect(Str.of('a,b,c').explode(',', -1)).toEqual(['a', 'b'])
  expect(Str.of('a,b,c').explode(',', 0)).toEqual(['a,b,c'])
})

test('substrCount uses the same code point ranges as Stringable.substr', () => {
  expect(substrCount('😀ab😀', 'a', 1, 1)).toBe(1)
  expect(stringable('😀ab😀').substrCount('b', -2, 1)).toBe(1)
  expect(substrCount('😀ab😀', '😀', 0, -1)).toBe(1)
})

test('Stringable predicates and matches are repeatable with shared stateful patterns', () => {
  const ids = /id=(\d+)/g
  const line = stringable('id=12 id=34')
  ids.lastIndex = 5
  expect(line.match(ids).toString()).toBe('12')
  expect(line.match(ids).toString()).toBe('12')
  expect(line.replace(ids, '$1').toString()).toBe('12 34')
  expect(ids.lastIndex).toBe(5)
  const prefix = /id/y
  expect(line.test(prefix)).toBe(true)
  expect(line.test(prefix)).toBe(true)
  expect(prefix.lastIndex).toBe(0)
})
