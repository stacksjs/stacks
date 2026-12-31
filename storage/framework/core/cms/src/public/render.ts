import type { PageBlock } from '../blocks/types'
import type { PublishedPage } from './resolve'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import process from 'node:process'
import { storagePath } from '@stacksjs/path'
import { getBlock } from '../blocks/registry'
import { sanitizeRichText } from './sanitize'

export interface CmsSiteContextLike {
  id: number
  name?: string
  subdomain?: string
  settings?: Record<string, unknown>
}

let renderTemplateFn: typeof import('@stacksjs/stx').renderTemplate | null = null

async function getRenderTemplate(): Promise<typeof import('@stacksjs/stx').renderTemplate> {
  if (!renderTemplateFn) {
    const mod = await import('@stacksjs/stx')
    renderTemplateFn = mod.renderTemplate
  }

  return renderTemplateFn
}

/**
 * Default directories searched for CMS templates: the app's views first
 * (the usual app-dir-wins override), then the framework defaults.
 */
function defaultViewRoots(): string[] {
  return [
    join(process.cwd(), 'resources/views'),
    // The vendored tree, or the installed @stacksjs/defaults when the app
    // does not vendor it.
    storagePath('framework/defaults/resources/views'),
  ]
}

/**
 * Where a template resolves from: the app's views first (the usual
 * app-dir-wins override), then the framework defaults.
 */
function resolveViewFile(relative: string, roots: readonly string[] = defaultViewRoots()): string | null {
  for (const root of roots) {
    const base = resolve(root)
    const candidate = resolve(base, relative)
    // Containment guard: resolved path must stay strictly inside the views root.
    if (candidate !== base && !candidate.startsWith(`${base}${sep}`))
      continue
    if (existsSync(candidate))
      return candidate
  }

  return null
}

/**
 * Sanitize a CMS page template name against path traversal and unexpected
 * characters. Returns a clean relative template name (without `.stx`), or
 * `null` when the input is empty, default, or unsafe.
 */
export function sanitizeTemplateName(template: string | null | undefined): string | null {
  if (!template || typeof template !== 'string')
    return null

  const trimmed = template.trim().replace(/\.stx$/i, '')
  if (!trimmed || trimmed === 'default' || trimmed === 'page')
    return null

  // Reject backslashes, null bytes, leading/trailing slashes, or traversal segments.
  if (trimmed.includes('\\') || trimmed.includes('\0') || trimmed.startsWith('/') || trimmed.endsWith('/'))
    return null

  const segments = trimmed.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || !/^[a-z0-9][a-z0-9_-]*$/i.test(segment)))
    return null

  return segments.join('/')
}

/**
 * Resolve the `.stx` template file for a CMS page. Tries `cms/<template>.stx`
 * when a safe non-default template name is specified, and falls back cleanly
 * to `cms/page.stx`.
 */
export function resolvePageTemplate(
  template?: string | null,
  roots: readonly string[] = defaultViewRoots(),
): string | null {
  const safeName = sanitizeTemplateName(template)

  if (safeName) {
    const custom = resolveViewFile(`cms/${safeName}.stx`, roots)
    if (custom)
      return custom
  }

  return resolveViewFile('cms/page.stx', roots)
}

/**
 * Render one block through its stx partial. A block whose type is no longer
 * registered, or whose partial is missing, renders as nothing - a stored
 * document must never 500 a public page because the vocabulary moved on.
 */
async function renderBlock(block: PageBlock, site: CmsSiteContextLike): Promise<string> {
  const definition = getBlock(block.type)
  if (!definition)
    return ''

  const partial = resolveViewFile(`${definition.component}.stx`)
  if (!partial)
    return ''

  const props = { ...block.props }
  // The rich-text vocabulary sanitizes at render, by contract with its schema.
  if (typeof props.html === 'string')
    props.html = sanitizeRichText(props.html)

  if (Array.isArray(props.columns)) {
    props.columns = props.columns.map(column =>
      column && typeof column === 'object' && typeof (column as { html?: unknown }).html === 'string'
        ? { ...column as object, html: sanitizeRichText((column as { html: string }).html) }
        : column)
  }

  const renderTemplate = await getRenderTemplate()

  try {
    return await renderTemplate(partial, {
      context: { block: { id: block.id, type: block.type }, props, site },
      templateOnly: true,
      processClientScripts: false,
      injectCSS: false,
    })
  }
  catch (error) {
    // One broken block loses itself, not the page.
    console.error(`[cms] block "${block.type}" failed to render: ${(error as Error).message}`)
    return ''
  }
}

/**
 * Render a published (or previewed) page to a full HTML response. Resolves
 * `cms/<page.template>.stx` when specified and safe, falling back cleanly to
 * `cms/page.stx` (both app-overridable). The template receives the pre-rendered
 * block HTML as `content` plus `page`/`site` for the head and chrome.
 */
export async function renderCmsPage(site: CmsSiteContextLike, page: PublishedPage): Promise<Response> {
  const pieces = await Promise.all(page.blocks.map(block => renderBlock(block, site)))
  const content = pieces.join('\n')
  const isPreview = Boolean(page.isPreview)

  const template = resolvePageTemplate(page.template)

  if (!template) {
    // No template shipped or overridden - serve the bare content so the page
    // still exists; the default template ships with the framework, so this
    // is a broken install, not a normal path.
    return new Response(`<!DOCTYPE html><html><head><title>${escapeHtml(page.title)}</title></head><body>${content}</body></html>`, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        ...(isPreview && { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow' }),
      },
    })
  }

  const renderTemplate = await getRenderTemplate()
  // Inject pre-rendered block HTML AFTER `cms/page.stx` renders using a
  // per-render randomized placeholder token so STX never double-evaluates
  // block content (preventing SSTI and preserving client-side `{{ ... }}`
  // bindings emitted by blocks like `form.stx`).
  const contentToken = `__STACKS_CMS_CONTENT_${randomBytes(12).toString('hex')}__`
  const renderedShell = await renderTemplate(template, {
    context: {
      site,
      page: {
        id: page.id,
        title: page.title,
        path: page.path,
        template: page.template,
        metaDescription: page.metaDescription ?? '',
        isPreview,
      },
      content: contentToken,
    },
    injectCSS: true,
    title: page.title,
  })
  const html = renderedShell.replace(contentToken, () => content)

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // Draft previews must never be cached by CDNs or browsers; published
      // pages use a short shared cache since hosts differ per site.
      'Cache-Control': isPreview ? 'private, no-store' : 'public, max-age=60',
      'Vary': 'Host',
      ...(isPreview && { 'X-Robots-Tag': 'noindex, nofollow' }),
    },
  })
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[char] as string
  ))
}
