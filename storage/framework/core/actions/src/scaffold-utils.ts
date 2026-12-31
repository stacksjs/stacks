import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { projectPath } from '@stacksjs/path'

export interface ParsedScaffoldName {
  /** PascalCase identifier for classes/types (e.g. `OrderPaid`, `PostPolicy`). */
  className: string
  /** Optional safe nested directory relative to the target root (e.g. `Billing`). */
  relDir: string
  /** Base filename stem without extension. */
  fileStem: string
  /** Relative path stem without extension (e.g. `Billing/OrderPaid` or `OrderPaid`). */
  relativeStem: string
}

export interface ParseScaffoldNameOptions {
  /** Optional suffix to append if not already present (e.g. `Job`, `Policy`, `Factory`). */
  suffix?: string
  /** Keep the original segment casing for `fileStem` instead of PascalCasing it (e.g. kebab-case pages/functions/locales). */
  preserveCase?: boolean
  /** Allow an npm scoped package name like `@scope/my-stack` (used by `make:stack`). */
  allowScopedPackage?: boolean
}

function toPascal(raw: string): string {
  return raw
    .replace(/\.test\.ts$/i, '')
    .replace(/\.(?:ts|js|stx|ya?ml)$/i, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

/**
 * Parse and validate a user-supplied scaffold name (optionally nested like `Admin/User`),
 * rejecting NUL bytes, backslashes, leading slashes, and `.`/`..` path traversal segments.
 */
export function parseScaffoldName(
  rawName: string,
  options: ParseScaffoldNameOptions = {},
): ParsedScaffoldName {
  if (typeof rawName !== 'string')
    throw new Error('Scaffold name must be a non-empty string.')

  const trimmed = rawName.trim()
  if (!trimmed)
    throw new Error('Scaffold name must not be empty.')

  if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/'))
    throw new Error(`Invalid scaffold name "${rawName}": path traversal and absolute paths are not allowed.`)

  if (options.allowScopedPackage && trimmed.startsWith('@')) {
    const parts = trimmed.split('/')
    if (parts.length !== 2)
      throw new Error(`Invalid scoped package name "${rawName}".`)

    const [scope, pkg] = parts
    if (!scope || !pkg || !/^@[A-Za-z0-9._-]+$/.test(scope) || !/^[A-Za-z0-9._-]+$/.test(pkg) || pkg === '.' || pkg === '..' || pkg.includes('..'))
      throw new Error(`Invalid scoped package name "${rawName}".`)

    const className = toPascal(pkg)
    if (!className)
      throw new Error(`Invalid scoped package name "${rawName}".`)

    return {
      className,
      relDir: scope,
      fileStem: pkg,
      relativeStem: `${scope}/${pkg}`,
    }
  }

  const withoutExt = trimmed
    .replace(/\.test\.ts$/i, '')
    .replace(/\.(?:ts|js|stx|ya?ml)$/i, '')

  const rawSegments = withoutExt.split('/')
  if (rawSegments.some(seg => !seg || seg === '.' || seg === '..' || seg.includes('..')))
    throw new Error(`Invalid scaffold name "${rawName}": path traversal segments are not allowed.`)

  for (const seg of rawSegments) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(seg))
      throw new Error(`Invalid scaffold name "${rawName}": segment "${seg}" contains disallowed characters.`)
  }

  const segments = [...rawSegments]
  const rawBase = segments.pop()!
  const pascal = toPascal(rawBase)
  if (!pascal)
    throw new Error(`Invalid scaffold name "${rawName}".`)

  const suffix = options.suffix ?? ''
  const className = suffix && !pascal.endsWith(suffix) ? `${pascal}${suffix}` : pascal
  const rawFileStem = options.preserveCase ? rawBase : className
  const fileStem = options.preserveCase && suffix && !rawFileStem.endsWith(suffix)
    ? `${rawFileStem}${suffix}`
    : rawFileStem
  const relDir = segments.join('/')
  const relativeStem = relDir ? `${relDir}/${fileStem}` : fileStem

  return { className, relDir, fileStem, relativeStem }
}

/**
 * Resolve `relativeFile` under `targetDir` and enforce strict containment so
 * no generated file can ever escape `targetDir`.
 */
export function resolveScaffoldPath(targetDir: string, relativeFile: string): string {
  if (!relativeFile || relativeFile.includes('\0') || relativeFile.includes('\\') || relativeFile.startsWith('/'))
    throw new Error(`Invalid scaffold target path "${relativeFile}".`)

  const base = resolve(targetDir)
  const resolved = resolve(base, relativeFile)
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`
  if (!resolved.startsWith(prefix))
    throw new Error(`Scaffold path "${relativeFile}" escapes target directory "${base}".`)

  return resolved
}

/**
 * Convert a model name to its plural snake_case table name.
 * Handles consonant + `y` -> `ies` (e.g. `Category` -> `categories`, `Company` -> `companies`),
 * sibilants (`Address` -> `addresses`, `Box` -> `boxes`, `Batch` -> `batches`, `Dish` -> `dishes`),
 * and preserves vowel + `y` (`Key` -> `keys`, `Day` -> `days`).
 */
export function pluralizeWord(word: string): string {
  if (!word)
    return word

  const lower = word.toLowerCase()
  if (lower.endsWith('s') || lower.endsWith('x') || lower.endsWith('z') || lower.endsWith('ch') || lower.endsWith('sh'))
    return `${word}es`
  if (lower.endsWith('y') && !/[aeiou]y$/.test(lower))
    return `${word.slice(0, -1)}ies`

  return `${word}s`
}

export function modelTableName(modelName: string): string {
  const snake = modelName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
    .replace(/^_/, '')
  return pluralizeWord(snake)
}

/**
 * Load and interpolate `<cwd>/stubs/<stubName>.stub` when the user has
 * published custom stubs via `buddy stub:publish`. Returns `null` when no
 * custom stub exists so callers can fall back to their built-in template.
 */
export function renderStubTemplate(
  stubName: string,
  vars: Record<string, string>,
  cwd?: string,
): { content: string, usedCustomStub: boolean } | null {
  const root = cwd ?? projectPath()
  const customPath = join(root, 'stubs', `${stubName}.stub`)
  if (!existsSync(customPath))
    return null

  let rendered = readFileSync(customPath, 'utf8')
  for (const [key, value] of Object.entries(vars)) {
    rendered = rendered.replaceAll(`{{${key}}}`, value)
  }

  return { content: rendered, usedCustomStub: true }
}

/** The `{{placeholder}}` names a published stub uses; empty when none is published. */
export function stubPlaceholders(stubName: string, cwd?: string): Set<string> {
  const customPath = join(cwd ?? projectPath(), 'stubs', `${stubName}.stub`)
  if (!existsSync(customPath))
    return new Set()

  return new Set([...readFileSync(customPath, 'utf8').matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]!))
}

/**
 * Validate a hostname / domain before passing it to an external command like `tlsx`.
 */
export function validateDomainName(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')

  if (
    !cleaned
    || cleaned.length > 253
    || cleaned.startsWith('-')
    || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(cleaned)
  ) {
    throw new Error(`Invalid domain name: "${raw}"`)
  }

  return cleaned
}
