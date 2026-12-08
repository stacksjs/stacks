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
  // Reject protocol-relative (`//evil.com`) and backslash-prefixed URLs
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    return '#'
  }
  if (/^(?:https?:|mailto:|tel:|cid:|\/(?!\/)|#)/i.test(trimmed)) {
    return trimmed
  }
  return '#'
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
        : colorKey === 'error' || colorKey === 'red'
          ? theme.errorColor
          : theme.primaryColor
      const labelHtml = renderInlineMarkdown(trimmedInner, theme, nonce)
      const html = [
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 24px 0;">`,
        `  <tr>`,
        `    <td align="center">`,
        `      <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; padding: 12px 24px; background-color: ${bgColor}; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 15px; line-height: 1.2;">${labelHtml}</a>`,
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
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin: 20px 0; background-color: ${theme.panelBackgroundColor}; border-left: 4px solid ${theme.panelBorderColor}; border-radius: 4px;">`,
        `  <tr>`,
        `    <td style="padding: 16px 20px; color: ${theme.textColor}; font-size: 15px; line-height: 1.6;">`,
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

    if (name === 'mail::subcopy') {
      const rendered = renderMarkdownBlocks(trimmedInner, theme, nonce)
      const html = [
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top: 24px; padding-top: 16px; border-top: 1px solid ${theme.borderColor};">`,
        `  <tr>`,
        `    <td style="color: ${theme.mutedTextColor}; font-size: 13px; line-height: 1.5;">`,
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
      `<code style="background-color: #f3f4f6; color: #1f2937; padding: 2px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.9em;">${escapeHtml(code)}</code>`,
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
        `<pre style="margin: 16px 0; padding: 14px 16px; background-color: #1f2937; color: #f9fafb; border-radius: 6px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 13px; line-height: 1.5;"><code>${escapeHtml(codeContent)}</code></pre>`,
      )
      textBlocks.push(codeLines.map(l => `    ${l}`).join('\n'))
      continue
    }

    // Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      htmlBlocks.push(`<hr style="border: 0; border-top: 1px solid ${theme.borderColor}; margin: 24px 0;" />`)
      textBlocks.push('----------------------------------------')
      i++
      continue
    }

    // Heading (# .. ######)
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      const level = headingMatch[1]!.length
      const content = headingMatch[2]!.replace(/\s+#+\s*$/, '')
      const sizes = ['24px', '20px', '18px', '16px', '15px', '14px']
      const fontSize = sizes[level - 1] || '16px'
      const marginTop = level === 1 ? '0' : '24px'
      htmlBlocks.push(
        `<h${level} style="margin: ${marginTop} 0 12px 0; color: ${theme.headingColor}; font-size: ${fontSize}; font-weight: 700; line-height: 1.3;">${renderInlineMarkdown(content, theme, nonce)}</h${level}>`,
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
      `<p style="margin: 0 0 16px 0; color: ${theme.textColor}; font-size: 15px; line-height: 1.6;">${renderInlineMarkdown(paraText, theme, nonce)}</p>`,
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
  const appName = options.appName ? escapeHtml(options.appName) : ''
  const headerHtml = appName
    ? `<tr><td align="center" style="padding: 24px 0 16px 0;">${
      options.appUrl
        ? `<a href="${escapeHtml(sanitizeUrl(options.appUrl))}" style="color: ${theme.headingColor}; font-size: 20px; font-weight: 700; text-decoration: none;">${appName}</a>`
        : `<span style="color: ${theme.headingColor}; font-size: 20px; font-weight: 700;">${appName}</span>`
    }</td></tr>`
    : ''

  const footerText = options.footerText
    ?? (options.appName ? `© ${new Date().getFullYear()} ${options.appName}. All rights reserved.` : '')
  const footerHtml = footerText
    ? `<tr><td align="center" style="padding: 20px 24px 32px 24px; color: ${theme.mutedTextColor}; font-size: 12px; line-height: 1.5;">${escapeHtml(footerText)}</td></tr>`
    : ''

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `<title>${title}</title>`,
    '</head>',
    `<body style="margin: 0; padding: 0; background-color: ${theme.backgroundColor}; font-family: ${theme.fontFamily}; color: ${theme.textColor}; -webkit-text-size-adjust: 100%;">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: ${theme.backgroundColor}; padding: 24px 12px;">`,
    '  <tr>',
    '    <td align="center">',
    '      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 600px; margin: 0 auto;">',
    headerHtml,
    '        <tr>',
    `          <td style="background-color: ${theme.contentBackgroundColor}; padding: 32px; border-radius: 8px; border: 1px solid ${theme.borderColor};">`,
    bodyHtml,
    '          </td>',
    '        </tr>',
    footerHtml,
    '      </table>',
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
