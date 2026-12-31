/**
 * Render-time HTML allowlist sanitizer for rich-text blocks.
 *
 * The threat model is a compromised or careless STAFF account, not arbitrary
 * public input - visitors never write block HTML. Applied at render rather
 * than at save so tightening these rules retroactively cleans every stored
 * document on the next request.
 *
 * Uses a strict allowlist of editorial tags and attributes (never a regex
 * denylist), removes blocked elements WITH their content, validates URL
 * attributes after decoding numeric/named entities, and iterates to a fixed
 * point so nested reconstructions cannot survive.
 */

import { safeUrl } from '../markdown'

/** Elements removed together with everything between their tags. */
const VOID_OF_CONTENT = /<(script|style|iframe|object|embed|noscript|template|svg|math|textarea|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
// Strips standard HTML comments, HTML5 bogus `--!>` endings, empty `<!-->`/`<!--->`,
// and unclosed trailing `<!--` comments so nothing hides payloads from sanitization.
const HTML_COMMENTS = /<!--(?:>|->|[\s\S]*?(?:--!?>|$))/g

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr', 'div', 'span',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'b', 'strong', 'i', 'em', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'code', 'pre', 'blockquote', 'q', 'cite', 'abbr',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'a', 'img', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'details', 'summary', 'time',
])

const VOID_TAGS = new Set(['br', 'hr', 'img', 'col'])

const GLOBAL_ATTRS = new Set(['class', 'id', 'title', 'lang', 'dir'])

const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height', 'loading']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  td: new Set(['colspan', 'rowspan']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  ol: new Set(['start', 'type', 'reversed']),
  time: new Set(['datetime']),
  details: new Set(['open']),
}

const MAX_PASSES = 8

function decodeEntitiesForUrl(value: string): string {
  return value
    .replace(/&#x([\da-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const cp = Number(dec)
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : ''
    })
    .replace(/&colon;/gi, ':')
    .replace(/&sol;/gi, '/')
    .replace(/&bsol;/gi, '\\')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, '\'')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function sanitizeAttributes(tag: string, rawAttrs: string): string {
  const tagAllowed = TAG_ATTRS[tag]
  const kept: Array<[string, string | null]> = []
  let hasBlankTarget = false
  let hasRel = false

  // Parse attributes strictly (quoted or unquoted); anything malformed is dropped.
  const attrPattern = /([a-z][a-z0-9:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/gi

  for (const match of rawAttrs.matchAll(attrPattern)) {
    const name = match[1]!.toLowerCase()
    const rawValue = match[2] ?? match[3] ?? match[4] ?? null

    // Never allow inline event handlers or style/script attributes.
    if (name.startsWith('on') || name === 'style' || name === 'srcdoc')
      continue

    const isAllowed = GLOBAL_ATTRS.has(name)
      || (tagAllowed?.has(name) ?? false)
      || (name.startsWith('aria-') && /^aria-[a-z-]+$/.test(name))

    if (!isAllowed)
      continue

    if (name === 'href' || name === 'src') {
      if (rawValue === null)
        continue

      const decoded = decodeEntitiesForUrl(rawValue).trim()
      const kind = tag === 'img' ? 'image' : 'link'
      if (safeUrl(decoded, kind) === null)
        continue

      kept.push([name, decoded])
      continue
    }

    if (name === 'target') {
      const normalized = (rawValue ?? '').toLowerCase()
      if (normalized !== '_blank' && normalized !== '_self')
        continue

      if (normalized === '_blank')
        hasBlankTarget = true
      kept.push([name, normalized])
      continue
    }

    if (name === 'rel') {
      hasRel = true
    }

    kept.push([name, rawValue])
  }

  if (tag === 'a' && hasBlankTarget) {
    if (!hasRel) {
      kept.push(['rel', 'noopener noreferrer'])
    }
    else {
      for (const entry of kept) {
        if (entry[0] === 'rel') {
          const tokens = (entry[1] ?? '')
            .split(/\s+/)
            .map(token => token.trim().toLowerCase())
            .filter(token => token.length > 0 && token !== 'opener')
          if (!tokens.includes('noopener'))
            tokens.push('noopener')
          if (!tokens.includes('noreferrer'))
            tokens.push('noreferrer')
          entry[1] = tokens.join(' ')
        }
      }
    }
  }

  return kept
    .map(([name, val]) => (val === null ? ` ${name}` : ` ${name}="${escapeAttr(val)}"`))
    .join('')
}

function sanitizePass(html: string): string {
  return html
    .replace(HTML_COMMENTS, '')
    .replace(VOID_OF_CONTENT, '')
    // Process every tag (including unclosed trailing tags) through the strict allowlist.
    .replace(/<(\/?)([a-z][a-z0-9:-]*)\b([^<>]*?)(?:>|$)/gi, (_full, slash: string, rawName: string, rawAttrs: string) => {
      const name = rawName.toLowerCase()
      if (!ALLOWED_TAGS.has(name))
        return ''
      if (slash)
        return VOID_TAGS.has(name) ? '' : `</${name}>`

      const selfClosing = rawAttrs.trimEnd().endsWith('/')
      const attrSource = selfClosing ? rawAttrs.trimEnd().slice(0, -1) : rawAttrs
      const attrs = sanitizeAttributes(name, attrSource)
      return VOID_TAGS.has(name) && selfClosing ? `<${name}${attrs} />` : `<${name}${attrs}>`
    })
    // Neutralize STX template delimiters (`{{` and `{!!`) inside sanitized rich text
    // so stored block HTML can never trigger server-side template evaluation (SSTI).
    .replace(/\{\{/g, '&#123;&#123;')
    .replace(/\{!!/g, '&#123;!!')
}

export function sanitizeRichText(html: string): string {
  let current = html

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = current
    current = sanitizePass(current)
    if (current === before)
      return current
  }

  // Still changing after MAX_PASSES means the input is adversarially nested.
  // Drop every tag rather than ship markup we could not stabilise.
  return current.replace(/<[^>]*>/g, '')
}
