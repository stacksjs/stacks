import { config } from '@stacksjs/config'
import { parseDashboardTheme } from '../../../views/dashboard/composables/dashboard-themes'

/** What the panel shows of the app's own brand (`dashboard.brand`). */
export interface DashboardBrandIdentity {
  /** Whether the app set any of it. The framework's own look stays otherwise. */
  custom: boolean
  name: string
  /** An image in `public/`, drawn in place of the name on a light ground. */
  logo: string
  /** The same for a dark ground. The light one when the app gives only that. */
  logoDark: string
}

const PANEL_NAME = 'Stacks Admin Panel'

/**
 * Make the app's theme known to the theme code on this side of the wire, and
 * return the script that does the same in the browser. Empty without one.
 *
 * Throws for a theme that is not one: the panel would otherwise come up in the
 * framework's colors with nothing said.
 */
export function installBrandTheme(settings: { brand?: unknown } | undefined = config.dashboard): string {
  const theme = settings?.brand && typeof settings.brand === 'object' ? (settings.brand as { theme?: unknown }).theme : undefined

  if (theme === undefined) {
    Reflect.deleteProperty(globalThis, '__stacksDashboardTheme')
    return ''
  }

  let parsed

  try {
    parsed = parseDashboardTheme(theme)
  }
  catch (error) {
    throw new TypeError(`config/dashboard.ts brand.theme: ${error instanceof Error ? error.message : String(error)}`)
  }

  Object.assign(globalThis, { __stacksDashboardTheme: parsed })
  return `globalThis.__stacksDashboardTheme=${JSON.stringify(parsed)};`
}

/**
 * A page with the app's name in its title, in place of the framework's.
 *
 * `page` is what a listed page is called in the sidebar, and then the whole
 * title is that and the name: the view behind `/models/inquiry` is every
 * model's, so its own title cannot say which.
 */
export function brandDashboardTitle(response: Response, name: string = dashboardBrand().name, page?: string): Response {
  if (name === PANEL_NAME && !page)
    return response

  let title = ''
  return new HTMLRewriter().on('title', {
    text(chunk) {
      title += chunk.text
      if (!chunk.lastInTextNode)
        chunk.remove()
      else if (page)
        chunk.replace(`${page} - ${name}`, { html: false })
      else
        chunk.replace(title.replace(PANEL_NAME, () => name), { html: false })
    },
  }).transform(response)
}

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

export function dashboardBrand(settings: { brand?: unknown } | undefined = config.dashboard, appName: unknown = config.app?.name): DashboardBrandIdentity {
  const brand = settings?.brand && typeof settings.brand === 'object' ? settings.brand as Record<string, unknown> : undefined
  const logo = text(brand?.logo)
  return {
    custom: brand !== undefined,
    name: text(brand?.name) || (brand ? text(appName) : '') || PANEL_NAME,
    logo: logo || text(brand?.logoDark),
    logoDark: text(brand?.logoDark) || logo,
  }
}
