/**
 * Localized notification templates: a catalog of named messages, each with
 * its copy in every language the app speaks and the email's button, rendered
 * into the `{ subject, body, action }` that `notify()` sends.
 *
 * ```ts
 * import { accountNotificationTemplates, createNotificationTemplates, defineNotificationTemplates } from '@stacksjs/notifications/templates'
 *
 * const templates = createNotificationTemplates({
 *   ...accountNotificationTemplates(),
 *   ...defineNotificationTemplates({
 *     class_booked: {
 *       copy: {
 *         en: { subject: 'You’re booked', body: 'See you at {{class_name}} on {{date}}.' },
 *         de: { subject: 'Du bist gebucht', body: 'Bis {{date}} bei {{class_name}}.' },
 *       },
 *       action: { path: '/schedule', label: { en: 'View your schedule', de: 'Zum Stundenplan' } },
 *     },
 *   }),
 * }, { baseUrl: 'https://example.com' })
 *
 * templates.render('class_booked', { class_name: 'Strength', date: '2026-07-20' }, 'de')
 * ```
 *
 * `{{name}}` in a subject, body or button path is replaced by that variable
 * (a missing one by nothing). A button whose path needs a variable that was
 * not given is left out rather than sent half-built. A path that renders to an
 * absolute URL is used as it is; any other is joined to `baseUrl`.
 *
 * Pure and browser-safe: no database, config or mail imports.
 */

export {
  accountNotificationTemplates,
  type AccountNotificationPaths,
  type AccountNotificationTemplateName,
} from './template-catalogs/account'
export {
  commerceNotificationTemplates,
  type CommerceNotificationPaths,
  type CommerceNotificationTemplateName,
} from './template-catalogs/commerce'
export {
  subscriptionNotificationTemplates,
  type SubscriptionNotificationPaths,
  type SubscriptionNotificationTemplateName,
} from './template-catalogs/subscription'

/** One language's copy of a message. */
export interface NotificationTemplateCopy {
  subject: string
  body: string
}

/** The email's button: where it leads (a path or URL) and its label per language. */
export interface NotificationTemplateAction {
  path: string
  label: Record<string, string>
}

/** A named message: its copy per language and, optionally, a button. */
export interface NotificationTemplateDefinition {
  copy: Record<string, NotificationTemplateCopy>
  action?: NotificationTemplateAction
}

/** What a template renders to: the payload `notify()` takes. */
export interface RenderedNotificationTemplate {
  subject: string
  body: string
  /** Absent when the template has no button, or its link needs a variable that was not given. */
  action?: { label: string, url: string }
}

export interface RenderNotificationTemplateOptions {
  /** The recipient's language. `de-AT` falls back to `de`, then to `fallbackLocale`. */
  locale?: string | null
  /** Used when the template has no copy in `locale`. Defaults to `en`. */
  fallbackLocale?: string
  /** Joined to a relative button path, without a trailing slash. */
  baseUrl?: string
}

export type NotificationTemplateVariables = Record<string, unknown>

const PLACEHOLDER = /\{\{\s*([a-z0-9_]+)\s*\}\}/gi

/**
 * Declare a catalog. Returns it unchanged; the point is the checked shape and
 * the literal names, so `render('nmae')` is a type error.
 */
export function defineNotificationTemplates<const T extends Record<string, NotificationTemplateDefinition>>(templates: T): T {
  return templates
}

/** Replace every `{{name}}` with that variable; a missing or null one becomes empty. */
export function interpolateNotificationText(text: string, variables: NotificationTemplateVariables = {}): string {
  return text.replace(PLACEHOLDER, (_, key: string) => {
    if (!Object.hasOwn(variables, key)) return ''

    const value = variables[key]
    return value == null ? '' : String(value)
  })
}

/** The variables a text refers to, in order of first use. */
export function notificationTemplateVariables(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map(match => match[1]!))]
}

/** The language a template is rendered in: exact, then the base language, then the fallback, then its first. */
export function resolveNotificationLocale(available: readonly string[], locale?: string | null, fallbackLocale = 'en'): string {
  const wanted = String(locale || '').trim()

  if (wanted) {
    if (available.includes(wanted))
      return wanted

    const normalizedWanted = wanted.replace(/_/g, '-').toLowerCase()
    const ciMatch = available.find(candidate => candidate.replace(/_/g, '-').toLowerCase() === normalizedWanted)
    if (ciMatch)
      return ciMatch
  }

  const base = wanted.split(/[-_]/)[0]?.toLowerCase()

  if (base) {
    const baseMatch = available.find(candidate => candidate.toLowerCase() === base)
    if (baseMatch)
      return baseMatch
  }

  if (available.includes(fallbackLocale))
    return fallbackLocale

  const first = available[0]
  if (!first)
    throw new Error('A notification template needs copy in at least one language')

  return first
}

const SINGLE_PLACEHOLDER_PATH = /^\{\{\s*([a-z0-9_]+)\s*\}\}$/i

function interpolateNotificationPath(template: string, variables: NotificationTemplateVariables): string {
  const trimmed = template.trim()
  const single = SINGLE_PLACEHOLDER_PATH.exec(trimmed)

  if (single) {
    const key = single[1]!
    const raw = Object.hasOwn(variables, key) && variables[key] != null ? String(variables[key]).trim() : ''

    if (/^https?:\/\//i.test(raw)) {
      // Explicit full-URL placeholder (e.g. `{{set_password_url}}`): validate as a clean http(s) URL.
      const parsed = new URL(raw)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        throw new Error('[notifications] Notification action URL must use http:// or https://')

      return parsed.toString()
    }

    if (raw.startsWith('//') || raw.startsWith('\\') || /^[a-z][a-z0-9+.-]*:/i.test(raw))
      throw new Error('[notifications] Notification action URL must use http:// or https://')

    return raw
  }

  return template.replace(PLACEHOLDER, (_match, key: string) => {
    if (!Object.hasOwn(variables, key)) return ''

    const value = variables[key]
    if (value === undefined || value === null)
      return ''

    return encodeURIComponent(String(value))
  })
}

function joinUrl(baseUrl: string | undefined, path: string): string {
  const trimmed = path.trim()
  // Reject protocol-relative (`//evil.com`), backslash (`\\evil.com`), and non-http(s) schemes (`javascript:`, `data:`)
  if (trimmed.startsWith('//') || trimmed.startsWith('\\'))
    throw new Error('[notifications] Notification action path must not be protocol-relative')

  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    if (!/^https?:\/\//i.test(trimmed))
      throw new Error('[notifications] Notification action URL must use http:// or https://')

    return trimmed
  }

  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!trimmed)
    return base

  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`

  if (base) {
    try {
      const baseParsed = new URL(base)
      const resolved = new URL(normalized, `${baseParsed.origin}/`)
      if (resolved.origin !== baseParsed.origin)
        throw new Error('[notifications] Notification action path escaped baseUrl origin')

      return `${base}${normalized}`
    }
    catch (err) {
      if (err instanceof Error && err.message.startsWith('[notifications]'))
        throw err
    }
  }

  return `${base}${normalized}`
}

/** Render one template definition for one recipient. */
export function renderNotificationTemplate(
  definition: NotificationTemplateDefinition,
  variables: NotificationTemplateVariables = {},
  options: RenderNotificationTemplateOptions = {},
): RenderedNotificationTemplate {
  const fallbackLocale = options.fallbackLocale || 'en'
  const language = resolveNotificationLocale(Object.keys(definition.copy), options.locale, fallbackLocale)
  const copy = definition.copy[language]!
  const rendered: RenderedNotificationTemplate = {
    subject: interpolateNotificationText(copy.subject, variables),
    body: interpolateNotificationText(copy.body, variables),
  }
  const action = definition.action

  if (action) {
    const missing = notificationTemplateVariables(action.path).some(key => variables[key] == null || variables[key] === '')
    const label = action.label[language] ?? action.label[fallbackLocale] ?? Object.values(action.label)[0]

    if (!missing && label) {
      // Encode interpolated variables inside action.path so user-supplied values
      // cannot inject `..`, `//evil.com`, or arbitrary URL schemes.
      const encodedPath = interpolateNotificationPath(action.path, variables)
      rendered.action = { label, url: joinUrl(options.baseUrl, encodedPath) }
    }
  }

  return rendered
}

export interface NotificationTemplateCatalogOptions {
  /** The app's URL, or a function read at render time (so a changed env is picked up). */
  baseUrl?: string | (() => string)
  /** Defaults to `en`. */
  fallbackLocale?: string
}

export interface NotificationTemplateCatalog<T extends Record<string, NotificationTemplateDefinition>> {
  /** The catalog as declared. */
  readonly templates: T
  /** Every template name, for validating input. */
  readonly names: Array<keyof T & string>
  has: (name: string) => name is keyof T & string
  render: (name: keyof T & string, variables?: NotificationTemplateVariables, locale?: string | null) => RenderedNotificationTemplate
}

/** A catalog bound to the app's URL and fallback language. */
export function createNotificationTemplates<const T extends Record<string, NotificationTemplateDefinition>>(
  templates: T,
  options: NotificationTemplateCatalogOptions = {},
): NotificationTemplateCatalog<T> {
  const names = Object.keys(templates) as Array<keyof T & string>
  const baseUrl = () => (typeof options.baseUrl === 'function' ? options.baseUrl() : options.baseUrl)
  return {
    templates,
    names,
    has: (name: string): name is keyof T & string => Object.hasOwn(templates, name),
    render(name, variables = {}, locale) {
      const definition = templates[name]
      if (!definition)
        throw new Error(`Unknown notification template "${String(name)}"`)

      return renderNotificationTemplate(definition, variables, { locale, fallbackLocale: options.fallbackLocale, baseUrl: baseUrl() })
    },
  }
}
