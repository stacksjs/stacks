/**
 * Markdown email renderer with inline styles, responsive layout,
 * plain-text fallback generation, and Laravel-style mail components
 * (`@component('mail::button', ...)`, `@component('mail::panel')`,
 * `@component('mail::table')`, `@component('mail::subcopy')`).
 */

import { randomBytes } from 'node:crypto'

export interface MarkdownEmailTheme {
  backgroundColor?: string
  contentBackgroundColor?: string
  textColor?: string
  mutedTextColor?: string
  headingColor?: string
  linkColor?: string
  primaryColor?: string
  successColor?: string
  errorColor?: string
  panelBackgroundColor?: string
  panelBorderColor?: string
  borderColor?: string
  fontFamily?: string
}

export interface MarkdownEmailOptions {
  /** Application or brand name shown in the email header and footer. */
  appName?: string
  /** Optional header URL for the brand name. */
  appUrl?: string
  /** Optional subject line used for the HTML `<title>`. */
  subject?: string
  /** Optional inbox preview line shown after the subject. */
  preheader?: string
  /** Optional subtle kicker rendered above the email body. */
  eyebrow?: string
  /** Optional status pill shown beside the brand name. */
  badge?: string
  /** Semantic tone for `badge`. */
  badgeTone?: 'neutral' | 'info' | 'success' | 'warning' | 'error'
  /** Document language tag for `<html lang>` (default: `'en'`). */
  lang?: string
  /** Custom footer text (defaults to copyright line when `appName` is set). */
  footerText?: string
  /** Whether to wrap the rendered body in the full responsive HTML document (default: true). */
  wrapLayout?: boolean
  /** Optional theme color/font overrides. */
  theme?: MarkdownEmailTheme
}

export interface RenderedMarkdownEmail {
  html: string
  text: string
}

const DEFAULT_THEME: Required<MarkdownEmailTheme> = {
  backgroundColor: '#f4f5f7',
  contentBackgroundColor: '#ffffff',
  textColor: '#374151',
  mutedTextColor: '#6b7280',
  headingColor: '#111827',
  linkColor: '#2563eb',
  primaryColor: '#2563eb',
  successColor: '#16a34a',
  errorColor: '#dc2626',
  panelBackgroundColor: '#f3f4f6',
  panelBorderColor: '#d1d5db',
  borderColor: '#e5e7eb',
  fontFamily: '-apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, Helvetica, Arial, sans-serif',
}

const SAFE_CSS_COLOR_RE = /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/+-]+\)|[a-zA-Z]{1,32})$/
const SAFE_CSS_FONT_RE = /^[a-zA-Z0-9\s,'_-]+$/

function sanitizeCssColor(value: string | undefined, fallback: string): string {
  if (!value || typeof value !== 'string')
    return fallback

  const trimmed = value.trim()
  return SAFE_CSS_COLOR_RE.test(trimmed) ? escapeHtml(trimmed) : fallback
}

function sanitizeCssFontFamily(value: string | undefined, fallback: string): string {
  if (!value || typeof value !== 'string')
    return fallback
  // Convert double quotes to single quotes so font names stay safe inside style="..."
  const normalized = value.trim().replace(/"/g, '\'')
  if (!normalized || !SAFE_CSS_FONT_RE.test(normalized))
    return escapeHtml(fallback)

  return escapeHtml(normalized)
}

function resolveSafeTheme(overrides?: MarkdownEmailTheme): Required<MarkdownEmailTheme> {
  return {
    backgroundColor: sanitizeCssColor(overrides?.backgroundColor, DEFAULT_THEME.backgroundColor),
    contentBackgroundColor: sanitizeCssColor(overrides?.contentBackgroundColor, DEFAULT_THEME.contentBackgroundColor),
    textColor: sanitizeCssColor(overrides?.textColor, DEFAULT_THEME.textColor),
    mutedTextColor: sanitizeCssColor(overrides?.mutedTextColor, DEFAULT_THEME.mutedTextColor),
    headingColor: sanitizeCssColor(overrides?.headingColor, DEFAULT_THEME.headingColor),
    linkColor: sanitizeCssColor(overrides?.linkColor, DEFAULT_THEME.linkColor),
    primaryColor: sanitizeCssColor(overrides?.primaryColor, DEFAULT_THEME.primaryColor),
    successColor: sanitizeCssColor(overrides?.successColor, DEFAULT_THEME.successColor),
    errorColor: sanitizeCssColor(overrides?.errorColor, DEFAULT_THEME.errorColor),
    panelBackgroundColor: sanitizeCssColor(overrides?.panelBackgroundColor, DEFAULT_THEME.panelBackgroundColor),
    panelBorderColor: sanitizeCssColor(overrides?.panelBorderColor, DEFAULT_THEME.panelBorderColor),
    borderColor: sanitizeCssColor(overrides?.borderColor, DEFAULT_THEME.borderColor),
    fontFamily: sanitizeCssFontFamily(overrides?.fontFamily, DEFAULT_THEME.fontFamily),
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeUrl(url: string): string {
  const trimmed = url.trim()
  // Reject control characters, backslashes (`/\evil.com`, `\\evil.com`), and protocol-relative (`//evil.com`) URLs
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001F\u007F\\]/.test(trimmed) || trimmed.startsWith('//')) {
    return '#'
  }

  if (/^(?:https?:|mailto:|tel:|cid:|\/(?![/\\])|#)/i.test(trimmed)) {
    return trimmed
  }

  return '#'
}

function contrastButtonText(bgColor: string): string {
  const clean = bgColor.trim().replace(/^#/, '')
  let r = 0
  let g = 0
  let b = 0

  if (clean.length === 3) {
    r = Number.parseInt(clean[0]! + clean[0]!, 16)
    g = Number.parseInt(clean[1]! + clean[1]!, 16)
    b = Number.parseInt(clean[2]! + clean[2]!, 16)
  }
  else if (clean.length === 6) {
    r = Number.parseInt(clean.slice(0, 2), 16)
    g = Number.parseInt(clean.slice(2, 4), 16)
    b = Number.parseInt(clean.slice(4, 6), 16)
  }
  else {
    return '#ffffff'
  }

  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b))
    return '#ffffff'

  const toLinear = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }

  const luminance = 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
  return luminance > 0.30 ? '#111827' : '#ffffff'
}

const MARKDOWN_MONO_KEYS = new Set([
  'where',
  'location',
  'file',
  'frame',
  'stack',
  'commit',
  'sha',
  'trace',
  'request_id',
  'ip',
  'host',
  'endpoint',
  'route',
  'version',
  'release',
  'error',
  'code',
])

const MARKDOWN_LOCATION_KEYS = new Set(['where', 'location', 'frame', 'file'])

function repairMarkdownLocation(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''

  const expected: string[] = []

  for (const ch of trimmed) {
    if (ch === '(') expected.push(')')
    else if (ch === '[') expected.push(']')
    else if ((ch === ')' || ch === ']') && expected.at(-1) === ch) expected.pop()
  }

  let fixed = trimmed
  while (expected.length > 0)
    fixed += expected.pop()!
  return fixed.replace(/\(\s*native\s*\)/gi, '(native)')
}

const FORBIDDEN_DATA_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function resolvePath(data: Record<string, unknown>, keyPath: string): unknown {
  const parts = keyPath.split('.')
  let current: unknown = data

  for (const part of parts) {
    if (!part || FORBIDDEN_DATA_KEYS.has(part)) {
      return undefined
    }

    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined
    }

    if (!Object.hasOwn(current, part)) {
      return undefined
    }

    current = (current as Record<string, unknown>)[part]
  }

  return current
}

function interpolateVariables(source: string, data?: Record<string, unknown>): string {
  if (!data) return source

  return source.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const val = resolvePath(data, key)
    if (val === undefined || val === null) return ''

    return String(val)
  })
}

/**
 * Parse component parameter strings supporting both PHP array syntax
 * `['url' => 'https://example.com', 'color' => 'success']` and
 * JS/JSON object syntax `{ url: 'https://example.com', color: 'success' }`.
 */
function parseComponentParams(raw?: string): Record<string, string> {
  if (!raw) return {}

  const trimmed = raw.trim()
  const params: Record<string, string> = {}

  // Match 'key' => 'value' or "key" => "value" or key: 'value' or "key": "value"
  const pairRegex = /(?:'([^']+)'|"([^"]+)"|([a-zA-Z0-9_-]+))\s*(?:=>|:)\s*(?:'([^']*)'|"([^"]*)"|([^\s,\]}]+))/g
  let match: RegExpExecArray | null
  // eslint-disable-next-line no-cond-assign
  while ((match = pairRegex.exec(trimmed)) !== null) {
    const key = match[1] ?? match[2] ?? match[3]
    const value = match[4] ?? match[5] ?? match[6] ?? ''

    if (key) {
      params[key] = value
    }
  }

  return params
}

interface ComponentPlaceholder {
  token: string
  html: string
  text: string
}

/**
 * Extract and render `@component('mail::...', ...)` ... `@endcomponent` blocks,
 * returning tokenized markdown plus rendered HTML and text replacements.
 */
function extractComponents(
  source: string,
  theme: Required<MarkdownEmailTheme>,
  nonce: string,
  data?: Record<string, unknown>,
): { markdown: string, placeholders: ComponentPlaceholder[] } {
  const placeholders: ComponentPlaceholder[] = []
  const componentRegex = /@component\(\s*['"]([^'"]+)['"]\s*(?:,\s*(\[[\s\S]*?\]|\{[\s\S]*?\}))?\s*\)([\s\S]*?)@endcomponent/g

  const markdown = source.replace(componentRegex, (_full, name: string, rawParams: string | undefined, inner: string) => {
    const rawParsedParams = parseComponentParams(rawParams)
    const params: Record<string, string> = {}

    for (const [k, v] of Object.entries(rawParsedParams)) {
      params[k] = interpolateVariables(v, data)
    }

    const trimmedInner = interpolateVariables(inner.trim(), data)
    const token = `@@MAILCOMPONENT:${nonce}:${placeholders.length}@@`

    if (name === 'mail::button') {
      const url = sanitizeUrl(params.url || '#')
      const colorKey = (params.color || 'primary').toLowerCase()
      const bgColor = colorKey === 'success' || colorKey === 'green'
        ? theme.successColor
        : colorKey === 'error' || colorKey === 'red' || colorKey === 'danger'
          ? theme.errorColor
          : colorKey.startsWith('#')
            ? sanitizeCssColor(colorKey, theme.primaryColor)
            : theme.primaryColor
      const textColor = params.textColor
        ? sanitizeCssColor(params.textColor, contrastButtonText(bgColor))
        : contrastButtonText(bgColor)
      const align = params.align === 'left' || params.align === 'right' ? params.align : 'center'
      const labelHtml = renderInlineMarkdown(trimmedInner, theme, nonce)
      const html = [
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">`,
        `  <tr>`,
        `    <td align="${align}">`,
        `      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse: separate;">`,
        `        <tr>`,
        `          <td align="center" style="background-color: ${bgColor}; border-radius: 8px; mso-padding-alt: 0;">`,
        `            <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; padding: 12px 24px; background-color: ${bgColor}; color: ${textColor}; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 15px; line-height: 1.25; mso-padding-alt: 12px 24px;">${labelHtml}</a>`,
        `          </td>`,
        `        </tr>`,
        `      </table>`,
        `    </td>`,
        `  </tr>`,
        `</table>`,
      ].join('\n')
      const plainLabel = stripInlineMarkdown(trimmedInner)
      const text = `${plainLabel}: ${url}`
      placeholders.push({ token, html, text })
      return `\n\n${token}\n\n`
    }

    if (name === 'mail::panel') {
      const rendered = renderMarkdownBlocks(trimmedInner, theme, nonce)
      const html = [
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 20px 0; border-collapse: separate;">`,
        `  <tr>`,
        `    <td class="email-callout-neutral" style="padding: 16px 20px; background-color: ${theme.panelBackgroundColor}; border-left: 3px solid ${theme.panelBorderColor}; border-radius: 8px; color: ${theme.textColor}; font-size: 15px; line-height: 1.6;">`,
        rendered.html,
        `    </td>`,
        `  </tr>`,
        `</table>`,
      ].join('\n')
      const text = rendered.text
        .split('\n')
        .map(line => `| ${line}`)
        .join('\n')
      placeholders.push({ token, html, text })
      return `\n\n${token}\n\n`
    }

    if (name === 'mail::callout') {
      const toneKey = (params.tone || params.color || 'info').toLowerCase()
      const tones: Record<string, { bg: string, border: string, title: string, body: string, cls: string }> = {
        neutral: { bg: '#f4f4f5', border: '#a1a1aa', title: '#18181b', body: '#3f3f46', cls: 'email-callout-neutral' },
        info: { bg: '#eff6ff', border: '#2563eb', title: '#1e3a8a', body: '#1e40af', cls: 'email-callout-info' },
        success: { bg: '#ecfdf5', border: '#059669', title: '#064e3b', body: '#065f46', cls: 'email-callout-success' },
        warning: { bg: '#fffbeb', border: '#d97706', title: '#78350f', body: '#92400e', cls: 'email-callout-warning' },
        error: { bg: '#fef2f2', border: '#dc2626', title: '#7f1d1d', body: '#991b1b', cls: 'email-callout-error' },
      }
      const spec = tones[toneKey] || tones.info!
      const rendered = renderMarkdownBlocks(trimmedInner, theme, nonce)
      const titleHtml = params.title
        ? `<p class="email-callout-title" style="margin: 0 0 6px 0; color: ${spec.title}; font-size: 14px; font-weight: 600; line-height: 1.4;">${escapeHtml(params.title)}</p>\n`
        : ''
      const html = [
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 20px 0; border-collapse: separate;">`,
        `  <tr>`,
        `    <td class="${spec.cls}" style="padding: 16px 18px; background-color: ${spec.bg}; border-left: 3px solid ${spec.border}; border-radius: 8px; color: ${spec.body}; font-size: 14px; line-height: 1.55;">`,
        titleHtml + rendered.html,
        `    </td>`,
        `  </tr>`,
        `</table>`,
      ].join('\n')
      const prefix = params.title ? `[${params.title}] ` : ''
      const text = `${prefix}${rendered.text}`
      placeholders.push({ token, html, text })
      return `\n\n${token}\n\n`
    }

    if (name === 'mail::details' || name === 'mail::dl') {
      const rows = trimmedInner
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map((line) => {
          const sep = line.indexOf(':')
          if (sep <= 0) return null

          const label = line.slice(0, sep).trim()
          const rawVal = line.slice(sep + 1).trim()
          if (!label || !rawVal) return null

          const key = label.toLowerCase()
          const value = MARKDOWN_LOCATION_KEYS.has(key) ? repairMarkdownLocation(rawVal) : rawVal
          return { label, value, mono: MARKDOWN_MONO_KEYS.has(key) }
        })
        .filter((row): row is { label: string, value: string, mono: boolean } => row !== null)

      const monoFont = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
      const rowsHtml = rows.map(row => [
        `  <tr>`,
        `    <td class="email-kv-label email-kv-row" style="width: 120px; padding: 8px 16px 8px 0; vertical-align: top; border-bottom: 1px solid ${theme.borderColor}; color: ${theme.mutedTextColor}; font-size: 13px; font-weight: 500; line-height: 1.5; white-space: nowrap;">${escapeHtml(row.label)}</td>`,
        `    <td class="email-kv-row email-kv-value" style="padding: 8px 0; vertical-align: top; border-bottom: 1px solid ${theme.borderColor}; color: ${theme.headingColor}; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; word-break: break-word;${row.mono ? ` font-family: ${monoFont};` : ''}">${escapeHtml(row.value)}</td>`,
        `  </tr>`,
      ].join('\n')).join('\n')

      const html = `<table class="email-kv-table" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin: 16px 0 20px 0;">\n${rowsHtml}\n</table>`
      const text = rows.map(row => `${row.label}: ${row.value}`).join('\n')
      placeholders.push({ token, html, text })
      return `\n\n${token}\n\n`
    }

    if (name === 'mail::badge') {
      const toneKey = (params.tone || params.color || 'neutral').toLowerCase()
      const tones: Record<string, { style: string, cls: string }> = {
        neutral: { style: 'background-color: #f4f4f5; color: #3f3f46; border: 1px solid #e4e4e7;', cls: 'email-badge-neutral' },
        info: { style: 'background-color: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe;', cls: 'email-badge-info' },
        success: { style: 'background-color: #ecfdf5; color: #047857; border: 1px solid #a7f3d0;', cls: 'email-badge-success' },
        warning: { style: 'background-color: #fffbeb; color: #b45309; border: 1px solid #fde68a;', cls: 'email-badge-warning' },
        error: { style: 'background-color: #fef2f2; color: #b91c1c; border: 1px solid #fecaca;', cls: 'email-badge-error' },
      }
      const spec = tones[toneKey] || tones.neutral!
      const html = `<p style="margin: 0 0 12px 0;"><span class="${spec.cls}" style="display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; line-height: 1.4; ${spec.style}">${escapeHtml(trimmedInner)}</span></p>`
      const text = `[${trimmedInner.toUpperCase()}]`
      placeholders.push({ token, html, text })
      return `\n\n${token}\n\n`
    }

    if (name === 'mail::subcopy') {
      const rendered = renderMarkdownBlocks(trimmedInner, theme, nonce)
      const html = [
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 24px; padding-top: 16px; border-top: 1px solid ${theme.borderColor};">`,
        `  <tr>`,
        `    <td class="email-muted" style="color: ${theme.mutedTextColor}; font-size: 13px; line-height: 1.5;">`,
        rendered.html,
        `    </td>`,
        `  </tr>`,
        `</table>`,
      ].join('\n')
      const text = `---\n${rendered.text}`
      placeholders.push({ token, html, text })
      return `\n\n${token}\n\n`
    }

    if (name === 'mail::table') {
      const rendered = renderMarkdownBlocks(trimmedInner, theme, nonce)
      placeholders.push({ token, html: rendered.html, text: rendered.text })
      return `\n\n${token}\n\n`
    }

    // Unknown custom component: render inner body cleanly
    const rendered = renderMarkdownBlocks(trimmedInner, theme, nonce)
    placeholders.push({ token, html: rendered.html, text: rendered.text })
    return `\n\n${token}\n\n`
  })

  return { markdown, placeholders }
}

function renderInlineMarkdown(text: string, theme: Required<MarkdownEmailTheme>, nonce: string): string {
  // Preserve inline code spans first so formatting inside code isn't touched
  const codeSpans: string[] = []
  let out = text.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length
    codeSpans.push(
      `<code class="email-inline-code" style="background-color: #f4f4f5; border: 1px solid #e4e4e7; color: #18181b; padding: 1px 6px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.88em;">${escapeHtml(code)}</code>`,
    )
    return `\u0000CODE${nonce}:${idx}\u0000`
  })

  // Extract images and links before escaping HTML
  const mediaSpans: string[] = []
  out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, src: string) => {
    const idx = mediaSpans.length
    const safeSrc = sanitizeUrl(src)
    mediaSpans.push(
      `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(alt)}" style="max-width: 100%; height: auto; border: 0; display: inline-block;" />`,
    )
    return `\u0000MEDIA${nonce}:${idx}\u0000`
  })

  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => {
    const idx = mediaSpans.length
    const safeHref = sanitizeUrl(href)
    const renderedLabel = formatEmphasis(escapeHtml(label))
    mediaSpans.push(
      `<a href="${escapeHtml(safeHref)}" style="color: ${theme.linkColor}; text-decoration: underline;">${renderedLabel}</a>`,
    )
    return `\u0000MEDIA${nonce}:${idx}\u0000`
  })

  out = escapeHtml(out)
  out = formatEmphasis(out)

  // Restore media and code spans using the per-render nonce
  const mediaTokenRe = new RegExp(`\\u0000MEDIA${nonce}:(\\d+)\\u0000`, 'g')
  const codeTokenRe = new RegExp(`\\u0000CODE${nonce}:(\\d+)\\u0000`, 'g')
  out = out.replace(mediaTokenRe, (_m, idx: string) => mediaSpans[Number(idx)] ?? '')
  out = out.replace(codeTokenRe, (_m, idx: string) => codeSpans[Number(idx)] ?? '')

  return out
}

function formatEmphasis(escaped: string): string {
  let out = escaped
  // Bold + italic
  out = out.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
  // Bold
  out = out.replace(/\*\*(.+?)\*\*/g, '<strong style="font-weight: 600;">$1</strong>')
  out = out.replace(/__(.+?)__/g, '<strong style="font-weight: 600;">$1</strong>')
  // Strikethrough
  out = out.replace(/~~(.+?)~~/g, '<del>$1</del>')
  // Italic
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
  out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1<em>$2</em>')
  return out
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string) => alt || '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => `${label} (${url})`)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
    .replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1$2')
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false

  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every(c => /^:?-{3,}:?$/.test(c))
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'> {
  return splitTableRow(line).map((cell) => {
    const starts = cell.startsWith(':')
    const ends = cell.endsWith(':')
    if (starts && ends) return 'center'
    if (ends) return 'right'

    return 'left'
  })
}

function renderMarkdownBlocks(
  markdown: string,
  theme: Required<MarkdownEmailTheme>,
  nonce: string,
): { html: string, text: string } {
  const placeholderLineRe = new RegExp(`^@@MAILCOMPONENT:${nonce}:\\d+@@$`)
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const htmlBlocks: string[] = []
  const textBlocks: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    // Skip blank lines
    if (trimmed === '') {
      i++
      continue
    }

    // Component placeholder token on its own line
    if (placeholderLineRe.test(trimmed)) {
      htmlBlocks.push(trimmed)
      textBlocks.push(trimmed)
      i++
      continue
    }

    // Fenced code block ```
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = []
      i++

      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!)
        i++
      }

      if (i < lines.length) i++ // skip closing fence
      const codeContent = codeLines.join('\n')
      htmlBlocks.push(
        `<pre class="email-codeblock" style="margin: 16px 0; padding: 14px 16px; background-color: #18181b; color: #f4f4f5; border: 1px solid #27272a; border-radius: 8px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 13px; line-height: 1.55;"><code>${escapeHtml(codeContent)}</code></pre>`,
      )
      textBlocks.push(codeLines.map(l => `    ${l}`).join('\n'))
      continue
    }

    // Horizontal rule (Outlook-safe presentation table divider)
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      htmlBlocks.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin: 24px 0;"><tr><td class="email-divider" style="height: 1px; font-size: 1px; line-height: 1px; background-color: ${theme.borderColor};">&nbsp;</td></tr></table>`)
      textBlocks.push('----------------------------------------')
      i++
      continue
    }

    // Heading (# .. ######)
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)

    if (headingMatch) {
      const level = headingMatch[1]!.length
      const content = headingMatch[2]!.replace(/\s+#+\s*$/, '')
      const sizes = ['22px', '19px', '17px', '16px', '15px', '14px']
      const fontSize = sizes[level - 1] || '16px'
      const marginTop = level === 1 ? '0' : '24px'
      htmlBlocks.push(
        `<h${level} class="email-heading" style="margin: ${marginTop} 0 12px 0; color: ${theme.headingColor}; font-size: ${fontSize}; font-weight: 600; letter-spacing: -0.015em; line-height: 1.35;">${renderInlineMarkdown(content, theme, nonce)}</h${level}>`,
      )
      const plainHeading = stripInlineMarkdown(content)
      textBlocks.push(level === 1 ? `${plainHeading}\n${'='.repeat(Math.min(plainHeading.length, 60))}` : plainHeading)
      i++
      continue
    }

    // Blockquote (> ...)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []

      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''))
        i++
      }

      const inner = renderMarkdownBlocks(quoteLines.join('\n'), theme, nonce)
      htmlBlocks.push(
        `<blockquote style="margin: 16px 0; padding: 12px 16px; border-left: 4px solid ${theme.panelBorderColor}; background-color: ${theme.panelBackgroundColor}; color: ${theme.mutedTextColor};">${inner.html}</blockquote>`,
      )
      textBlocks.push(inner.text.split('\n').map(l => `> ${l}`).join('\n'))
      continue
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line)
      const alignments = parseTableAlignments(lines[i + 1]!)
      i += 2
      const rows: string[][] = []

      while (i < lines.length && lines[i]!.trim().includes('|') && lines[i]!.trim() !== '') {
        rows.push(splitTableRow(lines[i]!))
        i++
      }

      const headerCells = headers.map((h, idx) => {
        const align = alignments[idx] || 'left'
        return `<th align="${align}" style="padding: 10px 12px; text-align: ${align}; border-bottom: 2px solid ${theme.borderColor}; color: ${theme.headingColor}; font-weight: 600; font-size: 14px;">${renderInlineMarkdown(h, theme, nonce)}</th>`
      }).join('')

      const bodyRows = rows.map((row) => {
        const cells = headers.map((_h, idx) => {
          const align = alignments[idx] || 'left'
          const cellVal = row[idx] ?? ''
          return `<td align="${align}" style="padding: 10px 12px; text-align: ${align}; border-bottom: 1px solid ${theme.borderColor}; color: ${theme.textColor}; font-size: 14px;">${renderInlineMarkdown(cellVal, theme, nonce)}</td>`
        }).join('')
        return `<tr>${cells}</tr>`
      }).join('\n')

      htmlBlocks.push(
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin: 16px 0;"><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table>`,
      )

      const plainHeader = headers.map(stripInlineMarkdown).join(' | ')
      const plainRows = rows.map(r => r.map(stripInlineMarkdown).join(' | '))
      textBlocks.push([plainHeader, '-'.repeat(Math.min(plainHeader.length, 60)), ...plainRows].join('\n'))
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []

      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ''))
        i++
      }

      const lis = items
        .map(item => `<li style="margin: 4px 0; color: ${theme.textColor}; font-size: 15px; line-height: 1.6;">${renderInlineMarkdown(item, theme, nonce)}</li>`)
        .join('\n')
      htmlBlocks.push(`<ul style="margin: 12px 0; padding-left: 24px;">\n${lis}\n</ul>`)
      textBlocks.push(items.map(item => `- ${stripInlineMarkdown(item)}`).join('\n'))
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []

      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ''))
        i++
      }

      const lis = items
        .map(item => `<li style="margin: 4px 0; color: ${theme.textColor}; font-size: 15px; line-height: 1.6;">${renderInlineMarkdown(item, theme, nonce)}</li>`)
        .join('\n')
      htmlBlocks.push(`<ol style="margin: 12px 0; padding-left: 24px;">\n${lis}\n</ol>`)
      textBlocks.push(items.map((item, idx) => `${idx + 1}. ${stripInlineMarkdown(item)}`).join('\n'))
      continue
    }

    // Paragraph (consume consecutive plain lines)
    const paraLines: string[] = []

    while (
      i < lines.length
      && lines[i]!.trim() !== ''
      && !/^#{1,6}\s+/.test(lines[i]!.trim())
      && !lines[i]!.trim().startsWith('```')
      && !lines[i]!.trim().startsWith('>')
      && !/^[-*+]\s+/.test(lines[i]!.trim())
      && !/^\d+\.\s+/.test(lines[i]!.trim())
      && !/^(?:[-*_]\s*){3,}$/.test(lines[i]!.trim())
      && !placeholderLineRe.test(lines[i]!.trim())
    ) {
      if (lines[i]!.trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
        break
      }

      paraLines.push(lines[i]!.trim())
      i++
    }

    const paraText = paraLines.join(' ')
    htmlBlocks.push(
      `<p class="email-text" style="margin: 0 0 16px 0; color: ${theme.textColor}; font-size: 15px; line-height: 1.65;">${renderInlineMarkdown(paraText, theme, nonce)}</p>`,
    )
    textBlocks.push(stripInlineMarkdown(paraText))
  }

  return {
    html: htmlBlocks.join('\n'),
    text: textBlocks.join('\n\n'),
  }
}

function wrapInEmailLayout(
  bodyHtml: string,
  theme: Required<MarkdownEmailTheme>,
  options: MarkdownEmailOptions,
): string {
  const title = escapeHtml(options.subject || options.appName || 'Notification')
  const lang = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(String(options.lang ?? '').trim()) ? String(options.lang).trim() : 'en'
  const appName = options.appName ? escapeHtml(options.appName) : ''
  const preheaderHtml = options.preheader
    ? `<div style="display: none; max-height: 0; max-width: 0; overflow: hidden; opacity: 0; mso-hide: all; font-size: 1px; line-height: 1px; color: ${theme.backgroundColor};">${escapeHtml(options.preheader)}&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>`
    : ''

  const badgeToneStyles: Record<string, { style: string, cls: string }> = {
    neutral: { style: 'background-color: #f4f4f5; color: #3f3f46; border: 1px solid #e4e4e7;', cls: 'email-badge-neutral' },
    info: { style: 'background-color: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe;', cls: 'email-badge-info' },
    success: { style: 'background-color: #ecfdf5; color: #047857; border: 1px solid #a7f3d0;', cls: 'email-badge-success' },
    warning: { style: 'background-color: #fffbeb; color: #b45309; border: 1px solid #fde68a;', cls: 'email-badge-warning' },
    error: { style: 'background-color: #fef2f2; color: #b91c1c; border: 1px solid #fecaca;', cls: 'email-badge-error' },
  }
  const badgeSpec = badgeToneStyles[options.badgeTone || 'neutral'] || badgeToneStyles.neutral!
  const badgeCellHtml = options.badge
    ? `<td align="right" style="vertical-align: middle;"><span class="${badgeSpec.cls}" style="display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; line-height: 1.4; ${badgeSpec.style}">${escapeHtml(options.badge)}</span></td>`
    : ''

  const brandHeaderHtml = appName
    ? `<tr><td class="email-brand" style="padding: 28px 36px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse;"><tr><td style="vertical-align: middle;"><span style="display: inline-block; width: 9px; height: 9px; border-radius: 5px; background-color: ${theme.primaryColor}; vertical-align: middle; margin-right: 9px;"></span>${
      options.appUrl
        ? `<a class="email-brand-name" href="${escapeHtml(sanitizeUrl(options.appUrl))}" style="color: ${theme.headingColor}; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; text-decoration: none; vertical-align: middle;">${appName}</a>`
        : `<span class="email-brand-name" style="color: ${theme.headingColor}; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; vertical-align: middle;">${appName}</span>`
    }</td>${badgeCellHtml}</tr></table></td></tr>`
    : ''

  const eyebrowHtml = options.eyebrow
    ? `<p class="email-eyebrow" style="margin: 0 0 8px 0; color: ${theme.mutedTextColor}; font-size: 13px; font-weight: 500; line-height: 1.4;">${escapeHtml(options.eyebrow)}</p>\n`
    : ''

  const footerText = options.footerText
    ?? (options.appName ? `© ${new Date().getFullYear()} ${options.appName}. All rights reserved.` : '')
  const footerHtml = footerText
    ? `<tr><td class="email-muted" align="center" style="padding: 20px 24px 0 24px; color: ${theme.mutedTextColor}; font-size: 12px; line-height: 1.5;">${escapeHtml(footerText)}</td></tr>`
    : ''

  const styleBlock = [
    '<style>',
    'table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }',
    'a[x-apple-data-detectors] { color: inherit !important; text-decoration: none !important; }',
    '@media only screen and (max-width: 620px) {',
    '  .email-outer { padding: 16px 10px !important; }',
    '  .email-brand { padding: 22px 20px 0 !important; }',
    '  .email-pad { padding: 24px 20px !important; }',
    '}',
    '@media (prefers-color-scheme: dark) {',
    '  .email-body, .email-outer { background-color: #09090b !important; }',
    '  .email-card { background-color: #141417 !important; border-color: #27272a !important; }',
    '  .email-heading, .email-brand-name, .email-kv-value { color: #f4f4f5 !important; }',
    '  .email-text, .email-card li { color: #d4d4d8 !important; }',
    '  .email-muted, .email-eyebrow, .email-kv-label { color: #a1a1aa !important; }',
    '  .email-inline-code { background-color: #27272a !important; border-color: #3f3f46 !important; color: #f4f4f5 !important; }',
    '  .email-divider { background-color: #27272a !important; }',
    '  .email-kv-row { border-color: #27272a !important; }',
    '  .email-callout-neutral { background-color: #1c1c21 !important; border-color: #3f3f46 !important; color: #d4d4d8 !important; }',
    '  .email-callout-info { background-color: #131c2e !important; border-color: #2563eb !important; color: #dbeafe !important; }',
    '  .email-callout-success { background-color: #0f241c !important; border-color: #10b981 !important; color: #d1fae5 !important; }',
    '  .email-callout-warning { background-color: #261d0d !important; border-color: #f59e0b !important; color: #fef3c7 !important; }',
    '  .email-callout-error { background-color: #261316 !important; border-color: #ef4444 !important; color: #fecdd3 !important; }',
    '  .email-callout-title { color: #f4f4f5 !important; }',
    '  .email-badge-neutral { background-color: #27272a !important; border-color: #3f3f46 !important; color: #e4e4e7 !important; }',
    '  .email-badge-info { background-color: #172554 !important; border-color: #1e40af !important; color: #93c5fd !important; }',
    '  .email-badge-success { background-color: #064e3b !important; border-color: #065f46 !important; color: #6ee7b7 !important; }',
    '  .email-badge-warning { background-color: #451a03 !important; border-color: #78350f !important; color: #fcd34d !important; }',
    '  .email-badge-error { background-color: #450a0a !important; border-color: #7f1d1d !important; color: #fca5a5 !important; }',
    '}',
    '[data-ogsc] .email-card { background-color: #141417 !important; border-color: #27272a !important; }',
    '[data-ogsc] .email-heading, [data-ogsc] .email-brand-name, [data-ogsc] .email-kv-value { color: #f4f4f5 !important; }',
    '[data-ogsc] .email-text { color: #d4d4d8 !important; }',
    '[data-ogsc] .email-muted, [data-ogsc] .email-eyebrow, [data-ogsc] .email-kv-label { color: #a1a1aa !important; }',
    '</style>',
  ].join('\n')

  return [
    '<!DOCTYPE html>',
    `<html lang="${lang}">`,
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    '<meta http-equiv="X-UA-Compatible" content="IE=edge" />',
    '<meta name="color-scheme" content="light dark" />',
    '<meta name="supported-color-schemes" content="light dark" />',
    `<title>${title}</title>`,
    styleBlock,
    '</head>',
    `<body class="email-body" style="margin: 0; padding: 0; background-color: ${theme.backgroundColor}; font-family: ${theme.fontFamily}; color: ${theme.textColor}; -webkit-text-size-adjust: 100%;">`,
    preheaderHtml,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; background-color: ${theme.backgroundColor};">`,
    '  <tr>',
    `    <td class="email-outer" align="center" style="padding: 36px 16px; background-color: ${theme.backgroundColor};">`,
    `      <table class="email-card" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 600px; width: 100%; margin: 0 auto; background-color: ${theme.contentBackgroundColor}; border: 1px solid ${theme.borderColor}; border-radius: 12px; overflow: hidden; border-collapse: separate;">`,
    brandHeaderHtml,
    '        <tr>',
    `          <td class="email-pad" style="padding: 28px 36px 36px;">`,
    eyebrowHtml + bodyHtml,
    '          </td>',
    '        </tr>',
    '      </table>',
    footerHtml ? `      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 600px; width: 100%; margin: 0 auto;">\n${footerHtml}\n      </table>` : '',
    '    </td>',
    '  </tr>',
    '</table>',
    '</body>',
    '</html>',
  ].filter(Boolean).join('\n')
}

/**
 * Render Markdown source (including optional `{{ var }}` placeholders and
 * `@component('mail::...')` blocks) into responsive inline-styled HTML and a
 * clean plain-text fallback.
 */
export function renderMarkdownEmail(
  source: string,
  data?: Record<string, unknown>,
  options: MarkdownEmailOptions = {},
): RenderedMarkdownEmail {
  const theme = resolveSafeTheme(options.theme)

  // Extract trusted template `@component(...)` blocks BEFORE interpolating
  // user variables so untrusted variable values can never inject components.
  const nonce = randomBytes(8).toString('hex')
  const { markdown: withPlaceholders, placeholders } = extractComponents(source, theme, nonce, data)
  const interpolated = interpolateVariables(withPlaceholders, data)
  const rendered = renderMarkdownBlocks(interpolated, theme, nonce)

  let html = rendered.html
  let text = rendered.text

  for (const ph of placeholders) {
    html = html.replace(ph.token, () => ph.html)
    text = text.replace(ph.token, () => ph.text)
  }

  if (options.wrapLayout !== false) {
    html = wrapInEmailLayout(html, theme, options)
  }

  return {
    html,
    text: text.replace(/\n{3,}/g, '\n\n').trim(),
  }
}
