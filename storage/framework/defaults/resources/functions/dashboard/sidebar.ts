/**
 * Dashboard sidebar navigation data.
 *
 * Discovers model-provided dashboard rows and shapes every section for the
 * native STX Sidebar component. Markup, icons, disclosure state, and
 * persistence stay inside the component instead of being serialized as HTML.
 */
import type { DashboardConfig, DashboardProviderOptions } from '@stacksjs/types'
import type { ResolvedDashboardToggles } from './toggles'
import { scopedRequestSnapshot } from '@stacksjs/config'
import { t } from '@stacksjs/i18n'
import { capitalCase, plural } from '@stacksjs/strings'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import type { DashboardPage } from './pages'
import { dashboardPageAvailable, readDashboardPageAvailability, unavailableDashboardPages } from './page-availability'
import { dashboardPageModel, dashboardPagePath, resolveDashboardPages } from './pages'

type ModelCategory = 'userland' | 'data' | 'commerce' | 'content' | 'marketing' | 'system'

/**
 * Per-model dashboard configuration shape (stacksjs/stacks#1843).
 * Mirror of `DashboardModelOptions` in `@stacksjs/types` — duplicated here
 * because this file is consumed from STX server-script context where the
 * full type imports aren't available. Keep in sync with the source.
 */
interface DashboardModelOptionsLite {
  highlight?: boolean | number
  access?: boolean
  enabled?: boolean
  label?: string
  icon?: string
  section?: string
  roles?: string[]
  description?: string
  /** The app components the model places on its pages; read by `./regions`. */
  regions?: unknown
}

export interface DiscoveredModel {
  id: string
  name: string
  icon?: string
  hasDedicatedPage?: boolean
  category?: ModelCategory
  /** Per-model dashboard config from `defineModel({ dashboard: … })`. */
  dashboard?: DashboardModelOptionsLite
}

export interface DataRowToggles {
  dashboard: boolean
  activity: boolean
  users: boolean
  teams: boolean
  subscribers: boolean
  allModels: boolean
}

export interface DashboardSectionToggles {
  library: boolean
  content: boolean
  commerce: boolean
  marketing: boolean
  analytics: boolean
  management: boolean
  utilities: boolean
  /** CI tracking surface (stacksjs/stacks#1844). Lives under management. */
  ci?: boolean
  data: DataRowToggles
}

/** An application-defined sidebar row, from `config/dashboard.ts:nav`. */
export interface AppNavItem {
  label: string
  labelKey?: string
  href?: string
  icon?: string
  roles?: string[]
  children?: AppNavItem[]
  expanded?: boolean
}

export interface AppNavSection {
  title: string
  titleKey?: string
  items: AppNavItem[]
}

export interface DiscoveredManifest {
  models: DiscoveredModel[]
  /** Native schema inventory, including private operational models. */
  schemaModels?: string[]
  sections: DashboardSectionToggles
  /** Sections this application declared. Empty for a project that declared none. */
  nav: AppNavSection[]
  /** True when the manifest explicitly recorded a `nav` key (even if empty). */
  hasNav?: boolean
}

export const DEFAULT_DATA_TOGGLES: DataRowToggles = {
  dashboard: true,
  activity: true,
  users: true,
  teams: true,
  subscribers: true,
  allModels: true,
}

export const DEFAULT_TOGGLES: DashboardSectionToggles = {
  library: true,
  content: true,
  commerce: true,
  marketing: true,
  analytics: true,
  management: true,
  utilities: true,
  data: DEFAULT_DATA_TOGGLES,
}

/** No built-in section at all, for a sidebar made of the app's own list. */
const NO_SECTIONS: DashboardSectionToggles = {
  library: false,
  content: false,
  commerce: false,
  marketing: false,
  analytics: false,
  management: false,
  utilities: false,
  data: { dashboard: false, activity: false, users: false, teams: false, subscribers: false, allModels: false },
}

interface NavItem {
  id?: string
  children?: NavItem[]
  expanded?: boolean
  to: string
  icon: string
  text: string
  /**
   * Role-gate metadata for sidebar items (stacksjs/stacks#1843).
   * The layout maps this metadata to component row IDs and hides rows from
   * viewers who do not hold a matching role.
   */
  roles?: string[]
  /** Sibling route prefixes that should also highlight this sidebar item. */
  matchPrefixes?: string[]
}

/**
 * Where `buddy dev --dashboard` writes the discovered-models manifest, and
 * where this reads it: under `storage/framework/runtime/`, which `.gitignore`
 * covers.
 */
export const DISCOVERED_MANIFEST_PATH = 'storage/framework/runtime/dashboard/.discovered-models.json'

/**
 * Where it used to be written, inside the vendored framework tree.
 *
 * Read as a fallback rather than dropped, because an app that upgrades does
 * not get a new manifest until its next `buddy dev --dashboard` - and without
 * this it would render an empty sidebar until then. New writes only ever go
 * to the path above.
 */
export const LEGACY_DISCOVERED_MANIFEST_PATH = 'storage/framework/defaults/views/dashboard/.discovered-models.json'

/** The first of the two manifest paths that exists, or null when neither does. */
function discoveredManifestPath(cwd: string): string | null {
  for (const rel of [DISCOVERED_MANIFEST_PATH, LEGACY_DISCOVERED_MANIFEST_PATH]) {
    const candidate = resolve(cwd, rel)
    if (existsSync(candidate))
      return candidate
  }

  return null
}

let cachedManifest: { path: string, mtimeMs: number, size: number, data: DiscoveredManifest } | null = null

/**
 * Pull the discovered-models manifest written by the dashboard dev server.
 * Returns the default empty payload when neither path has one (fresh project
 * before the first dashboard run regenerates it).
 */
export function loadDiscoveredManifest(
  manifestPath = discoveredManifestPath(process.cwd()),
): DiscoveredManifest {
  if (manifestPath === null || !existsSync(manifestPath))
    return { models: [], sections: defaultToggles(), nav: [] }

  try {
    const stats = statSync(manifestPath)

    if (
      cachedManifest
      && cachedManifest.path === manifestPath
      && cachedManifest.mtimeMs === stats.mtimeMs
      && cachedManifest.size === stats.size
    ) {
      return cachedManifest.data
    }

    const parsed = parseDiscoveredManifest(readFileSync(manifestPath, 'utf8'))
    cachedManifest = { path: manifestPath, mtimeMs: stats.mtimeMs, size: stats.size, data: parsed }
    return parsed
  }
  catch (error) {
    throw new Error(`Could not read dashboard model manifest: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function parseDiscoveredManifest(source: string): DiscoveredManifest {
  let parsed: unknown

  try {
    parsed = JSON.parse(source)
  }
  catch (error) {
    throw new Error(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }

  const envelope = objectValue(parsed, 'manifest')
  if (!Array.isArray(envelope.models))
    throw new TypeError('manifest models must be an array')

  const models = envelope.models.map((value, index) => {
    const model = objectValue(value, `manifest models[${index}]`)
    if (typeof model.id !== 'string' || !model.id)
      throw new TypeError(`manifest models[${index}].id must be a non-empty string`)
    if (typeof model.name !== 'string' || !model.name)
      throw new TypeError(`manifest models[${index}].name must be a non-empty string`)

    return model as unknown as DiscoveredModel
  }).sort((a, b) => a.name.localeCompare(b.name))

  return {
    models,
    ...(envelope.schemaModels === undefined ? {} : { schemaModels: normalizeSchemaModels(envelope.schemaModels) }),
    sections: normalizeManifestToggles(envelope.sections),
    nav: normalizeManifestNav(envelope.nav),
    hasNav: envelope.nav !== undefined,
  }
}

function normalizeSchemaModels(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string'))
    throw new TypeError('manifest schemaModels must be an array of model names')

  return value as string[]
}

function filterNavItems(items: NavItem[], unavailable: ReturnType<typeof unavailableDashboardPages>): NavItem[] {
  const result: NavItem[] = []

  for (const item of items) {
    const filteredChildren = item.children ? filterNavItems(item.children, unavailable) : undefined
    const selfAvailable = !item.to || dashboardPageAvailable(item.to, unavailable)

    if (selfAvailable) {
      if (item.children) {
        if (filteredChildren && filteredChildren.length > 0)
          result.push({ ...item, children: filteredChildren })
        else if (item.to)
          result.push({ id: item.id, to: item.to, icon: item.icon, text: item.text, ...(item.roles ? { roles: item.roles } : {}) })
      }
      else {
        result.push(item)
      }
      continue
    }

    // Parent route is unavailable (e.g. `/inbox` when serverless inbox is off),
    // but nested children (e.g. `/inbox/captured`) may still be available.
    if (filteredChildren && filteredChildren.length === 1) {
      result.push(filteredChildren[0]!)
    }
    else if (filteredChildren && filteredChildren.length > 1) {
      result.push({
        id: item.id ?? `group-${navItemId(item.to)}`,
        to: '',
        icon: item.icon,
        text: item.text,
        expanded: item.expanded ?? false,
        children: filteredChildren,
        ...(item.roles ? { roles: item.roles } : {}),
      })
    }
  }

  return result
}

/** Hide built-in navigation to pages the dashboard server does not serve. */
export function filterSchemaNavSections(
  sections: Array<[string, string, NavItem[]]>,
  schemaModels?: readonly string[],
  capabilities: { inbox?: boolean, remote?: boolean, providers?: DashboardProviderOptions } = {},
  toggles?: ResolvedDashboardToggles,
): Array<[string, string, NavItem[]]> {
  const unavailable = unavailableDashboardPages({ sections: toggles, schemaModels, ...capabilities })
  if (!unavailable.length)
    return sections

  return sections
    .map(([id, label, items]): [string, string, NavItem[]] => [
      id, label, id.startsWith('app-nav-') ? items : filterNavItems(items, unavailable),
    ])
    .filter(([, , items]) => items.length > 0)
}

/**
 * App-declared sections are validated at config load; this only has to survive
 * a manifest written by an older framework version, which has no `nav` key.
 */
function normalizeManifestNav(value: unknown): AppNavSection[] {
  if (value === undefined)
    return []

  if (!Array.isArray(value))
    throw new TypeError('manifest nav must be an array')

  return value.map((entry, index) => {
    const section = objectValue(entry, `manifest nav[${index}]`)
    if (typeof section.title !== 'string' || !section.title)
      throw new TypeError(`manifest nav[${index}].title must be a non-empty string`)
    if (!Array.isArray(section.items))
      throw new TypeError(`manifest nav[${index}].items must be an array`)

    return {
      title: section.title,
      ...(typeof section.titleKey === 'string' && section.titleKey ? { titleKey: section.titleKey } : {}),
      items: section.items as AppNavItem[],
    }
  })
}

function normalizeManifestToggles(value: unknown): DashboardSectionToggles {
  const sections = objectValue(value, 'manifest sections')
  const data = sections.data === undefined
    ? {}
    : objectValue(sections.data, 'manifest sections.data')

  return {
    library: booleanValue(sections.library, 'manifest sections.library', true),
    content: booleanValue(sections.content, 'manifest sections.content', true),
    commerce: booleanValue(sections.commerce, 'manifest sections.commerce', true),
    marketing: booleanValue(sections.marketing, 'manifest sections.marketing', true),
    analytics: booleanValue(sections.analytics, 'manifest sections.analytics', true),
    management: booleanValue(sections.management, 'manifest sections.management', true),
    utilities: booleanValue(sections.utilities, 'manifest sections.utilities', true),
    ci: booleanValue(sections.ci, 'manifest sections.ci', false),
    data: {
      dashboard: booleanValue(data.dashboard, 'manifest sections.data.dashboard', true),
      activity: booleanValue(data.activity, 'manifest sections.data.activity', true),
      users: booleanValue(data.users, 'manifest sections.data.users', true),
      teams: booleanValue(data.teams, 'manifest sections.data.teams', true),
      subscribers: booleanValue(data.subscribers, 'manifest sections.data.subscribers', true),
      allModels: booleanValue(data.allModels, 'manifest sections.data.allModels', true),
    },
  }
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`${label} must be an object`)

  return value as Record<string, unknown>
}

function booleanValue(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined)
    return fallback
  if (typeof value !== 'boolean')
    throw new TypeError(`${label} must be a boolean`)

  return value
}

function defaultToggles(): DashboardSectionToggles {
  return {
    ...DEFAULT_TOGGLES,
    data: { ...DEFAULT_DATA_TOGGLES },
  }
}

/** Return only the discovered model list for callers that do not need toggles. */
export function loadDiscoveredModels(): DiscoveredModel[] {
  return loadDiscoveredManifest().models
}

/**
 * Pick discovered-model rows that belong to a category and turn them into
 * web-sidebar nav items. The row visually lives under the categorized
 * section but always links to `/models/<id>` — that's the dashboard's
 * dynamic ORM viewer (`views/dashboard/models/[model].stx`), and the
 * only catch-all that resolves arbitrary slugs. `dedicated` skips models
 * the section already surfaces as a hand-built static row (e.g.
 * `/commerce/customers` already exists, so the Customer model row would
 * just duplicate it).
 *
 * The section a model surfaces under, after honouring the model's
 * `dashboard.section` override. When no override is set, falls back to
 * the path-derived category. Returns `undefined` when the model is
 * explicitly disabled so callers can skip the row.
 */
function effectiveCategory(m: DiscoveredModel): string | undefined {
  if (m.dashboard?.access === false || m.dashboard?.enabled === false)
    return undefined
  if (m.dashboard?.section)
    return m.dashboard.section

  return m.category ?? 'data'
}

function categoryNavItems(
  models: DiscoveredModel[],
  category: string,
  dedicated: Set<string>,
): NavItem[] {
  return models
    .filter(m => effectiveCategory(m) === category)
    .filter(m => !m.hasDedicatedPage && !dedicated.has(m.id))
    .map((m): NavItem => ({
      to: `/models/${m.id}`,
      icon: m.dashboard?.icon ?? m.icon ?? 'table',
      text: m.dashboard?.label ?? capitalCase(plural(m.name)),
      ...(m.dashboard?.roles && m.dashboard.roles.length > 0
        ? { roles: m.dashboard.roles }
        : {}),
    }))
}

const MODEL_GROUP_LABELS: Record<string, string> = {
  analytics: 'Analytics',
  auction: 'Auctions',
  automation: 'Automations',
  business: 'Businesses',
  campaign: 'Campaigns',
  card: 'Cards',
  cart: 'Carts',
  courier: 'Couriers',
  csa: 'CSA',
  delivery: 'Delivery',
  dine: 'Dine In',
  email: 'Email',
  group: 'Group Orders',
  license: 'Licenses',
  loyalty: 'Loyalty',
  mail: 'Mail',
  menu: 'Menus',
  modifier: 'Modifiers',
  notification: 'Notifications',
  order: 'Orders',
  page: 'Pages',
  payment: 'Payments',
  product: 'Products',
  referral: 'Referrals',
  review: 'Reviews',
  shipping: 'Shipping',
  site: 'Sites',
  social: 'Social',
  team: 'Teams',
  waitlist: 'Waitlists',
}

const MODEL_GROUP_ICONS: Record<string, string> = {
  analytics: 'activity',
  auction: 'sale-tag',
  automation: 'bolt',
  business: 'briefcase',
  campaign: 'megaphone',
  cart: 'cart',
  courier: 'user',
  csa: 'package',
  delivery: 'truck',
  email: 'mail',
  license: 'lock',
  loyalty: 'star',
  mail: 'mail',
  menu: 'list-number',
  modifier: 'puzzle',
  notification: 'bell',
  order: 'orders',
  page: 'file',
  payment: 'invoice',
  product: 'package',
  referral: 'link',
  review: 'star',
  shipping: 'truck',
  site: 'globe',
  social: 'megaphone',
  team: 'group',
  waitlist: 'clock',
}

function modelStem(item: NavItem): string {
  const id = item.to.startsWith('/models/') ? item.to.slice('/models/'.length) : ''
  const first = id.split('-')[0] || ''
  if (first === 'bid' || first === 'pledge')
    return 'auction'

  return first
}

/**
 * Group related model rows (2+ items sharing a domain stem such as `payment-*`,
 * `business-*`, `order-*`, `csa-*`, `modifier-*`) into collapsible dropdowns.
 * Singletons remain flat leaf rows so a 1-item folder is never created.
 */
export function groupRelatedModelItems(items: NavItem[], idPrefix: string): NavItem[] {
  const byStem = new Map<string, NavItem[]>()

  for (const item of items) {
    const stem = modelStem(item)
    if (!stem) continue

    const list = byStem.get(stem)
    if (list) list.push(item)
    else byStem.set(stem, [item])
  }

  const emitted = new Set<string>()
  const grouped: NavItem[] = []

  for (const item of items) {
    const stem = modelStem(item)
    const family = stem ? byStem.get(stem) : undefined

    if (!family || family.length < 2) {
      grouped.push(item)
      continue
    }

    if (emitted.has(stem))
      continue

    emitted.add(stem)

    const exact = family.find(candidate => candidate.to === `/models/${stem}`)

    if (exact) {
      const children = family.filter(candidate => candidate !== exact)
      grouped.push({
        ...exact,
        id: exact.id ?? `${idPrefix}-${stem}`,
        expanded: false,
        children,
      })
    }
    else {
      grouped.push({
        id: `${idPrefix}-${stem}`,
        to: '',
        icon: MODEL_GROUP_ICONS[stem] ?? family[0]?.icon ?? 'table',
        text: MODEL_GROUP_LABELS[stem] ?? capitalCase(plural(stem)),
        expanded: false,
        children: family,
      })
    }
  }

  return grouped
}

function appNavLabel(fallback: string, key: string | undefined, locale: string | undefined): string {
  if (!key || !locale)
    return fallback

  try {
    const label = t(key, undefined, locale)
    return label && label !== key ? label : fallback
  }
  catch {
    return fallback
  }
}

function mapAppNavItem(item: AppNavItem, locale: string | undefined, fallbackId: string): NavItem {
  const children = item.children?.length
    ? item.children.map((child, childIndex) => mapAppNavItem(child, locale, `${fallbackId}-${childIndex}`))
    : undefined
  return {
    ...(item.href ? {} : { id: fallbackId }),
    to: item.href ?? '',
    icon: item.icon ?? 'circle',
    text: appNavLabel(item.label, item.labelKey, locale),
    ...(item.roles && item.roles.length > 0 ? { roles: item.roles } : {}),
    ...(children ? { children, expanded: item.expanded ?? false } : {}),
  }
}

/**
 * The sidebar's navigation tree as data: `[sectionKey, sectionLabel, items]`
 * per section, with all toggle and model logic applied.
 */
export function buildNavSections(
  models: DiscoveredModel[] = [],
  toggles: DashboardSectionToggles = DEFAULT_TOGGLES,
  appNav: AppNavSection[] = [],
  modelRoles: string[] = [],
): Array<[string, string, NavItem[]]> {
  const sections: Array<[string, string, NavItem[]]> = []
  const locale = scopedRequestSnapshot()?.locale ?? undefined

  // Discovered rows in every section open the same /models route group.
  // Keep explicit model restrictions and leave the shared manifest untouched.
  const discoveredModels = modelRoles.length
    ? models.map(model => model.dashboard?.roles?.length
        ? model
        : { ...model, dashboard: { ...model.dashboard, roles: modelRoles } })
    : models

  // Application sections come first. An app that declares its own pages is
  // saying those are the product; the framework's operational surfaces
  // (queue, logs, deployments) are support and belong below them.
  for (const [index, section] of appNav.entries()) {
    if (section.items.length === 0)
      continue

    sections.push([
      `app-nav-${index}`,
      appNavLabel(section.title, section.titleKey, locale),
      section.items.map((item, itemIndex) => mapAppNavItem(item, locale, `app-nav-${index}-${itemIndex}`)),
    ])
  }

  // Library section: the established views live at the project root
  // (`/functions`, `/packages`, `/releases`). Components use the explicit
  // `/library/components` path so it does not collide with STX's component
  // source directory.
  if (toggles.library) {
    sections.push(['library', 'library', [
      { to: '/library/page-builder', icon: 'paintbrush', text: 'Page Builder', roles: ['admin', 'dev'] },
      { to: '/library/media', icon: 'media', text: 'MediaHQ' },
      { to: '/library/components', icon: 'layout-table-01', text: 'Components' },
      { to: '/functions', icon: 'function', text: 'Functions' },
      { to: '/releases', icon: 'list-number', text: 'Releases' },
      { to: '/packages', icon: 'package', text: 'Packages' },
      { to: '/dependencies', icon: 'link', text: 'Dependencies' },
    ]])
  }

  if (toggles.content) {
    sections.push(['content', 'content', [
      { to: '/content/dashboard', icon: 'dashboard', text: 'Dashboard' },
      { to: '/content/files', icon: 'files', text: 'MediaHQ' },
      { to: '/content/blog', icon: 'post', text: 'Blog' },
      { to: '/content/pages', icon: 'file', text: 'Pages' },
      { to: '/content/posts', icon: 'post', text: 'Posts' },
      { to: '/content/categories', icon: 'tags', text: 'Categories' },
      { to: '/content/tags', icon: 'tag', text: 'Tags' },
      { to: '/content/comments', icon: 'comment', text: 'Comments' },
      { to: '/content/authors', icon: 'user-edit', text: 'Authors' },
      { to: '/content/seo', icon: 'seo', text: 'SEO' },
      ...groupRelatedModelItems(categoryNavItems(discoveredModels, 'content', new Set([
        'page', 'post', 'category', 'tag', 'comment', 'author',
      ])), 'content-group'),
    ]])
  }

  // App section: every page lives at a flat root path (`/jobs`, `/queue`,
  // `/inbox`, etc.). Related sub-pages (Jobs, Queries, Inbox) fold into
  // clean dropdowns so the sidebar stays compact and scannable.
  sections.push(['app', 'app', [
    { to: '/deployments', icon: 'rocket', text: 'Deployments' },
    { to: '/operations/scheduler', icon: 'calendar-03', text: 'Operations', matchPrefixes: ['/operations'] },
    { to: '/requests', icon: 'api', text: 'Requests' },
    { to: '/realtime', icon: 'link', text: 'Realtime' },
    { to: '/actions', icon: 'bolt', text: 'Actions' },
    { to: '/commands', icon: 'terminal', text: 'Commands' },
    { to: '/queue', icon: 'queue', text: 'Queue' },
    { to: '/search-engine', icon: 'search', text: 'Search Engine' },
    {
      to: '/jobs',
      icon: 'briefcase',
      text: 'Jobs',
      expanded: false,
      children: [
        { to: '/jobs/history', icon: 'clock', text: 'Job History' },
      ],
    },
    {
      to: '/queries',
      icon: 'search',
      text: 'Queries',
      expanded: false,
      children: [
        { to: '/queries/slow', icon: 'clock', text: 'Slow Queries' },
        { to: '/queries/history', icon: 'log', text: 'Query History' },
      ],
    },
    { to: '/errors', icon: 'log', text: 'Errors' },
    { to: '/notifications/dashboard', icon: 'bell', text: 'Notifications', matchPrefixes: ['/notifications'] },
    { to: '/webhooks', icon: 'link', text: 'Webhooks', roles: ['admin', 'dev'] },
    {
      to: '/inbox',
      icon: 'mail',
      text: 'Inbox',
      expanded: false,
      children: [
        { to: '/inbox/activity', icon: 'activity', text: 'Mail Activity' },
        { to: '/inbox/captured', icon: 'mail-send-02', text: 'Captured Mail' },
        { to: '/inbox/settings', icon: 'settings', text: 'Mail Settings' },
      ],
    },
    ...groupRelatedModelItems(categoryNavItems(discoveredModels, 'system', new Set([
      'deployment', 'job', 'log', 'notification', 'release', 'query-log', 'websocket',
    ])), 'app-group'),
  ]])

  // Data pins model-declared highlights. All Models links to the registry and
  // discloses the remaining models grouped by domain prefix so related tables
  // (Payments, Businesses, Orders, CSA, etc.) fold into dropdown menus.
  const dataRows = toggles.data ?? DEFAULT_DATA_TOGGLES
  const dedicatedDataRows: Record<string, keyof DataRowToggles> = { user: 'users', team: 'teams', subscriber: 'subscribers', activity: 'activity' }
  const dataNav: NavItem[] = []
  if (dataRows.dashboard) dataNav.push({ to: '/data/dashboard', icon: 'dashboard', text: 'Dashboard' })
  if (dataRows.activity) dataNav.push({ to: '/data/activity', icon: 'activity', text: 'Activity' })
  if (dataRows.users) dataNav.push({ to: '/data/users', icon: 'users', text: 'Users' })
  if (dataRows.teams) dataNav.push({ to: '/data/teams', icon: 'group', text: 'Teams', matchPrefixes: ['/teams', '/team-invitations'] })
  if (dataRows.subscribers) dataNav.push({ to: '/data/subscribers', icon: 'mail', text: 'Subscribers' })
  const pinnedModels: NavItem[] = []
  const modelChildren: NavItem[] = []
  const highlighted = (model: DiscoveredModel) => model.dashboard?.highlight === true
    || (typeof model.dashboard?.highlight === 'number' && Number.isFinite(model.dashboard.highlight))
  const rank = (model: DiscoveredModel) => typeof model.dashboard?.highlight === 'number' ? model.dashboard.highlight : Number.POSITIVE_INFINITY
  const dataModels = [...discoveredModels].sort((a, b) => {
    if (highlighted(a) !== highlighted(b)) return highlighted(a) ? -1 : 1
    if (highlighted(a)) return rank(a) - rank(b) || a.name.localeCompare(b.name)

    return a.name.localeCompare(b.name)
  })

  for (const m of dataModels) {
    // Skip when:
    //   - explicit `dashboard.enabled === false` (effectiveCategory returns undefined)
    //   - pinned to a different section via `dashboard.section`
    //   - already has a dedicated dashboard page
    const eff = effectiveCategory(m)
    if (eff !== 'userland' && eff !== 'data') continue

    const dedicatedRow = dedicatedDataRows[m.id]
    if (m.hasDedicatedPage && (!dedicatedRow || dataRows[dedicatedRow])) continue

    const item: NavItem = {
      to: `/models/${m.id}`,
      icon: m.dashboard?.icon ?? m.icon ?? 'table',
      text: m.dashboard?.label ?? capitalCase(plural(m.name)),
      ...(m.dashboard?.roles && m.dashboard.roles.length > 0
        ? { roles: m.dashboard.roles }
        : {}),
    }
    if (highlighted(m)) pinnedModels.push(item)
    else modelChildren.push(item)
  }

  const groupedModelChildren = groupRelatedModelItems(modelChildren, 'data-models')

  if (dataRows.allModels || groupedModelChildren.length) {
    dataNav.push({
      id: 'models',
      to: dataRows.allModels ? '/models' : '',
      icon: 'table',
      text: 'All Models',
      ...(modelRoles.length ? { roles: modelRoles } : {}),
      ...(groupedModelChildren.length ? { children: groupedModelChildren, expanded: false } : {}),
    })
  }

  dataNav.push(...groupRelatedModelItems(pinnedModels, 'data-pinned'))
  sections.push(['data', 'data', dataNav])

  if (toggles.commerce) {
    const commerceModels = categoryNavItems(discoveredModels, 'commerce', new Set([
      'customer', 'order', 'product', 'product-variant', 'product-unit',
      'manufacturer', 'review', 'coupon', 'discount', 'post-purchase-offer', 'post-purchase-offer-response',
      'gift-card', 'payment', 'category', 'order-item', 'tax-rate',
      'shipping-method', 'shipping-rate', 'shipping-zone',
      'delivery-route', 'courier', 'license-key', 'digital-delivery',
      'print-device', 'receipt',
      'waitlist-product', 'waitlist-restaurant',
    ]))

    const paymentModelIds = new Set(['payment-method', 'payment-product', 'payment-transaction', 'transaction', 'subscription'])
    const loyaltyModelIds = new Set(['loyalty-point', 'loyalty-reward'])
    const paymentChildren: NavItem[] = [
      { to: '/commerce/taxes', icon: 'percent', text: 'Taxes' },
      ...commerceModels.filter(item => paymentModelIds.has(item.to.slice('/models/'.length))),
    ]
    const promotionChildren: NavItem[] = [
      { to: '/commerce/discounts', icon: 'sale-tag', text: 'Discounts' },
      { to: '/commerce/upsells', icon: 'zap', text: 'Upsells' },
      { to: '/commerce/gift-cards', icon: 'gift', text: 'Gift Cards' },
      ...commerceModels.filter(item => loyaltyModelIds.has(item.to.slice('/models/'.length))),
    ]
    const remainingCommerceModels = commerceModels.filter((item) => {
      const id = item.to.slice('/models/'.length)
      return !paymentModelIds.has(id) && !loyaltyModelIds.has(id)
    })

    sections.push(['commerce', 'commerce', [
      { to: '/commerce/dashboard', icon: 'dashboard', text: 'Dashboard' },
      { to: '/commerce/pos', icon: 'cart', text: 'POS' },
      { to: '/commerce/orders', icon: 'orders', text: 'Orders' },
      { to: '/commerce/customers', icon: 'user', text: 'Customers' },
      {
        id: 'commerce-catalog',
        to: '/commerce/products',
        icon: 'package',
        text: 'Products',
        expanded: false,
        children: [
          { to: '/commerce/categories', icon: 'tags', text: 'Categories' },
          { to: '/commerce/variants', icon: 'puzzle', text: 'Variants' },
          { to: '/commerce/units', icon: 'list-number', text: 'Units' },
          { to: '/commerce/manufacturers', icon: 'briefcase', text: 'Manufacturers' },
          { to: '/commerce/reviews', icon: 'star', text: 'Reviews' },
        ],
      },
      {
        id: 'commerce-payments-group',
        to: '/commerce/payments',
        icon: 'invoice',
        text: 'Payments',
        expanded: false,
        children: paymentChildren,
      },
      {
        id: 'commerce-promotions',
        to: '/commerce/coupons',
        icon: 'coupon',
        text: 'Promotions',
        expanded: false,
        children: promotionChildren,
      },
      {
        id: 'commerce-printers',
        to: '/commerce/printers/devices',
        icon: 'package',
        text: 'Printers',
        expanded: false,
        children: [
          { to: '/commerce/printers/receipts', icon: 'invoice', text: 'Receipts' },
        ],
      },
      {
        id: 'commerce-waitlists',
        to: '/commerce/waitlist/products',
        icon: 'clock',
        text: 'Waitlists',
        expanded: false,
        children: [
          { to: '/commerce/waitlist/restaurant', icon: 'clock', text: 'Restaurant Waitlist' },
        ],
      },
      ...groupRelatedModelItems(remainingCommerceModels, 'commerce-group'),
    ]])

    // Delivery section: routes/digital views ship under their full names
    // (`delivery-routes.stx`, `digital-delivery.stx`), with Shipping and
    // Digital grouped cleanly as dropdowns.
    sections.push(['delivery', 'delivery', [
      { to: '/commerce/delivery', icon: 'truck', text: 'Overview' },
      {
        id: 'delivery-shipping',
        to: '/commerce/delivery/shipping-methods',
        icon: 'truck',
        text: 'Shipping',
        expanded: false,
        children: [
          { to: '/commerce/delivery/shipping-rates', icon: 'percent', text: 'Shipping Rates' },
          { to: '/commerce/delivery/shipping-zones', icon: 'globe', text: 'Shipping Zones' },
        ],
      },
      { to: '/commerce/delivery/couriers', icon: 'user', text: 'Couriers' },
      { to: '/commerce/delivery/delivery-routes', icon: 'globe', text: 'Routes' },
      {
        id: 'delivery-digital',
        to: '/commerce/delivery/digital-delivery',
        icon: 'package',
        text: 'Digital Delivery',
        expanded: false,
        children: [
          { to: '/commerce/delivery/license-keys', icon: 'lock', text: 'License Keys' },
        ],
      },
      ...groupRelatedModelItems(categoryNavItems(discoveredModels, 'delivery', new Set([
        'shipping-method', 'shipping-rate', 'shipping-zone', 'courier', 'delivery-route', 'digital-delivery', 'license-key',
      ])), 'delivery-group'),
    ]])
  }

  if (toggles.marketing) {
    const remainingMarketingItems = categoryNavItems(discoveredModels, 'marketing', new Set([
      'campaign', 'email-list', 'social-post', 'subscriber-email',
    ]))
    const campaignChildren = remainingMarketingItems.filter(item => modelStem(item) === 'campaign')
    const nonCampaignMarketingItems = remainingMarketingItems.filter(item => modelStem(item) !== 'campaign')

    sections.push(['marketing', 'marketing', [
      { to: '/marketing/lists', icon: 'list-settings', text: 'Lists' },
      { to: '/marketing/social-posts', icon: 'clock', text: 'Social Posts' },
      campaignChildren.length > 0
        ? {
            id: 'marketing-campaigns',
            to: '/marketing/campaigns',
            icon: 'rocket',
            text: 'Campaigns',
            expanded: false,
            children: campaignChildren,
          }
        : { to: '/marketing/campaigns', icon: 'rocket', text: 'Campaigns' },
      ...(toggles.commerce ? [{ to: '/marketing/abandoned-carts', icon: 'cart', text: 'Abandoned Carts' }] : []),
      // Product reviews are commerce records, so with commerce off this page
      // could only say so (stacksjs/stacks#3186).
      ...(toggles.commerce ? [{ to: '/marketing/reviews', icon: 'star', text: 'Reviews' }] : []),
      ...groupRelatedModelItems(nonCampaignMarketingItems, 'marketing-group'),
    ]])
  }

  // Analytics section: commerce/sales sub-pages live under
  // `analytics/commerce/{web,sales}.stx`. The bare `/analytics/commerce`
  // and `/analytics/sales` URLs from before never resolved. `/goals`
  // had no view file at all and is dropped.
  if (toggles.analytics) {
    sections.push(['analytics', 'analytics', [
      { to: '/analytics', icon: 'dashboard', text: 'Overview' },
      { to: '/analytics/web', icon: 'globe', text: 'Web' },
      { to: '/analytics/pages', icon: 'document', text: 'Top Pages' },
      { to: '/analytics/referrers', icon: 'link', text: 'Referrers' },
      { to: '/analytics/countries', icon: 'globe-search', text: 'Countries' },
      { to: '/analytics/devices', icon: 'package', text: 'Devices' },
      { to: '/analytics/browsers', icon: 'globe', text: 'Browsers' },
      { to: '/analytics/events', icon: 'bolt', text: 'Events' },
      { to: '/analytics/blog', icon: 'document', text: 'Blog' },
      // Commerce's analytics follow the commerce section. With the feature
      // off its models are never loaded, so Sales could only answer 503
      // (stacksjs/stacks#3183).
      ...(toggles.commerce
        ? [
            { to: '/analytics/commerce/web', icon: 'cart', text: 'Commerce' },
            { to: '/analytics/commerce/sales', icon: 'sale-tag', text: 'Sales' },
          ]
        : []),
      { to: '/analytics/marketing', icon: 'megaphone', text: 'Marketing' },
    ]])
  }

  // Management section: every page is at the root path; only
  // `permissions` lives under a `/management/` subdir. The bare
  // `/management/<x>` URLs from before never resolved.
  if (toggles.management) {
    const managementItems: NavItem[] = [
      { to: '/cloud', icon: 'cloud', text: 'Cloud' },
      { to: '/servers', icon: 'server', text: 'Servers' },
      // Named commands and terminals on configured hosts (stacksjs/stacks#960).
      // Hidden from client-role viewers; the gates decide who may use it.
      { to: '/remote', icon: 'terminal', text: 'Remote', roles: ['admin', 'dev'] },
      { to: '/serverless', icon: 'zap', text: 'Serverless' },
      { to: '/dns', icon: 'globe-search', text: 'DNS' },
      { to: '/management/permissions', icon: 'lock', text: 'Permissions' },
      { to: '/security/compliance', icon: 'shield', text: 'Compliance', roles: ['admin'] },
      { to: '/security/quarantine', icon: 'lock', text: 'Quarantine', roles: ['admin'] },
      { to: '/mailboxes', icon: 'mailbox', text: 'Mailboxes' },
      { to: '/logs', icon: 'log', text: 'Logs' },
      { to: '/health', icon: 'activity', text: 'Health' },
      { to: '/insights', icon: 'star', text: 'Insights' },
      // Kanban surface (stacksjs/stacks#1846). Role-gated to admin and dev.
      // The layout's role map hides the row from client-role viewers.
      { to: '/kanban', icon: 'table', text: 'Kanban', roles: ['admin', 'dev'] },
    ]
    // CI tracking (stacksjs/stacks#1844) - opt-in via `ci.enabled` in
    // config/dashboard.ts. Keep the row gate aligned with the page's
    // `useRole().isDev()` check so client-only viewers never get a dead link.
    if (toggles.ci)
      managementItems.push({ to: '/ci', icon: 'check-circle', text: 'CI', roles: ['dev'] })
    sections.push(['management', 'management', managementItems])
  }

  if (toggles.utilities) {
    sections.push(['utilities', 'utilities', [
      { to: '/buddy', icon: 'terminal', text: 'Buddy CLI' },
      { to: '/access-tokens', icon: 'lock', text: 'Access Tokens' },
      { to: '/settings', icon: 'settings', text: 'Settings' },
    ]])
  }

  return sections
}

/**
 * The rows for an app that lists its pages: those pages, in the app's order.
 *
 * Each is named by the app, else by its model, else as the built-in row for
 * the same page is, so the common case is a bare path.
 */
export function buildListedPageItems(pages: readonly DashboardPage[], models: DiscoveredModel[] = []): NavItem[] {
  const locale = scopedRequestSnapshot()?.locale ?? undefined
  const builtIn = new Map<string, NavItem>()
  const collect = (items: readonly NavItem[]): void => {
    for (const item of items) {
      if (item.to && !builtIn.has(item.to))
        builtIn.set(item.to, item)
      collect(item.children ?? [])
    }
  }
  for (const [, , items] of buildNavSections())
    collect(items)

  return pages.map((page) => {
    const slug = dashboardPageModel(page.href)
    const model = models.find(candidate => candidate.id === slug)
    const known = builtIn.get(page.href)
    const roles = page.roles ?? model?.dashboard?.roles ?? known?.roles
    const fallback = model?.dashboard?.label ?? known?.text ?? (model ? capitalCase(plural(model.name)) : capitalCase(page.href.split('/').pop()!))
    return {
      to: page.href,
      icon: page.icon ?? model?.dashboard?.icon ?? known?.icon ?? model?.icon ?? 'file',
      text: page.label ?? fallback,
      ...(page.labelKey ? { text: appNavLabel(page.label ?? fallback, page.labelKey, locale) } : {}),
      ...(roles?.length ? { roles } : {}),
    }
  })
}

/**
 * Listed pages under the headings they have in the full panel: a model under
 * Data, `/content/blog` under Content. A page the framework does not ship goes
 * under App. The headings come in the order the app first lists a page of each.
 */
export function buildListedSections(items: readonly NavItem[]): Array<[string, string, NavItem[]]> {
  const homes = new Map<string, string>()
  const collect = (section: string, rows: readonly NavItem[]): void => {
    for (const row of rows) {
      if (row.to && !homes.has(row.to))
        homes.set(row.to, section)
      collect(section, row.children ?? [])
    }
  }
  for (const [section, , rows] of buildNavSections())
    collect(section, rows)

  const sections = new Map<string, NavItem[]>()

  for (const item of items) {
    const section = homes.get(item.to ?? '') ?? (dashboardPageModel(item.to ?? '') ? 'data' : 'app')
    sections.set(section, [...sections.get(section) ?? [], item])
  }

  return [...sections].map(([section, rows]) => [section, section, rows])
}

// ============================================================================
// macOS web sidebar (@stacksjs/components' <Sidebar theme="macos">)
// ============================================================================

/**
 * Navigation icon keys as SF-Symbol-style Iconify classes. The f7 icons
 * mirror SF Symbols for the macOS web sidebar.
 */
const NAV_ICON_CLASSES: Record<string, string> = {
  'home': 'i-f7-house',
  'layout-table-01': 'i-f7-square-on-square',
  'calendar-03': 'i-f7-calendar',
  'mail-send-02': 'i-f7-paperplane',
  'function': 'i-f7-function',
  'list-number': 'i-f7-list-number',
  'package': 'i-f7-cube-box',
  'dashboard': 'i-f7-square-grid-2x2',
  'files': 'i-f7-folder',
  'file': 'i-f7-doc',
  'post': 'i-f7-doc-text',
  'tags': 'i-f7-tag',
  'tag': 'i-f7-tag',
  'comment': 'i-f7-chat-bubble',
  'user-edit': 'i-f7-person',
  'seo': 'i-f7-search',
  'rocket': 'i-f7-rocket',
  'api': 'i-f7-globe',
  'link': 'i-f7-link',
  'bolt': 'i-f7-bolt',
  'terminal': 'i-f7-chevron-left-slash-chevron-right',
  'queue': 'i-f7-list-bullet',
  'briefcase': 'i-f7-briefcase',
  'clock': 'i-f7-clock',
  'search': 'i-f7-search',
  'log': 'i-f7-doc-plaintext',
  'bell': 'i-f7-bell',
  'mail': 'i-f7-envelope',
  'mailbox': 'i-f7-tray',
  'activity': 'i-f7-waveform',
  'settings': 'i-f7-gear-alt',
  'paintbrush': 'i-f7-paintbrush',
  'media': 'i-f7-photo-on-rectangle',
  'users': 'i-f7-person-2',
  'user': 'i-f7-person',
  'group': 'i-f7-person-3',
  'table': 'i-f7-table',
  'cart': 'i-f7-cart',
  'check-circle': 'i-f7-checkmark-circle',
  'cloud': 'i-f7-cloud',
  'coupon': 'i-f7-ticket',
  'document': 'i-f7-doc-text',
  'gift': 'i-f7-gift',
  'globe': 'i-f7-globe',
  'globe-search': 'i-f7-globe',
  'invoice': 'i-f7-money-dollar-circle',
  'lock': 'i-f7-lock',
  'list-settings': 'i-f7-list-bullet-below-rectangle',
  'megaphone': 'i-f7-speaker-2',
  'orders': 'i-f7-bag',
  'percent': 'i-f7-percent',
  'puzzle': 'i-f7-square-on-square',
  'sale-tag': 'i-f7-tag',
  'server': 'i-f7-rectangle-stack',
  'shield': 'i-f7-checkmark-shield',
  'star': 'i-f7-star',
  'truck': 'i-f7-car-fill',
  'zap': 'i-f7-bolt',
}

/** One row for `@stacksjs/components`' <Sidebar :sections>. */
export interface WebSidebarItem {
  id: string
  label: string
  icon: string
  /** macOS system color name or CSS color for the icon tint. */
  iconColor: string
  href?: string
  children?: WebSidebarItem[]
  expanded?: boolean
  roles?: string[]
  /** Sibling route prefixes that should also highlight this sidebar item. */
  matchPrefixes?: string[]
}

export interface WebSidebarSection {
  id: string
  label: string
  items: WebSidebarItem[]
}

/** Stable row id derived from the route (e.g. `/content/posts` → `content-posts`). */
function navItemId(to: string): string {
  return to.replace(/^\//, '').replace(/\//g, '-') || 'home'
}

function titleCase(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1)
}

/**
 * The dashboard navigation shaped for the macOS web sidebar. Reads the
 * discovered-models manifest synchronously (stx server-script friendly)
 * and applies the shared section and toggle logic.
 */
/**
 * Framework sections name their icons from the map above. App-declared rows
 * may instead give a full iconify class, which is passed through untouched -
 * an application should not be limited to the icons the framework happened to
 * name, and `i-hugeicons-champion` is the spelling its own templates use.
 */
export function resolveDashboardIcon(icon: string): string {
  if (icon.startsWith('i-'))
    return icon

  return NAV_ICON_CLASSES[icon] ?? NAV_ICON_CLASSES.file!
}

/**
 * Read app-declared sections and route access straight from `config/dashboard.ts`.
 *
 * The manifest is the primary source, but it is written by the dashboard dev
 * command - so an app running a published framework older than the `nav` key
 * would get a manifest without one, and its own pages would stay unreachable.
 * Reading the config directly also means editing it shows up on the next
 * reload rather than on the next manifest write.
 *
 * `require` rather than `import`: this module is called synchronously from STX
 * server-script context, and Bun transpiles the TS config on the way in.
 */
function loadSidebarConfig(configPath = resolve(process.cwd(), 'config/dashboard.ts')): DashboardConfig | undefined {
  if (!existsSync(configPath))
    return undefined

  try {
    const requireFrom = createRequire(import.meta.url)
    const resolved = requireFrom.resolve(configPath)
    delete requireFrom.cache[resolved]
    const loaded = requireFrom(resolved) as { default?: unknown }
    return (loaded?.default ?? loaded) as DashboardConfig
  }
  catch {
    // An unreadable config is the dashboard's problem elsewhere, not the
    // sidebar's: fall back to the framework sections rather than blanking the
    // whole navigation.
    return undefined
  }
}

function translateDashboardLabel(fallback: string, key: string, locale: string | undefined): string {
  if (!locale)
    return fallback

  try {
    const label = t(key, undefined, locale, fallback)
    return label && label !== key ? label : fallback
  }
  catch {
    return fallback
  }
}

export function buildWebSidebarSections(): WebSidebarSection[] {
  const manifest = loadDiscoveredManifest()
  const dashboard = loadSidebarConfig()
  const appNav = manifest.hasNav || manifest.nav.length ? manifest.nav : normalizeManifestNav(dashboard?.nav)
  const { sections: toggles, schemaModels, ...capabilities } = readDashboardPageAvailability()
  const pages = resolveDashboardPages(dashboard)
  const unavailable = pages ? unavailableDashboardPages({ schemaModels, ...capabilities }) : []
  const listed = pages
    ? buildListedPageItems(pages, manifest.models).filter(item => dashboardPageAvailable(item.to, unavailable, capabilities.pages))
    : []
  const nav = pages
    ? [...buildListedSections(listed), ...buildNavSections([], NO_SECTIONS, appNav).filter(([id]) => id.startsWith('app-nav-'))]
    : buildNavSections(manifest.models, toggles, appNav, dashboard?.access?.['/models'])
  const sections = pages ? nav : filterSchemaNavSections(nav, schemaModels, capabilities, toggles)
  const locale = scopedRequestSnapshot()?.locale ?? undefined

  // The framework's blue, or the accent of the app's own theme.
  const iconColor = dashboard?.brand?.theme ? 'var(--dashboard-accent)' : 'blue'

  const webItem = (item: NavItem): WebSidebarItem => {
    const id = item.id ?? navItemId(item.to)
    return {
      id,
      label: translateDashboardLabel(item.text, `dashboard.nav.${id}`, locale),
      icon: resolveDashboardIcon(item.icon),
      iconColor,
      ...(item.to ? { href: item.to } : {}),
      ...(item.roles?.length ? { roles: item.roles } : {}),
      ...(item.matchPrefixes?.length ? { matchPrefixes: item.matchPrefixes } : {}),
      ...(item.children ? { children: item.children.map(webItem), expanded: item.expanded ?? false } : {}),
    }
  }
  return [
    {
      id: 'top',
      label: '',
      items: [{
        id: 'home',
        label: translateDashboardLabel('Home', 'dashboard.nav.home', locale),
        icon: NAV_ICON_CLASSES.home!,
        iconColor,
        href: '/',
      }],
    },
    ...sections.map(([key, label, items]) => ({
      id: key,
      label: key.startsWith('app-nav-')
        ? titleCase(label)
        : translateDashboardLabel(titleCase(label), `dashboard.sections.${key}`, locale),
      items: items.map(webItem),
    })),
  ]
}

/** What the sidebar calls a listed page, for its title and heading. Undefined in a panel that lists none. */
export function listedPageLabel(pathname: string): string | undefined {
  if (!resolveDashboardPages(loadSidebarConfig()))
    return undefined

  const path = dashboardPagePath(pathname)
  const rows = buildWebSidebarSections().flatMap(section => section.items)
  return rows.find(row => row.href && (path === row.href || (row.href !== '/' && path.startsWith(`${row.href}/`))))?.label
}

/** Role metadata follows nested model rows as well as pinned rows. */
export function webSidebarRoleMap(sections: WebSidebarSection[]): Record<string, string[]> {
  const roles: Record<string, string[]> = Object.create(null)
  const visit = (items: WebSidebarItem[]) => {
    for (const item of items) {
      if (item.roles?.length) roles[item.id] = item.roles
      if (item.children) visit(item.children)
    }
  }
  for (const section of sections) visit(section.items)
  return roles
}

/** Sibling route prefixes that map onto each sidebar row's `href`. */
export function webSidebarMatchPrefixMap(sections: WebSidebarSection[]): Record<string, string[]> {
  const prefixes: Record<string, string[]> = Object.create(null)
  const visit = (items: WebSidebarItem[]) => {
    for (const item of items) {
      if (item.href && item.matchPrefixes?.length)
        prefixes[item.href] = item.matchPrefixes
      if (item.children) visit(item.children)
    }
  }
  for (const section of sections) visit(section.items)
  return prefixes
}
