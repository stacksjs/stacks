import type { DashboardModelOptions } from '@stacksjs/types'
import { capitalCase, plural } from '@stacksjs/strings'
import { Glob } from 'bun'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// Model name to icon mapping (SF Symbols)
export const iconMap: Record<string, string> = {
  user: 'person.fill',
  team: 'person.2.fill',
  subscriber: 'envelope.open.fill',
  subscriberemail: 'envelope.fill',
  post: 'doc.text.fill',
  page: 'doc.fill',
  product: 'cube.box.fill',
  productvariant: 'cube.fill',
  productunit: 'scalemass.fill',
  order: 'list.clipboard.fill',
  orderitem: 'list.bullet.clipboard.fill',
  customer: 'person.crop.circle.fill',
  payment: 'creditcard.fill',
  paymentmethod: 'creditcard.and.123',
  paymentproduct: 'creditcard.fill',
  paymenttransaction: 'creditcard.fill',
  category: 'tag.fill',
  tag: 'tag',
  comment: 'bubble.left.fill',
  author: 'person.text.rectangle.fill',
  notification: 'bell.fill',
  job: 'briefcase.fill',
  log: 'list.bullet.rectangle.portrait.fill',
  campaign: 'megaphone.fill',
  review: 'star.fill',
  coupon: 'ticket.fill',
  giftcard: 'giftcard.fill',
  cart: 'cart.fill',
  cartitem: 'cart.badge.plus',
  taxrate: 'percent',
  transaction: 'arrow.left.arrow.right.circle.fill',
  subscription: 'repeat.circle.fill',
  emaillist: 'envelope.badge.person.crop',
  socialpost: 'bubble.left.and.bubble.right.fill',
  manufacturer: 'building.2.fill',
  shippingmethod: 'shippingbox.fill',
  shippingzone: 'map.fill',
  shippingrate: 'dollarsign.circle.fill',
  deliveryroute: 'map.fill',
  driver: 'car.fill',
  digitaldelivery: 'arrow.down.doc.fill',
  licensekey: 'key.fill',
  loyaltypoint: 'star.circle.fill',
  loyaltyreward: 'gift.fill',
  printdevice: 'printer.fill',
  receipt: 'doc.text.fill',
  waitlistproduct: 'clock.fill',
  waitlistrestaurant: 'clock.badge.checkmark.fill',
  websocket: 'antenna.radiowaves.left.and.right',
  default: 'tablecells.fill',
}

// Models excluded from sidebar (already have dedicated pages)
export const excludeModels: Set<string> = new Set(['activity', 'request', 'error', 'failedjob'])

function optedInToDashboard(dashboard: DashboardModelOptions | undefined): boolean {
  return dashboard?.enabled === true || dashboard?.highlight === true || typeof dashboard?.highlight === 'number'
}

// Models that have dedicated dashboard pages
export const dedicatedPages: Set<string> = new Set(['user', 'team', 'subscriber', 'post', 'page', 'product', 'order', 'customer', 'payment', 'coupon', 'discount', 'post-purchase-offer', 'category', 'tag', 'comment', 'author', 'notification', 'job', 'campaign', 'review', 'gift-card'])

/**
 * Sidebar category each discovered model gets surfaced under.
 * - `userland`: model in the project's `app/Models/` (always shown in Data)
 * - `data`: framework root-level model that belongs in Data
 * - `commerce`: model in framework `commerce/` subdir or commerce-coded root model
 * - `content`: model in framework `Content/` subdir or content-coded root model
 * - `marketing`: outreach / subscriber-list models grouped under Marketing
 * - `system`: framework-internal models (jobs, deployments, requests…) → App
 */
export type ModelCategory = 'userland' | 'data' | 'commerce' | 'content' | 'marketing' | 'system'

// Curated category for framework-default models that live at the root of
// `storage/framework/defaults/app/Models/` (i.e. not under commerce/Content/realtime).
// Anything not in this map falls back to `data`, which keeps custom userland-
// style fixtures (e.g. tests scanning a temp dir) showing up in the Data section.
const ROOT_MODEL_CATEGORY: Record<string, ModelCategory> = {
  // Base data models — these already have dedicated pages, but tag them
  // anyway so the categorization is explicit if a future change adds rows.
  user: 'data',
  team: 'data',
  subscriber: 'data',
  activity: 'data',

  // Marketing / outreach
  campaign: 'marketing',
  campaignsend: 'marketing',
  campaignvariant: 'marketing',
  communicationsuppression: 'marketing',
  emaillist: 'marketing',
  emaillistsubscriber: 'marketing',
  referral: 'marketing',
  referralcode: 'marketing',
  smsoptout: 'marketing',
  socialaccount: 'marketing',
  socialpost: 'marketing',
  subscriberemail: 'marketing',

  // Content
  comment: 'content',
  tag: 'content',

  // Commerce-adjacent root models
  loyaltypoint: 'commerce',
  loyaltyreward: 'commerce',
  paymentmethod: 'commerce',
  paymentproduct: 'commerce',
  paymenttransaction: 'commerce',
  subscription: 'commerce',
  transaction: 'commerce',

  // Framework-internal / app system models
  automation: 'system',
  automationrun: 'system',
  deployment: 'system',
  error: 'system',
  failedjob: 'system',
  job: 'system',
  log: 'system',
  magiclinktoken: 'system',
  mailpreference: 'system',
  notification: 'system',
  notificationdelivery: 'system',
  personalaccesstoken: 'system',
  querylog: 'system',
  release: 'system',
  request: 'system',
  senderdomain: 'system',
  websocket: 'system',
}

export interface DiscoveredModel {
  name: string
  icon: string
  id: string
  category?: ModelCategory
  /**
   * Per-model dashboard configuration from `defineModel({ dashboard: … })`
   * (stacksjs/stacks#1843). Left undefined when the imported model does not
   * declare dashboard metadata.
   */
  dashboard?: DashboardModelOptions
}

/**
 * The discovered models whose feature is on.
 *
 * A framework model whose feature is off is never loaded by the ORM, so its
 * `/models/<id>` page could only answer 404. Sections already collapse when
 * their feature is off (stacksjs/stacks#2928), but a model listed under Data,
 * such as the forms models, still appeared with forms off. An app's own model
 * is always listed: it is loaded whatever the framework features say.
 */
export function modelsWithEnabledFeatures(
  models: DiscoveredModel[],
  featureOf: (name: string) => string | undefined,
  enabled: (feature: string) => boolean,
): DiscoveredModel[] {
  return models.filter((model) => {
    if (model.dashboard?.access === false) return false
    if (model.category === 'userland') return true

    const gate = featureOf(model.name)
    return gate === undefined || enabled(gate)
  })
}

/** Convert PascalCase model name to kebab-case ID */
export function modelNameToId(name: string): string {
  return name.replace(/([A-Z])/g, '-$1').toLowerCase().replace(/^-/, '')
}

/** Get the icon for a model name, falling back to the default */
export function getModelIcon(name: string): string {
  return iconMap[name.toLowerCase()] || iconMap.default || 'database'
}

/**
 * Decide a model's sidebar category from the path it was scanned from.
 *
 * `defaultCategory` — when provided, every file under `dir` gets that
 * category (used for the userland scan). When undefined, we infer per-file
 * based on the first path segment (commerce/, Content/, realtime/, …) and
 * fall back to ROOT_MODEL_CATEGORY for files at the dir root.
 */
export function categorizeModel(filePath: string, modelId: string, defaultCategory?: ModelCategory): ModelCategory {
  if (defaultCategory) return defaultCategory

  // `filePath` may be relative (`commerce/Cart.ts`) or absolute
  // (`.../app/Models/commerce/Cart.ts`). Always inspect the segment right
  // after `Models/` when an absolute path is passed so subdirectory models
  // (commerce/, Content/, realtime/) never fall back to `data`.
  const normalized = filePath.replace(/\\/g, '/')
  const modelsMarker = '/models/'
  const markerIndex = normalized.toLowerCase().lastIndexOf(modelsMarker)
  const relative = markerIndex !== -1
    ? normalized.slice(markerIndex + modelsMarker.length)
    : normalized.replace(/^\/+/, '')

  const firstSeg = relative.includes('/') ? (relative.split('/')[0] ?? '').toLowerCase() : ''
  if (firstSeg === 'commerce') return 'commerce'
  if (firstSeg === 'content') return 'content'
  if (firstSeg === 'realtime') return 'system'

  // Root-level framework model — look it up in the curated map; default to
  // `data` so unknown root models still surface in the Data section.
  return ROOT_MODEL_CATEGORY[modelId.replace(/-/g, '')] ?? 'data'
}

/**
 * Import a model file and read its optional dashboard metadata. Import
 * failures are startup failures so the sidebar cannot present a broken model
 * as a healthy filename-only entry.
 *
 * Importing models at boot adds ~10-30ms per file. For typical projects
 * with <100 models that's tolerable. The result is cached implicitly
 * because Bun's module loader memoises imports.
 */
async function readModelDashboardConfig(absolutePath: string): Promise<DashboardModelOptions | undefined> {
  try {
    const modelUrl = pathToFileURL(absolutePath).href
    const mod = await import(modelUrl) as { default?: { dashboard?: DashboardModelOptions } } & { dashboard?: DashboardModelOptions }
    const def = mod.default ?? mod
    const dashboard = (def as { dashboard?: DashboardModelOptions }).dashboard
    return dashboard
  }
  catch (error) {
    throw new Error(`Could not discover dashboard model ${absolutePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Scan a directory for model files and add them to the models array */
export async function scanModelsDir(
  dir: string,
  seenNames: Set<string>,
  models: DiscoveredModel[],
  defaultCategory?: ModelCategory,
): Promise<void> {
  if (!existsSync(dir))
    return

  const candidates: Array<{ file: string, name: string, id: string, excluded: boolean, absolutePath: string }> = []
  const glob = new Glob('**/*.ts')

  for await (const file of glob.scan({ cwd: dir })) {
    if (file.includes('README') || file.includes('.d.ts')) continue

    const name = file.replace(/\.ts$/, '').split('/').pop() || ''
    const nameLower = name.toLowerCase()
    const excluded = excludeModels.has(nameLower)

    if (name && !seenNames.has(nameLower) && (!excluded || defaultCategory === 'userland')) {
      seenNames.add(nameLower)
      candidates.push({
        file,
        name,
        id: modelNameToId(name),
        excluded,
        absolutePath: path.resolve(dir, file),
      })
    }
  }

  const loaded = await Promise.all(
    candidates.map(async candidate => ({
      candidate,
      dashboard: await readModelDashboardConfig(candidate.absolutePath),
    })),
  )

  for (const { candidate, dashboard } of loaded) {
    if (candidate.excluded && !optedInToDashboard(dashboard)) continue

    models.push({
      name: candidate.name,
      icon: dashboard?.icon ?? getModelIcon(candidate.name),
      id: candidate.id,
      category: categorizeModel(candidate.file, candidate.id, defaultCategory),
      dashboard,
    })
  }
}

/** Discover models from both user and default directories */
export async function discoverModels(userModelsPath: string, defaultModelsPath: string): Promise<DiscoveredModel[]> {
  const models: DiscoveredModel[] = []
  const seenNames = new Set<string>()
  // User models are deliberate overrides and must win deterministically.
  // Scanning both trees concurrently races the shared seenNames set.
  await scanModelsDir(userModelsPath, seenNames, models, 'userland')
  await scanModelsDir(defaultModelsPath, seenNames, models)
  return models.sort((a, b) => a.name.localeCompare(b.name))
}

/** Discover the native application schema, including installed package models. */
export async function discoverProjectModels(): Promise<DiscoveredModel[]> {
  const { overridesReady } = await import('@stacksjs/config')
  const { listModelSources } = await import('@stacksjs/database/model-sources')
  await overridesReady
  // Listed from the directories alone. Starting the dashboard must not rebuild
  // the migration generator's staging directory, which a generate running
  // beside it may be reading.
  const candidates = (listModelSources() ?? []).filter((model) => {
    const excluded = excludeModels.has(model.name.toLowerCase())
    return !(excluded && model.origin !== 'user')
  })

  const loaded = await Promise.all(
    candidates.map(async model => ({
      model,
      dashboard: await readModelDashboardConfig(model.file),
    })),
  )

  const models: DiscoveredModel[] = []

  for (const { model, dashboard } of loaded) {
    const excluded = excludeModels.has(model.name.toLowerCase())
    if (excluded && !optedInToDashboard(dashboard)) continue

    const id = modelNameToId(model.name)
    models.push({
      name: model.name,
      id,
      icon: dashboard?.icon ?? getModelIcon(model.name),
      category: categorizeModel(model.file, id, model.origin === 'framework' ? undefined : 'userland'),
      dashboard,
    })
  }

  return models.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Manifest row written to `storage/framework/runtime/dashboard/.discovered-models.json`
 * for the web-side sidebar to consume. Includes the per-model `dashboard`
 * config (stacksjs/stacks#1843) so both sidebar builders (the native one
 * here and the HTML one in `defaults/resources/functions/dashboard/sidebar.ts`)
 * see the same data.
 */
export interface DiscoveredModelManifestRow {
  id: string
  name: string
  icon: string
  hasDedicatedPage: boolean
  category: ModelCategory
  dashboard?: DashboardModelOptions
}

/** Build the manifest array for discovered models */
export function buildManifest(models: DiscoveredModel[]): DiscoveredModelManifestRow[] {
  return models.filter(model => model.dashboard?.access !== false).map((m) => {
    const row: DiscoveredModelManifestRow = {
      id: m.id,
      name: m.name,
      icon: m.icon,
      hasDedicatedPage: dedicatedPages.has(m.id),
      category: m.category ?? 'data',
    }
    if (m.dashboard)
      row.dashboard = m.dashboard
    return row
  })
}

/**
 * Write `content` to `file` only when it differs from what is there, and
 * report whether it wrote.
 *
 * The models manifest is regenerated on every boot and is an input of the
 * kept render cache (`renderCachePersist`): rewriting identical bytes moves
 * its mtime, which reads as a change, so every restart would discard every
 * kept page (stacksjs/stacks#3035). Written aside and renamed, so a reader
 * never sees half a file.
 */
export function writeFileIfChanged(file: string, content: string): boolean {
  try {
    if (readFileSync(file, 'utf8') === content)
      return false
  }
  catch { /* not there yet */ }

  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`

  try {
    writeFileSync(temporary, content, { flag: 'wx' })
    renameSync(temporary, file)
  }
  finally {
    if (existsSync(temporary))
      unlinkSync(temporary)
  }

  return true
}

/** Check if a port is available by attempting to listen on it without port sharing and verifying IPv6 loopback is free. */
export async function isPortAvailable(port: number, hostname = '127.0.0.1'): Promise<boolean> {
  try {
    const server = Bun.serve({ hostname, port, reusePort: false, fetch: () => new Response() })
    await server.stop(true)
  }
  catch {
    return false
  }

  if (port > 0 && (hostname === '127.0.0.1' || hostname === 'localhost')) {
    const ipv6Occupied = await new Promise<boolean>((resolve) => {
      const socket = connect({ port, host: '::1' })
      const finish = (connected: boolean): void => {
        clearTimeout(timer)
        try { socket.destroy() }
        catch { /* already gone */ }
        resolve(connected)
      }
      const timer = setTimeout(() => finish(false), 150)
      timer.unref?.()
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
    })
    if (ipv6Occupied)
      return false
  }

  return true
}

/** Find an available port starting from the preferred port (or reserve an ephemeral port when preferred is 0). */
export async function findAvailablePort(preferred: number, maxAttempts = 20, hostname = '127.0.0.1'): Promise<number> {
  if (preferred === 0) {
    const server = Bun.serve({ hostname, port: 0, reusePort: false, fetch: () => new Response() })
    const ephemeral = server.port
    await server.stop(true)
    if (typeof ephemeral === 'number' && ephemeral > 0)
      return ephemeral
  }

  for (let i = 0; i < maxAttempts; i++) {
    const port = preferred + i
    if (await isPortAvailable(port, hostname)) return port
  }

  throw new Error(
    `No available port found in range ${preferred}-${preferred + maxAttempts - 1}. `
    + `Stop an existing server or specify another port with --port or PORT_DASHBOARD.`,
  )
}

/** One TCP connect attempt, resolved as "did it connect within `timeoutMs`". */
function connectsWithin(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' })
    const finish = (connected: boolean): void => {
      clearTimeout(timer)
      try { socket.destroy() }
      catch { /* already gone */ }
      resolve(connected)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Wait for a dev server to accept connections, for at most `maxWait` ms.
 *
 * The probe is a TCP connect, which is the question actually being asked. It
 * used to be `HEAD /`, and on the dashboard that means rendering the index
 * page - roughly eight seconds of STX and ts-css compilation on a cold
 * boot. Worse, the budget was only re-checked between attempts, so one slow
 * response ran unbounded: `maxWait` of 500ms routinely took 11 seconds, all of
 * it before the banner printed, with nothing on screen to explain the wait.
 *
 * The dashboard renders a page when first visited and keeps the render in
 * STX's cache. A readiness check should never trigger a render itself.
 */
export async function waitForServer(port: number, maxWait = 500): Promise<boolean> {
  const deadline = Date.now() + maxWait

  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0)
      return false

    if (await connectsWithin(port, Math.min(remaining, 250)))
      return true

    if (Date.now() >= deadline)
      return false

    await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(deadline - Date.now(), 0))))
  }
}

/**
 * Per-section toggles. Read from the project's `config/dashboard.ts` (when
 * present) and passed through the native sidebar config plus the STX sidebar
 * data builder, so commerce, content, and marketing sections collapse out for
 * projects that do not ship those features. Anything not specified is on.
 *
 * `data` is a per-row toggle map (instead of a single boolean) because the
 * Data section is always relevant — projects just want to hide individual
 * basic rows like Subscribers when they're not running a newsletter, while
 * still seeing their userland models.
 */
export interface DashboardSectionToggles {
  commerce?: boolean
  content?: boolean
  marketing?: boolean
  analytics?: boolean
  management?: boolean
  utilities?: boolean
  library?: boolean
  /**
   * CI tracking row. Lives next to Health under Home. Off by default;
   * projects with multi-org GitHub Actions opt in via `config/dashboard.ts`
   * → `ci.enabled: true` (and listing one or more `ci.orgs`).
   * See stacksjs/stacks#1844 for the surface itself, #1843 for role-gating.
   */
  ci?: boolean
  data?: {
    dashboard?: boolean
    activity?: boolean
    users?: boolean
    teams?: boolean
    subscribers?: boolean
    allModels?: boolean
  }
}

/**
 * Pull `discoveredModels` rows for a given category and turn them into
 * native-sidebar items. The row visually lives under e.g. Commerce, but
 * the URL always points at `/models/<id>` — that's the dashboard's
 * dynamic ORM viewer (see `views/dashboard/models/[model].stx`), and
 * the only catch-all that handles arbitrary model slugs. The `dedicated`
 * skip-set prevents double-listing models that the section already
 * surfaces as a hand-built static row.
 */
/**
 * The section a model surfaces under, after honouring the model's
 * `dashboard.section` override (stacksjs/stacks#1843). When no override
 * is set, falls back to the path-derived category (commerce/, Content/,
 * realtime/, …) → see `categorizeModel`.
 *
 * Returns `undefined` when the model is explicitly disabled — callers
 * should skip the row entirely in that case.
 */
function effectiveCategory(m: DiscoveredModel): ModelCategory | undefined {
  if (m.dashboard?.access === false || m.dashboard?.enabled === false)
    return undefined
  // `dashboard.section` is a superset of `ModelCategory` ('home', 'app',
  // 'utilities', etc.). Narrow when comparing against framework
  // categories; the wider value flows through unchanged for the sidebar
  // builders to handle.
  if (m.dashboard?.section)
    return m.dashboard.section as ModelCategory

  return m.category ?? 'data'
}

function categoryRows(
  baseRoute: string,
  models: DiscoveredModel[],
  category: ModelCategory,
  dedicated: Set<string>,
): Array<{ id: string, label: string, icon: string, url: string, roles?: string[] }> {
  return models
    .filter(m => effectiveCategory(m) === category)
    .filter(m => !dedicatedPages.has(m.id) && !dedicated.has(m.id))
    .map(m => ({
      id: `model-${m.id}`,
      label: m.dashboard?.label ?? capitalCase(plural(m.name)),
      icon: m.icon, // already resolved with dashboard.icon override at scan time
      url: `${baseRoute}/models/${m.id}`,
      // Surface role gate as item metadata. The client-side filter in
      // `useRole()` consumes this to hide rows the viewer can't access.
      ...(m.dashboard?.roles && m.dashboard.roles.length > 0
        ? { roles: [...m.dashboard.roles] }
        : {}),
    }))
}

export interface SidebarItem {
  id: string
  label: string
  icon: string
  url: string
  roles?: string[]
}

export interface SidebarSection {
  id: string
  title: string
  items: SidebarItem[]
}

export interface SidebarConfig {
  sections: SidebarSection[]
  minWidth: number
  maxWidth: number
}

/** Build sidebar config for native sidebar navigation */
export function buildSidebarConfig(
  baseRoute: string,
  discoveredModels: DiscoveredModel[],
  toggles: DashboardSectionToggles = {},
): SidebarConfig {
  // Default every section on; the `?? true` lets the user turn one off
  // by setting it to `false` in `config/dashboard.ts`.
  const enabled = {
    library: toggles.library ?? true,
    content: toggles.content ?? true,
    commerce: toggles.commerce ?? true,
    marketing: toggles.marketing ?? true,
    analytics: toggles.analytics ?? true,
    management: toggles.management ?? true,
    utilities: toggles.utilities ?? true,
  }
  const dataRow = {
    dashboard: toggles.data?.dashboard ?? true,
    activity: toggles.data?.activity ?? true,
    users: toggles.data?.users ?? true,
    teams: toggles.data?.teams ?? true,
    subscribers: toggles.data?.subscribers ?? true,
    allModels: toggles.data?.allModels ?? true,
  }

  // Sidebar item shape carries optional `roles` for client-side filtering
  // when a model's `dashboard.roles` opts into role-gating
  // (stacksjs/stacks#1843). Pre-built static rows leave it undefined so
  // they remain visible to everyone.
  const sections: SidebarSection[] = []

  const homeItems = [
    { id: 'home', label: 'Dashboard', icon: 'house.fill', url: `${baseRoute}/` },
    { id: 'dependencies', label: 'Dependencies', icon: 'shippingbox.fill', url: `${baseRoute}/dependencies` },
    { id: 'health', label: 'Health', icon: 'heart.text.square.fill', url: `${baseRoute}/health` },
  ]
  // CI tracking sits under Home next to Health — both are infra-status
  // surfaces. Opt-in via `config/dashboard.ts:ci.enabled`. The page
  // itself applies a role check via `useRole()` (#1843 stub) so the
  // server-side toggle and the in-page check stay in sync.
  if (toggles.ci)
    homeItems.push({ id: 'ci', label: 'CI', icon: 'checkmark.seal.fill', url: `${baseRoute}/ci` })

  sections.push({
    id: 'home',
    title: 'Home',
    items: homeItems,
  })

  if (enabled.library) {
    sections.push({
      id: 'library',
      title: 'Library',
      // Library views live at the project root (`/functions`, `/packages`).
      // The historical `/library/*` URLs in the sidebar 404'd; `/components`
      // path collides with the STX components dir and has no dashboard page.
      items: [
        { id: 'functions', label: 'Functions', icon: 'function', url: `${baseRoute}/functions` },
        { id: 'packages', label: 'Packages', icon: 'shippingbox.fill', url: `${baseRoute}/packages` },
      ],
    })
  }

  if (enabled.content) {
    sections.push({
      id: 'content',
      title: 'Content',
      items: [
        { id: 'content-dashboard', label: 'Dashboard', icon: 'gauge.with.dots.needle.33percent', url: `${baseRoute}/content/dashboard` },
        { id: 'files', label: 'Files', icon: 'folder.fill', url: `${baseRoute}/content/files` },
        { id: 'pages', label: 'Pages', icon: 'doc.fill', url: `${baseRoute}/content/pages` },
        { id: 'posts', label: 'Posts', icon: 'text.bubble.fill', url: `${baseRoute}/content/posts` },
        { id: 'categories', label: 'Categories', icon: 'tag.fill', url: `${baseRoute}/content/categories` },
        { id: 'tags', label: 'Tags', icon: 'tag', url: `${baseRoute}/content/tags` },
        { id: 'comments', label: 'Comments', icon: 'bubble.left.fill', url: `${baseRoute}/content/comments` },
        { id: 'authors', label: 'Authors', icon: 'person.text.rectangle.fill', url: `${baseRoute}/content/authors` },
        { id: 'seo', label: 'SEO', icon: 'magnifyingglass', url: `${baseRoute}/content/seo` },
        // Userland/framework `Content/` models without a dedicated page get a
        // dynamic row appended here instead of polluting Data.
        ...categoryRows(baseRoute, discoveredModels, 'content', new Set([
          'page', 'post', 'category', 'tag', 'comment', 'author',
        ])),
      ],
    })
  }

  sections.push({
    id: 'app',
    title: 'App',
    // Every page is at a flat root path (`/jobs`, `/queue`, `/inbox`, etc.).
    // The historical `/app/*` prefix never matched a real file. Notifications
    // resolves to the dashboard variant under `/notifications/dashboard`.
    items: [
      { id: 'deployments', label: 'Deployments', icon: 'rocket.fill', url: `${baseRoute}/deployments` },
      { id: 'requests', label: 'Requests', icon: 'arrow.left.arrow.right', url: `${baseRoute}/requests` },
      { id: 'realtime', label: 'Realtime', icon: 'link', url: `${baseRoute}/realtime` },
      { id: 'actions', label: 'Actions', icon: 'bolt.fill', url: `${baseRoute}/actions` },
      { id: 'commands', label: 'Commands', icon: 'terminal.fill', url: `${baseRoute}/commands` },
      { id: 'search-engine', label: 'Search Engine', icon: 'magnifyingglass', url: `${baseRoute}/search-engine` },
      { id: 'queue', label: 'Queue', icon: 'list.bullet.rectangle.fill', url: `${baseRoute}/queue` },
      { id: 'jobs', label: 'Jobs', icon: 'briefcase.fill', url: `${baseRoute}/jobs` },
      { id: 'inbox', label: 'Inbox', icon: 'tray.full.fill', url: `${baseRoute}/inbox` },
      { id: 'queries', label: 'Queries', icon: 'magnifyingglass.circle.fill', url: `${baseRoute}/queries` },
      { id: 'notifications', label: 'Notifications', icon: 'bell.fill', url: `${baseRoute}/notifications/dashboard` },
      ...categoryRows(baseRoute, discoveredModels, 'system', new Set()),
    ],
  })

  // Data section: configurable basic rows + ALL userland models + any
  // root-level framework `data` models (category = 'data' or undefined).
  // Each basic row honours `config/dashboard.ts` → `sections.data.<row>`
  // so projects can hide what they don't use (e.g. set `subscribers:
  // false` if there's no newsletter). Commerce/content/marketing models
  // never leak in here; they live under their own sections.
  //
  // The "All Models" row points at /models (the overview page that lists
  // every model with live counts). Per-model rows point at /models/<id>
  // (the dynamic ORM viewer).
  const dataItems: SidebarItem[] = []
  if (dataRow.dashboard)
    dataItems.push({ id: 'data-dashboard', label: 'Dashboard', icon: 'gauge.with.dots.needle.33percent', url: `${baseRoute}/data/dashboard` })
  if (dataRow.activity)
    dataItems.push({ id: 'activity', label: 'Activity', icon: 'waveform.path.ecg', url: `${baseRoute}/data/activity` })
  if (dataRow.users)
    dataItems.push({ id: 'users', label: 'Users', icon: 'person.crop.circle.fill', url: `${baseRoute}/data/users` })
  if (dataRow.teams)
    dataItems.push({ id: 'teams', label: 'Teams', icon: 'person.3.fill', url: `${baseRoute}/data/teams` })
  if (dataRow.subscribers)
    dataItems.push({ id: 'subscribers', label: 'Subscribers', icon: 'envelope.fill', url: `${baseRoute}/data/subscribers` })
  if (dataRow.allModels)
    dataItems.push({ id: 'data-models', label: 'All Models', icon: 'square.grid.2x2.fill', url: `${baseRoute}/models` })

  // Always show every userland + root-level data model. The dedicatedPages
  // skip-set keeps `users`, `teams`, `subscribers`, `activity` from
  // appearing twice when the project also uses the basic rows above.
  // `effectiveCategory` filters out `dashboard.enabled === false` (returns
  // undefined) and respects `dashboard.section` overrides — a userland
  // model with `dashboard.section: 'commerce'` won't double-list here.
  const dynamicRows: SidebarItem[] = discoveredModels
    .filter((m) => {
      const eff = effectiveCategory(m)
      return eff === 'userland' || eff === 'data'
    })
    .filter(m => !dedicatedPages.has(m.id))
    .map(model => ({
      id: `model-${model.id}`,
      label: model.dashboard?.label ?? capitalCase(plural(model.name)),
      icon: model.icon,
      url: `${baseRoute}/models/${model.id}`,
      ...(model.dashboard?.roles && model.dashboard.roles.length > 0
        ? { roles: [...model.dashboard.roles] }
        : {}),
    }))

  sections.push({
    id: 'data',
    title: 'Data',
    items: [...dataItems, ...dynamicRows],
  })

  if (enabled.commerce) {
    sections.push({
      id: 'commerce',
      title: 'Commerce',
      items: [
        { id: 'commerce-dashboard', label: 'Dashboard', icon: 'gauge.with.dots.needle.33percent', url: `${baseRoute}/commerce/dashboard` },
        { id: 'customers', label: 'Customers', icon: 'person.crop.circle.fill', url: `${baseRoute}/commerce/customers` },
        { id: 'orders', label: 'Orders', icon: 'list.clipboard.fill', url: `${baseRoute}/commerce/orders` },
        { id: 'products', label: 'Products', icon: 'cube.box.fill', url: `${baseRoute}/commerce/products` },
        { id: 'coupons', label: 'Coupons', icon: 'ticket.fill', url: `${baseRoute}/commerce/coupons` },
        { id: 'discounts', label: 'Discounts', icon: 'tag.fill', url: `${baseRoute}/commerce/discounts` },
        { id: 'upsells', label: 'Upsells', icon: 'bolt.fill', url: `${baseRoute}/commerce/upsells` },
        { id: 'gift-cards', label: 'Gift Cards', icon: 'giftcard.fill', url: `${baseRoute}/commerce/gift-cards` },
        { id: 'payments', label: 'Payments', icon: 'creditcard.fill', url: `${baseRoute}/commerce/payments` },
        { id: 'delivery', label: 'Delivery', icon: 'truck.box.fill', url: `${baseRoute}/commerce/delivery` },
        { id: 'taxes', label: 'Taxes', icon: 'percent', url: `${baseRoute}/commerce/taxes` },
        ...categoryRows(baseRoute, discoveredModels, 'commerce', new Set([
          'customer', 'order', 'product', 'coupon', 'discount', 'post-purchase-offer', 'post-purchase-offer-response',
          'gift-card', 'payment', 'review', 'category',
        ])),
      ],
    })
  }

  if (enabled.marketing) {
    sections.push({
      id: 'marketing',
      title: 'Marketing',
      items: [
        { id: 'lists', label: 'Lists', icon: 'list.bullet', url: `${baseRoute}/marketing/lists` },
        { id: 'social-posts', label: 'Social Posts', icon: 'clock.fill', url: `${baseRoute}/marketing/social-posts` },
        { id: 'campaigns', label: 'Campaigns', icon: 'megaphone.fill', url: `${baseRoute}/marketing/campaigns` },
        { id: 'marketing-reviews', label: 'Reviews', icon: 'star.fill', url: `${baseRoute}/marketing/reviews` },
        ...categoryRows(baseRoute, discoveredModels, 'marketing', new Set(['campaign'])),
      ],
    })
  }

  if (enabled.analytics) {
    sections.push({
      id: 'analytics',
      title: 'Analytics',
      // Commerce sub-pages live under `analytics/commerce/{web,sales}.stx`;
      // bare `/analytics/commerce` had no view file.
      items: [
        { id: 'analytics-web', label: 'Web', icon: 'globe', url: `${baseRoute}/analytics/web` },
        { id: 'analytics-blog', label: 'Blog', icon: 'doc.text.fill', url: `${baseRoute}/analytics/blog` },
        { id: 'analytics-commerce', label: 'Commerce', icon: 'cart.fill', url: `${baseRoute}/analytics/commerce/web` },
        { id: 'analytics-marketing', label: 'Marketing', icon: 'megaphone.fill', url: `${baseRoute}/analytics/marketing` },
      ],
    })
  }

  // Management views: every page is at a flat root path; only `permissions`
  // lives under `/management/`. The historical `/management/<x>` URLs were
  // uniformly 404s.
  if (enabled.management) {
    sections.push({
      id: 'management',
      title: 'Management',
      items: [
        { id: 'cloud', label: 'Cloud', icon: 'cloud.fill', url: `${baseRoute}/cloud` },
        { id: 'servers', label: 'Servers', icon: 'server.rack', url: `${baseRoute}/servers` },
        { id: 'serverless', label: 'Serverless', icon: 'bolt.horizontal.circle.fill', url: `${baseRoute}/serverless` },
        { id: 'dns', label: 'DNS', icon: 'network', url: `${baseRoute}/dns` },
        { id: 'mailboxes', label: 'Mailboxes', icon: 'tray.full.fill', url: `${baseRoute}/mailboxes` },
        { id: 'logs', label: 'Logs', icon: 'list.bullet.rectangle.portrait.fill', url: `${baseRoute}/logs` },
        // Kanban surface (stacksjs/stacks#1846). Lives under Management
        // as a dev-mode project tool, alongside infra surfaces. The
        // page itself role-gates via useRole().isDev() — sidebar item
        // metadata mirrors the page check so the row hides for
        // client-role viewers too.
        { id: 'kanban', label: 'Kanban', icon: 'rectangle.stack.fill', url: `${baseRoute}/kanban`, roles: ['admin', 'dev'] },
      ],
    })
  }

  if (enabled.utilities) {
    sections.push({
      id: 'utilities',
      title: 'Utilities',
      items: [
        { id: 'buddy', label: 'AI Buddy', icon: 'bubble.left.and.bubble.right.fill', url: `${baseRoute}/buddy` },
        { id: 'access-tokens', label: 'Access Tokens', icon: 'key.horizontal.fill', url: `${baseRoute}/access-tokens` },
        { id: 'settings', label: 'Settings', icon: 'gear', url: `${baseRoute}/settings` },
      ],
    })
  }

  return {
    sections,
    minWidth: 200,
    maxWidth: 280,
  }
}

/**
 * Remove persisted STX render-cache entries whose full HTML document contains
 * utility classes yet lacks generated CSS (`data-css="generated"`).
 *
 * Cold-start concurrent requests can race `@stacksjs/stx`'s lazy CSS engine
 * loader and persist an unstyled full-page shell that `readRenderCache()`
 * never invalidates because it sees zero CSS asset links. Pruning those
 * entries on startup recovers any poisoned cache automatically.
 */
export function pruneCsslessRenderCacheEntries(cacheDir: string): number {
  if (!cacheDir || !existsSync(cacheDir))
    return 0

  let pruned = 0
  let entries: string[]

  try {
    entries = readdirSync(cacheDir)
  }
  catch {
    return 0
  }

  for (const name of entries) {
    if (!name.endsWith('.json'))
      continue

    const filePath = path.join(cacheDir, name)

    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { html?: unknown, entry?: { html?: unknown } }
      const html = typeof parsed?.html === 'string'
        ? parsed.html
        : (typeof parsed?.entry?.html === 'string' ? parsed.entry.html : '')
      if (!html)
        continue

      const isFullDocument = /<!doctype\s+html|<html[\s>]/i.test(html)
      const hasClasses = /\bclass="/i.test(html)
      const hasGeneratedCss = /data-css=(?:"generated"|'generated')/i.test(html)

      if (isFullDocument && hasClasses && !hasGeneratedCss) {
        unlinkSync(filePath)
        pruned++
      }
    }
    catch {
      // Leave unreadable or concurrently rewritten files alone.
    }
  }

  return pruned
}
