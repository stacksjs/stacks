import type { ExcerptOptions, MarkdownOptions, UrlProtocol } from './laravel-helpers'
import type { SlugifyOptions } from './slug'
import * as c from './case'
import { mask } from './helpers'
import * as l from './laravel-helpers'
import p from './pluralize'
import { Stringable } from './stringable'
import * as u from './utils'

export const Str: {
  of: (value?: string | number | boolean) => Stringable
  slash: typeof u.slash
  ensurePrefix: typeof u.ensurePrefix
  ensureSuffix: typeof u.ensureSuffix
  template: typeof u.template
  truncate: typeof u.truncate
  random: typeof u.random
  capitalize: typeof c.capitalize
  slug: (str: string, options?: SlugifyOptions) => string
  detectIndent: typeof u.detectIndent
  detectNewline: typeof u.detectNewline
  camelCase: typeof c.camelCase
  capitalCase: typeof c.capitalCase
  constantCase: typeof c.constantCase
  dotCase: typeof c.dotCase
  noCase: typeof c.noCase
  paramCase: typeof c.paramCase
  pascalCase: typeof c.pascalCase
  pathCase: typeof c.pathCase
  sentenceCase: typeof c.sentenceCase
  snakeCase: typeof c.snakeCase
  titleCase: typeof c.titleCase
  kebabCase: typeof c.kebabCase
  plural: (str: string) => string
  singular: (str: string) => string
  isPlural: (str: string) => boolean
  isSingular: (str: string) => boolean
  addPluralRule: (rule: string | RegExp, repl: string) => void
  addSingularRule: (rule: string | RegExp, repl: string) => void
  addIrregularRule: (single: string, plural: string) => void
  addUncountableRule: (word: string | RegExp) => void
  ulid: typeof l.ulid
  isUlid: typeof l.isUlid
  uuid: typeof l.uuid
  uuid7: typeof l.uuid7
  orderedUuid: typeof l.orderedUuid
  isUuid: typeof l.isUuid
  isJson: typeof l.isJson
  isUrl: (val: unknown, protocols?: readonly UrlProtocol[]) => val is string
  squish: typeof l.squish
  deduplicate: typeof l.deduplicate
  wrap: typeof l.wrap
  unwrap: typeof l.unwrap
  chopStart: typeof l.chopStart
  chopEnd: typeof l.chopEnd
  after: typeof l.after
  afterLast: typeof l.afterLast
  before: typeof l.before
  beforeLast: typeof l.beforeLast
  between: typeof l.between
  betweenFirst: typeof l.betweenFirst
  limit: typeof l.limit
  words: typeof l.words
  take: typeof l.take
  wordWrap: typeof l.wordWrap
  padLeft: typeof l.padLeft
  padRight: typeof l.padRight
  padBoth: typeof l.padBoth
  replaceFirst: typeof l.replaceFirst
  replaceLast: typeof l.replaceLast
  replaceArray: typeof l.replaceArray
  substrCount: typeof l.substrCount
  numbers: typeof l.numbers
  toBase64: typeof l.toBase64
  fromBase64: typeof l.fromBase64
  mask: typeof mask
  headline: typeof l.headline
  apa: typeof l.apa
  excerpt: (text: string, phrase?: string, options?: ExcerptOptions) => string | null
  transliterate: typeof l.transliterate
  ascii: typeof l.ascii
  markdown: (str: string, options?: MarkdownOptions) => string
  inlineMarkdown: (str: string, options?: MarkdownOptions) => string
  password: typeof l.password
} = {
  of(value: string | number | boolean = ''): Stringable {
    return new Stringable(value)
  },

  slash: u.slash,
  ensurePrefix: u.ensurePrefix,
  ensureSuffix: u.ensureSuffix,
  template: u.template,
  truncate: u.truncate,
  random: u.random,
  capitalize: c.capitalize,

  slug(str: string, options?: SlugifyOptions): string {
    return u.slug(str, options)
  },

  detectIndent: u.detectIndent,
  detectNewline: u.detectNewline,
  camelCase: c.camelCase,
  capitalCase: c.capitalCase,
  constantCase: c.constantCase,
  dotCase: c.dotCase,
  noCase: c.noCase,
  paramCase: c.paramCase,
  pascalCase: c.pascalCase,
  pathCase: c.pathCase,
  sentenceCase: c.sentenceCase,
  snakeCase: c.snakeCase,
  titleCase: c.titleCase,
  kebabCase: c.kebabCase,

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

  ulid: l.ulid,
  isUlid: l.isUlid,
  uuid: l.uuid,
  uuid7: l.uuid7,
  orderedUuid: l.orderedUuid,
  isUuid: l.isUuid,
  isJson: l.isJson,
  isUrl: l.isUrl,
  squish: l.squish,
  deduplicate: l.deduplicate,
  wrap: l.wrap,
  unwrap: l.unwrap,
  chopStart: l.chopStart,
  chopEnd: l.chopEnd,
  after: l.after,
  afterLast: l.afterLast,
  before: l.before,
  beforeLast: l.beforeLast,
  between: l.between,
  betweenFirst: l.betweenFirst,
  limit: l.limit,
  words: l.words,
  take: l.take,
  wordWrap: l.wordWrap,
  padLeft: l.padLeft,
  padRight: l.padRight,
  padBoth: l.padBoth,
  replaceFirst: l.replaceFirst,
  replaceLast: l.replaceLast,
  replaceArray: l.replaceArray,
  substrCount: l.substrCount,
  numbers: l.numbers,
  toBase64: l.toBase64,
  fromBase64: l.fromBase64,
  mask,
  headline: l.headline,
  apa: l.apa,
  excerpt: l.excerpt,
  transliterate: l.transliterate,
  ascii: l.ascii,
  markdown: l.markdown,
  inlineMarkdown: l.inlineMarkdown,
  password: l.password,
}

export const str: typeof Str = Str
