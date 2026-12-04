import type { AndroidMobileConfig } from '@stacksjs/types'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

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

  const bodyOf = (name: string): string | undefined => {
    const icon = collection.icons?.[name]
    if (icon?.body) return icon.body
    const parent = collection.aliases?.[name]?.parent
    return parent ? collection.icons?.[parent]?.body : undefined
  }

  if (config) {
    const icons = new Map<string, string>()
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

/** Writes the table next to the generated project and answers its path, or null. */
export function writeAndroidIconTable(root: string, output: string, lucideToSf: Record<string, string>, config?: AndroidMobileConfig['nativeIcons']): string | null {
  const table = androidIconTable(root, lucideToSf, config)
  if (!table || !Object.keys(table.icons).length) return null
  const file = join(output, 'craft-icons.json')
  writeFileSync(file, `${JSON.stringify(table)}\n`)
  return existsSync(file) ? file : null
}
