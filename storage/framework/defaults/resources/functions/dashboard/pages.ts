/**
 * The pages an app's admin panel is made of, when it names them.
 *
 * `config/dashboard.ts` may list them:
 *
 * ```ts
 * pages: ['/models/inquiry', '/content/blog', { href: '/data/subscribers', label: 'Mailing list' }]
 * ```
 *
 * The panel is then those pages, a home page about them and the viewer's own
 * account, and nothing else the framework ships is shown or served. The
 * sections (`sections.library` and the rest) are the opposite tool: they take
 * away from a panel that starts with everything.
 *
 * Free of `@stacksjs/*` imports, like `./toggles`: both page servers, the
 * sidebar and the model API read it.
 */

/** One listed page, once read. */
export interface DashboardPage {
  /** The page's path, without a trailing slash: `/models/inquiry`. */
  href: string
  /** What the sidebar calls it, when the app says. */
  label?: string
  labelKey?: string
  icon?: string
  roles?: string[]
}

/**
 * What stays whatever an app lists: signing in and out of the panel, and the
 * viewer's own account. `/` is the home page and matches only itself.
 */
const STANDING_PAGES = [
  '/',
  '/login',
  '/register',
  '/setup',
  '/forgot-password',
  '/password',
  '/two-factor',
  '/privacy',
  '/terms',
  '/settings/account',
  '/settings/appearance',
  // The hub of a sidebar section. It answers only for one that has rows.
  '/sections',
] as const

/** Pages under `/data` that are a model's list by another address. */
const MODEL_PAGES: Record<string, string> = {
  '/data/activity': 'activity',
  '/data/subscribers': 'subscriber',
  '/data/teams': 'team',
  '/data/users': 'user',
}

export function dashboardPagePath(path: string): string {
  return path.split(/[?#]/, 1)[0]?.replace(/\/+$/, '') || '/'
}

/** The listed pages in order, or null when the app lists none. */
export function resolveDashboardPages(value: unknown): DashboardPage[] | null {
  const pages = value && typeof value === 'object' ? (value as { pages?: unknown }).pages : undefined
  if (pages === undefined || pages === null)
    return null
  if (!Array.isArray(pages))
    throw new TypeError('dashboard config pages must be an array of paths')

  const seen = new Set<string>()
  const resolved: DashboardPage[] = []

  for (const [index, entry] of pages.entries()) {
    const label = `dashboard config pages[${index}]`
    const page = typeof entry === 'string' ? { href: entry } : entry as Record<string, unknown> | null
    if (!page || typeof page !== 'object' || typeof page.href !== 'string' || !page.href.startsWith('/') || page.href.startsWith('//'))
      throw new TypeError(`${label} must be a path that starts with "/", or an object with one as its href`)

    const href = dashboardPagePath(page.href)
    if (href === '/' || seen.has(href))
      continue

    seen.add(href)
    resolved.push({
      href,
      ...(typeof page.label === 'string' && page.label ? { label: page.label } : {}),
      ...(typeof page.labelKey === 'string' && page.labelKey ? { labelKey: page.labelKey } : {}),
      ...(typeof page.icon === 'string' && page.icon ? { icon: page.icon } : {}),
      ...(Array.isArray(page.roles) && page.roles.length ? { roles: page.roles.map(String) } : {}),
    })
  }

  return resolved
}

/** Whether an address is a listed page, something under one, or a page every panel keeps. */
export function listsDashboardPage(path: string, pages: readonly string[]): boolean {
  const pathname = dashboardPagePath(path)
  return [...STANDING_PAGES, ...pages].some(page => pathname === page || (page !== '/' && pathname.startsWith(`${page}/`)))
}

/**
 * Whether a view file answers for a listed page. Its route may hold
 * parameters: `/models/[model]/[id]` is what draws `/models/inquiry/4`, so
 * listing `/models/inquiry` keeps it.
 */
export function matchesListedView(route: string, pages: readonly string[]): boolean {
  const view = route.split('/').filter(Boolean)
  return [...STANDING_PAGES, ...pages].some((page) => {
    const listed = page.split('/').filter(Boolean)
    if (!listed.length)
      return !view.length

    return view.length >= listed.length && listed.every((segment, index) => view[index] === segment || /^\[.+\]$/.test(view[index]!))
  })
}

/** The model a page lists, by its slug, or undefined for a page that is not a model's. */
export function dashboardPageModel(href: string): string | undefined {
  const pathname = dashboardPagePath(href)
  return MODEL_PAGES[pathname] ?? /^\/models\/([^/]+)$/.exec(pathname)?.[1]
}

/** `SubscriberEmail` is listed as `/models/subscriber-email`. */
export function dashboardModelSlug(name: string): string {
  return name.replace(/([A-Z])/g, '-$1').toLowerCase().replace(/^-/, '')
}

/** Whether the panel has a page for this model. Always true for an app that lists no pages. */
export function listsDashboardModel(name: string, pages: readonly Pick<DashboardPage, 'href'>[] | null): boolean {
  if (!pages)
    return true

  const slug = dashboardModelSlug(name)
  return pages.some(({ href }) => href === '/models' || dashboardPageModel(href) === slug)
}
