import type { ExcerptOptions, MarkdownOptions } from './laravel-helpers'
import type { SlugifyOptions } from './slug'
import * as c from './case'
import { mask } from './helpers'
import * as l from './laravel-helpers'
import p from './pluralize'
import * as u from './utils'
import { isAscii } from './validators'

// Stateful expressions otherwise resume a previous call and update the caller's lastIndex.
function freshPattern(pattern: RegExp): RegExp {
  return pattern.global || pattern.sticky ? new RegExp(pattern) : pattern
}

function wrapIfString(result: Stringable | string): Stringable {
  return result instanceof Stringable ? result : new Stringable(result)
}

/**
 * Immutable fluent string wrapper inspired by Laravel's `Stringable` (`Str::of()`).
 *
 * Every transformation returns a new `Stringable` instance while leaving the
 * original untouched.
 */
export class Stringable {
  private readonly raw: string

  constructor(value: string | number | boolean = '') {
    this.raw = String(value)
  }

  static of(value: string | number | boolean = ''): Stringable {
    return new Stringable(value)
  }

  // ── Case transformations ─────────────────────────────

  camel(): Stringable { return new Stringable(c.camelCase(this.raw)) }
  camelCase(): Stringable { return this.camel() }
  capitalCase(): Stringable { return new Stringable(c.capitalCase(this.raw)) }
  capitalize(): Stringable { return new Stringable(c.capitalize(this.raw)) }
  constantCase(): Stringable { return new Stringable(c.constantCase(this.raw)) }
  dotCase(): Stringable { return new Stringable(c.dotCase(this.raw)) }
  kebab(): Stringable { return new Stringable(c.kebabCase(this.raw)) }
  kebabCase(): Stringable { return this.kebab() }
  lower(): Stringable { return new Stringable(this.raw.toLowerCase()) }
  lowercase(): Stringable { return this.lower() }
  upper(): Stringable { return new Stringable(this.raw.toUpperCase()) }
  uppercase(): Stringable { return this.upper() }
  noCase(): Stringable { return new Stringable(c.noCase(this.raw)) }
  paramCase(): Stringable { return new Stringable(c.paramCase(this.raw)) }
  pascal(): Stringable { return new Stringable(c.pascalCase(this.raw)) }
  pascalCase(): Stringable { return this.pascal() }
  studly(): Stringable { return this.pascal() }
  pathCase(): Stringable { return new Stringable(c.pathCase(this.raw)) }
  sentenceCase(): Stringable { return new Stringable(c.sentenceCase(this.raw)) }
  snake(): Stringable { return new Stringable(c.snakeCase(this.raw)) }
  snakeCase(): Stringable { return this.snake() }
  title(): Stringable { return new Stringable(c.titleCase(this.raw)) }
  titleCase(): Stringable { return this.title() }
  headline(): Stringable { return new Stringable(l.headline(this.raw)) }
  apa(): Stringable { return new Stringable(l.apa(this.raw)) }
  swapCase(): Stringable { return new Stringable(c.swapCase(this.raw)) }
  spongeCase(): Stringable { return new Stringable(c.spongeCase(this.raw)) }

  // ── Pluralization ────────────────────────────────────

  plural(): Stringable { return new Stringable(p.plural(this.raw)) }
  singular(): Stringable { return new Stringable(p.singular(this.raw)) }
  isPlural(): boolean { return p.isPlural(this.raw) }
  isSingular(): boolean { return p.isSingular(this.raw) }

  // ── Slugs & transliteration ──────────────────────────

  slug(options?: SlugifyOptions): Stringable {
    return new Stringable(u.slug(this.raw, options))
  }

  ascii(locale?: string): Stringable {
    return new Stringable(l.ascii(this.raw, locale))
  }

  transliterate(unknown = '?'): Stringable {
    return new Stringable(l.transliterate(this.raw, unknown))
  }

  // ── Whitespace, wrap, chop & affixes ─────────────────

  squish(): Stringable { return new Stringable(l.squish(this.raw)) }

  deduplicate(char: string | readonly string[] = ' '): Stringable {
    return new Stringable(l.deduplicate(this.raw, char))
  }

  wrap(before: string, after: string = before): Stringable {
    return new Stringable(l.wrap(this.raw, before, after))
  }

  unwrap(before: string, after: string = before): Stringable {
    return new Stringable(l.unwrap(this.raw, before, after))
  }

  chopStart(needle: string | readonly string[]): Stringable {
    return new Stringable(l.chopStart(this.raw, needle))
  }

  chopEnd(needle: string | readonly string[]): Stringable {
    return new Stringable(l.chopEnd(this.raw, needle))
  }

  ensurePrefix(prefix: string): Stringable {
    return new Stringable(u.ensurePrefix(prefix, this.raw))
  }

  start(prefix: string): Stringable {
    return this.ensurePrefix(prefix)
  }

  ensureSuffix(suffix: string): Stringable {
    return new Stringable(u.ensureSuffix(suffix, this.raw))
  }

  finish(suffix: string): Stringable {
    return this.ensureSuffix(suffix)
  }

  slash(): Stringable {
    return new Stringable(u.slash(this.raw))
  }

  trim(characters?: string): Stringable {
    if (characters === undefined) return new Stringable(this.raw.trim())
    if (characters === '') return new Stringable(this.raw)
    const escaped = characters.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
    return new Stringable(this.raw.replace(new RegExp(`^[${escaped}]+|[${escaped}]+$`, 'gu'), ''))
  }

  ltrim(characters?: string): Stringable {
    if (characters === undefined) return new Stringable(this.raw.trimStart())
    if (characters === '') return new Stringable(this.raw)
    const escaped = characters.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
    return new Stringable(this.raw.replace(new RegExp(`^[${escaped}]+`, 'gu'), ''))
  }

  rtrim(characters?: string): Stringable {
    if (characters === undefined) return new Stringable(this.raw.trimEnd())
    if (characters === '') return new Stringable(this.raw)
    const escaped = characters.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
    return new Stringable(this.raw.replace(new RegExp(`[${escaped}]+$`, 'gu'), ''))
  }

  // ── Substring extraction ─────────────────────────────

  after(search: string): Stringable { return new Stringable(l.after(this.raw, search)) }
  afterLast(search: string): Stringable { return new Stringable(l.afterLast(this.raw, search)) }
  before(search: string): Stringable { return new Stringable(l.before(this.raw, search)) }
  beforeLast(search: string): Stringable { return new Stringable(l.beforeLast(this.raw, search)) }
  between(from: string, to: string): Stringable { return new Stringable(l.between(this.raw, from, to)) }
  betweenFirst(from: string, to: string): Stringable { return new Stringable(l.betweenFirst(this.raw, from, to)) }

  substr(start: number, length?: number): Stringable {
    const chars = Array.from(this.raw)
    const from = start < 0 ? Math.max(0, chars.length + start) : start
    if (length === undefined) {
      return new Stringable(chars.slice(from).join(''))
    }
    const end = length < 0 ? Math.max(from, chars.length + length) : from + length
    return new Stringable(chars.slice(from, end).join(''))
  }

  // ── Limiting, taking, wrapping & padding ─────────────

  limit(max = 100, end = '...', preserveWords = false): Stringable {
    return new Stringable(l.limit(this.raw, max, end, preserveWords))
  }

  truncate(length: number, end = '...'): Stringable {
    return new Stringable(u.truncate(this.raw, length, end))
  }

  words(maxWords = 100, end = '...'): Stringable {
    return new Stringable(l.words(this.raw, maxWords, end))
  }

  take(count: number): Stringable {
    return new Stringable(l.take(this.raw, count))
  }

  wordWrap(characters = 75, breakStr = '\n', cutLongWords = false): Stringable {
    return new Stringable(l.wordWrap(this.raw, characters, breakStr, cutLongWords))
  }

  padLeft(length: number, pad = ' '): Stringable {
    return new Stringable(l.padLeft(this.raw, length, pad))
  }

  padRight(length: number, pad = ' '): Stringable {
    return new Stringable(l.padRight(this.raw, length, pad))
  }

  padBoth(length: number, pad = ' '): Stringable {
    return new Stringable(l.padBoth(this.raw, length, pad))
  }

  // ── Replacements, encoding & rendering ───────────────

  replace(search: string | RegExp, replacement: string): Stringable {
    if (search instanceof RegExp) {
      return new Stringable(this.raw.replace(freshPattern(search), replacement))
    }
    if (search === '') return new Stringable(this.raw)
    return new Stringable(this.raw.split(search).join(replacement))
  }

  replaceFirst(search: string, replacement: string): Stringable {
    return new Stringable(l.replaceFirst(search, replacement, this.raw))
  }

  replaceLast(search: string, replacement: string): Stringable {
    return new Stringable(l.replaceLast(search, replacement, this.raw))
  }

  replaceArray(search: string, replacements: readonly string[]): Stringable {
    return new Stringable(l.replaceArray(search, replacements, this.raw))
  }

  remove(search: string | readonly string[], caseSensitive = true): Stringable {
    const needles = Array.isArray(search) ? search : [search]
    let result = this.raw
    for (const needle of needles) {
      if (!needle) continue
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      result = result.replace(new RegExp(escaped, caseSensitive ? 'g' : 'gi'), '')
    }
    return new Stringable(result)
  }

  append(...values: Array<string | number | Stringable>): Stringable {
    return new Stringable(this.raw + values.map(v => String(v)).join(''))
  }

  prepend(...values: Array<string | number | Stringable>): Stringable {
    return new Stringable(values.map(v => String(v)).join('') + this.raw)
  }

  repeat(times: number): Stringable {
    return new Stringable(this.raw.repeat(Math.max(0, Math.floor(times))))
  }

  mask(character: string, index: number, length?: number): Stringable {
    return new Stringable(mask(this.raw, character, index, length))
  }

  template(...args: unknown[]): Stringable {
    return new Stringable(u.template(this.raw, ...args))
  }

  numbers(): Stringable {
    return new Stringable(l.numbers(this.raw))
  }

  toBase64(): Stringable {
    return new Stringable(l.toBase64(this.raw))
  }

  fromBase64(strict = false): Stringable {
    return new Stringable(l.fromBase64(this.raw, strict))
  }

  markdown(options?: MarkdownOptions): Stringable {
    return new Stringable(l.markdown(this.raw, options))
  }

  inlineMarkdown(options?: MarkdownOptions): Stringable {
    return new Stringable(l.inlineMarkdown(this.raw, options))
  }

  excerpt(phrase = '', options?: ExcerptOptions): string | null {
    return l.excerpt(this.raw, phrase, options)
  }

  // ── Predicates & Inspection ──────────────────────────

  isEmpty(): boolean { return this.raw.length === 0 }
  isNotEmpty(): boolean { return this.raw.length > 0 }
  length(): number { return Array.from(this.raw).length }
  isUuid(): boolean { return l.isUuid(this.raw) }
  isUlid(): boolean { return l.isUlid(this.raw) }
  isJson(): boolean { return l.isJson(this.raw) }
  isUrl(protocols?: readonly string[]): boolean { return l.isUrl(this.raw, protocols) }
  isAscii(): boolean { return isAscii(this.raw) }

  substrCount(needle: string, offset = 0, length?: number): number {
    return l.substrCount(this.raw, needle, offset, length)
  }

  wordCount(): number {
    const trimmed = this.raw.trim()
    return trimmed === '' ? 0 : trimmed.split(/\s+/).length
  }

  startsWith(needles: string | readonly string[]): boolean {
    const list = Array.isArray(needles) ? needles : [needles]
    return list.some(n => n !== '' && this.raw.startsWith(n))
  }

  endsWith(needles: string | readonly string[]): boolean {
    const list = Array.isArray(needles) ? needles : [needles]
    return list.some(n => n !== '' && this.raw.endsWith(n))
  }

  contains(needles: string | readonly string[], ignoreCase = false): boolean {
    const list = Array.isArray(needles) ? needles : [needles]
    const hay = ignoreCase ? this.raw.toLowerCase() : this.raw
    return list.some(n => n !== '' && hay.includes(ignoreCase ? n.toLowerCase() : n))
  }

  containsAll(needles: readonly string[], ignoreCase = false): boolean {
    const hay = ignoreCase ? this.raw.toLowerCase() : this.raw
    return needles.every(n => n !== '' && hay.includes(ignoreCase ? n.toLowerCase() : n))
  }

  exactly(other: string | Stringable): boolean {
    return this.raw === String(other)
  }

  test(pattern: RegExp): boolean {
    return freshPattern(pattern).test(this.raw)
  }

  match(pattern: RegExp): Stringable {
    const m = freshPattern(pattern).exec(this.raw)
    if (!m) return new Stringable('')
    return new Stringable(m[1] ?? m[0] ?? '')
  }

  split(separator: string | RegExp, limit?: number): string[] {
    return this.raw.split(separator, limit)
  }

  /**
   * PHP's explode, as Laravel's is: a positive limit keeps the rest of the
   * string in the last part, and a negative one drops that many parts from the
   * end. JavaScript's split limit drops the rest instead, so
   * `explode(',', 2)` on `a,b,c` lost the `c`.
   */
  explode(delimiter: string, limit?: number): string[] {
    const parts = this.raw.split(delimiter)
    if (limit === undefined)
      return parts
    if (limit > 0)
      return parts.length > limit ? [...parts.slice(0, limit - 1), parts.slice(limit - 1).join(delimiter)] : parts
    if (limit < 0)
      return parts.slice(0, limit)
    return [this.raw]
  }

  detectIndent(): { amount: number, indent: string, type?: string | undefined } {
    return u.detectIndent(this.raw)
  }

  detectNewline(): string | undefined {
    return u.detectNewline(this.raw)
  }

  // ── Combinators ──────────────────────────────────────

  when<V = boolean>(
    condition: V | ((str: Stringable) => V),
    callback: (str: Stringable, value: NonNullable<V>) => Stringable | string,
    defaultCallback?: (str: Stringable, value: V) => Stringable | string,
  ): Stringable {
    const resolved = typeof condition === 'function'
      ? (condition as (str: Stringable) => V)(this)
      : condition
    if (resolved) {
      return wrapIfString(callback(this, resolved as NonNullable<V>))
    }
    if (defaultCallback) {
      return wrapIfString(defaultCallback(this, resolved))
    }
    return this
  }

  unless<V = boolean>(
    condition: V | ((str: Stringable) => V),
    callback: (str: Stringable, value: V) => Stringable | string,
    defaultCallback?: (str: Stringable, value: NonNullable<V>) => Stringable | string,
  ): Stringable {
    const resolved = typeof condition === 'function'
      ? (condition as (str: Stringable) => V)(this)
      : condition
    if (!resolved) {
      return wrapIfString(callback(this, resolved))
    }
    if (defaultCallback) {
      return wrapIfString(defaultCallback(this, resolved as NonNullable<V>))
    }
    return this
  }

  whenEmpty(callback: (str: Stringable) => Stringable | string): Stringable {
    return this.isEmpty() ? wrapIfString(callback(this)) : this
  }

  whenNotEmpty(callback: (str: Stringable) => Stringable | string): Stringable {
    return this.isNotEmpty() ? wrapIfString(callback(this)) : this
  }

  tap(callback: (str: Stringable) => void): Stringable {
    callback(this)
    return this
  }

  pipe<R>(callback: (str: Stringable) => R): R {
    return callback(this)
  }

  // ── Conversions ──────────────────────────────────────

  toString(): string { return this.raw }
  value(): string { return this.raw }
  valueOf(): string { return this.raw }
  toJSON(): string { return this.raw }

  toInteger(radix = 10): number {
    return Number.parseInt(this.raw, radix)
  }

  toFloat(): number {
    return Number.parseFloat(this.raw)
  }

  toBoolean(): boolean {
    const normalized = this.raw.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
      return true
    }
    return false
  }
}

export function stringable(value: string | number | boolean = ''): Stringable {
  return new Stringable(value)
}
