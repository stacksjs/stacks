/**
 * Shared, typed helpers for Stacks HQ Desktop and Native apps (AnalyticsHQ,
 * BugHQ, LogHQ, etc.). Centralizes URL normalization, profile IDs, connect
 * flow grant parsing, usage meter parsing, external URL safety, and native
 * macOS menu definitions (using `label`, matching CraftMacApplication.swift).
 */

export interface NativeMenuItemDefinition {
  id: string
  label: string
  shortcut?: string
  separator?: boolean
  enabled?: boolean
}

export interface NativeMenuDefinition {
  /** Must be `label` (CraftMacApplication.swift skips menus missing `label`). */
  label: string
  items: NativeMenuItemDefinition[]
}

export interface HqUsageMeter {
  meter: string
  label: string
  used: number
  limit: number | null
  period: string
  state: string
  upgradeUrl?: string
}

export interface ExtractedConnectGrant {
  projectId: string
  projectName: string
  ingestKey: string
  readKey: string
  dashboardUrl: string
}

export function normalizeHostUrl(raw: string, fallback = 'https://analyticshq.org'): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed)
    return fallback

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed) ? `http://${trimmed}` : `https://${trimmed}`)
  const parsed = new URL(withScheme)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`Unsupported host protocol: ${parsed.protocol}`)

  return parsed.origin
}

export function makeProfileId(service: string, host: string, projectOrSiteId: string, name?: string): string {
  const cleanHost = host.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase()
  const slug = (projectOrSiteId || name || 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'default'
  return `${service}:${cleanHost}:${slug}`
}

export function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  }
  catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * Parse `/api/v1/usage` responses from `@stacksjs/hq`: supports both the
 * canonical top-level array `[{ meter, used, limit, ... }]` and wrapped
 * `{ meters: [...] }` / `{ usage: [...] }` shapes.
 */
export function parseUsageMeters(payload: unknown): HqUsageMeter[] {
  const root = asRecord(payload)
  const list = Array.isArray(payload)
    ? payload
    : (Array.isArray(root?.meters) ? root.meters : (Array.isArray(root?.usage) ? root.usage : []))

  const meters: HqUsageMeter[] = []

  for (const entry of list) {
    const row = asRecord(entry)
    if (!row)
      continue

    const meter = asString(row.meter) || asString(row.key) || asString(row.name) || 'meter'
    const label = asString(row.label) || asString(row.name) || meter
    const rawLimit = row.limit
    const limit = rawLimit === null || rawLimit === undefined ? null : asNumber(rawLimit)
    const upgradeUrl = asString(row.upgradeUrl) || undefined
    meters.push({
      meter,
      label,
      used: asNumber(row.used),
      limit,
      period: asString(row.period) || 'month',
      state: asString(row.state) || 'ok',
      ...(upgradeUrl ? { upgradeUrl } : {}),
    })
  }

  return meters
}

/**
 * Extract the site/project grant returned by `GET /api/cli/connect/{code}`
 * without stringifying nested `{ project: { id, name } }` into `[object Object]`.
 */
export function extractConnectGrant(payload: unknown): ExtractedConnectGrant | null {
  const body = asRecord(payload)
  if (!body)
    return null

  const readKey = asString(body.readKey) || asString(body.licenseKey)
  if (!readKey)
    return null

  const projectObj = asRecord(body.project)
  const projectId = asString(body.siteId)
    || (projectObj ? asString(projectObj.id) : asString(body.project))
    || asString(body.ingestKey)
    || 'default'
  const projectName = asString(body.siteName)
    || (projectObj ? asString(projectObj.name) : '')
    || asString(body.teamName)
    || projectId

  return {
    projectId,
    projectName,
    ingestKey: asString(body.ingestKey),
    readKey,
    dashboardUrl: asString(body.dashboardUrl),
  }
}

export type HqProductId =
  | 'bughq'
  | 'analyticshq'
  | 'loghq'
  | 'statushq'
  | 'commshq'
  | 'hq.support'
  | 'storagehq'
  | 'infrahq'
  | 'searchhq'
  | 'projectshq'
  | 'mapshq'
  | 'reportshq'
  | 'hq.training'

export interface HqDefaultThemePair {
  readonly light: string
  readonly dark: string
}

/**
 * Distinct, brand-matched default Rex.app light and dark theme pairs for every
 * HQ product. Every app supports the full 41-theme Rex catalog from
 * `@stacksjs/stx/native/desktop` while opening with its own recognizable pair.
 */
export const HQ_DEFAULT_THEMES: Readonly<Record<HqProductId, HqDefaultThemePair>> = {
  bughq: { light: 'ivory-gallery', dark: 'oxblood-library' },
  analyticshq: { light: 'porcelain-morning', dark: 'abyssal-trench' },
  loghq: { light: 'newsprint-fog', dark: 'midnight-tundra' },
  statushq: { light: 'orchard-breeze', dark: 'moss-cathedral' },
  commshq: { light: 'peach-veranda', dark: 'ember-hollow' },
  'hq.support': { light: 'coastal-linen', dark: 'petrol-lagoon' },
  storagehq: { light: 'silver-point-light', dark: 'charcoal-atelier' },
  infrahq: { light: 'alpine-milk', dark: 'cobalt-foundry' },
  searchhq: { light: 'lavender-postcard', dark: 'velvet-dusk' },
  projectshq: { light: 'merino-light', dark: 'ink-meridian' },
  mapshq: { light: 'glacier-mint', dark: 'basalt-shore' },
  reportshq: { light: 'sunlit-parchment', dark: 'saffron-nightfall' },
  'hq.training': { light: 'terracotta-noon', dark: 'merino-dark' },
} as const

export function getHqDefaultThemes(product: HqProductId): HqDefaultThemePair {
  return HQ_DEFAULT_THEMES[product]
}
