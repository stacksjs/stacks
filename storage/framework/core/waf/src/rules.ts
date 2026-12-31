/**
 * The SecLang the in-process WAF compiles: a setup block generated from
 * `security.waf`, the app's rule files (typically an OWASP CRS checkout), and
 * the exclusions that have to follow them.
 *
 * zig-waf bundles no rules, so with no rule files there is nothing to detect.
 * That is refused rather than run, because a firewall that matches nothing
 * looks exactly like one that found nothing wrong.
 */

import type { WafRuleExclusion } from '@stacksjs/types/security'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** OWASP CRS paranoia level (1 = baseline, 4 = strictest). */
export type WafParanoiaLevel = 1 | 2 | 3 | 4

/** HTTP methods recognized by WAF rule generation with literal autocomplete. */
export type WafHttpMethod =
  | 'GET'
  | 'HEAD'
  | 'POST'
  | 'OPTIONS'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface WafRuleSettings {
  paranoiaLevel?: WafParanoiaLevel
  inboundThreshold?: number
  outboundThreshold?: number
  maxBodyBytes?: number
  bypassPaths?: readonly string[]
  exclusions?: readonly WafRuleExclusion[]
  /** SecLang files, in load order: CRS's `crs-setup.conf` then `rules/*.conf`, or your own. */
  rules?: readonly string[]
  /**
   * Where `@pmFromFile` / `@ipMatchFromFile` data files are. Defaults to the
   * last rule file's directory: in a CRS checkout that is `rules/`, where the
   * `.data` files sit, while the first file (`crs-setup.conf`) is one level up.
   */
  dataDir?: string
  /**
   * HTTP methods CRS lets through (rule 911100). CRS's own default is
   * GET HEAD POST OPTIONS, which refuses every PUT, PATCH and DELETE, so a
   * Stacks API's update and destroy routes would be blocked.
   */
  allowedMethods?: readonly WafHttpMethod[]
}

/** The methods a Stacks API uses, on top of CRS's default. */
export const DEFAULT_ALLOWED_METHODS: readonly WafHttpMethod[] = ['GET', 'HEAD', 'POST', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']

export interface RenderedRules {
  text: string
  /** Where `@pmFromFile` / `@ipMatchFromFile` data files resolve. */
  dataDir: string
  warnings: string[]
}

/** Ids for the generated rules, kept out of the CRS range (900000+), as ts-cloud does. */
const IDS = { setup: 99_000, bypass: 100_000, exclusion: 101_000 }

function validateParanoiaLevel(value: number | undefined): number {
  const level = value ?? 1
  if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 4)
    throw new RangeError(`security.waf.paranoiaLevel must be an integer between 1 and 4, got ${String(value)}.`)

  return level
}

function validateThreshold(name: 'inboundThreshold' | 'outboundThreshold', value: number | undefined, fallback: number): number {
  const threshold = value ?? fallback
  if (typeof threshold !== 'number' || !Number.isInteger(threshold) || !Number.isFinite(threshold) || threshold < 1)
    throw new RangeError(`security.waf.${name} must be a positive integer, got ${String(value)}.`)

  return threshold
}

/**
 * Canonicalize a configured bypass path: strip query strings and fragments,
 * collapse repeated slashes, resolve `.` and `..` segments, and ensure a
 * leading `/`. Returns `null` if the path is empty/whitespace.
 */
export function normalizeBypassPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed)
    return null

  // Strip query string and fragment before canonicalizing path segments.
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? ''
  if (!withoutQuery)
    return null

  const rawSegments = withoutQuery.split('/')
  const resolved: string[] = []

  for (const seg of rawSegments) {
    if (!seg || seg === '.')
      continue

    if (seg === '..') {
      resolved.pop()
      continue
    }

    resolved.push(seg)
  }

  return `/${resolved.join('/')}`
}

function collectRuleIds(ruleSources: string[]): Set<number> {
  const used = new Set<number>()
  const idPattern = /\bid\s*:\s*(\d+)\b/g

  for (const src of ruleSources) {
    for (const match of src.matchAll(idPattern)) {
      const id = Number(match[1])
      if (Number.isSafeInteger(id) && id > 0)
        used.add(id)
    }
  }

  return used
}

function createIdAllocator(usedIds: Set<number>): (preferredStart: number) => number {
  const cursors = new Map<number, number>()
  return (preferredStart: number): number => {
    let candidate = cursors.get(preferredStart) ?? preferredStart
    while (usedIds.has(candidate))
      candidate++
    usedIds.add(candidate)
    cursors.set(preferredStart, candidate + 1)
    return candidate
  }
}

export function renderWafRules(settings: WafRuleSettings, read: (path: string) => string = path => readFileSync(path, 'utf8')): RenderedRules {
  const files = settings.rules ?? []
  if (files.length === 0)
    throw new Error('security.waf.rules names no rule files. zig-waf ships no rules, so the in-process WAF would match nothing. Point it at an OWASP CRS checkout (crs-setup.conf, then rules/*.conf) or your own SecLang files.')

  const paranoiaLevel = validateParanoiaLevel(settings.paranoiaLevel)
  const inboundThreshold = validateThreshold('inboundThreshold', settings.inboundThreshold, 5)
  const outboundThreshold = validateThreshold('outboundThreshold', settings.outboundThreshold, 4)

  // Read rule files up-front so we can discover existing rule IDs and guarantee
  // collision-free deterministic ID allocation for generated rules.
  const loadedFiles = files.map(file => ({ file, content: read(file) }))
  const usedIds = collectRuleIds(loadedFiles.map(entry => entry.content))
  const nextId = createIdAllocator(usedIds)

  const warnings: string[] = []
  const lines: string[] = [
    'SecRuleEngine On',
    'SecRequestBodyAccess On',
    `SecAction "id:${nextId(IDS.setup)},phase:1,pass,nolog,t:none,setvar:tx.blocking_paranoia_level=${paranoiaLevel},setvar:tx.paranoia_level=${paranoiaLevel}"`,
    `SecAction "id:${nextId(IDS.setup)},phase:1,pass,nolog,t:none,setvar:tx.inbound_anomaly_score_threshold=${inboundThreshold},setvar:tx.outbound_anomaly_score_threshold=${outboundThreshold}"`,
    // CRS sets allowed_methods only when nothing did before it (REQUEST-901),
    // so this, ahead of the rule files, is what rule 911100 checks against.
    `SecAction "id:${nextId(IDS.setup)},phase:1,pass,nolog,t:none,setvar:'tx.allowed_methods=${methods(settings.allowedMethods, warnings)}'"`,
  ]

  const seenBypassPaths = new Set<string>()

  for (const rawPath of settings.bypassPaths ?? []) {
    const normalized = normalizeBypassPath(rawPath)

    if (!normalized) {
      warnings.push(`Bypass path "${rawPath}" was dropped: empty after normalization.`)
      continue
    }

    if (normalized === '/') {
      warnings.push(`Bypass path "${rawPath}" was dropped: "/" would disable the WAF for every route.`)
      continue
    }

    if (seenBypassPaths.has(normalized))
      continue

    seenBypassPaths.add(normalized)
    const regexEscaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    lines.push(`SecRule REQUEST_FILENAME "@rx ^${escape(regexEscaped)}(?:/|$)" "id:${nextId(IDS.bypass)},phase:1,pass,nolog,t:urlDecodeUni,t:normalizePath,ctl:ruleEngine=Off"`)
  }

  // A path-scoped exclusion is a runtime ctl, so it has to run before the
  // rule it removes; an unscoped one is SecRuleRemoveById, which only removes
  // rules already defined, so it goes after the rule files.
  const removeAfter: number[] = []

  for (const exclusion of settings.exclusions ?? []) {
    if (!Number.isSafeInteger(exclusion.ruleId) || exclusion.ruleId <= 0 || exclusion.ruleId > 0xFFFFFFFF) {
      warnings.push(`Exclusion for rule "${exclusion.ruleId}" was dropped: the id is not a positive integer.`)
      continue
    }

    if (exclusion.pathPattern)
      lines.push(`SecRule REQUEST_FILENAME "@rx ${escape(exclusion.pathPattern)}" "id:${nextId(IDS.exclusion)},phase:1,pass,nolog,t:urlDecodeUni,t:normalizePath,ctl:ruleRemoveById=${exclusion.ruleId}"`)
    else
      removeAfter.push(exclusion.ruleId)
  }

  for (const { file, content } of loadedFiles)
    lines.push(`# ${file.replace(/[\r\n\0]+/g, ' ')}`, content)

  for (const id of removeAfter)
    lines.push(`SecRuleRemoveById ${id}`)

  return { text: `${lines.join('\n')}\n`, dataDir: settings.dataDir ?? dirname(files.at(-1)!), warnings }
}

/** The allowed methods as one space-separated token list; a method that is not a token is dropped. */
function methods(configured: readonly WafHttpMethod[] | undefined, warnings: string[]): string {
  const valid = (configured ?? DEFAULT_ALLOWED_METHODS).filter((method) => {
    if (/^[A-Z]+$/.test(method))
      return true

    warnings.push(`Allowed method "${method}" was dropped: a method is upper-case letters only.`)
    return false
  })
  return valid.join(' ')
}

/**
 * Escape a value placed inside a SecLang argument: escape backslashes, double
 * and single quotes, neutralize ModSecurity macro expansions (`%{...}`), strip
 * NUL bytes, and flatten CR/LF so no input can break out of the directive.
 */
export function escapeSecLang(value: string): string {
  return value
    .replace(/\0/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/'/g, '\\\'')
    .replace(/%\{/g, '\\%{')
    .replace(/[\r\n]/g, ' ')
}

const escape = escapeSecLang
