import type { IndentInfo, IndentType, NewlineType } from '../src'
import { detectIndent, detectNewline, detectNewlineGraceful, Str } from '../src'

const indent: IndentInfo = detectIndent('  hello\n  world')
const indentType: IndentType | undefined = indent.type
const strIndent: IndentInfo = Str.of('\thello').detectIndent()

const nl: NewlineType | undefined = detectNewline('a\r\nb')
const gracefulNl: NewlineType = detectNewlineGraceful('no newline')
const strNl: NewlineType | undefined = Str.of('a\nb').detectNewline()

void [indentType, strIndent, nl, gracefulNl, strNl]

export function narrowRejections(): void {
  // @ts-expect-error indent type can only be 'space' | 'tab' | undefined
  const badIndent: 'dots' = indent.type
  // @ts-expect-error newline type can only be '\r\n' | '\n'
  const badNl: '\r' = gracefulNl
  void [badIndent, badNl]
}
