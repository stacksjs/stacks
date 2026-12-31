import type { EmailTemplateReference } from './mailable'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { fs } from '@stacksjs/storage'
import { defaultsResourcesPath, projectPath, resolveModulePath, resourcesPath, storagePath } from '@stacksjs/path'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { inlineCss, shouldInlineByDefault } from './css-inliner'

export interface TemplateResult {
  html: string
  text: string
}

/**
 * Marker wrapper for variable values that contain pre-rendered HTML and
 * should NOT be escaped during {@link replaceVariables}. Constructed via
 * the {@link safe} helper.
 *
 * Anything that isn't a `SafeHtml` instance (or `safe`-marked) is treated
 * as untrusted text and runs through HTML escaping — this is the M-1
 * fix for stacksjs/stacks#1871 (template XSS via unescaped variable
 * interpolation).
 */
export class SafeHtml {
  readonly __safeHtml = true as const
  constructor(public readonly value: string) {}
}

/**
 * Mark a string as pre-rendered HTML so {@link replaceVariables} splices
 * it in verbatim instead of escaping. Use ONLY for content that you
 * authored (or that came from a trusted renderer like the framework's
 * own layout-slot resolution) — never for user input.
 *
 * @example
 * ```ts
 * mail.send({
 *   template: 'invoice',
 *   variables: {
 *     // User-supplied — escaped automatically (good)
 *     userName: req.input('name'),
 *     // Pre-rendered HTML you built yourself — opt out of escaping
 *     invoiceTable: safe(renderInvoiceTable(rows)),
 *   },
 * })
 * ```
 */
export function safe(html: string): SafeHtml {
  return new SafeHtml(html)
}

/** A single value a template can print. */
export type TemplateScalar = string | number | boolean | undefined | null | SafeHtml

/**
 * Allowed types for email template variable values.
 *
 * Lists and records are for `.stx` templates, which receive the variables as
 * props and can `@foreach` over a list of rows (a digest's top pages, an
 * order's line items). The type used to stop at scalars, so a caller passing
 * the rows its own `.stx` template loops over had to cast them past it.
 *
 * A plain `.html` template has only `{{ name }}` substitution and nothing to
 * iterate with, so a list or record there renders as empty rather than as
 * `[object Object]`.
 */
export type TemplateVariableValue =
  | TemplateScalar
  | readonly TemplateVariableValue[]
  | { readonly [key: string]: TemplateVariableValue }

/** Map of variable names to their values for template replacement */
export type TemplateVariables = Record<string, TemplateVariableValue>

export interface TemplateOptions {
  /** Template variables to replace */
  variables?: TemplateVariables
  /** Layout to wrap the template in (default: 'base', ignored for .stx templates) */
  layout?: string | false
  /** Subject line for the email */
  subject?: string
  /**
   * Run the CSS inliner over the rendered HTML before returning.
   * Defaults to ON when `APP_ENV` / `NODE_ENV` is `production`,
   * OFF in dev so previews show the un-mutated stx output. Pass
   * `inline: true` from a one-off send to force inlining outside
   * prod (useful for staging-deploy email QA).
   *
   * stacksjs/stacks#1902 (B2).
   */
  inline?: boolean
}

function normalizeEmailUrl(raw: unknown): string {
  if (typeof raw !== 'string')
    return ''

  const trimmed = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed || trimmed.startsWith('//') || /[\u0000-\u001F\u007F\\]/.test(trimmed))
    return ''

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)

  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase()
    if (scheme !== 'http' && scheme !== 'https' && !/^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(trimmed))
      return ''
  }

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  return withScheme.replace(/\/+$/, '')
}

function emailSiteOrigin(rawUrl: unknown): string {
  const normalized = normalizeEmailUrl(rawUrl)
  if (!normalized)
    return ''

  return /^https?:\/\/[^/?#]+/i.exec(normalized)?.[0] || normalized
}

function isRasterIconUrl(url: string): boolean {
  return !/\.svg(?:[?#]|$)/i.test(url)
}

function resolveBrandIconUrl(appUrl: unknown, explicitIconUrl: unknown, appName: unknown): string {
  const origin = emailSiteOrigin(appUrl)

  if (typeof explicitIconUrl === 'string' && explicitIconUrl.trim()) {
    const raw = explicitIconUrl.trim()

    if (raw.startsWith('/') && !raw.startsWith('//')) {
      const candidate = origin ? `${origin}${raw}` : ''
      return candidate && isRasterIconUrl(candidate) ? candidate : ''
    }

    const normalized = normalizeEmailUrl(raw)
    return normalized && isRasterIconUrl(normalized) ? normalized : ''
  }

  if (!origin)
    return ''

  const isHqBrand = typeof appName === 'string' && /^.+HQ$/.test(appName.trim())
  if (isHqBrand || fs.existsSync(projectPath('public/email-mark.png')))
    return `${origin}/email-mark.png`

  return ''
}

/**
 * Get default template variables from config
 */
function getDefaultVariables(): TemplateVariables {
  const primaryColor = config.app.primaryColor || '#3b82f6'

  return {
    appName: config.app.name || 'Stacks',
    appUrl: normalizeEmailUrl(config.app.url) || 'https://localhost',
    primaryColor,
    primaryColorDark: darkenColor(primaryColor, 15),
    year: new Date().getFullYear(),
  }
}

/**
 * Darken a hex color by a percentage
 */
function darkenColor(hex: string, percent: number): string {
  const num = Number.parseInt(hex.replace('#', ''), 16)
  const amt = Math.round(2.55 * percent)
  const R = Math.max(0, (num >> 16) - amt)
  const G = Math.max(0, ((num >> 8) & 0x00FF) - amt)
  const B = Math.max(0, (num & 0x0000FF) - amt)
  return `#${(0x1000000 + R * 0x10000 + G * 0x100 + B).toString(16).slice(1)}`
}

/**
 * HTML-escape every char that could break out of a text node into an
 * attribute / tag context. The five-char set is the OWASP minimum for
 * "in a text node or quoted attribute"; we don't need the more
 * paranoid (forward-slash, equals, etc.) set because the template uses
 * `{{ … }}` only inside the document body, never inside `<script>` /
 * `<style>` / unquoted attribute slots.
 *
 * Constructed once at module load — a `replace` chain is faster than a
 * single regex for short strings.
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Replace template variables in HTML.
 *
 * Strings (and number / boolean coercions) are HTML-escaped before
 * interpolation. To opt OUT of escaping for a specific value — e.g.
 * pre-rendered HTML produced by the framework's layout-slot
 * resolution, or a chunk you authored yourself — wrap the value in
 * {@link safe} or pass a {@link SafeHtml} instance directly.
 *
 * Previously every value was spliced in raw via `String(value ?? '')`,
 * which let any caller-controlled variable contribute arbitrary HTML
 * (and JavaScript via `<img onerror>` etc.) to the rendered email body.
 * See stacksjs/stacks#1871 M-1.
 */
function replaceVariables(html: string, variables: TemplateVariables): string {
  return html.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, key)) return match

    return renderTemplateValue(variables[key])
  })
}

/**
 * Render a single template variable. `SafeHtml` values are spliced in
 * verbatim; everything else is coerced to string and HTML-escaped.
 *
 * Kept separate from `replaceVariables` so the same policy applies
 * consistently across any future caller (e.g. an STX adapter that
 * delegates back to us for the unsafe-by-default branch).
 */
function renderTemplateValue(value: TemplateVariableValue): string {
  if (value === null || value === undefined) return ''
  if (value instanceof SafeHtml) return value.value
  if (typeof value === 'object') return ''

  return escapeHtml(String(value))
}

/**
 * The variables as `.stx` props: every `SafeHtml` replaced by its HTML.
 *
 * A `.stx` template decides raw or escaped itself, with `{!! x !!}` or
 * `{{ x }}`, so it needs the string. Handed the wrapper, `{!! itemRows !!}`
 * printed `[object Object]` where an order confirmation's line items belong
 * (stacksjs/stacks#3176). Lists and plain records are walked, since a `.stx`
 * template loops over them.
 */
function stxProps(value: TemplateVariableValue): unknown {
  if (value instanceof SafeHtml) return value.value
  if (Array.isArray(value)) return value.map(stxProps)
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, stxProps(entry)]))

  return value
}

/**
 * Email template lookup roots, in resolution order: userland
 * `resources/emails/` first, then the framework-shipped defaults in
 * `storage/framework/defaults/resources/emails/`. Ordering is
 * dir-major — ANY userland file (either extension) beats the defaults
 * copy of the same name, so projects can override a shipped .stx
 * template with their own .html one (stacksjs/stacks#1944).
 */
const templateRoots: Array<() => string> = [
  () => resourcesPath('emails'),
  () => defaultsResourcesPath('emails'),
]

function resolveWithinRoot(baseDir: string, relativePath: string): string | null {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\') || relativePath.startsWith('/'))
    return null

  const rootDir = resolve(baseDir)
  const fullPath = resolve(rootDir, relativePath)
  const rel = relative(rootDir, fullPath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel))
    return null

  return fullPath
}

/**
 * Resolve a template file path, preferring .stx over .html within
 * each lookup root. Probes userland `resources/emails/` first, then
 * the framework defaults (see {@link templateRoots}).
 * Returns { path, type } where type is 'stx' or 'html'
 */
/**
 * The generated template registry: name to file, resolved absolute.
 *
 * `buddy generate` writes `storage/framework/auto-imports/emails.ts` from the
 * same two roots this module probes, preferring `.stx` the same way - and it is
 * the map `EmailTemplates` is `keyof`'d from, so a name that type-checks in
 * `template(...)` is one that resolves here.
 *
 * Read synchronously through a cached slot rather than `await`ed, because
 * `resolveTemplatePath` is sync and its callers are. `null` until the first
 * async warm-up completes or if the file is absent; either way the probing
 * below runs, so a project that has not run `buddy generate` is unchanged.
 */
let templateRegistry: Record<string, { path: string, type: 'stx' | 'html' }> | null = null
let templateRegistryLoaded = false
/*
 * The cwd the cached registry was resolved against.
 *
 * Every path in the registry comes from `storagePath()`, which walks up from
 * `process.cwd()` - so the cache is only valid for the directory it was built
 * in. Caching it across a `chdir` meant a project root that had been warmed
 * once kept answering for a different root: `core/email`'s template-resolution
 * suite chdirs into a temp project, and any earlier file in the run that
 * resolved a template left it holding the real repo's paths, so the userland
 * override under the temp root was never seen (stacksjs/stacks#2413).
 *
 * `resetTemplateRegistry()` below is still the explicit way to drop it; this
 * just means no caller has to know to.
 */
let templateRegistryCwd: string | null = null

function loadTemplateRegistry(): Record<string, { path: string, type: 'stx' | 'html' }> | null {
  const cwd = process.cwd()

  if (templateRegistryLoaded && templateRegistryCwd === cwd)
    return templateRegistry

  templateRegistry = null
  templateRegistryLoaded = false
  templateRegistryCwd = cwd

  const dir = storagePath('framework/auto-imports')
  const registryPath = `${dir}/emails.ts`

  if (!fs.existsSync(registryPath)) {
    templateRegistryLoaded = true
    return null
  }

  // eslint-disable-next-line ts/no-require-imports
  const module = require(registryPath) as { emails?: Record<string, string> }
  if (!module.emails)
    throw new Error(`Invalid emails registry: ${registryPath}`)

  templateRegistry = Object.fromEntries(
    Object.entries(module.emails).map(([name, file]) => [
      name,
      { path: resolveModulePath(file, dir), type: file.endsWith('.stx') ? 'stx' as const : 'html' as const },
    ]),
  )
  templateRegistryLoaded = true

  return templateRegistry
}

/** For tests, and for a dev server that regenerated the registry. */
export function resetTemplateRegistry(): void {
  templateRegistry = null
  templateRegistryLoaded = false
  templateRegistryCwd = null
}

function resolveTemplatePath(templateName: string): { path: string, type: 'stx' | 'html' } | null {
  // The registry first: exact, already ordered userland-over-defaults, and the
  // same list the compiler checked the name against.
  const registry = loadTemplateRegistry()

  if (registry) {
    const bare = templateName.replace(/\.(?:stx|html)$/, '')
    const hit = registry[bare]

    if (hit) {
      // An explicit extension still means that extension, not the preferred one.
      if (templateName.endsWith('.stx') && hit.type !== 'stx') { /* fall through to probing */ }
      else if (templateName.endsWith('.html') && hit.type !== 'html') { /* fall through to probing */ }
      else if (fs.existsSync(hit.path)) return hit
    }
  }

  for (const rootDir of templateRoots) {
    const base = rootDir()
    // If already has extension, use as-is
    if (templateName.endsWith('.stx')) {
      const fullPath = resolveWithinRoot(base, templateName)
      if (fullPath && fs.existsSync(fullPath)) return { path: fullPath, type: 'stx' }
      continue
    }

    if (templateName.endsWith('.html')) {
      const fullPath = resolveWithinRoot(base, templateName)
      if (fullPath && fs.existsSync(fullPath)) return { path: fullPath, type: 'html' }
      continue
    }

    // Bare name: try .stx first, then .html within this root
    const stxPath = resolveWithinRoot(base, `${templateName}.stx`)
    if (stxPath && fs.existsSync(stxPath)) return { path: stxPath, type: 'stx' }

    const htmlPath = resolveWithinRoot(base, `${templateName}.html`)
    if (htmlPath && fs.existsSync(htmlPath)) return { path: htmlPath, type: 'html' }
  }

  return null
}

/**
 * Load an HTML template file content. Probes the same roots as
 * {@link resolveTemplatePath} (userland first, then framework
 * defaults) so e.g. `loadLayout('base')` finds the shipped
 * `defaults/resources/emails/layouts/base.html` when userland has no
 * `layouts/` directory (stacksjs/stacks#1944).
 */
function loadHtmlTemplate(templatePath: string): string | null {
  const path = templatePath.endsWith('.html') ? templatePath : `${templatePath}.html`

  for (const rootDir of templateRoots) {
    const fullPath = resolveWithinRoot(rootDir(), path)
    if (fullPath && fs.existsSync(fullPath))
      return fs.readFileSync(fullPath, 'utf-8')
  }

  return null
}

/**
 * Load a layout template
 */
function loadLayout(layoutName: string): string | null {
  return loadHtmlTemplate(`layouts/${layoutName}`)
}

/**
 * The plain-text part of an HTML email.
 *
 * A text part is what a client shows when it will not render HTML, and what
 * spam filters compare against the HTML. It used to strip every tag and keep
 * the rest, which lost the one thing a transactional mail is for: a link's
 * URL. The framework's own password-reset text part had no reset link, only
 * the word on the button. It also kept the text of `<title>` and `<style>`
 * and every line's HTML indentation.
 *
 * Links now read `label (url)`, head/style/script contents are dropped, and
 * lines are trimmed.
 */
export function htmlToText(html: string): string {
  const decode = (value: string): string => value
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, `"`)
    .replace(/&#39;|&apos;/g, `'`)
    .replace(/&copy;/g, '(c)')
    .replace(/&times;/g, '×')
    .replace(/&middot;/g, '·')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&#(\d+);/g, (_, code: string) => {
      const cp = Number(code)
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#x([\da-f]+);/gi, (_, code: string) => {
      const cp = Number.parseInt(code, 16)
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : ''
    })
    // Last, so an escaped entity (`&amp;lt;`) comes out as its text.
    .replace(/&amp;/g, '&')

  return decode(html
    .replace(/<(head|style|script|title)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    // A link keeps its destination. A label that already is the URL, or a
    // link with nowhere to go, reads as the label alone.
    .replace(/<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, (_, _quote: string, href: string, inner: string) => {
      const label = inner.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
      const url = href.trim()
      if (!url || url === '#' || url.startsWith('javascript:'))
        return label
      if (`mailto:${label}` === url)
        return label
      if (!label || label === url)
        return url

      return `${label} (${url})`
    })
    // Replace <br> and block elements with newlines
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, '\n')
    .replace(/<\/td>/gi, '\t')
    // Remove remaining HTML tags
    .replace(/<[^>]*>/g, ''))
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    // At most one blank line in a row.
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Render an email template with optional layout
 *
 * Supports both .stx and .html templates. When a .stx template
 * is found, it uses the STX engine for rendering (with directives,
 * server scripts, etc.). When an .html template is found, it uses
 * simple {{ variable }} replacement with layout wrapping.
 *
 * Templates resolve from userland `resources/emails/` first, then
 * fall back to the framework-shipped defaults in
 * `storage/framework/defaults/resources/emails/` — so the prebaked
 * mailers (password-reset, password-changed, email-verification)
 * work out of the box on a default install while any userland file
 * with the same name always wins (stacksjs/stacks#1944).
 *
 * Within each directory, .stx templates are preferred over .html
 * when both exist.
 *
 * @example
 * ```typescript
 * // STX template (resources/emails/welcome.stx)
 * const { html, text } = await template('welcome', {
 *   variables: { userName: 'John' }
 * })
 *
 * // HTML template with layout
 * const { html, text } = await template('notification', {
 *   layout: 'base',
 *   variables: { message: 'Hello' }
 * })
 *
 * // Without layout (HTML templates only)
 * const { html, text } = await template('simple', {
 *   layout: false
 * })
 * ```
 */
export async function template(
  templateName: EmailTemplateReference,
  options: TemplateOptions = {},
): Promise<TemplateResult> {
  return templateByName(templateName, options)
}

/**
 * Render a template whose name is only known at runtime.
 *
 * `template()` above is the authoring entry point: the name is written inline,
 * so it is checked against the templates that exist and a typo is a build
 * error rather than an email that renders empty.
 *
 * This one takes a plain `string`, for the two places where that is the honest
 * type. A driver re-renders from an `EmailMessage` that may have arrived off a
 * queue, so its template name is genuinely unvalidated by the time it gets
 * here. And a caller may deliberately probe for a template the application is
 * not required to provide - `magic-link` is one - falling back when it is
 * absent. Both are real, and neither should have to lie about the name being
 * checked.
 *
 * A missing template resolves to empty `html`/`text` rather than throwing, so
 * a caller can treat emptiness as "not present".
 */
export async function templateByName(
  templateName: string,
  options: TemplateOptions = {},
): Promise<TemplateResult> {
  const {
    variables = {},
    layout = 'base',
    subject = '',
    inline = shouldInlineByDefault(),
  } = options

  // Merge default variables with provided ones
  const allVariables: TemplateVariables = {
    ...getDefaultVariables(),
    subject,
    ...variables,
  }

  if (typeof allVariables.appUrl === 'string' && allVariables.appUrl.trim()) {
    allVariables.appUrl = normalizeEmailUrl(allVariables.appUrl)
  }

  if (allVariables.brandIconUrl === false || allVariables.brandIconUrl === 'false') {
    allVariables.brandIconUrl = false
  }
  else {
    const explicitIcon = allVariables.brandIconUrl ?? allVariables.logo
    const resolvedIcon = resolveBrandIconUrl(allVariables.appUrl, explicitIcon, allVariables.appName)
    if (resolvedIcon)
      allVariables.brandIconUrl = resolvedIcon
    else if (allVariables.brandIconUrl !== undefined)
      allVariables.brandIconUrl = ''
  }

  // Resolve template path (prefers .stx over .html)
  const resolved = resolveTemplatePath(templateName)

  if (!resolved) {
    console.warn(`[Email Template] Template "${templateName}" not found`)
    return { html: '', text: '' }
  }

  // Use STX engine for .stx templates. `renderEmail` is the public
  // entry point from `@stacksjs/stx` (re-exported through the package
  // root) that handles the full <script server> + props + layout
  // chain. Dynamic import so test runs / CLI scripts that never load
  // an email template pay zero startup cost for the stx graph.
  //
  // The bundled `<EmailLayout>` / `<EmailButton>` / etc. component
  // library (stacksjs/stacks#1901) is always reachable, so email
  // templates can drop them in by name; the app's own
  // `resources/components/Email` is searched ahead of it.
  if (resolved.type === 'stx') {
    try {
      const { renderEmail } = await import('@stacksjs/stx')
      // The app's own `resources/components/Email` first, so a copy made with
      // `buddy publish:component` replaces the bundled one by name, then the
      // bundled set (stacksjs/stacks#3032).
      const result = await renderEmail(resolved.path, stxProps(allVariables) as Record<string, unknown>, {
        componentsDir: resourcesPath('components/Email'),
        additionalComponentsDirs: [defaultsResourcesPath('components/Email')],
      })
      // CSS inlining pass (stacksjs/stacks#1902 B2). The bundled
      // <EmailLayout> & co. components are already inline-styled, so
      // this is mostly for userland `<style>` blocks. `inline: false`
      // is honoured for dev preview; `shouldInlineByDefault()`
      // returns true only in production.
      return {
        ...result,
        html: inlineCss(result.html, { inline }),
      }
    }
    catch (error: unknown) {
      log.warn(`[email] STX template rendering failed for ${templateName}: ${error instanceof Error ? error.message : String(error)}`)
      return { html: '', text: '' }
    }
  }

  // HTML template path - use simple variable replacement
  let content = fs.readFileSync(resolved.path, 'utf-8')

  // Replace variables in content
  content = replaceVariables(content, allVariables)

  let html: string

  // Wrap in layout if specified
  if (layout !== false) {
    const layoutHtml = loadLayout(layout)

    if (!layoutHtml) {
      console.warn(`[Email Template] Layout "${layout}" not found, using content only`)
      html = content
    }
    else {
      // Insert content into layout. The inner `content` block has already
      // been through `replaceVariables` (which escaped any caller-controlled
      // variables), so mark it as SafeHtml here — otherwise the next pass
      // would escape the rendered tags back into entities and the layout
      // would render literal `&lt;p&gt;...&lt;/p&gt;` to the user.
      // See stacksjs/stacks#1871 M-1.
      allVariables.content = safe(content)
      html = replaceVariables(layoutHtml, allVariables)
    }
  }
  else {
    html = content
  }

  // CSS inlining pass — same gate as the stx path (stacksjs/stacks#1902).
  html = inlineCss(html, { inline })

  // Generate plain text version
  const text = htmlToText(html)

  return { html, text }
}

/**
 * Render a raw HTML string with variables (no file loading)
 */
export function renderHtml(
  htmlContent: string,
  variables: TemplateVariables = {},
): TemplateResult {
  const allVariables = {
    ...getDefaultVariables(),
    ...variables,
  }

  const html = replaceVariables(htmlContent, allVariables)
  const text = htmlToText(html)

  return { html, text }
}

/**
 * Check if a template exists (.stx or .html)
 */
export function templateExists(templateName: string): boolean {
  return resolveTemplatePath(templateName) !== null
}

/**
 * List available templates (.stx and .html)
 */
export function listTemplates(): string[] {
  const templates: string[] = []

  function scanDir(dir: string, prefix: string = '') {
    if (!fs.existsSync(dir))
      return

    const entries = fs.readdirSync(dir, { withFileTypes: true })

    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'layouts') {
        scanDir(join(dir, entry.name), `${prefix}${entry.name}/`)
      }
      else if (entry.isFile() && (entry.name.endsWith('.html') || entry.name.endsWith('.stx'))) {
        const name = entry.name.replace(/\.(html|stx)$/, '')

        if (!templates.includes(`${prefix}${name}`)) {
          templates.push(`${prefix}${name}`)
        }
      }
    }
  }

  for (const getRoot of templateRoots) {
    scanDir(getRoot())
  }

  return templates
}
