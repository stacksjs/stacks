import type { IndentInfo, IndentType, NewlineType, UrlProtocol } from '../src'
import {
  capitalize,
  chopEnd,
  chopStart,
  detectIndent,
  detectNewline,
  detectNewlineGraceful,
  isUrl,
  lowercase,
  Str,
  unwrap,
  wrap,
} from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const indent: IndentInfo = detectIndent('  hello\n  world')
const indentType: IndentType | undefined = indent.type
const strIndent: IndentInfo = Str.of('\thello').detectIndent()
const facadeIndent: IndentInfo = Str.detectIndent('  hello')

const nl: NewlineType | undefined = detectNewline('a\r\nb')
const gracefulNl: NewlineType = detectNewlineGraceful('no newline')
const strNl: NewlineType | undefined = Str.of('a\nb').detectNewline()
const facadeNl: NewlineType | undefined = Str.detectNewline('a\nb')

// Template-literal narrowing preserved on both standalone helpers and Str facade
const prefixed = Str.ensurePrefix('https://', 'stacksjs.com')
const alreadyPrefixed = Str.ensurePrefix('https://', 'https://stacksjs.com')
const suffixed = Str.ensureSuffix('.ts', 'index')
const cap = capitalize('hELLO WORLD')
const facadeCap = Str.capitalize('hELLO')
const low = lowercase('STACKS')
const wrapped = wrap('hello', '[', ']')
const symWrapped = Str.wrap('hello', '"')
const unwrapped = unwrap('[hello]', '[', ']')
const choppedStart = Str.chopStart('https://stacksjs.com', 'https://')
const choppedEnd = chopEnd('index.ts', '.ts')

type _Prefixed = Expect<Equal<typeof prefixed, 'https://stacksjs.com'>>
type _AlreadyPrefixed = Expect<Equal<typeof alreadyPrefixed, 'https://stacksjs.com'>>
type _Suffixed = Expect<Equal<typeof suffixed, 'index.ts'>>
type _Cap = Expect<Equal<typeof cap, 'Hello world'>>
type _FacadeCap = Expect<Equal<typeof facadeCap, 'Hello'>>
type _Low = Expect<Equal<typeof low, 'stacks'>>
type _Wrapped = Expect<Equal<typeof wrapped, '[hello]'>>
type _SymWrapped = Expect<Equal<typeof symWrapped, '"hello"'>>
type _Unwrapped = Expect<Equal<typeof unwrapped, 'hello'>>
type _ChoppedStart = Expect<Equal<typeof choppedStart, 'stacksjs.com'>>
type _ChoppedEnd = Expect<Equal<typeof choppedEnd, 'index'>>
type _FacadeIndent = Expect<Equal<typeof facadeIndent, IndentInfo>>
type _FacadeNl = Expect<Equal<typeof facadeNl, NewlineType | undefined>>

const protos: readonly UrlProtocol[] = ['https', 'wss', 'custom-proto']
const _urlOk: boolean = isUrl('https://stacksjs.com', protos) && Str.isUrl('https://stacksjs.com', ['https'] as const)

void [indentType, strIndent, nl, gracefulNl, strNl, _urlOk]

export function narrowRejections(): void {
  // @ts-expect-error indent type can only be 'space' | 'tab' | undefined
  const badIndent: 'dots' = indent.type
  // @ts-expect-error Str.detectIndent preserves IndentType | undefined
  const badFacadeIndent: 'dots' = facadeIndent.type
  // @ts-expect-error newline type can only be '\r\n' | '\n'
  const badNl: '\r' = gracefulNl
  // @ts-expect-error Str.detectNewline preserves NewlineType | undefined
  const badFacadeNl: '\r' = facadeNl
  void [badIndent, badFacadeIndent, badNl, badFacadeNl]
}

type _All = [
  _Prefixed,
  _AlreadyPrefixed,
  _Suffixed,
  _Cap,
  _FacadeCap,
  _Low,
  _Wrapped,
  _SymWrapped,
  _Unwrapped,
  _ChoppedStart,
  _ChoppedEnd,
  _FacadeIndent,
  _FacadeNl,
]
export type { _All }
