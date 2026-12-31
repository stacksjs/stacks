import type { TranslationMessages } from './types'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadFromDirectorySync } from './loader'

export interface PublishCatalogOptions {
  /** Directory holding the translation files, usually `locales/`. */
  directory: string
  /** Directory the `<locale>.json` files are written to, usually `public/locales/`. */
  outDir: string
  /**
   * Publish only this branch (`game`, `shop.cart`), unwrapped, so its keys are
   * read without the prefix. Without one, every string in `directory` becomes
   * public, email and dashboard copy included.
   */
  namespace?: string
  /** Report what would change without writing. */
  check?: boolean
}

export interface PublishedCatalog {
  locale: string
  path: string
  /** Whether the file on disk differed from the catalog (and, unless checking, was rewritten). */
  changed: boolean
}

/** Directory listings differ between filesystems, so the output order must not follow them. */
function sorted(messages: TranslationMessages): TranslationMessages {
  return Object.fromEntries(
    Object.keys(messages).sort().map((key) => {
      const value = messages[key]!
      return [key, typeof value === 'object' && value !== null ? sorted(value) : value]
    }),
  )
}

function branch(messages: TranslationMessages, namespace: string): TranslationMessages | undefined {
  let current: TranslationMessages | string | undefined = messages

  for (const part of namespace.split('.')) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) return undefined

    current = current[part]
  }

  return current && typeof current === 'object' ? current : undefined
}

/**
 * Write one JSON file per locale for browsers to load on demand, with
 * `loadMessages: fetchMessages('/locales/{locale}.json')`. The translation
 * files stay the only source: `check` tells a build that the output is stale.
 */
export function publishCatalogs(options: PublishCatalogOptions): PublishedCatalog[] {
  const { directory, outDir, namespace, check = false } = options
  const translations = loadFromDirectorySync({ directory, recursive: true, register: false })
  const published: PublishedCatalog[] = []

  for (const locale of Object.keys(translations).sort()) {
    const messages = namespace ? branch(translations[locale]!, namespace) : translations[locale]
    if (!messages) continue

    const path = join(outDir, `${locale}.json`)
    const content = `${JSON.stringify(sorted(messages))}\n`
    const changed = !existsSync(path) || readFileSync(path, 'utf8') !== content

    if (changed && !check) {
      mkdirSync(outDir, { recursive: true })
      writeFileSync(path, content)
    }

    published.push({ locale, path, changed })
  }

  if (published.length === 0)
    throw new Error(`[i18n] No ${namespace ? `"${namespace}" ` : ''}translations found in ${directory}`)

  return published
}
