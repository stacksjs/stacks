import process from 'node:process'
import type { CmsConfig } from '@stacksjs/types'
import { CMS_PREFIXABLE_TABLES, CMS_SUBSYSTEMS, type CmsSubsystem, type CmsTableName } from '@stacksjs/features/names'
import { config } from './core-runtime'
import { feature } from './features'

export { CMS_PREFIXABLE_TABLES, CMS_SUBSYSTEMS } from '@stacksjs/features/names'
export type { CmsSubsystem, CmsTableName } from '@stacksjs/features/names'

const VALID_TABLE_PREFIX = /^(?:[a-z][a-z0-9_]*)?$/i
const PREFIXABLE_SET = new Set<string>(CMS_PREFIXABLE_TABLES)

function rawCmsConfig(override?: CmsConfig): Record<string, unknown> {
  if (override !== undefined)
    return override as Record<string, unknown>

  const root = config as unknown as Record<string, unknown>
  const raw = Object.hasOwn(root, 'cms') ? root.cms : undefined
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
}

/**
 * Resolve and validate `config.cms.tablePrefix` (default `''`).
 * Throws a `RangeError`/`TypeError` on invalid SQL identifier prefixes.
 */
export function cmsTablePrefix(override?: CmsConfig): string {
  const value = rawCmsConfig(override).tablePrefix
  if (value === undefined || value === null || value === '')
    return ''
  if (typeof value !== 'string')
    throw new TypeError(`[cms] config.cms.tablePrefix must be a string, received ${typeof value}.`)

  const trimmed = value.trim()
  if (!VALID_TABLE_PREFIX.test(trimmed))
    throw new RangeError(`[cms] Invalid config.cms.tablePrefix "${value}". Use ASCII letters, digits, and underscores starting with a letter (for example "cms_").`)

  return trimmed
}

/**
 * Resolve a CMS-managed table name with `config.cms.tablePrefix` applied
 * (e.g. `'posts'` -> `'cms_posts'` when `tablePrefix: 'cms_'`).
 * Non-CMS table names are returned unchanged.
 */
export function cmsTable(table: CmsTableName | (string & {}), override?: CmsConfig): string {
  const prefix = cmsTablePrefix(override)
  if (!prefix)
    return table

  const lower = table.toLowerCase()
  return PREFIXABLE_SET.has(lower) ? `${prefix}${lower}` : table
}

/**
 * Resolve whether one CMS subsystem (`pages`, `posts`, `taxonomy`, `comments`,
 * `feeds`) is active (stacksjs/stacks#3710).
 *
 * When `override` is omitted, requires the top-level `cms` feature to be active
 * via `feature('cms')`. Explicit `subsystems.<name>` takes precedence over
 * top-level shorthand `<name>`, and omitted subsystems default to `true`.
 */
export function cmsSubsystem(name: CmsSubsystem, override?: CmsConfig): boolean {
  const cfg = rawCmsConfig(override)

  if (override === undefined) {
    if (!feature('cms'))
      return false
    if (process.env.STACKS_CANONICAL_FEATURES === '1')
      return true
  }
  else if (cfg.enabled === false) {
    return false
  }

  const nested = cfg.subsystems
  if (nested && typeof nested === 'object' && typeof (nested as Record<string, unknown>)[name] === 'boolean')
    return (nested as Record<string, unknown>)[name] as boolean

  if (typeof cfg[name] === 'boolean')
    return cfg[name] as boolean

  return true
}

/** Snapshot of all CMS subsystem flags (`pages`, `posts`, `taxonomy`, `comments`, `feeds`). */
export function cmsSubsystems(override?: CmsConfig): Record<CmsSubsystem, boolean> {
  return {
    pages: cmsSubsystem('pages', override),
    posts: cmsSubsystem('posts', override),
    taxonomy: cmsSubsystem('taxonomy', override),
    comments: cmsSubsystem('comments', override),
    feeds: cmsSubsystem('feeds', override),
  }
}

const CMS_MODEL_TO_SUBSYSTEM: Readonly<Record<string, CmsSubsystem>> = {
  Page: 'pages',
  PageRevision: 'pages',
  Redirect: 'pages',
  Menu: 'pages',
  MenuItem: 'pages',
  Post: 'posts',
  Tag: 'taxonomy',
  Categorizable: 'taxonomy',
  Comment: 'comments',
}

/** Whether a framework CMS model should load for the active CMS subsystem configuration. */
export function cmsModelEnabled(modelName: string, override?: CmsConfig): boolean {
  if (modelName === 'Author')
    return cmsSubsystem('pages', override) || cmsSubsystem('posts', override)

  const subsystem = CMS_MODEL_TO_SUBSYSTEM[modelName]
  if (!subsystem)
    return cmsSubsystem('pages', override) || cmsSubsystem('posts', override)

  return cmsSubsystem(subsystem, override)
}
