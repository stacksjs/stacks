/**
 * SQL for reading: coloured, broken at its clauses, and with its bindings
 * written back in when asked.
 */
import { h } from './dom'

const KEYWORDS = new Set(('select from where and or not in is null like ilike between exists insert into values update set delete '
  + 'join inner left right full outer cross on as distinct group by order having limit offset union all case when then else end '
  + 'create table alter drop index primary key foreign references default returning with recursive asc desc count sum avg min max '
  + 'begin commit rollback transaction savepoint release pragma explain analyze true false conflict do nothing replace using').split(' '))

const BREAK_BEFORE = new Set(['from', 'where', 'group', 'order', 'having', 'limit', 'offset', 'values', 'set', 'returning', 'union'])
const BREAK_INDENT = new Set(['and', 'or', 'join', 'inner', 'left', 'right', 'full', 'cross'])

type TokenType = 'comment' | 'string' | 'ident' | 'param' | 'number' | 'word' | 'space' | 'other'

interface Token {
  type: TokenType
  text: string
}

const TOKEN = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*')|("(?:[^"]|"")*"|`[^`]*`)|(\$\d+|\?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][\w$]*)|(\s+)|([\s\S])/g

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  TOKEN.lastIndex = 0
  let match: RegExpExecArray | null
  // eslint-disable-next-line no-cond-assign
  while ((match = TOKEN.exec(sql)) !== null) {
    const type: TokenType = match[1] !== undefined
      ? 'comment'
      : match[2] !== undefined
        ? 'string'
        : match[3] !== undefined
          ? 'ident'
          : match[4] !== undefined
            ? 'param'
            : match[5] !== undefined
              ? 'number'
              : match[6] !== undefined
                ? 'word'
                : match[7] !== undefined ? 'space' : 'other'
    tokens.push({ type, text: match[0] })
    if (tokens.length > 20000)
      break
  }

  return tokens
}

function literal(value: unknown): string {
  if (value === null || value === undefined)
    return 'NULL'
  if (typeof value === 'number')
    return String(value)
  if (typeof value === 'boolean')
    return value ? 'TRUE' : 'FALSE'

  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return `'${text.replace(/'/g, '\'\'')}'`
}

/** The statement with each placeholder replaced by its bound value. */
export function interpolate(sql: string, params: unknown[] | undefined): string {
  if (!params || params.length === 0)
    return sql

  let next = 0
  return tokenize(sql).map((token) => {
    if (token.type !== 'param')
      return token.text

    const index = token.text === '?' ? next++ : Number(token.text.slice(1)) - 1
    return index >= 0 && index < params.length ? literal(params[index]) : token.text
  }).join('')
}

/** One clause per line. Only at the top level: a subquery stays on its line. */
export function format(sql: string): string {
  const tokens = tokenize(sql.replace(/\s+/g, ' ').trim())
  let depth = 0
  let out = ''
  let previousWord = ''

  for (const token of tokens) {
    if (token.type === 'other') {
      if (token.text === '(')
        depth++
      else if (token.text === ')')
        depth = Math.max(0, depth - 1)
    }

    if (token.type === 'word' && depth === 0) {
      const word = token.text.toLowerCase()
      const followsJoinPrefix = BREAK_INDENT.has(previousWord) && (word === 'join' || word === 'outer')
      if (BREAK_BEFORE.has(word) && out.trim() !== '' && !(word === 'set' && previousWord === 'conflict'))
        out = `${out.trimEnd()}\n`
      else if (BREAK_INDENT.has(word) && out.trim() !== '' && !followsJoinPrefix && previousWord !== 'between')
        out = `${out.trimEnd()}\n  `
      previousWord = word
    }

    out += token.text
  }

  return out
}

const CLASS: Partial<Record<TokenType, string>> = {
  comment: 'q-c',
  string: 'q-s',
  ident: 'q-i',
  param: 'q-p',
  number: 'q-n',
}

/** A `<code>` element holding the statement, coloured by token. */
export function highlight(sql: string): HTMLElement {
  const code = h('code', { class: 'sql' })

  for (const token of tokenize(sql)) {
    const cls = token.type === 'word' && KEYWORDS.has(token.text.toLowerCase()) ? 'q-k' : CLASS[token.type]
    if (cls)
      code.appendChild(h('span', { class: cls }, token.text))
    else
      code.appendChild(document.createTextNode(token.text))
  }

  return code
}
