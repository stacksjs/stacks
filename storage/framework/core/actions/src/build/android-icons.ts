import type { Node } from '@babel/types'
import type { AndroidMobileConfig } from '@stacksjs/types'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { parse, parseExpression } from '@babel/parser'
import { isConditionalExpression, isIdentifier, isLogicalExpression, isObjectProperty, isStringLiteral, traverse } from '@babel/types'

/** Icons as stored in an @iconify-json collection. */
interface IconifyCollection {
  icons?: Record<string, { body?: string }>
  aliases?: Record<string, { parent?: string }>
  width?: number
  height?: number
}

export interface AndroidIconTable {
  viewBox: number
  strokeWidth: number
  /** An SVG body for each registered Iconify name and SF Symbol. */
  icons: Record<string, string>
}

export function androidIconTable(root: string, lucideToSf: Record<string, string>, config?: AndroidMobileConfig['nativeIcons']): AndroidIconTable | null {
  const prefix = config?.collection ?? 'lucide'
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(prefix))
    throw new Error('android.nativeIcons.collection must be an Iconify package prefix')

  const iconPackage = `@iconify-json/${prefix}`
  let collection: IconifyCollection
  try {
    const file = createRequire(join(root, 'package.json')).resolve(`${iconPackage}/icons.json`)
    collection = JSON.parse(readFileSync(file, 'utf8')) as IconifyCollection
  }
  catch (error) {
    if (config)
      throw new Error(`Android native icons require a readable ${iconPackage}/icons.json in the app`, { cause: error })
    return null
  }

  const viewBox = collection.width ?? 24
  const strokeWidth = config?.strokeWidth ?? 2
  if (config && (!Number.isFinite(viewBox) || viewBox <= 0 || (collection.height ?? viewBox) !== viewBox))
    throw new Error(`Android native icon collection ${prefix} must have a positive square view box`)
  if (!Number.isFinite(strokeWidth) || strokeWidth <= 0)
    throw new Error('android.nativeIcons.strokeWidth must be a positive number')

  const bodyOf = (name: string, source: IconifyCollection = collection): string | undefined => {
    const icon = source.icons?.[name]
    if (icon?.body) return icon.body
    const parent = source.aliases?.[name]?.parent
    return parent ? source.icons?.[parent]?.body : undefined
  }

  if (config) {
    const icons = new Map<string, string>()

    // Seed default fallback mappings first so custom config.symbols extends
    // rather than wipes standard SF Symbol / Lucide icons.
    if (Object.keys(lucideToSf).length > 0) {
      let fallbackCollection: IconifyCollection | null = prefix === 'lucide' ? collection : null
      if (!fallbackCollection) {
        try {
          const fallbackFile = createRequire(join(root, 'package.json')).resolve('@iconify-json/lucide/icons.json')
          fallbackCollection = JSON.parse(readFileSync(fallbackFile, 'utf8')) as IconifyCollection
        }
        catch {
          fallbackCollection = null
        }
      }
      if (fallbackCollection) {
        for (const [name, symbol] of Object.entries(lucideToSf)) {
          const body = bodyOf(name, fallbackCollection)
          if (!body) continue
          if (!icons.has(name)) icons.set(name, body)
          if (!icons.has(symbol)) icons.set(symbol, body)
        }
      }
    }

    const symbols = Object.entries(config.symbols)
    if (!symbols.length)
      throw new Error('android.nativeIcons.symbols must map at least one SF Symbol to an icon')
    for (const [symbol, name] of symbols) {
      const body = bodyOf(name)
      if (!body)
        throw new Error(`Android native icon '${prefix}:${name}' for '${symbol}' was not found`)
      if (prefix === 'lucide')
        icons.set(name, body)
      icons.set(`i-${prefix}-${name}`, body)
      icons.set(`${prefix}:${name}`, body)
      icons.set(symbol, body)
    }
    return { viewBox, strokeWidth, icons: Object.fromEntries(icons) }
  }

  const icons: Record<string, string> = {}
  for (const [name, symbol] of Object.entries(lucideToSf)) {
    const body = bodyOf(name)
    if (!body) continue
    icons[name] = body
    // The first Lucide icon for a symbol stands for it (a tab names a symbol).
    icons[symbol] ??= body
  }
  return { viewBox, strokeWidth, icons }
}

function propertyName(node?: Node) {
  if (!isObjectProperty(node) || node.computed) return

  if (isIdentifier(node.key)) return node.key.name

  if (isStringLiteral(node.key)) return node.key.value
}

// Only the values a binding can return are icons. Looking inside predicates
// or function arguments would report unrelated strings such as "pickup".
function collectSymbols(node: Node, referenced: Set<string>): void {
  if (isStringLiteral(node) && /^[A-Za-z0-9._:-]+$/.test(node.value))
    referenced.add(node.value)

  if (isConditionalExpression(node)) {
    collectSymbols(node.consequent, referenced)
    collectSymbols(node.alternate, referenced)
  }

  if (isLogicalExpression(node)) {
    if (node.operator !== '&&') collectSymbols(node.left, referenced)
    collectSymbols(node.right, referenced)
  }
}

/**
 * Scan compiled native screen source(s) for `symbol="..."` / `symbol: "..."`
 * references that are missing from the generated Android `craft-icons.json` table.
 */
export function findMissingAndroidSymbols(sources: string | Iterable<string>, table: AndroidIconTable | null): string[] {
  const inputs = typeof sources === 'string' ? [sources] : sources
  const referenced = new Set<string>()

  for (const source of inputs) {
    // Native bundles store binding expressions as strings. Only parse files
    // with binding maps, since inputs also include raw STX fragments.
    if (/\bbindings['"]?\s*:\s*\{/.test(source) && /\bsymbol['"]?\s*:/.test(source)) {
      const tree = parse(source, { sourceType: 'unambiguous' })
      traverse(tree, (node, ancestors) => {
        if (!isObjectProperty(node) || propertyName(node) !== 'symbol') return

        if (propertyName(ancestors.at(-2)?.node) === 'bindings' && isStringLiteral(node.value)) {
          collectSymbols(parseExpression(node.value.value), referenced)
          return
        }

        collectSymbols(node.value, referenced)
      })
      continue
    }

    for (const match of source.matchAll(/\bsymbol['"]?\s*(?:=|:)\s*(['"])([A-Za-z0-9._:-]+)\1/g)) {
      const name = match[2]
      if (name) referenced.add(name)
    }
  }

  const available = table?.icons ?? {}
  return [...referenced].filter(name => !(name in available)).sort()
}

/** Scan either the single bundle or the generated route bundles and their shared JavaScript. */
export function findMissingAndroidBundleSymbols(bundlePath: string, table: AndroidIconTable | null): string[] {
  return findMissingAndroidSymbols(readBundleSources(bundlePath), table)
}

function* readBundleSources(bundlePath: string): Generator<string> {
  if (statSync(bundlePath).isFile()) {
    yield readFileSync(bundlePath, 'utf8')
    return
  }
  for (const entry of readdirSync(bundlePath, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js'))
      yield readFileSync(join(bundlePath, entry.name), 'utf8')
  }
}

/** Writes the table next to the generated project and answers its path, or null. */
export function writeAndroidIconTable(root: string, output: string, lucideToSf: Record<string, string>, config?: AndroidMobileConfig['nativeIcons']): string | null {
  const table = androidIconTable(root, lucideToSf, config)
  if (!table || !Object.keys(table.icons).length) return null
  const file = join(output, 'craft-icons.json')
  writeFileSync(file, `${JSON.stringify(table)}\n`)
  return existsSync(file) ? file : null
}
