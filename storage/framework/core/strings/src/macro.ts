import type { ExcerptOptions, MarkdownOptions } from './laravel-helpers'
import type { SlugifyOptions } from './slug'
import * as c from './case'
import { mask } from './helpers'
import * as l from './laravel-helpers'
import p from './pluralize'
import { Stringable } from './stringable'
import * as u from './utils'

export const Str = {
  of(value: string | number | boolean = ''): Stringable {
    return new Stringable(value)
  },

  slash(str: string): string {
    return u.slash(str)
  },

  ensurePrefix(prefix: string, str: string): string {
    return u.ensurePrefix(prefix, str)
  },

  ensureSuffix(suffix: string, str: string): string {
    return u.ensureSuffix(suffix, str)
  },

  template(str: string, ...args: unknown[]): string {
    return u.template(str, ...args)
  },

  /**
   * Truncate a string
   */
  truncate(str: string, length: number, end = '...'): string {
    return u.truncate(str, length, end)
  },

  random(length = 16, dict?: string): string {
    return u.random(length, dict)
  },

  capitalize(str: string): string {
    return c.capitalize(str)
  },

  slug(str: string, options?: SlugifyOptions): string {
    return u.slug(str, options)
  },

  detectIndent(str: string): {
    amount: number
    indent: string
    type?: string | undefined
  } {
    return u.detectIndent(str)
  },

  detectNewline(str: string): string | undefined {
    return u.detectNewline(str)
  },

  camelCase(str: string): string {
    return c.camelCase(str)
  },

  capitalCase(str: string): string {
    return c.capitalCase(str)
  },

  constantCase(str: string): string {
    return c.constantCase(str)
  },

  dotCase(str: string): string {
    return c.dotCase(str)
  },

  noCase(str: string): string {
    return c.noCase(str)
  },

  paramCase(str: string): string {
    return c.paramCase(str)
  },

  pascalCase(str: string): string {
    return c.pascalCase(str)
  },

  pathCase(str: string): string {
    return c.pathCase(str)
  },

  sentenceCase(str: string): string {
    return c.sentenceCase(str)
  },

  snakeCase(str: string): string {
    return c.snakeCase(str)
  },

  titleCase(str: string): string {
    return c.titleCase(str)
  },

  kebabCase(str: string): string {
    return c.kebabCase(str)
  },

  plural(str: string): string {
    return p.plural(str)
  },

  singular(str: string): string {
    return p.singular(str)
  },

  isPlural(str: string): boolean {
    return p.isPlural(str)
  },

  isSingular(str: string): boolean {
    return p.isSingular(str)
  },

  addPluralRule(rule: string | RegExp, repl: string): void {
    p.addPluralRule(rule, repl)
  },

  addSingularRule(rule: string | RegExp, repl: string): void {
    p.addSingularRule(rule, repl)
  },

  addIrregularRule(single: string, plural: string): void {
    p.addIrregularRule(single, plural)
  },

  addUncountableRule(word: string | RegExp): void {
    p.addUncountableRule(word)
  },

  // ── Laravel Str helpers ──────────────────────────────

  ulid(timestamp?: number | Date): string {
    return l.ulid(timestamp)
  },

  isUlid(val: unknown): val is string {
    return l.isUlid(val)
  },

  uuid(): string {
    return l.uuid()
  },

  uuid7(timestamp?: number | Date): string {
    return l.uuid7(timestamp)
  },

  orderedUuid(timestamp?: number | Date): string {
    return l.orderedUuid(timestamp)
  },

  isUuid(val: unknown): val is string {
    return l.isUuid(val)
  },

  isJson(val: unknown): val is string {
    return l.isJson(val)
  },

  isUrl(val: unknown, protocols?: readonly string[]): val is string {
    return l.isUrl(val, protocols)
  },

  squish(str: string): string {
    return l.squish(str)
  },

  deduplicate(str: string, char: string | readonly string[] = ' '): string {
    return l.deduplicate(str, char)
  },

  wrap(str: string, before: string, after: string = before): string {
    return l.wrap(str, before, after)
  },

  unwrap(str: string, before: string, after: string = before): string {
    return l.unwrap(str, before, after)
  },

  chopStart(str: string, needle: string | readonly string[]): string {
    return l.chopStart(str, needle)
  },

  chopEnd(str: string, needle: string | readonly string[]): string {
    return l.chopEnd(str, needle)
  },

  after(str: string, search: string): string {
    return l.after(str, search)
  },

  afterLast(str: string, search: string): string {
    return l.afterLast(str, search)
  },

  before(str: string, search: string): string {
    return l.before(str, search)
  },

  beforeLast(str: string, search: string): string {
    return l.beforeLast(str, search)
  },

  between(str: string, from: string, to: string): string {
    return l.between(str, from, to)
  },

  betweenFirst(str: string, from: string, to: string): string {
    return l.betweenFirst(str, from, to)
  },

  limit(str: string, max = 100, end = '...', preserveWords = false): string {
    return l.limit(str, max, end, preserveWords)
  },

  words(str: string, maxWords = 100, end = '...'): string {
    return l.words(str, maxWords, end)
  },

  take(str: string, count: number): string {
    return l.take(str, count)
  },

  wordWrap(str: string, chars = 75, breakStr = '\n', cutLongWords = false): string {
    return l.wordWrap(str, chars, breakStr, cutLongWords)
  },

  padLeft(str: string, len: number, pad = ' '): string {
    return l.padLeft(str, len, pad)
  },

  padRight(str: string, len: number, pad = ' '): string {
    return l.padRight(str, len, pad)
  },

  padBoth(str: string, len: number, pad = ' '): string {
    return l.padBoth(str, len, pad)
  },

  replaceFirst(search: string, replace: string, subject: string): string {
    return l.replaceFirst(search, replace, subject)
  },

  replaceLast(search: string, replace: string, subject: string): string {
    return l.replaceLast(search, replace, subject)
  },

  replaceArray(search: string, replace: readonly string[], subject: string): string {
    return l.replaceArray(search, replace, subject)
  },

  substrCount(haystack: string, needle: string, offset = 0, length?: number): number {
    return l.substrCount(haystack, needle, offset, length)
  },

  numbers(str: string): string {
    return l.numbers(str)
  },

  toBase64(str: string): string {
    return l.toBase64(str)
  },

  fromBase64(str: string, strict = false): string {
    return l.fromBase64(str, strict)
  },

  mask(value: string, character: string, index: number, length?: number): string {
    return mask(value, character, index, length)
  },

  headline(str: string): string {
    return l.headline(str)
  },

  apa(str: string): string {
    return l.apa(str)
  },

  excerpt(text: string, phrase = '', options?: ExcerptOptions): string | null {
    return l.excerpt(text, phrase, options)
  },

  transliterate(str: string, unknown = '?'): string {
    return l.transliterate(str, unknown)
  },

  ascii(str: string, locale?: string): string {
    return l.ascii(str, locale)
  },

  markdown(str: string, options?: MarkdownOptions): string {
    return l.markdown(str, options)
  },

  inlineMarkdown(str: string, options?: MarkdownOptions): string {
    return l.inlineMarkdown(str, options)
  },

  password(length = 32, letters = true, numbersFlag = true, symbols = true, spaces = false): string {
    return l.password(length, letters, numbersFlag, symbols, spaces)
  },
}

export const str: typeof Str = Str
