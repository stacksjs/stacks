import type { FeatureFlagManager } from './manager'
import type { FeatureScope } from './types'

export interface CompileFeatureDirectiveOptions {
  /** Expression used to check feature activation (default: `'Feature.active'`). */
  helper?: string
  /** Emit `await` before the helper call (default: `true`). */
  async?: boolean
}

export interface RenderFeatureDirectiveOptions {
  /** FeatureFlagManager instance to evaluate directives against. */
  manager: FeatureFlagManager
  /** Default scope when `@feature('flag')` omits a second argument. */
  scope?: FeatureScope
  /** Template variable bindings used to resolve scope identifiers in `@feature('flag', user)`. */
  context?: Record<string, unknown>
}

interface ParsedDirectiveNode {
  type: 'text' | 'feature'
  text?: string
  flag?: string
  scopeExpr?: string
  consequent?: ParsedDirectiveNode[]
  alternate?: ParsedDirectiveNode[]
}

const DIRECTIVE_TOKEN_RE = /@feature\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*([^)]+?))?\s*\)|@else\b|@endfeature\b/g

function parseFeatureTemplate(template: string): ParsedDirectiveNode[] {
  interface Frame {
    flag: string
    scopeExpr?: string
    consequent: ParsedDirectiveNode[]
    alternate: ParsedDirectiveNode[]
    inElse: boolean
  }

  const root: ParsedDirectiveNode[] = []
  const stack: Frame[] = []

  const currentTarget = (): ParsedDirectiveNode[] => {
    const top = stack[stack.length - 1]
    if (!top) return root

    return top.inElse ? top.alternate : top.consequent
  }

  let lastIndex = 0
  DIRECTIVE_TOKEN_RE.lastIndex = 0

  let match: RegExpExecArray | null
  // eslint-disable-next-line no-cond-assign
  while ((match = DIRECTIVE_TOKEN_RE.exec(template)) !== null) {
    if (match.index > lastIndex) {
      currentTarget().push({
        type: 'text',
        text: template.slice(lastIndex, match.index),
      })
    }

    const token = match[0]!

    if (token.startsWith('@feature')) {
      stack.push({
        flag: match[2]!,
        scopeExpr: match[3]?.trim() || undefined,
        consequent: [],
        alternate: [],
        inElse: false,
      })
    }
    else if (token === '@else') {
      const top = stack[stack.length - 1]

      if (top && !top.inElse) {
        top.inElse = true
      }
      else {
        // Leave unrelated @else directives outside @feature blocks untouched.
        currentTarget().push({ type: 'text', text: token })
      }
    }
    else if (token === '@endfeature') {
      const frame = stack.pop()

      if (frame) {
        currentTarget().push({
          type: 'feature',
          flag: frame.flag,
          scopeExpr: frame.scopeExpr,
          consequent: frame.consequent,
          alternate: frame.alternate,
        })
      }
      else {
        currentTarget().push({ type: 'text', text: token })
      }
    }

    lastIndex = DIRECTIVE_TOKEN_RE.lastIndex
  }

  if (lastIndex < template.length) {
    currentTarget().push({
      type: 'text',
      text: template.slice(lastIndex),
    })
  }

  // If any @feature block was unclosed, treat it gracefully rather than dropping content.
  while (stack.length > 0) {
    const unclosed = stack.pop()!
    currentTarget().push({
      type: 'feature',
      flag: unclosed.flag,
      scopeExpr: unclosed.scopeExpr,
      consequent: unclosed.consequent,
      alternate: unclosed.alternate,
    })
  }

  return root
}

function resolveScopeExpression(
  expr: string | undefined,
  defaultScope: FeatureScope,
  context?: Record<string, unknown>,
): FeatureScope {
  if (!expr) return defaultScope

  const trimmed = expr.trim()
  if (trimmed === 'null' || trimmed === 'undefined') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false

  // Quoted string literal
  const strMatch = /^(['"])(.*)\1$/.exec(trimmed)
  if (strMatch) return strMatch[2]!

  // Numeric literal
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed)
  }

  // Context path lookup (e.g. `user`, `request.user`, `team.owner`)
  if (context && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(trimmed)) {
    const parts = trimmed.split('.')
    let current: unknown = context

    for (const part of parts) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined
      }

      if (!Object.hasOwn(current as Record<string, unknown>, part)) {
        return undefined
      }

      current = (current as Record<string, unknown>)[part]
    }

    return current
  }

  return trimmed
}

/**
 * Compile `@feature('flag') ... @else ... @endfeature` (and `@feature('flag', scope)`)
 * directives into STX `@if(...) ... @else ... @endif` blocks.
 */
export function compileFeatureDirective(
  template: string,
  options: CompileFeatureDirectiveOptions = {},
): string {
  const helper = options.helper ?? 'Feature.active'
  const awaitPrefix = options.async === false ? '' : 'await '
  const nodes = parseFeatureTemplate(template)

  const emit = (list: ParsedDirectiveNode[]): string => {
    let out = ''

    for (const node of list) {
      if (node.type === 'text') {
        out += node.text ?? ''
        continue
      }

      const flagLiteral = JSON.stringify(node.flag)
      const call = node.scopeExpr
        ? `${awaitPrefix}${helper}(${flagLiteral}, ${node.scopeExpr})`
        : `${awaitPrefix}${helper}(${flagLiteral})`

      out += `@if(${call})`
      out += emit(node.consequent ?? [])

      if (node.alternate && node.alternate.length > 0) {
        out += '@else'
        out += emit(node.alternate)
      }

      out += '@endif'
    }

    return out
  }

  return emit(nodes)
}

/**
 * Evaluate `@feature('flag') ... @else ... @endfeature` (and `@feature('flag', scope)`)
 * directives against a `FeatureFlagManager`, supporting nested directives and
 * batched eager preloading of referenced features.
 */
export async function renderFeatureDirective(
  template: string,
  options: RenderFeatureDirectiveOptions,
): Promise<string> {
  const nodes = parseFeatureTemplate(template)
  const defaultScope = options.scope ?? null

  // Collect all referenced (flag, scope) pairs and preload in one batch to avoid N+1.
  const preloadMap: Record<string, FeatureScope[]> = Object.create(null) as Record<string, FeatureScope[]>
  const collect = (list: ParsedDirectiveNode[]): void => {
    for (const node of list) {
      if (node.type !== 'feature' || !node.flag) continue

      const scope = resolveScopeExpression(node.scopeExpr, defaultScope, options.context)
      if (!Object.hasOwn(preloadMap, node.flag)) preloadMap[node.flag] = []
      preloadMap[node.flag]!.push(scope)
      if (node.consequent) collect(node.consequent)
      if (node.alternate) collect(node.alternate)
    }
  }
  collect(nodes)

  if (Object.keys(preloadMap).length > 0) {
    await options.manager.loadMissing(preloadMap)
  }

  const renderNodes = async (list: ParsedDirectiveNode[]): Promise<string> => {
    let out = ''

    for (const node of list) {
      if (node.type === 'text') {
        out += node.text ?? ''
        continue
      }

      const scope = resolveScopeExpression(node.scopeExpr, defaultScope, options.context)
      const isActive = await options.manager.active(node.flag!, scope)
      out += await renderNodes(isActive ? (node.consequent ?? []) : (node.alternate ?? []))
    }

    return out
  }

  return await renderNodes(nodes)
}
