import { inlineCss } from './css-inliner'

/**
 * Sandboxed zero-dependency Liquid template renderer for hosted transactional
 * and bulk email templates, plus Global CSS injection and inlining.
 *
 * Enforces strict safety limits matching production email infrastructure:
 * - Maximum variables JSON size: 64 KB
 * - Maximum loop iterations per render: 10,000
 * - Maximum rendered output size: 1 MB
 * - Maximum control-flow nesting depth: 16
 * - Blocks prototype-pollution lookups (`__proto__`, `constructor`, `prototype`)
 * - Auto-escapes HTML output when `escapeHtml` is true (use `| raw` to opt out)
 */

export const LIQUID_MAX_VARS_BYTES: number = 64 * 1024
export const LIQUID_MAX_ITERATIONS: number = 10_000
export const LIQUID_MAX_OUTPUT_BYTES: number = 1024 * 1024
export const LIQUID_MAX_DEPTH: number = 16

export class LiquidRenderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LiquidRenderError'
  }
}

export interface LiquidRenderOptions {
  /** Escape HTML characters in `{{ ... }}` output by default. Defaults to `false` for plain text/headers, `true` for HTML. */
  escapeHtml?: boolean
  maxIterations?: number
  maxOutputBytes?: number
  maxVarsBytes?: number
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function escapeHtmlString(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function lookupPath(scope: Record<string, unknown>, path: string): unknown {
  const trimmed = path.trim()
  if (!trimmed) return undefined
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'nil' || trimmed === 'null') return null
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed)

  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    return trimmed.slice(1, -1)
  }

  const segments = trimmed.replace(/\[(\d+)\]/g, '.$1').split('.')
  let current: unknown = scope

  for (const segment of segments) {
    if (!segment || FORBIDDEN_KEYS.has(segment)) return undefined
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined

    current = (current as Record<string, unknown>)[segment]
  }

  return current
}

function splitFilterArgs(raw: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | '\'' | null = null

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!

    if (quote) {
      if (ch === '\\' && i + 1 < raw.length) {
        current += raw[++i]
      }
      else if (ch === quote) {
        quote = null
        current += ch
      }
      else {
        current += ch
      }
    }
    else if (ch === '"' || ch === '\'') {
      quote = ch
      current += ch
    }
    else if (ch === ',') {
      args.push(current.trim())
      current = ''
    }
    else {
      current += ch
    }
  }

  if (current.trim()) args.push(current.trim())
  return args
}

function splitPipes(expr: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | '\'' | null = null

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!

    if (quote) {
      if (ch === '\\' && i + 1 < expr.length) {
        current += ch + rawChar(expr, ++i)
      }
      else {
        if (ch === quote) quote = null
        current += ch
      }
    }
    else if (ch === '"' || ch === '\'') {
      quote = ch
      current += ch
    }
    else if (ch === '|') {
      parts.push(current.trim())
      current = ''
    }
    else {
      current += ch
    }
  }

  if (current.trim()) parts.push(current.trim())
  return parts
}

function rawChar(str: string, idx: number): string {
  return str[idx] ?? ''
}

function applyFilter(value: unknown, filterExpr: string, scope: Record<string, unknown>): { value: unknown, raw?: boolean } {
  const colon = filterExpr.indexOf(':')
  const name = (colon === -1 ? filterExpr : filterExpr.slice(0, colon)).trim().toLowerCase()
  const argStrings = colon === -1 ? [] : splitFilterArgs(filterExpr.slice(colon + 1))
  const arg = (index: number): unknown => argStrings[index] !== undefined ? lookupPath(scope, argStrings[index]!) : undefined
  const str = value === null || value === undefined ? '' : String(value)

  switch (name) {
    case 'raw':
      return { value: str, raw: true }
    case 'escape':
    case 'h':
      return { value: escapeHtmlString(str), raw: true }
    case 'upcase':
      return { value: str.toUpperCase() }
    case 'downcase':
      return { value: str.toLowerCase() }
    case 'capitalize':
      return { value: str ? str[0]!.toUpperCase() + str.slice(1).toLowerCase() : '' }
    case 'strip':
      return { value: str.trim() }
    case 'lstrip':
      return { value: str.trimStart() }
    case 'rstrip':
      return { value: str.trimEnd() }
    case 'default': {
      const isEmpty = value === null || value === undefined || value === false || value === '' || (Array.isArray(value) && value.length === 0)
      return { value: isEmpty ? (arg(0) ?? '') : value }
    }
    case 'truncate': {
      const len = Number(arg(0) ?? 50)
      const ellipsis = String(arg(1) ?? '...')
      if (!Number.isFinite(len) || len <= 0) return { value: '' }
      return { value: str.length > len ? `${str.slice(0, Math.max(0, len - ellipsis.length))}${ellipsis}` : str }
    }
    case 'replace': {
      const search = String(arg(0) ?? '')
      const replacement = String(arg(1) ?? '')
      return { value: search ? str.split(search).join(replacement) : str }
    }
    case 'prepend':
      return { value: `${String(arg(0) ?? '')}${str}` }
    case 'append':
      return { value: `${str}${String(arg(0) ?? '')}` }
    case 'url_encode':
      return { value: encodeURIComponent(str) }
    case 'join':
      return { value: Array.isArray(value) ? value.join(String(arg(0) ?? ' ')) : str }
    case 'size':
      return { value: Array.isArray(value) ? value.length : str.length }
    case 'first':
      return { value: Array.isArray(value) ? value[0] : str[0] }
    case 'last':
      return { value: Array.isArray(value) ? value[value.length - 1] : str[str.length - 1] }
    case 'plus':
      return { value: Number(value ?? 0) + Number(arg(0) ?? 0) }
    case 'minus':
      return { value: Number(value ?? 0) - Number(arg(0) ?? 0) }
    case 'times':
      return { value: Number(value ?? 0) * Number(arg(0) ?? 0) }
    case 'divided_by': {
      const denom = Number(arg(0) ?? 1)
      return { value: denom === 0 ? 0 : Number(value ?? 0) / denom }
    }
    case 'round': {
      const decimals = Number(arg(0) ?? 0)
      const factor = 10 ** (Number.isFinite(decimals) ? Math.max(0, Math.min(10, decimals)) : 0)
      return { value: Math.round(Number(value ?? 0) * factor) / factor }
    }
    case 'date': {
      const d = value === 'now' || value === 'today' ? new Date() : new Date(str)
      if (Number.isNaN(d.getTime())) return { value: str }
      const fmt = String(arg(0) ?? '%Y-%m-%d')
      const pad = (n: number) => String(n).padStart(2, '0')
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
      return {
        value: fmt
          .replace(/%Y/g, String(d.getUTCFullYear()))
          .replace(/%m/g, pad(d.getUTCMonth() + 1))
          .replace(/%b/g, months[d.getUTCMonth()]!)
          .replace(/%d/g, pad(d.getUTCDate()))
          .replace(/%H/g, pad(d.getUTCHours()))
          .replace(/%M/g, pad(d.getUTCMinutes()))
          .replace(/%S/g, pad(d.getUTCSeconds())),
      }
    }
    default:
      return { value }
  }
}

function evalExpression(expr: string, scope: Record<string, unknown>): { value: unknown, raw: boolean } {
  const parts = splitPipes(expr)
  if (parts.length === 0) return { value: '', raw: false }

  let current = lookupPath(scope, parts[0]!)
  let raw = false

  for (let i = 1; i < parts.length; i++) {
    const res = applyFilter(current, parts[i]!, scope)
    current = res.value
    if (res.raw) raw = true
  }

  return { value: current, raw }
}

function isTruthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined
}

function evalCondition(cond: string, scope: Record<string, unknown>): boolean {
  const trimmed = cond.trim()
  // Handle `or` / `and` with simple left-to-right precedence
  if (/\s+or\s+/i.test(trimmed)) {
    return trimmed.split(/\s+or\s+/i).some(part => evalCondition(part, scope))
  }

  if (/\s+and\s+/i.test(trimmed)) {
    return trimmed.split(/\s+and\s+/i).every(part => evalCondition(part, scope))
  }

  const cmp = /^(.+?)\s*(==|!=|>=|<=|>|<|\bcontains\b)\s*(.+)$/.exec(trimmed)

  if (cmp) {
    const left = lookupPath(scope, cmp[1]!)
    const op = cmp[2]!.trim()
    const right = lookupPath(scope, cmp[3]!)

    switch (op) {
      case '==': return left === right || String(left ?? '') === String(right ?? '')
      case '!=': return left !== right && String(left ?? '') !== String(right ?? '')
      case '>': return Number(left) > Number(right)
      case '<': return Number(left) < Number(right)
      case '>=': return Number(left) >= Number(right)
      case '<=': return Number(left) <= Number(right)
      case 'contains':
        if (Array.isArray(left)) return left.includes(right)

        return String(left ?? '').includes(String(right ?? ''))
    }
  }

  const val = lookupPath(scope, trimmed)
  if (trimmed.endsWith(' != blank')) return isTruthy(val) && String(val) !== ''

  return isTruthy(val)
}

type Token
  = | { kind: 'text', text: string }
    | { kind: 'output', expr: string }
    | { kind: 'tag', name: string, args: string }

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  const re = /(\{\{-?[\s\S]*?-?\}\}|\{%-?[\s\S]*?-?%\})/g
  let last = 0
  let match: RegExpExecArray | null

  while ((match = re.exec(source)) !== null) {
    if (match.index > last) {
      tokens.push({ kind: 'text', text: source.slice(last, match.index) })
    }

    const raw = match[1]!

    if (raw.startsWith('{{')) {
      const inner = raw.slice(raw.startsWith('{{-') ? 3 : 2, raw.endsWith('-}}') ? -3 : -2).trim()
      tokens.push({ kind: 'output', expr: inner })
    }
    else {
      const inner = raw.slice(raw.startsWith('{%-') ? 3 : 2, raw.endsWith('-%}') ? -3 : -2).trim()
      const sp = inner.search(/\s/)
      const name = (sp === -1 ? inner : inner.slice(0, sp)).toLowerCase()
      const args = sp === -1 ? '' : inner.slice(sp + 1).trim()
      tokens.push({ kind: 'tag', name, args })
    }

    last = match.index + raw.length
  }

  if (last < source.length) {
    tokens.push({ kind: 'text', text: source.slice(last) })
  }

  return tokens
}

interface RenderState {
  iterations: number
  maxIterations: number
  maxOutputBytes: number
  escapeHtml: boolean
  outputBytes: number
}

function renderRange(
  tokens: Token[],
  start: number,
  end: number,
  scope: Record<string, unknown>,
  state: RenderState,
  depth: number,
): string {
  if (depth > LIQUID_MAX_DEPTH) {
    throw new LiquidRenderError(`Template nesting exceeds maximum depth of ${LIQUID_MAX_DEPTH}`)
  }

  const chunks: string[] = []
  const push = (text: string) => {
    state.outputBytes += Buffer.byteLength(text, 'utf8')

    if (state.outputBytes > state.maxOutputBytes) {
      throw new LiquidRenderError(`Rendered template exceeds ${state.maxOutputBytes} bytes`)
    }

    chunks.push(text)
  }

  let i = start

  while (i < end) {
    const tok = tokens[i]!

    if (tok.kind === 'text') {
      push(tok.text)
      i++
      continue
    }

    if (tok.kind === 'output') {
      const { value, raw } = evalExpression(tok.expr, scope)
      const str = value === null || value === undefined ? '' : String(value)
      push(state.escapeHtml && !raw ? escapeHtmlString(str) : str)
      i++
      continue
    }

    if (tok.name === 'assign') {
      const eq = tok.args.indexOf('=')

      if (eq > 0) {
        const varName = tok.args.slice(0, eq).trim()

        if (varName && !FORBIDDEN_KEYS.has(varName)) {
          scope[varName] = evalExpression(tok.args.slice(eq + 1), scope).value
        }
      }

      i++
      continue
    }

    if (tok.name === 'capture') {
      const closeIdx = findClosingTag(tokens, i, 'capture', 'endcapture', end)
      const varName = tok.args.trim()
      const captured = renderRange(tokens, i + 1, closeIdx, scope, state, depth + 1)
      if (varName && !FORBIDDEN_KEYS.has(varName)) scope[varName] = captured
      i = closeIdx + 1
      continue
    }

    if (tok.name === 'comment') {
      const closeIdx = findClosingTag(tokens, i, 'comment', 'endcomment', end)
      i = closeIdx + 1
      continue
    }

    if (tok.name === 'if' || tok.name === 'unless') {
      const isUnless = tok.name === 'unless'
      const endTag = isUnless ? 'endunless' : 'endif'
      const { branches, closeIdx } = collectConditionalBranches(tokens, i, tok.name, endTag, end)

      for (const branch of branches) {
        const matched = branch.condition === null
          ? true
          : (branch.negate ? !evalCondition(branch.condition, scope) : evalCondition(branch.condition, scope))

        if (matched) {
          push(renderRange(tokens, branch.start, branch.end, scope, state, depth + 1))
          break
        }
      }

      i = closeIdx + 1
      continue
    }

    if (tok.name === 'for') {
      const closeIdx = findClosingTag(tokens, i, 'for', 'endfor', end)
      const match = /^([a-zA-Z_][\w-]*)\s+in\s+([^\s]+)(.*)$/.exec(tok.args)
      if (!match) {
        throw new LiquidRenderError(`Invalid for tag syntax: ${tok.args}`)
      }

      const itemVar = match[1]!
      const listExpr = match[2]!
      const modifiers = match[3] ?? ''
      const sourceList = lookupPath(scope, listExpr)
      let items = Array.isArray(sourceList) ? [...sourceList] : []
      if (/\breversed\b/.test(modifiers)) items.reverse()
      const offsetMatch = /\boffset\s*:\s*(\d+)/.exec(modifiers)
      if (offsetMatch) items = items.slice(Number(offsetMatch[1]))
      const limitMatch = /\blimit\s*:\s*(\d+)/.exec(modifiers)
      if (limitMatch) items = items.slice(0, Number(limitMatch[1]))

      if (items.length > state.maxIterations) {
        throw new LiquidRenderError(`Liquid loop exceeds maximum of ${state.maxIterations} iterations`)
      }

      for (let idx = 0; idx < items.length; idx++) {
        state.iterations++

        if (state.iterations > state.maxIterations) {
          throw new LiquidRenderError(`Liquid template exceeds maximum of ${state.maxIterations} total loop iterations`)
        }

        const childScope: Record<string, unknown> = {
          ...scope,
          [itemVar]: items[idx],
          forloop: {
            index: idx + 1,
            index0: idx,
            length: items.length,
            first: idx === 0,
            last: idx === items.length - 1,
          },
        }
        push(renderRange(tokens, i + 1, closeIdx, childScope, state, depth + 1))
      }

      i = closeIdx + 1
      continue
    }

    i++
  }

  return chunks.join('')
}

function findClosingTag(tokens: Token[], openIdx: number, openName: string, closeName: string, end: number): number {
  let nesting = 0

  for (let j = openIdx + 1; j < end; j++) {
    const t = tokens[j]!
    if (t.kind !== 'tag') continue

    if (t.name === openName) nesting++
    else if (t.name === closeName) {
      if (nesting === 0) return j

      nesting--
    }
  }

  throw new LiquidRenderError(`Unclosed Liquid tag: {% ${openName} %}`)
}

function collectConditionalBranches(
  tokens: Token[],
  openIdx: number,
  openName: string,
  closeName: string,
  end: number,
): { branches: Array<{ condition: string | null, negate: boolean, start: number, end: number }>, closeIdx: number } {
  const branches: Array<{ condition: string | null, negate: boolean, start: number, end: number }> = []
  let nesting = 0
  const openTok = tokens[openIdx] as Extract<Token, { kind: 'tag' }>
  let currentCond: string | null = openTok.args
  let currentNegate = openName === 'unless'
  let branchStart = openIdx + 1

  for (let j = openIdx + 1; j < end; j++) {
    const t = tokens[j]!
    if (t.kind !== 'tag') continue

    if (t.name === openName) {
      nesting++
    }
    else if (t.name === closeName) {
      if (nesting === 0) {
        branches.push({ condition: currentCond, negate: currentNegate, start: branchStart, end: j })
        return { branches, closeIdx: j }
      }

      nesting--
    }
    else if (nesting === 0 && (t.name === 'elsif' || t.name === 'else')) {
      branches.push({ condition: currentCond, negate: currentNegate, start: branchStart, end: j })
      currentCond = t.name === 'elsif' ? t.args : null
      currentNegate = false
      branchStart = j + 1
    }
  }
  throw new LiquidRenderError(`Unclosed Liquid tag: {% ${openName} %}`)
}

/**
 * Render a Liquid template string with strict DoS and XSS guardrails.
 */
export function renderLiquid(
  template: string,
  variables: Record<string, unknown> = {},
  options: LiquidRenderOptions = {},
): string {
  const maxVarsBytes = options.maxVarsBytes ?? LIQUID_MAX_VARS_BYTES
  const serializedVars = JSON.stringify(variables ?? {})
  if (Buffer.byteLength(serializedVars, 'utf8') > maxVarsBytes) {
    throw new LiquidRenderError(`Template variables exceed ${maxVarsBytes} bytes`)
  }

  const tokens = tokenize(template)
  const state: RenderState = {
    iterations: 0,
    maxIterations: options.maxIterations ?? LIQUID_MAX_ITERATIONS,
    maxOutputBytes: options.maxOutputBytes ?? LIQUID_MAX_OUTPUT_BYTES,
    escapeHtml: options.escapeHtml ?? false,
    outputBytes: 0,
  }
  const scope: Record<string, unknown> = { ...(variables ?? {}) }
  return renderRange(tokens, 0, tokens.length, scope, state, 0)
}

export interface HostedEmailTemplateInput {
  engine?: 'liquid' | 'stx'
  subject?: string
  html?: string
  text?: string
  globalCss?: string
  variables?: Record<string, unknown>
  /** Inline `<style>` and `globalCss` into element `style=""` attributes. Defaults to `true`. */
  inlineStyles?: boolean
}

export interface RenderedHostedEmail {
  subject: string
  html?: string
  text?: string
}

/**
 * Render a hosted email template (Liquid with Global CSS injection + inlining).
 */
export function renderHostedEmailTemplate(input: HostedEmailTemplateInput): RenderedHostedEmail {
  const vars = input.variables ?? {}
  const subject = input.subject ? renderLiquid(input.subject, vars, { escapeHtml: false }) : ''
  const text = input.text ? renderLiquid(input.text, vars, { escapeHtml: false }) : undefined
  let html = input.html ? renderLiquid(input.html, vars, { escapeHtml: true }) : undefined

  if (html && input.globalCss && input.globalCss.trim()) {
    const cssTag = `<style>\n${input.globalCss.trim()}\n</style>`
    html = /<\/head>/i.test(html)
      ? html.replace(/<\/head>/i, () => `${cssTag}\n</head>`)
      : `${cssTag}\n${html}`
  }

  if (html && (input.inlineStyles ?? true)) {
    html = inlineCss(html, { inline: true, important: true })
  }

  return { subject, ...(html !== undefined ? { html } : {}), ...(text !== undefined ? { text } : {}) }
}
