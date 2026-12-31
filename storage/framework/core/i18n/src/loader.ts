/**
 * Translation Loader
 *
 * Load translations from JSON, YAML, or TypeScript/JavaScript files.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { log } from '@stacksjs/logging'
import type { TranslationMessages, Translations } from './types'
import { addTranslations, loadTranslations } from './translator'

export interface LoaderOptions {
  /**
   * Directory containing translation files
   */
  directory: string

  /**
   * File extensions to load
   * @default ['.json', '.yaml', '.yml', '.ts', '.js']
   */
  extensions?: string[]

  /**
   * Whether to load files recursively
   * @default false
   */
  recursive?: boolean

  /**
   * Namespace separator for nested directories
   * @default '.'
   */
  namespaceSeparator?: string

  /**
   * Allow dynamically importing `.ts`/`.js` translation modules.
   * Defaults to `false` in `createLoader().loadLocale()` to prevent arbitrary
   * code execution from untrusted locale filenames.
   */
  allowCodeExecution?: boolean

  /**
   * Whether to register loaded translations with the global translator.
   * @default true
   */
  register?: boolean
}

export interface LoadFileOptions {
  /** Optional root directory that `filePath` must stay contained within. */
  rootDir?: string
  /**
   * Whether `.ts`/`.js` dynamic `import()` is allowed (default: `true` for
   * direct `loadFile()` calls on trusted paths; `false` in `createLoader().loadLocale()`
   * unless explicitly enabled).
   */
  allowCodeExecution?: boolean
}

export interface TranslationLoader {
  load: () => Promise<Translations>
  loadLocale: (locale: string, filename: string) => Promise<TranslationMessages>
}

function assertSafeContainedPath(rootDir: string, filename: string, options?: { allowAbsoluteWithinRoot?: boolean }): string {
  if (!filename || typeof filename !== 'string')
    throw new Error('[i18n] Invalid translation filename: path must be a non-empty string')
  if (filename.includes('\0') || rootDir.includes('\0'))
    throw new Error('[i18n] Invalid translation path: null bytes are not allowed')
  if (isAbsolute(filename) && !options?.allowAbsoluteWithinRoot)
    throw new Error(`[i18n] Path traversal rejected: absolute path "${filename}" is not allowed`)

  const root = resolve(rootDir)
  const fullPath = resolve(root, filename)
  const rel = relative(root, fullPath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new Error(`[i18n] Path traversal rejected: "${filename}" escapes translation root "${root}"`)
  }

  // Also verify realpath containment when the target exists on disk (blocks symlink escapes).
  if (existsSync(root) && existsSync(fullPath)) {
    const realRoot = realpathSync(root)
    const realTarget = realpathSync(fullPath)
    const realRel = relative(realRoot, realTarget)
    if (!realRel || realRel === '..' || realRel.startsWith(`..${sep}`) || realRel.startsWith('../') || realRel.startsWith('..\\') || isAbsolute(realRel)) {
      throw new Error(`[i18n] Path traversal rejected: symlink "${filename}" escapes translation root`)
    }
  }

  return fullPath
}

/**
 * Load translations from a directory
 */
export async function loadFromDirectory(options: LoaderOptions): Promise<Translations> {
  const {
    directory,
    extensions = ['.json', '.yaml', '.yml', '.ts', '.js'],
    recursive = false,
    namespaceSeparator = '.',
  } = options

  const translations: Translations = {}

  if (!existsSync(directory)) {
    log.warn(`[i18n] Translation directory not found: ${directory}`)
    return translations
  }

  for (const file of translationFiles(directory, extensions, recursive, namespaceSeparator)) {
    const messages = await loadFile(file.path, { allowCodeExecution: options.allowCodeExecution })
    registerFile(translations, file, messages)
  }

  // Also register with global i18n
  if (options.register !== false)
    loadTranslations(translations)

  return translations
}

/**
 * Synchronously load JSON/YAML translations from a directory.
 *
 * Useful for build steps, CLI audits (`buddy lang:check`), and synchronous boot
 * paths where top-level await is unavailable. `.ts`/`.js` modules require the
 * async `loadFromDirectory()` loader.
 */
export function loadFromDirectorySync(options: LoaderOptions): Translations {
  const {
    directory,
    extensions = ['.json', '.yaml', '.yml'],
    recursive = false,
    namespaceSeparator = '.',
  } = options

  const translations: Translations = {}

  if (!existsSync(directory)) {
    log.warn(`[i18n] Translation directory not found: ${directory}`)
    return translations
  }

  for (const file of translationFiles(directory, extensions, recursive, namespaceSeparator))
    registerFile(translations, file, loadFileSync(file.path))

  if (options.register !== false)
    loadTranslations(translations)

  return translations
}

interface TranslationFile {
  path: string
  locale: string
  namespace: string[]
}

/** Both loaders must assemble the same catalog from the same files. */
function* translationFiles(
  dir: string,
  extensions: string[],
  recursive: boolean,
  separator: string,
  namespace: string[] = [],
  parentLocale?: string,
): Generator<TranslationFile> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)

    if (entry.isDirectory() && !parentLocale) {
      if (isLocaleCode(entry.name))
        yield* translationFiles(path, extensions, recursive, separator, namespace, entry.name)
      else if (recursive)
        yield* translationFiles(path, extensions, recursive, separator, [...namespace, ...entry.name.split(separator)])
    }

    if (!entry.isFile()) continue

    const ext = extname(entry.name)
    if (!extensions.includes(ext)) continue

    const name = basename(entry.name, ext)
    if (!name || FORBIDDEN_NESTED_KEYS.has(name)) continue

    // admin/en.json and admin/en/en.json both contribute to en.admin.
    const parts = parentLocale && name !== parentLocale ? [...namespace, name] : namespace
    if (parts.some(part => !part || FORBIDDEN_NESTED_KEYS.has(part))) continue

    yield { path, locale: parentLocale ?? name, namespace: parts }
  }
}

function registerFile(translations: Translations, file: TranslationFile, messages: TranslationMessages): void {
  const { locale, namespace } = file
  const branch = namespace.reduceRight<TranslationMessages>((nested, key) => ({ [key]: nested }), messages)
  const existing = Object.hasOwn(translations, locale) ? translations[locale] : undefined
  translations[locale] = deepMerge(existing ?? {}, branch)
}

/**
 * Synchronously load a single JSON or YAML translation file.
 */
export function loadFileSync(filePath: string, options: LoadFileOptions = {}): TranslationMessages {
  if (!filePath || filePath.includes('\0'))
    throw new Error('[i18n] Invalid translation file path')

  const resolvedPath = options.rootDir
    ? assertSafeContainedPath(options.rootDir, filePath, { allowAbsoluteWithinRoot: true })
    : filePath

  const ext = extname(resolvedPath).toLowerCase()

  switch (ext) {
    case '.json': {
      const content = readFileSync(resolvedPath, 'utf8')
      return parseJson(content, resolvedPath)
    }
    case '.yaml':
    case '.yml': {
      const content = readFileSync(resolvedPath, 'utf8')
      return parseYaml(content)
    }
    default:
      throw new Error(`Unsupported file type for synchronous loading: ${ext}`)
  }
}

/**
 * Load a single translation file
 */
export async function loadFile(filePath: string, options: LoadFileOptions = {}): Promise<TranslationMessages> {
  if (!filePath || filePath.includes('\0'))
    throw new Error('[i18n] Invalid translation file path')

  const resolvedPath = options.rootDir
    ? assertSafeContainedPath(options.rootDir, filePath, { allowAbsoluteWithinRoot: true })
    : filePath

  const allowCodeExecution = options.allowCodeExecution ?? !options.rootDir

  const ext = extname(resolvedPath).toLowerCase()

  switch (ext) {
    case '.json': {
      const content = await readFile(resolvedPath, 'utf8')
      return parseJson(content, resolvedPath)
    }

    case '.yaml':
    case '.yml': {
      const content = await readFile(resolvedPath, 'utf8')
      return parseYaml(content)
    }

    case '.ts':
    case '.js': {
      if (!allowCodeExecution)
        throw new Error(`[i18n] Refusing to execute JS/TS translation module "${resolvedPath}" without allowCodeExecution: true`)
      // Dynamic import for JS/TS files
      const module = await import(resolvedPath)
      return module.default || module
    }

    default:
      throw new Error(`Unsupported file type: ${ext}`)
  }
}

/**
 * Load a single locale from a file or directory
 */
export async function loadLocale(
  locale: string,
  path: string,
  options: LoadFileOptions = {},
): Promise<TranslationMessages> {
  const messages = await loadFile(path, options)
  addTranslations(locale, messages)
  return messages
}

function parseJson(content: string, path: string): TranslationMessages {
  let parsed: unknown

  try {
    parsed = JSON.parse(content)
  }
  catch {
    throw new Error(`Invalid JSON in translation file: ${path}`)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`Expected a JSON object in translation file: ${path}`)

  return parsed as TranslationMessages
}

/**
 * Parse YAML translation files.
 */
function parseYaml(content: string): TranslationMessages {
  try {
    const parsed = Bun.YAML.parse(content)

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('YAML content must be an object at the root level')
    }

    return parsed as TranslationMessages
  }
  catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown YAML parse error'
    throw new Error(`Invalid YAML translation file: ${message}`)
  }
}

/**
 * Check if a string looks like a locale code
 */
function isLocaleCode(str: string): boolean {
  // Language, optional script, then an optional alphabetic or numeric region.
  return /^[a-z]{2,3}(?:[-_][a-z]{4})?(?:[-_](?:[a-z]{2}|[0-9]{3}))?$/i.test(str)
}

const FORBIDDEN_NESTED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Deep merge two objects
 */
function deepMerge(target: TranslationMessages, source: TranslationMessages): TranslationMessages {
  const result = { ...target }

  for (const key of Object.keys(source)) {
    if (FORBIDDEN_NESTED_KEYS.has(key))
      continue

    const sourceValue = source[key]
    if (sourceValue === undefined) continue

    const targetValue = Object.hasOwn(result, key) ? result[key] : undefined

    if (
      typeof sourceValue === 'object'
      && sourceValue !== null
      && !Array.isArray(sourceValue)
      && typeof targetValue === 'object'
      && targetValue !== null
      && !Array.isArray(targetValue)
    ) {
      result[key] = deepMerge(
        targetValue as TranslationMessages,
        sourceValue as TranslationMessages,
      )
    }
    else {
      result[key] = sourceValue
    }
  }

  return result
}

/**
 * Create a translation loader for a specific directory
 */
export function createLoader(directory: string, options: Partial<Omit<LoaderOptions, 'directory'>> = {}): TranslationLoader {
  const root = resolve(directory)
  const allowCodeExecution = options.allowCodeExecution ?? false
  const allowedExtensions = options.extensions
    ? options.extensions.map(e => e.toLowerCase())
    : null

  return {
    load: () => loadFromDirectory({ directory: root, ...options }),
    loadLocale: async (locale: string, filename: string): Promise<TranslationMessages> => {
      const fullPath = assertSafeContainedPath(root, filename)
      const ext = extname(fullPath).toLowerCase()
      if (allowedExtensions && !allowedExtensions.includes(ext))
        throw new Error(`[i18n] Disallowed translation file extension "${ext}" for "${filename}"`)

      const fileOptions = { rootDir: root, allowCodeExecution }
      return options.register === false
        ? loadFile(fullPath, fileOptions)
        : loadLocale(locale, fullPath, fileOptions)
    },
  }
}

/**
 * Load translations via `@stacksjs/ts-i18n` and register them with the
 * global translator. This is the recommended path for new projects —
 * it gets you:
 *
 *   - Per-locale subdirectory namespacing (en/auth.yaml → en.auth.*)
 *   - First-class .ts/.json/.yaml support with consistent error
 *     messages
 *   - Optional `.d.ts` codegen via `generateI18nTypes()` so message
 *     keys autocomplete in `t('…')` calls
 *
 * The legacy `loadFromDirectory()` remains for projects that depend
 * on its specific behavior; new code should prefer this entry.
 *
 * @example
 * ```ts
 * await loadFromTsI18n({
 *   translationsDir: path.userI18nPath(),
 *   defaultLocale: 'en',
 *   fallbackLocale: 'en',
 *   sources: ['yaml', 'ts', 'json'],
 *   optional: true,
 * })
 * ```
 */
export async function loadFromTsI18n(config: import('@stacksjs/ts-i18n').I18nConfig): Promise<Translations> {
  const { loadTranslations: tsLoad } = await import('@stacksjs/ts-i18n')
  const localeMap = await tsLoad(config) as Record<string, TranslationMessages>
  // Register each locale with the Stacks translator so `t()` picks it up.
  loadTranslations(localeMap as unknown as Translations)
  return localeMap as unknown as Translations
}
