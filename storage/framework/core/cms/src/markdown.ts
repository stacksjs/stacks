/**
 * Markdown to HTML for content the reader's browser should not trust, such as
 * blog posts.
 *
 * A post is written in Markdown, not HTML: any HTML in it is shown as the text
 * it is, so a stray `<script>` or `onerror=` reads as characters on the page.
 * Links and images may only point where a link should (http, https, a relative
 * path or an anchor; links may also be mailto). Code in backticks or fences
 * keeps showing `<` as `<`.
 */

/** Options for {@link renderSafeMarkdown}. */
export interface SafeMarkdownOptions {
  /** Give headings `id`s from their text. Default `true`. */
  headingIds?: boolean
  /**
   * Reconstruct allowlisted `<figure><video>...</video></figure>` blocks with
   * safe media URLs instead of escaping them as text. Never runs inside fenced
   * code blocks and discards any unrecognised attributes. Default `false`.
   */
  allowVideos?: boolean
}

const LINK_SCHEMES = ['http', 'https', 'mailto']
const IMAGE_SCHEMES = ['http', 'https']
const VIDEO_MIME = /^video\/[a-z0-9.+-]+$/i

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function readAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const match = re.exec(attrs)
  const raw = match?.[1] ?? match?.[2]
  return raw !== undefined ? decodeEntities(raw) : null
}

function reconstructSafeVideoFigure(rawBlock: string): string | null {
  const videoMatch = /<video\b([^>]*)>([\s\S]*?)<\/video>/i.exec(rawBlock)
  if (!videoMatch)
    return null

  const videoAttrs = videoMatch[1] ?? ''
  const videoInner = videoMatch[2] ?? ''

  const sources: Array<{ src: string, type?: string }> = []
  const directSrc = readAttr(videoAttrs, 'src')

  if (directSrc) {
    const safe = safeUrl(directSrc, 'image')
    if (safe)
      sources.push({ src: safe })
  }

  for (const match of videoInner.matchAll(/<source\b([^>]*)\/?>/gi)) {
    const attrs = match[1] ?? ''
    const rawSrc = readAttr(attrs, 'src')
    if (!rawSrc)
      continue

    const safe = safeUrl(rawSrc, 'image')
    if (!safe)
      continue

    const rawType = readAttr(attrs, 'type')?.trim()
    const type = rawType && VIDEO_MIME.test(rawType) ? rawType : undefined
    sources.push({ src: safe, type })
  }

  if (sources.length === 0)
    return null

  const rawPoster = readAttr(videoAttrs, 'poster')
  const safePoster = rawPoster ? safeUrl(rawPoster, 'image') : null

  const captionMatch = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i.exec(rawBlock)
  const captionText = captionMatch?.[1]
    ? decodeEntities(captionMatch[1].replace(/<[^>]+>/g, '')).trim()
    : ''

  const posterAttr = safePoster ? ` poster="${escapeHtmlText(safePoster)}"` : ''
  const sourcesHtml = sources
    .map(source => `<source src="${escapeHtmlText(source.src)}"${source.type ? ` type="${escapeHtmlText(source.type)}"` : ''}>`)
    .join('')
  const captionHtml = captionText ? `<figcaption>${escapeHtmlText(captionText)}</figcaption>` : ''

  return `<figure class="post-video"><video controls playsinline preload="metadata"${posterAttr}>${sourcesHtml}</video>${captionHtml}</figure>`
}

/**
 * Replace safe `<figure><video>...</video></figure>` blocks outside fenced code
 * blocks with unique placeholders so Markdown escapes everything else without
 * corrupting allowlisted video embeds.
 */
function extractSafeVideoFigures(markdown: string): { markdown: string, figures: Map<string, string> } {
  const figures = new Map<string, string>()
  if (!/<figure\b/i.test(markdown) || !/<video\b/i.test(markdown))
    return { markdown, figures }

  let nonce = 'STACKSVIDEOFIGURE'
  while (markdown.includes(nonce))
    nonce += 'X'

  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const segments: Array<{ fenced: boolean, text: string }> = []
  let buffer: string[] = []
  let fenceChar = ''
  let fenceLen = 0

  const flush = (fenced: boolean) => {
    if (buffer.length > 0) {
      segments.push({ fenced, text: buffer.join('\n') })
      buffer = []
    }
  }

  for (const line of lines) {
    if (!fenceChar) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line)

      if (open) {
        flush(false)
        fenceChar = open[1]![0]!
        fenceLen = open[1]!.length
        buffer.push(line)
        continue
      }

      buffer.push(line)
    }
    else {
      buffer.push(line)
      const close = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`)

      if (close.test(line)) {
        flush(true)
        fenceChar = ''
        fenceLen = 0
      }
    }
  }

  flush(Boolean(fenceChar))

  let index = 0
  const transformed = segments.map((segment) => {
    if (segment.fenced)
      return segment.text

    return segment.text.replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/gi, (block) => {
      const safeFigure = reconstructSafeVideoFigure(block)
      if (!safeFigure)
        return block

      const token = `${nonce}${index++}END`
      figures.set(token, safeFigure)
      return `\n\n${token}\n\n`
    })
  }).join('\n')

  return { markdown: transformed, figures }
}

function restoreSafeVideoFigures(html: string, figures: Map<string, string>): string {
  let out = html

  for (const [token, figure] of figures) {
    out = out.replace(new RegExp(`<p>\\s*${token}\\s*<\\/p>`, 'g'), figure)
    out = out.replaceAll(token, figure)
  }

  return out
}

function safeFromCodePoint(cp: number): string {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : ''
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([\da-f]+);?/gi, (_, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec: string) => safeFromCodePoint(Number(dec)))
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

/**
 * `url` when a reader can follow it safely, otherwise `null`. Single-slash
 * relative paths, anchors and the allowed schemes pass. Protocol-relative URLs
 * (`//...`) and anything with control characters, whitespace or a backslash
 * are refused rather than guessing how a browser would read them.
 */
export function safeUrl(url: string, kind: 'link' | 'image' = 'link'): string | null {
  const value = url.trim()
  if (!value || /[\u0000- \u007F-\u009F\\]/.test(value))
    return null
  // Reject protocol-relative URLs (`//evil.example`, `///evil.example`) and
  // leading slash-backslash forms (including `/%5C` emitted by CommonMark for
  // `/\` and `&sol;&bsol;`) while keeping single-slash relative paths.
  if (value.startsWith('//') || /^\/%5c/i.test(value))
    return null
  // A colon before any `/`, `?` or `#` is a scheme.
  const scheme = /^([^/?#]*):/.exec(value)?.[1]
  if (scheme === undefined)
    return value

  return (kind === 'image' ? IMAGE_SCHEMES : LINK_SCHEMES).includes(scheme.toLowerCase()) ? value : null
}

/** Drop `href`/`src` attributes whose URL is not {@link safeUrl}. */
function filterUrls(html: string): string {
  return html.replace(/<(a|img)\b([^>]*)>/g, (_tag, name: string, attributes: string) => {
    // Walk whole `name="value"` pairs, so text inside a title is never read
    // as an attribute of its own.
    const kept = attributes.replace(/\s([\w:-]+)="([^"]*)"/g, (attribute, key: string, encoded: string) =>
      (key === 'href' || key === 'src') && safeUrl(decodeEntities(encoded), name === 'img' ? 'image' : 'link') === null ? '' : attribute)
    return `<${name}${kept}>`
  })
}

/**
 * Render `markdown` (GitHub-flavoured: tables, task lists, strikethrough,
 * autolinks) to HTML with raw HTML escaped and unsafe URLs removed.
 */
export function renderSafeMarkdown(markdown: string, options: SafeMarkdownOptions = {}): string {
  const extracted = options.allowVideos
    ? extractSafeVideoFigures(markdown)
    : { markdown, figures: new Map<string, string>() }

  const html = Bun.markdown.html(extracted.markdown, {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks: true,
    headings: options.headingIds === false ? undefined : { ids: true },
    noHtmlBlocks: true,
    noHtmlSpans: true,
  })
  const filtered = filterUrls(html)
  return extracted.figures.size > 0 ? restoreSafeVideoFigures(filtered, extracted.figures) : filtered
}
