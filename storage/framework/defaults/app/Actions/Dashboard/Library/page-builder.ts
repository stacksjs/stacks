import type { AIProvider, ConfiguredAIOptions } from '@stacksjs/ai'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createAIClient } from '@stacksjs/ai'
import { buddyProviderStatus } from '../Buddy/buddy-chat'

export const PAGE_BUILDER_MARKER_PREFIX = '{{-- @stacks-page-builder '
export const PAGE_BUILDER_MARKER_SUFFIX = ' --}}'
const RESERVED_VIEW_DIRS = new Set(['layouts', 'partials', 'components', 'dashboard'])
const MAX_VIEW_SEGMENTS = 4
const MAX_SCANNED_FILES = 250
const MAX_BLOCKS_PER_PAGE = 40

export const PAGE_BUILDER_PALETTES = ['midnight', 'editorial', 'ocean', 'forest', 'sunset'] as const
export type PageBuilderPalette = (typeof PAGE_BUILDER_PALETTES)[number]

export const PAGE_BUILDER_FONTS = ['modern', 'serif', 'mono'] as const
export type PageBuilderFontPair = (typeof PAGE_BUILDER_FONTS)[number]

export const PAGE_BUILDER_BLOCK_TYPES = [
  'navbar',
  'hero',
  'logo-cloud',
  'features',
  'content-split',
  'stats',
  'pricing',
  'testimonials',
  'faq',
  'cta',
  'footer',
  'custom-component',
] as const

export type PageBuilderBlockType = (typeof PAGE_BUILDER_BLOCK_TYPES)[number]

export interface PageBuilderBlock {
  id: string
  type: PageBuilderBlockType
  props: Record<string, any>
}

export interface PageBuilderDocument {
  version: 1
  title: string
  description: string
  viewPath: string
  palette: PageBuilderPalette
  fontPair: PageBuilderFontPair
  blocks: PageBuilderBlock[]
}

export interface ResourceViewEntry {
  name: string
  viewPath: string
  relativePath: string
  routePath: string
  managed: boolean
  bytes: number
  updatedAt: string
}

export interface ResourceFileEntry {
  name: string
  relativePath: string
  category: 'components' | 'layouts' | 'partials'
  tagName?: string
  bytes: number
  updatedAt: string
}

export interface ProjectResourcesInventory {
  views: ResourceViewEntry[]
  components: ResourceFileEntry[]
  layouts: ResourceFileEntry[]
  partials: ResourceFileEntry[]
}

export interface GeneratePageInput {
  prompt: string
  pageType?: string
  palette?: string
  title?: string
  viewPath?: string
}

export interface GeneratePageResult {
  document: PageBuilderDocument
  stxSource: string
  aiSource: 'provider' | 'blueprint'
  provider: AIProvider | null
  model: string | null
}

const PALETTE_CLASSES: Record<PageBuilderPalette, {
  page: string
  surface: string
  mutedSurface: string
  border: string
  heading: string
  body: string
  accentBg: string
  accentText: string
  badge: string
  secondaryBtn: string
}> = {
  midnight: {
    page: 'bg-slate-950 text-slate-100',
    surface: 'bg-slate-900/90 border border-white/10',
    mutedSurface: 'bg-slate-900/50',
    border: 'border-white/10',
    heading: 'text-white',
    body: 'text-slate-300',
    accentBg: 'bg-indigo-500 hover:bg-indigo-400 text-white',
    accentText: 'text-indigo-400',
    badge: 'bg-indigo-500/15 text-indigo-300 border border-indigo-400/25',
    secondaryBtn: 'bg-white/10 hover:bg-white/15 text-white border border-white/15',
  },
  editorial: {
    page: 'bg-stone-50 text-stone-900',
    surface: 'bg-white border border-stone-200/90 shadow-xs',
    mutedSurface: 'bg-stone-100/80',
    border: 'border-stone-200',
    heading: 'text-stone-950',
    body: 'text-stone-600',
    accentBg: 'bg-stone-900 hover:bg-stone-800 text-white',
    accentText: 'text-stone-900',
    badge: 'bg-stone-200/80 text-stone-800 border border-stone-300',
    secondaryBtn: 'bg-white hover:bg-stone-100 text-stone-900 border border-stone-300',
  },
  ocean: {
    page: 'bg-sky-950 text-sky-50',
    surface: 'bg-sky-900/60 border border-sky-300/15',
    mutedSurface: 'bg-sky-900/35',
    border: 'border-sky-300/15',
    heading: 'text-white',
    body: 'text-sky-200/90',
    accentBg: 'bg-cyan-400 hover:bg-cyan-300 text-sky-950',
    accentText: 'text-cyan-300',
    badge: 'bg-cyan-400/15 text-cyan-200 border border-cyan-300/30',
    secondaryBtn: 'bg-white/10 hover:bg-white/15 text-white border border-sky-200/20',
  },
  forest: {
    page: 'bg-emerald-950 text-emerald-50',
    surface: 'bg-emerald-900/55 border border-emerald-300/15',
    mutedSurface: 'bg-emerald-900/30',
    border: 'border-emerald-300/15',
    heading: 'text-white',
    body: 'text-emerald-100/85',
    accentBg: 'bg-emerald-400 hover:bg-emerald-300 text-emerald-950',
    accentText: 'text-emerald-300',
    badge: 'bg-emerald-400/15 text-emerald-200 border border-emerald-300/30',
    secondaryBtn: 'bg-white/10 hover:bg-white/15 text-white border border-emerald-200/20',
  },
  sunset: {
    page: 'bg-amber-50 text-stone-950',
    surface: 'bg-white border border-orange-200 shadow-xs',
    mutedSurface: 'bg-orange-50',
    border: 'border-orange-200',
    heading: 'text-stone-950',
    body: 'text-stone-700',
    accentBg: 'bg-orange-600 hover:bg-orange-500 text-white',
    accentText: 'text-orange-700',
    badge: 'bg-orange-100 text-orange-900 border border-orange-200',
    secondaryBtn: 'bg-white hover:bg-orange-50 text-stone-900 border border-orange-300',
  },
}

const FONT_CLASSES: Record<PageBuilderFontPair, string> = {
  modern: 'font-sans',
  serif: 'font-serif',
  mono: 'font-mono',
}

export function escapeHtml(value: unknown): string {
  const str = String(value ?? '')
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

export function safeBuilderUrl(value: unknown, fallback = '#'): string {
  if (typeof value !== 'string')
    return fallback

  const trimmed = value.trim()
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed))
    return fallback
  if (trimmed.startsWith('#'))
    return trimmed

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\'))
      return fallback

    return trimmed
  }

  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:'
      ? trimmed
      : fallback
  }
  catch {
    return fallback
  }
}

export function isPageBuilderPalette(value: unknown): value is PageBuilderPalette {
  return typeof value === 'string' && (PAGE_BUILDER_PALETTES as readonly string[]).includes(value)
}

export function isPageBuilderFontPair(value: unknown): value is PageBuilderFontPair {
  return typeof value === 'string' && (PAGE_BUILDER_FONTS as readonly string[]).includes(value)
}

export function isPageBuilderBlockType(value: unknown): value is PageBuilderBlockType {
  return typeof value === 'string' && (PAGE_BUILDER_BLOCK_TYPES as readonly string[]).includes(value)
}

/**
 * Validates and normalizes a relative `.stx` file path inside `resources/views/`.
 * Accepts inputs like `"pricing"`, `"pricing.stx"`, `"marketing/launch"`, or
 * `"resources/views/pricing.stx"` and returns `"pricing.stx"` or `{ error }`.
 */
export function validateRelativeViewPath(rawInput: unknown): { viewPath: string, routePath: string } | { error: string } {
  if (typeof rawInput !== 'string')
    return { error: 'A view path inside resources/views/ is required.' }

  let cleaned = rawInput.trim().replaceAll('\\', '/')
  if (cleaned.startsWith('./'))
    cleaned = cleaned.slice(2)
  if (cleaned.startsWith('resources/views/'))
    cleaned = cleaned.slice('resources/views/'.length)
  cleaned = cleaned.replace(/^\/+/, '').replace(/\/+$/, '')

  if (!cleaned)
    return { error: 'View path cannot be empty.' }
  if (cleaned.includes('\0') || cleaned.includes('..'))
    return { error: 'View path must stay within resources/views/.' }

  if (!cleaned.endsWith('.stx'))
    cleaned = `${cleaned}.stx`

  if (cleaned.length > 120)
    return { error: 'View path must be 120 characters or fewer.' }

  const withoutExt = cleaned.slice(0, -'.stx'.length)
  const segments = withoutExt.split('/')
  if (segments.length > MAX_VIEW_SEGMENTS)
    return { error: 'View path may contain at most 4 directory levels.' }

  if (segments.length > 1 && RESERVED_VIEW_DIRS.has(segments[0]!.toLowerCase()))
    return { error: `resources/views/${segments[0]}/ is reserved for layout/partial templates.` }

  for (const seg of segments) {
    if (!seg || !/^[a-z0-9_][a-z0-9_-]*$/i.test(seg))
      return { error: 'Each path segment must start with a letter, digit, or underscore and use only letters, digits, hyphens, or underscores.' }
  }

  const normalizedViewPath = `${segments.join('/')}.stx`
  return {
    viewPath: normalizedViewPath,
    routePath: viewPathToRoutePath(normalizedViewPath),
  }
}

export function viewPathToRoutePath(viewPath: string): string {
  const clean = viewPath.replace(/\.stx$/i, '')
  if (clean === 'index')
    return '/'
  if (clean.endsWith('/index'))
    return `/${clean.slice(0, -'/index'.length)}`

  return `/${clean}`
}

function makeBlockId(type: string, index: number): string {
  return `blk_${type.replace(/[^a-z0-9]/gi, '_')}_${index + 1}`
}

export function defaultBlockProps(type: PageBuilderBlockType, brand = 'Acme Studio'): Record<string, any> {
  switch (type) {
    case 'navbar':
      return {
        brand,
        links: [
          { label: 'Features', href: '#features' },
          { label: 'Pricing', href: '#pricing' },
          { label: 'FAQ', href: '#faq' },
        ],
        ctaLabel: 'Get Started',
        ctaHref: '#cta',
      }
    case 'hero':
      return {
        eyebrow: 'Built with Stacks + STX',
        heading: `Design and ship ${brand} faster than ever`,
        subheading: 'Compose responsive, accessible pages visually and write clean STX templates straight into ./resources/views.',
        primaryLabel: 'Start Building',
        primaryHref: '#cta',
        secondaryLabel: 'Explore Features',
        secondaryHref: '#features',
        align: 'center',
        imageUrl: '',
      }
    case 'logo-cloud':
      return {
        label: 'Trusted by fast-moving product teams',
        logos: ['Northstar', 'Veloce', 'Linearity', 'Kinetix', 'Cloudscale'],
      }
    case 'features':
      return {
        eyebrow: 'Capabilities',
        heading: 'Everything you need to launch with confidence',
        subheading: 'Every section compiles directly to semantic HTML and ts-css utilities inside your repository.',
        columns: 3,
        items: [
          { title: 'Visual Section Studio', description: 'Add, reorder, and customize sections with instant live preview across desktop, tablet, and mobile.' },
          { title: 'Native ./resources Sync', description: 'Reads and writes real .stx files in resources/views and embeds components from resources/components.' },
          { title: 'AI Page Synthesis', description: 'Generate complete landing, pricing, or product pages from a natural-language brief in seconds.' },
        ],
      }
    case 'content-split':
      return {
        eyebrow: 'Workflow',
        heading: 'Zero lock-in: your visual canvas is real code',
        body: 'Unlike hosted site builders that trap your markup behind proprietary schemas, every save writes clean, version-controlled STX templates straight into your project.',
        bullets: [
          'Git-friendly .stx templates in ./resources/views',
          'Drop in your own ./resources/components/*.stx blocks',
          'Responsive typography and accessible contrast out of the box',
        ],
        imagePosition: 'right',
        imageUrl: '',
        ctaLabel: 'Learn More',
        ctaHref: '#pricing',
      }
    case 'stats':
      return {
        items: [
          { value: '99.99%', label: 'Uptime SLA' },
          { value: '<15ms', label: 'Edge Response' },
          { value: '10x', label: 'Faster Launches' },
          { value: '100%', label: 'Git-Owned Source' },
        ],
      }
    case 'pricing':
      return {
        eyebrow: 'Pricing',
        heading: 'Simple, transparent plans that scale with you',
        subheading: 'Start free in local development and scale effortlessly in production.',
        tiers: [
          {
            name: 'Starter',
            price: '$0',
            period: '/month',
            description: 'For solo builders validating a new product.',
            features: ['Unlimited local pages', 'All 12 visual block types', 'Clean .stx source export'],
            ctaLabel: 'Start Free',
            ctaHref: '#cta',
            highlighted: false,
          },
          {
            name: 'Pro',
            price: '$29',
            period: '/month',
            description: 'For growing teams shipping customer-facing sites.',
            features: ['AI page & section generation', 'Custom ./resources/components', 'Custom domains & analytics'],
            ctaLabel: 'Start Pro Trial',
            ctaHref: '#cta',
            highlighted: true,
          },
          {
            name: 'Enterprise',
            price: '$99',
            period: '/month',
            description: 'For organizations with compliance & multi-site needs.',
            features: ['SOC 2, HIPAA & GDPR controls', 'Dedicated cloud deployments', 'Priority SLA support'],
            ctaLabel: 'Contact Sales',
            ctaHref: '#cta',
            highlighted: false,
          },
        ],
      }
    case 'testimonials':
      return {
        eyebrow: 'Customer Stories',
        heading: 'Loved by designers and engineers alike',
        items: [
          { quote: 'We built our entire launch site visually in ten minutes and committed clean .stx files straight to Git.', author: 'Maya Lin', role: 'Head of Product, Northstar' },
          { quote: 'Having Squarespace-level speed inside our own TypeScript codebase completely eliminated marketing bottlenecks.', author: 'Jonas Weber', role: 'CTO, Veloce' },
        ],
      }
    case 'faq':
      return {
        eyebrow: 'FAQ',
        heading: 'Frequently asked questions',
        items: [
          { question: 'Where are pages saved?', answer: 'Every page saves directly to ./resources/views/<slug>.stx in your Stacks repository and serves automatically at /<slug>.' },
          { question: 'Can I use my own STX components?', answer: 'Yes. Open the ./resources tab in the builder to drop any component from ./resources/components/*.stx straight onto your page.' },
          { question: 'Will saving overwrite hand-written views?', answer: 'Hand-authored .stx files without a Page Builder header are protected against accidental overwrite unless you explicitly confirm.' },
        ],
      }
    case 'cta':
      return {
        heading: `Ready to launch ${brand}?`,
        subheading: 'Publish your page straight to ./resources/views and ship to production in minutes.',
        primaryLabel: 'Launch Now',
        primaryHref: '/register',
        secondaryLabel: 'Talk to Us',
        secondaryHref: '/contact',
      }
    case 'footer':
      return {
        brand,
        tagline: 'Crafted visually in the Stacks Admin Panel.',
        links: [
          { label: 'Home', href: '/' },
          { label: 'Pricing', href: '#pricing' },
          { label: 'Privacy', href: '/privacy' },
        ],
        copyright: `${new Date().getFullYear()} ${brand}. All rights reserved.`,
      }
    case 'custom-component':
      return {
        componentName: 'Counter',
        componentPath: 'resources/components/Counter.stx',
        sectionHeading: '',
        propsJson: '{}',
      }
  }
}

function scrubDangerousUriStrings(value: unknown): unknown {
  if (typeof value === 'string')
    return /^\s*(?:javascript|vbscript|data):/i.test(value) ? '#' : value
  if (Array.isArray(value))
    return value.map(item => scrubDangerousUriStrings(item))

  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[k] = scrubDangerousUriStrings(v)
    return out
  }

  return value
}

export function normalizeBuilderDocument(raw: unknown, fallbackViewPath = 'landing.stx'): PageBuilderDocument {
  const input = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {}
  const validatedPath = validateRelativeViewPath(typeof input.viewPath === 'string' && input.viewPath.trim() ? input.viewPath : fallbackViewPath)
  const viewPath = 'viewPath' in validatedPath ? validatedPath.viewPath : 'landing.stx'

  const title = typeof input.title === 'string' && input.title.trim()
    ? input.title.trim().slice(0, 140)
    : 'Untitled Page'
  const description = typeof input.description === 'string'
    ? input.description.trim().slice(0, 320)
    : ''
  const palette: PageBuilderPalette = isPageBuilderPalette(input.palette) ? input.palette : 'midnight'
  const fontPair: PageBuilderFontPair = isPageBuilderFontPair(input.fontPair) ? input.fontPair : 'modern'

  const rawBlocks = Array.isArray(input.blocks) ? input.blocks.slice(0, MAX_BLOCKS_PER_PAGE) : []
  const blocks: PageBuilderBlock[] = []
  const usedIds = new Set<string>()
  const reservedIds = new Set(rawBlocks.map(block => block?.id))

  for (let i = 0; i < rawBlocks.length; i++) {
    const candidate = rawBlocks[i]
    if (!candidate || typeof candidate !== 'object')
      continue

    const rec = candidate as Record<string, unknown>
    if (!isPageBuilderBlockType(rec.type))
      continue

    const defaults = defaultBlockProps(rec.type)
    const rawProps = (rec.props && typeof rec.props === 'object' && !Array.isArray(rec.props))
      ? (rec.props as Record<string, unknown>)
      : {}
    let id = typeof rec.id === 'string' ? rec.id : ''

    if (!/^[a-z0-9_-]{2,64}$/i.test(id) || usedIds.has(id)) {
      let next = i

      do {
        id = makeBlockId(rec.type, next++)
      } while (usedIds.has(id) || reservedIds.has(id))
    }

    usedIds.add(id)

    blocks.push({
      id,
      type: rec.type,
      props: scrubDangerousUriStrings({ ...defaults, ...rawProps }) as Record<string, any>,
    })
  }

  if (blocks.length === 0) {
    blocks.push(
      { id: makeBlockId('navbar', 0), type: 'navbar', props: defaultBlockProps('navbar', title) },
      { id: makeBlockId('hero', 1), type: 'hero', props: defaultBlockProps('hero', title) },
      { id: makeBlockId('features', 2), type: 'features', props: defaultBlockProps('features', title) },
      { id: makeBlockId('cta', 3), type: 'cta', props: defaultBlockProps('cta', title) },
      { id: makeBlockId('footer', 4), type: 'footer', props: defaultBlockProps('footer', title) },
    )
  }

  return {
    version: 1,
    title,
    description,
    viewPath,
    palette,
    fontPair,
    blocks,
  }
}

function sanitizeComponentTag(name: unknown): string {
  const cleaned = String(name ?? '').trim().replace(/\.stx$/i, '').split('/').pop() || ''
  return /^[A-Z][A-Za-z0-9]*$/.test(cleaned) ? cleaned : ''
}

function renderCustomComponentAttrs(propsJson: unknown): string {
  if (typeof propsJson !== 'string' || !propsJson.trim())
    return ''

  try {
    const parsed = JSON.parse(propsJson) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return ''

    const attrs: string[] = []

    for (const [key, val] of Object.entries(parsed)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key))
        continue

      if (typeof val === 'string')
        attrs.push(`${key}="${escapeHtml(val)}"`)
      else if (typeof val === 'number' || typeof val === 'boolean')
        attrs.push(`:${key}="${String(val)}"`)
    }

    return attrs.length > 0 ? ` ${attrs.join(' ')}` : ''
  }
  catch {
    return ''
  }
}

function builderImageUrl(value: unknown): string {
  const url = safeBuilderUrl(value, '')
  return url.startsWith('/') || /^https?:\/\//i.test(url) ? url : ''
}

function compileBlockMarkup(block: PageBuilderBlock, theme: (typeof PALETTE_CLASSES)[PageBuilderPalette]): string {
  const p = block.props || {}

  switch (block.type) {
    case 'navbar': {
      const links = (Array.isArray(p.links) ? p.links.slice(0, 8) : []) as Array<{ href?: unknown, label?: unknown } | null | undefined>
      const linkHtml = links.map(lnk =>
        `        <a href="${escapeHtml(safeBuilderUrl(lnk?.href))}" class="text-sm opacity-80 hover:opacity-100 transition-opacity">${escapeHtml(lnk?.label || 'Link')}</a>`,
      ).join('\n')
      return [
        `  <header data-builder-block="${escapeHtml(block.id)}" class="sticky top-0 z-30 backdrop-blur-md border-b ${theme.border}">`,
        '    <div class="flex flex-wrap gap-4 items-center justify-between mx-auto px-6 py-4 max-w-6xl">',
        `      <a href="/" class="font-bold text-lg tracking-tight ${theme.heading}">${escapeHtml(p.brand || 'Stacks')}</a>`,
        '      <nav aria-label="Page navigation" class="flex flex-wrap gap-6 items-center">',
        linkHtml,
        p.ctaLabel
          ? `        <a href="${escapeHtml(safeBuilderUrl(p.ctaHref))}" class="px-4 py-2 font-medium text-sm rounded-lg transition-colors ${theme.accentBg}">${escapeHtml(p.ctaLabel)}</a>`
          : '',
        '      </nav>',
        '    </div>',
        '  </header>',
      ].filter(Boolean).join('\n')
    }

    case 'hero': {
      const centered = p.align !== 'left'
      const imageUrl = builderImageUrl(p.imageUrl)
      return [
        `  <section data-builder-block="${escapeHtml(block.id)}" class="px-6 py-20 md:py-28">`,
        `    <div class="mx-auto max-w-5xl ${centered ? 'text-center' : 'text-left'}">`,
        p.eyebrow
          ? `      <span class="inline-flex items-center px-3 py-1 font-medium text-xs rounded-full ${theme.badge}">${escapeHtml(p.eyebrow)}</span>`
          : '',
        `      <h1 class="mt-5 font-bold text-4xl tracking-tight sm:text-5xl md:text-6xl ${theme.heading}">${escapeHtml(p.heading || '')}</h1>`,
        p.subheading
          ? `      <p class="mt-6 max-w-2xl text-lg leading-relaxed ${centered ? 'mx-auto' : ''} ${theme.body}">${escapeHtml(p.subheading)}</p>`
          : '',
        (p.primaryLabel || p.secondaryLabel)
          ? [
              `      <div class="flex flex-wrap gap-3 items-center mt-9 ${centered ? 'justify-center' : 'justify-start'}">`,
              p.primaryLabel
                ? `        <a href="${escapeHtml(safeBuilderUrl(p.primaryHref))}" class="px-6 py-3 font-semibold text-sm rounded-xl shadow-sm transition-colors ${theme.accentBg}">${escapeHtml(p.primaryLabel)}</a>`
                : '',
              p.secondaryLabel
                ? `        <a href="${escapeHtml(safeBuilderUrl(p.secondaryHref))}" class="px-6 py-3 font-semibold text-sm rounded-xl transition-colors ${theme.secondaryBtn}">${escapeHtml(p.secondaryLabel)}</a>`
                : '',
              '      </div>',
            ].filter(Boolean).join('\n')
          : '',
        imageUrl
          ? `      <div class="overflow-hidden mt-12 rounded-2xl ${theme.surface}"><img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(p.heading || 'Hero preview')}" class="object-cover max-h-[460px] w-full"></div>`
          : '',
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }

    case 'logo-cloud': {
      const logos = Array.isArray(p.logos) ? p.logos.slice(0, 10) : []
      return [
        `  <section data-builder-block="${escapeHtml(block.id)}" class="px-6 py-10 border-y ${theme.border} ${theme.mutedSurface}">`,
        '    <div class="mx-auto max-w-6xl text-center">',
        p.label ? `      <p class="font-medium text-xs tracking-wider uppercase opacity-70">${escapeHtml(p.label)}</p>` : '',
        '      <div class="flex flex-wrap gap-8 items-center justify-center mt-5">',
        ...logos.map((logo: unknown) => `        <span class="font-semibold text-base tracking-tight opacity-75">${escapeHtml(logo)}</span>`),
        '      </div>',
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }

    case 'features': {
      const cols = Number(p.columns) === 2 ? 'md:grid-cols-2' : Number(p.columns) === 4 ? 'sm:grid-cols-2 lg:grid-cols-4' : 'md:grid-cols-3'
      const items = (Array.isArray(p.items) ? p.items.slice(0, 12) : []) as Array<{ title?: unknown, description?: unknown } | null | undefined>
      return [
        `  <section id="features" data-builder-block="${escapeHtml(block.id)}" class="px-6 py-20">`,
        '    <div class="mx-auto max-w-6xl">',
        '      <div class="mx-auto max-w-2xl text-center">',
        p.eyebrow ? `        <span class="font-semibold text-xs tracking-wider uppercase ${theme.accentText}">${escapeHtml(p.eyebrow)}</span>` : '',
        `        <h2 class="mt-2 font-bold text-3xl tracking-tight sm:text-4xl ${theme.heading}">${escapeHtml(p.heading || '')}</h2>`,
        p.subheading ? `        <p class="mt-3 text-base ${theme.body}">${escapeHtml(p.subheading)}</p>` : '',
        '      </div>',
        `      <div class="grid gap-6 grid-cols-1 ${cols} mt-12">`,
        ...items.map(item => [
          `        <article class="p-6 rounded-2xl ${theme.surface}">`,
          `          <h3 class="font-semibold text-lg ${theme.heading}">${escapeHtml(item?.title || 'Feature')}</h3>`,
          `          <p class="mt-2 text-sm leading-relaxed ${theme.body}">${escapeHtml(item?.description || '')}</p>`,
          '        </article>',
        ].join('\n')),
        '      </div>',
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }

    case 'content-split': {
      const bullets = Array.isArray(p.bullets) ? p.bullets.slice(0, 8) : []
      const imageUrl = builderImageUrl(p.imageUrl)
      const mediaFirst = p.imagePosition === 'left'
      const mediaPanel = imageUrl
        ? `        <div class="overflow-hidden rounded-2xl ${theme.surface}"><img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(p.heading || '')}" class="object-cover h-full w-full"></div>`
        : `        <div class="flex flex-col justify-center p-8 min-h-64 rounded-2xl ${theme.surface}"><span class="font-mono text-xs uppercase opacity-60">./resources/views</span><p class="mt-3 font-semibold text-xl ${theme.heading}">${escapeHtml(p.heading || '')}</p><p class="mt-2 text-sm ${theme.body}">Live STX template synchronized with your Stacks workspace.</p></div>`
      const textPanel = [
        '        <div>',
        p.eyebrow ? `          <span class="font-semibold text-xs tracking-wider uppercase ${theme.accentText}">${escapeHtml(p.eyebrow)}</span>` : '',
        `          <h2 class="mt-2 font-bold text-3xl tracking-tight ${theme.heading}">${escapeHtml(p.heading || '')}</h2>`,
        p.body ? `          <p class="mt-4 text-base leading-relaxed ${theme.body}">${escapeHtml(p.body)}</p>` : '',
        bullets.length > 0
          ? [
              '          <ul class="mt-6 space-y-2.5 text-sm">',
              ...bullets.map((b: unknown) => `            <li class="flex gap-2.5 items-start"><span class="font-bold ${theme.accentText}">&#10003;</span><span>${escapeHtml(b)}</span></li>`),
              '          </ul>',
            ].join('\n')
          : '',
        p.ctaLabel
          ? `          <div class="mt-7"><a href="${escapeHtml(safeBuilderUrl(p.ctaHref))}" class="inline-flex px-5 py-2.5 font-semibold text-sm rounded-xl transition-colors ${theme.accentBg}">${escapeHtml(p.ctaLabel)}</a></div>`
          : '',
        '        </div>',
      ].filter(Boolean).join('\n')

      return [
        `  <section data-builder-block="${escapeHtml(block.id)}" class="px-6 py-20">`,
        '    <div class="grid gap-10 grid-cols-1 items-center lg:grid-cols-2 mx-auto max-w-6xl">',
        mediaFirst ? mediaPanel : textPanel,
        mediaFirst ? textPanel : mediaPanel,
        '    </div>',
        '  </section>',
      ].join('\n')
    }

    case 'stats': {
      const items = (Array.isArray(p.items) ? p.items.slice(0, 6) : []) as Array<{ value?: unknown, label?: unknown } | null | undefined>
      return [
        `  <section data-builder-block="${escapeHtml(block.id)}" class="px-6 py-14 border-y ${theme.border} ${theme.mutedSurface}">`,
        '    <div class="grid gap-8 grid-cols-2 md:grid-cols-4 mx-auto max-w-6xl text-center">',
        ...items.map(item => [
          '      <div>',
          `        <p class="font-bold tabular-nums text-3xl sm:text-4xl ${theme.heading}">${escapeHtml(item?.value || '0')}</p>`,
          `        <p class="mt-1 text-sm ${theme.body}">${escapeHtml(item?.label || '')}</p>`,
          '      </div>',
        ].join('\n')),
        '    </div>',
        '  </section>',
      ].join('\n')
    }

    case 'pricing': {
      const tiers = (Array.isArray(p.tiers) ? p.tiers.slice(0, 4) : []) as Array<{ name?: unknown, price?: unknown, period?: unknown, description?: unknown, features?: unknown, highlighted?: unknown, ctaHref?: unknown, ctaLabel?: unknown } | null | undefined>
      const gridCols = tiers.length === 2 ? 'md:grid-cols-2 max-w-4xl' : 'lg:grid-cols-3 max-w-6xl'
      return [
        `  <section id="pricing" data-builder-block="${escapeHtml(block.id)}" class="px-6 py-20">`,
        `    <div class="mx-auto ${gridCols}">`,
        '      <div class="mx-auto max-w-2xl text-center">',
        p.eyebrow ? `        <span class="font-semibold text-xs tracking-wider uppercase ${theme.accentText}">${escapeHtml(p.eyebrow)}</span>` : '',
        `        <h2 class="mt-2 font-bold text-3xl tracking-tight sm:text-4xl ${theme.heading}">${escapeHtml(p.heading || '')}</h2>`,
        p.subheading ? `        <p class="mt-3 text-base ${theme.body}">${escapeHtml(p.subheading)}</p>` : '',
        '      </div>',
        `      <div class="grid gap-6 grid-cols-1 ${tiers.length === 2 ? 'md:grid-cols-2' : 'lg:grid-cols-3'} mt-12">`,
        ...tiers.map((tier) => {
          const feats = Array.isArray(tier?.features) ? tier.features.slice(0, 10) : []
          const highlighted = Boolean(tier?.highlighted)
          return [
            `        <article class="flex flex-col p-7 rounded-2xl ${theme.surface} ${highlighted ? 'ring-2 ring-indigo-500' : ''}">`,
            '          <div class="flex items-center justify-between">',
            `            <h3 class="font-semibold text-lg ${theme.heading}">${escapeHtml(tier?.name || 'Plan')}</h3>`,
            highlighted ? `            <span class="px-2.5 py-0.5 font-medium text-xs rounded-full ${theme.badge}">Popular</span>` : '',
            '          </div>',
            '          <div class="flex gap-1 items-baseline mt-4">',
            `            <span class="font-bold text-4xl tracking-tight ${theme.heading}">${escapeHtml(tier?.price || '$0')}</span>`,
            tier?.period ? `            <span class="text-sm ${theme.body}">${escapeHtml(tier.period)}</span>` : '',
            '          </div>',
            tier?.description ? `          <p class="mt-3 text-sm ${theme.body}">${escapeHtml(tier.description)}</p>` : '',
            '          <ul class="flex-1 mt-6 space-y-2.5 text-sm">',
            ...feats.map((f: unknown) => `            <li class="flex gap-2 items-start"><span class="${theme.accentText}">&#10003;</span><span>${escapeHtml(f)}</span></li>`),
            '          </ul>',
            `          <a href="${escapeHtml(safeBuilderUrl(tier?.ctaHref))}" class="block mt-8 px-4 py-2.5 font-semibold text-center text-sm rounded-xl transition-colors ${highlighted ? theme.accentBg : theme.secondaryBtn}">${escapeHtml(tier?.ctaLabel || 'Choose Plan')}</a>`,
            '        </article>',
          ].filter(Boolean).join('\n')
        }),
        '      </div>',
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }

    case 'testimonials': {
      const items = (Array.isArray(p.items) ? p.items.slice(0, 6) : []) as Array<{ quote?: unknown, author?: unknown, role?: unknown } | null | undefined>
      return [
        `  <section data-builder-block="${escapeHtml(block.id)}" class="px-6 py-20 ${theme.mutedSurface}">`,
        '    <div class="mx-auto max-w-6xl">',
        '      <div class="mx-auto max-w-2xl text-center">',
        p.eyebrow ? `        <span class="font-semibold text-xs tracking-wider uppercase ${theme.accentText}">${escapeHtml(p.eyebrow)}</span>` : '',
        `        <h2 class="mt-2 font-bold text-3xl tracking-tight ${theme.heading}">${escapeHtml(p.heading || '')}</h2>`,
        '      </div>',
        '      <div class="grid gap-6 grid-cols-1 md:grid-cols-2 mt-12">',
        ...items.map(item => [
          `        <figure class="p-6 rounded-2xl ${theme.surface}">`,
          `          <blockquote class="text-base leading-relaxed ${theme.heading}">&ldquo;${escapeHtml(item?.quote || '')}&rdquo;</blockquote>`,
          '          <figcaption class="mt-4 text-sm">',
          `            <span class="font-semibold ${theme.heading}">${escapeHtml(item?.author || '')}</span>`,
          item?.role ? `            <span class="block text-xs ${theme.body}">${escapeHtml(item.role)}</span>` : '',
          '          </figcaption>',
          '        </figure>',
        ].filter(Boolean).join('\n')),
        '      </div>',
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }

    case 'faq': {
      const items = (Array.isArray(p.items) ? p.items.slice(0, 12) : []) as Array<{ question?: unknown, answer?: unknown } | null | undefined>
      return [
        `  <section id="faq" data-builder-block="${escapeHtml(block.id)}" class="px-6 py-20">`,
        '    <div class="mx-auto max-w-3xl">',
        '      <div class="text-center">',
        p.eyebrow ? `        <span class="font-semibold text-xs tracking-wider uppercase ${theme.accentText}">${escapeHtml(p.eyebrow)}</span>` : '',
        `        <h2 class="mt-2 font-bold text-3xl tracking-tight ${theme.heading}">${escapeHtml(p.heading || '')}</h2>`,
        '      </div>',
        '      <div class="mt-10 space-y-3">',
        ...items.map(item => [
          `        <details class="p-5 rounded-xl ${theme.surface}">`,
          `          <summary class="font-semibold text-base cursor-pointer ${theme.heading}">${escapeHtml(item?.question || '')}</summary>`,
          `          <p class="mt-3 text-sm leading-relaxed ${theme.body}">${escapeHtml(item?.answer || '')}</p>`,
          '        </details>',
        ].join('\n')),
        '      </div>',
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }

    case 'cta': {
      return [
        `  <section id="cta" data-builder-block="${escapeHtml(block.id)}" class="px-6 py-20">`,
        `    <div class="mx-auto p-10 sm:p-14 max-w-5xl text-center rounded-3xl ${theme.surface}">`,
        `      <h2 class="font-bold text-3xl tracking-tight sm:text-4xl ${theme.heading}">${escapeHtml(p.heading || '')}</h2>`,
        p.subheading ? `      <p class="mt-4 mx-auto max-w-2xl text-base ${theme.body}">${escapeHtml(p.subheading)}</p>` : '',
        '      <div class="flex flex-wrap gap-3 items-center justify-center mt-8">',
        p.primaryLabel
          ? `        <a href="${escapeHtml(safeBuilderUrl(p.primaryHref))}" class="px-6 py-3 font-semibold text-sm rounded-xl transition-colors ${theme.accentBg}">${escapeHtml(p.primaryLabel)}</a>`
          : '',
        p.secondaryLabel
          ? `        <a href="${escapeHtml(safeBuilderUrl(p.secondaryHref))}" class="px-6 py-3 font-semibold text-sm rounded-xl transition-colors ${theme.secondaryBtn}">${escapeHtml(p.secondaryLabel)}</a>`
          : '',
        '      </div>',
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }

    case 'footer': {
      const links = (Array.isArray(p.links) ? p.links.slice(0, 10) : []) as Array<{ href?: unknown, label?: unknown } | null | undefined>
      return [
        `  <footer data-builder-block="${escapeHtml(block.id)}" class="px-6 py-12 border-t ${theme.border}">`,
        '    <div class="flex flex-wrap gap-6 items-center justify-between mx-auto max-w-6xl">',
        '      <div>',
        `        <p class="font-bold text-base ${theme.heading}">${escapeHtml(p.brand || 'Stacks')}</p>`,
        p.tagline ? `        <p class="mt-1 text-xs ${theme.body}">${escapeHtml(p.tagline)}</p>` : '',
        '      </div>',
        '      <nav aria-label="Footer navigation" class="flex flex-wrap gap-5 text-sm">',
        ...links.map(lnk => `        <a href="${escapeHtml(safeBuilderUrl(lnk?.href))}" class="opacity-75 hover:opacity-100 transition-opacity">${escapeHtml(lnk?.label || 'Link')}</a>`),
        '      </nav>',
        '    </div>',
        p.copyright ? `    <p class="mt-8 mx-auto max-w-6xl text-xs opacity-60">${escapeHtml(p.copyright)}</p>` : '',
        '  </footer>',
      ].filter(Boolean).join('\n')
    }

    case 'custom-component': {
      const tagName = sanitizeComponentTag(p.componentName)
      if (!tagName) {
        return `  <section data-builder-block="${escapeHtml(block.id)}" class="px-6 py-12"><div class="mx-auto p-6 max-w-4xl rounded-xl ${theme.surface}"><p class="text-sm ${theme.body}">Select a valid PascalCase component from ./resources/components.</p></div></section>`
      }
      const attrs = renderCustomComponentAttrs(p.propsJson)
      return [
        `  <section data-builder-block="${escapeHtml(block.id)}" class="px-6 py-12">`,
        '    <div class="mx-auto max-w-6xl">',
        p.sectionHeading ? `      <h2 class="mb-6 font-bold text-2xl ${theme.heading}">${escapeHtml(p.sectionHeading)}</h2>` : '',
        `      <${tagName}${attrs} />`,
        '    </div>',
        '  </section>',
      ].filter(Boolean).join('\n')
    }
  }
}

/**
 * Compiles a visual `PageBuilderDocument` into a standalone, round-trippable
 * `.stx` template ready to be written into `resources/views/<viewPath>`.
 */
export function compilePageBuilderToStx(rawDoc: PageBuilderDocument): string {
  const doc = normalizeBuilderDocument(rawDoc, rawDoc.viewPath)
  const theme = PALETTE_CLASSES[doc.palette]
  const fontClass = FONT_CLASSES[doc.fontPair]

  // Escape `--}}` inside serialized JSON so the STX comment marker can never close early.
  const serializedMeta = JSON.stringify(doc).replaceAll('--}}', '--\\u007d\\u007d')
  const sectionsHtml = doc.blocks.map(block => compileBlockMarkup(block, theme)).join('\n\n')

  return [
    `${PAGE_BUILDER_MARKER_PREFIX}${serializedMeta}${PAGE_BUILDER_MARKER_SUFFIX}`,
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${escapeHtml(doc.title)}</title>`,
    doc.description ? `  <meta name="description" content="${escapeHtml(doc.description)}">` : '',
    '</head>',
    `<body class="min-h-screen antialiased ${fontClass} ${theme.page}">`,
    '<main>',
    sectionsHtml,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].filter(line => line !== '').join('\n').replace(/\n$/, '\n')
}

// Loading a saved page must never silently replace unsupported sections with defaults.
function isEditableDocument(value: unknown): value is PageBuilderDocument {
  const doc = value as Partial<PageBuilderDocument> | null
  return doc?.version === 1
    && typeof doc.title === 'string'
    && typeof doc.description === 'string'
    && typeof doc.viewPath === 'string'
    && isPageBuilderPalette(doc.palette)
    && isPageBuilderFontPair(doc.fontPair)
    && Array.isArray(doc.blocks)
    && doc.blocks.length > 0
    && doc.blocks.length <= MAX_BLOCKS_PER_PAGE
    && doc.blocks.every(block => isPageBuilderBlockType(block?.type)
      && typeof block.id === 'string'
      && block.props && typeof block.props === 'object' && !Array.isArray(block.props))
}

export function parsePageBuilderFromStx(
  source: string,
  fallbackViewPath = 'landing.stx',
): { managed: true, document: PageBuilderDocument } | { managed: false } {
  source = source.trimStart()
  if (!source.startsWith(PAGE_BUILDER_MARKER_PREFIX))
    return { managed: false }

  const jsonStart = PAGE_BUILDER_MARKER_PREFIX.length
  const end = source.indexOf(PAGE_BUILDER_MARKER_SUFFIX, jsonStart)
  if (end === -1)
    return { managed: false }

  try {
    const rawJson = source.slice(jsonStart, end).trim()
    const parsed: unknown = JSON.parse(rawJson)
    if (!isEditableDocument(parsed))
      return { managed: false }

    return {
      managed: true,
      document: normalizeBuilderDocument(parsed, fallbackViewPath),
    }
  }
  catch {
    return { managed: false }
  }
}

function walkStxDirectory(dir: string, include?: (path: string, directory: boolean) => boolean, acc: string[] = []): string[] {
  if (!existsSync(dir) || acc.length >= MAX_SCANNED_FILES)
    return acc

  let dirStat

  try {
    dirStat = lstatSync(dir)
  }
  catch {
    return acc
  }

  if (!dirStat.isDirectory() || dirStat.isSymbolicLink())
    return acc

  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))

  for (const entry of entries) {
    if (acc.length >= MAX_SCANNED_FILES)
      break
    if (entry.name.startsWith('.'))
      continue

    const full = join(dir, entry.name)
    let stat

    try {
      stat = lstatSync(full)
    }
    catch {
      continue
    }

    if (stat.isSymbolicLink() || (include && !include(full, stat.isDirectory())))
      continue

    if (stat.isDirectory()) {
      walkStxDirectory(full, include, acc)
    }
    else if (stat.isFile() && extname(entry.name).toLowerCase() === '.stx') {
      acc.push(full)
    }
  }

  return acc
}

export function scanProjectResources(projectRoot: string): ProjectResourcesInventory {
  const viewsRoot = resolve(projectRoot, 'resources/views')
  const componentsRoot = resolve(projectRoot, 'resources/components')
  const layoutsRoot = resolve(projectRoot, 'resources/layouts')
  const partialsRoot = resolve(projectRoot, 'resources/partials')

  const views: ResourceViewEntry[] = []
  const isView = (full: string, directory: boolean): boolean => {
    const path = relative(viewsRoot, full).split(sep).join('/')
    if (directory)
      return !RESERVED_VIEW_DIRS.has(path.toLowerCase()) && path.split('/').length < MAX_VIEW_SEGMENTS

    const result = validateRelativeViewPath(path)
    return 'viewPath' in result && result.viewPath === path
  }

  for (const full of walkStxDirectory(viewsRoot, isView)) {
    const relToViews = relative(viewsRoot, full).split(sep).join('/')
    const stats = lstatSync(full)
    let managed = false

    try {
      managed = parsePageBuilderFromStx(readFileSync(full, 'utf8'), relToViews).managed
    }
    catch {
      managed = false
    }

    views.push({
      name: relToViews.slice(0, -'.stx'.length),
      viewPath: relToViews,
      relativePath: `resources/views/${relToViews}`,
      routePath: viewPathToRoutePath(relToViews),
      managed,
      bytes: stats.size,
      updatedAt: stats.mtime.toISOString(),
    })
  }

  const mapCategory = (root: string, category: 'components' | 'layouts' | 'partials'): ResourceFileEntry[] => {
    return walkStxDirectory(root).map((full) => {
      const stats = lstatSync(full)
      const rel = relative(root, full).split(sep).join('/')
      const baseName = rel.slice(0, -'.stx'.length)
      const leaf = baseName.split('/').pop() || baseName
      return {
        name: baseName,
        relativePath: `resources/${category}/${rel}`,
        category,
        ...(category === 'components' && /^[A-Z][A-Za-z0-9]*$/.test(leaf) ? { tagName: leaf } : {}),
        bytes: stats.size,
        updatedAt: stats.mtime.toISOString(),
      }
    })
  }

  return {
    views,
    components: mapCategory(componentsRoot, 'components'),
    layouts: mapCategory(layoutsRoot, 'layouts'),
    partials: mapCategory(partialsRoot, 'partials'),
  }
}

function assertNoSymlinkAncestors(baseRoot: string, targetPath: string): void {
  const rel = relative(baseRoot, targetPath)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error('Target path escapes resources/views.')

  const parts = rel.split(sep).filter(Boolean)
  let current = baseRoot
  if (existsSync(current) && lstatSync(current).isSymbolicLink())
    throw new Error('Refusing to traverse symbolic link at resources/views.')

  for (const part of parts) {
    current = join(current, part)
    if (existsSync(current) && lstatSync(current).isSymbolicLink())
      throw new Error(`Refusing to write through symbolic link: ${part}`)
  }
}

export function readProjectViewFile(
  projectRoot: string,
  rawViewPath: string,
): { viewPath: string, relativePath: string, routePath: string, rawSource: string, managed: boolean, document: PageBuilderDocument | null } | { error: string, status: 404 | 422 } {
  const validated = validateRelativeViewPath(rawViewPath)
  if ('error' in validated)
    return { error: validated.error, status: 422 }

  const viewsRoot = resolve(projectRoot, 'resources/views')
  const fullPath = resolve(viewsRoot, validated.viewPath)
  try {
    assertNoSymlinkAncestors(viewsRoot, fullPath)
  }
  catch (err) {
    return { error: err instanceof Error ? err.message : 'Invalid view path.', status: 422 }
  }

  if (!existsSync(fullPath))
    return { error: `resources/views/${validated.viewPath} does not exist.`, status: 404 }

  const rawSource = readFileSync(fullPath, 'utf8')
  const parsed = parsePageBuilderFromStx(rawSource, validated.viewPath)
  return {
    viewPath: validated.viewPath,
    relativePath: `resources/views/${validated.viewPath}`,
    routePath: validated.routePath,
    rawSource,
    managed: parsed.managed,
    document: parsed.managed ? { ...parsed.document, viewPath: validated.viewPath } : null,
  }
}

export function saveProjectViewDocument(
  projectRoot: string,
  rawDoc: unknown,
  options: { overwrite?: unknown } = {},
): { savedPath: string, viewPath: string, routePath: string, bytes: number, stxSource: string } | { error: string, status: 409 | 422, requiresOverwriteConfirmation?: boolean } {
  if (!isEditableDocument(rawDoc))
    return { error: `A valid version 1 page with 1 to ${MAX_BLOCKS_PER_PAGE} supported sections is required.`, status: 422 }

  const validated = validateRelativeViewPath(rawDoc.viewPath)
  if ('error' in validated)
    return { error: validated.error, status: 422 }

  const viewsRoot = resolve(projectRoot, 'resources/views')
  const fullPath = resolve(viewsRoot, validated.viewPath)

  try {
    const resourcesDir = resolve(projectRoot, 'resources')
    if (existsSync(resourcesDir) && lstatSync(resourcesDir).isSymbolicLink())
      return { error: 'Refusing to write through symbolic link at resources/.', status: 422 }

    assertNoSymlinkAncestors(viewsRoot, fullPath)
  }
  catch (err) {
    return { error: err instanceof Error ? err.message : 'Unsafe view path.', status: 422 }
  }

  if (existsSync(fullPath)) {
    const existing = readFileSync(fullPath, 'utf8')
    const parsed = parsePageBuilderFromStx(existing, validated.viewPath)
    if (!parsed.managed && options.overwrite !== true) {
      return {
        error: `resources/views/${validated.viewPath} is an existing hand-authored STX template. Confirm overwrite or choose a new view path.`,
        status: 409,
        requiresOverwriteConfirmation: true,
      }
    }
  }

  const normalized = normalizeBuilderDocument({ ...rawDoc, viewPath: validated.viewPath }, validated.viewPath)
  const stxSource = compilePageBuilderToStx(normalized)
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, stxSource, 'utf8')
  const stats = lstatSync(fullPath)

  return {
    savedPath: `resources/views/${validated.viewPath}`,
    viewPath: validated.viewPath,
    routePath: validated.routePath,
    bytes: stats.size,
    stxSource,
  }
}

export function deleteProjectViewDocument(
  projectRoot: string,
  rawViewPath: string,
): { deletedPath: string } | { error: string, status: 403 | 404 | 422 } {
  const validated = validateRelativeViewPath(rawViewPath)
  if ('error' in validated)
    return { error: validated.error, status: 422 }

  const viewsRoot = resolve(projectRoot, 'resources/views')
  const fullPath = resolve(viewsRoot, validated.viewPath)
  try {
    assertNoSymlinkAncestors(viewsRoot, fullPath)
  }
  catch (err) {
    return { error: err instanceof Error ? err.message : 'Invalid view path.', status: 422 }
  }

  if (!existsSync(fullPath))
    return { error: `resources/views/${validated.viewPath} does not exist.`, status: 404 }

  const existing = readFileSync(fullPath, 'utf8')
  const parsed = parsePageBuilderFromStx(existing, validated.viewPath)
  if (!parsed.managed) {
    return {
      error: `Refusing to delete hand-authored template resources/views/${validated.viewPath} from Page Builder.`,
      status: 403,
    }
  }

  unlinkSync(fullPath)
  return { deletedPath: `resources/views/${validated.viewPath}` }
}

function inferBrandFromPrompt(prompt: string, explicitTitle?: string): string {
  if (explicitTitle && explicitTitle.trim())
    return explicitTitle.trim().slice(0, 60)

  const forMatch = /\b(?:for|called|named)\s+([A-Z][A-Za-z0-9]*(?:\s+[A-Z][A-Za-z0-9]*){0,2})/.exec(prompt)
  if (forMatch?.[1])
    return forMatch[1].trim()

  const quoted = /["']([^"']{2,40})["']/.exec(prompt)
  if (quoted?.[1])
    return quoted[1].trim()

  const words = prompt
    .replace(/[^a-zA-Z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !/^(?:create|build|make|design|generate|landing|page|website|for|with|and|the|modern|clean|dark|light)$/i.test(w))
    .slice(0, 2)

  if (words.length > 0)
    return words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')

  return 'Stacks Studio'
}

function inferPaletteFromPrompt(prompt: string, explicitPalette?: string): PageBuilderPalette {
  if (isPageBuilderPalette(explicitPalette))
    return explicitPalette

  const lower = prompt.toLowerCase()
  if (/\b(?:ocean|blue|cyan|marine|fintech|cloud)\b/.test(lower))
    return 'ocean'
  if (/\b(?:forest|green|emerald|climate|health|sustainability|eco)\b/.test(lower))
    return 'forest'
  if (/\b(?:sunset|warm|orange|amber|restaurant|hospitality|creative)\b/.test(lower))
    return 'sunset'
  if (/\b(?:light|minimal|editorial|paper|clean|magazine|portfolio)\b/.test(lower))
    return 'editorial'

  return 'midnight'
}

function slugifyViewName(brand: string): string {
  const slug = brand
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `${slug || 'generated-page'}.stx`
}

/**
 * Deterministic Smart Blueprint synthesizer so AI page generation works offline
 * and in local checkouts before cloud LLM keys are configured.
 */
export function synthesizeBlueprintPage(input: GeneratePageInput): PageBuilderDocument {
  const prompt = input.prompt.trim()
  const lower = prompt.toLowerCase()
  const brand = inferBrandFromPrompt(prompt, input.title)
  const palette = inferPaletteFromPrompt(prompt, input.palette)
  const fontPair: PageBuilderFontPair = /\b(?:editorial|serif|luxury|magazine|law)\b/.test(lower)
    ? 'serif'
    : /\b(?:developer|cli|terminal|devops|api)\b/.test(lower)
        ? 'mono'
        : 'modern'

  const validatedPath = input.viewPath
    ? validateRelativeViewPath(input.viewPath)
    : validateRelativeViewPath(slugifyViewName(brand))
  const viewPath = 'viewPath' in validatedPath ? validatedPath.viewPath : 'generated-page.stx'

  const pageType = (input.pageType || '').toLowerCase()
  const wantsPricing = pageType === 'pricing' || /\b(?:pricing|plans?|tiers?|subscriptions?|billing)\b/.test(lower)
  const wantsFaq = pageType === 'pricing' || /\b(?:faqs?|questions?|support|help)\b/.test(lower)
  const wantsTestimonials = /\b(?:testimonials?|reviews?|customers?|quotes?|social proof|saas|landing)\b/.test(lower) || pageType === 'landing'
  const wantsStats = /\b(?:stats?|metrics?|numbers?|kpis?|enterprise|scale|benchmarks?|impact)\b/.test(lower) || pageType === 'landing'
  const wantsSplit = /\b(?:about|story|stories|mission|workflows?|products?|showcase|portfolio|splits?|narrative)\b/.test(lower) || pageType === 'about' || pageType === 'product'

  const isDevOrCloud = /\b(?:developer|cloud|cli|terminal|devops|api|platform|infra|edge|sdk)\b/.test(lower)
  const isHealthOrClimate = /\b(?:health|clinic|medical|climate|sustainability|eco|green|energy)\b/.test(lower)
  const isCommerceOrCreative = /\b(?:shop|store|commerce|retail|restaurant|studio|agency|design|creative)\b/.test(lower)

  const synthesizedHeading = pageType === 'pricing'
    ? `Predictable plans built for ${brand} teams`
    : pageType === 'about'
      ? `The mission and craft behind ${brand}`
      : pageType === 'portfolio'
        ? `Selected work and product systems by ${brand}`
        : isDevOrCloud
          ? `Ship and scale on ${brand} without infrastructure friction`
          : isHealthOrClimate
            ? `Measurable impact and modern care powered by ${brand}`
            : isCommerceOrCreative
              ? `Thoughtfully crafted digital experiences from ${brand}`
              : `The modern workspace built for ${brand} teams`

  const synthesizedSubheading = pageType === 'pricing'
    ? `Start free in development and scale ${brand} with transparent tiers, predictable usage, and enterprise readiness.`
    : isDevOrCloud
      ? `${brand} unifies instant deployments, observability, and edge performance so your engineering team ships with confidence.`
      : `Launch faster with responsive visual blocks, clean STX templates, and production-ready sections tailored for ${brand}.`

  const blocks: PageBuilderBlock[] = [
    {
      id: makeBlockId('navbar', 0),
      type: 'navbar',
      props: {
        ...defaultBlockProps('navbar', brand),
        brand,
      },
    },
    {
      id: makeBlockId('hero', 1),
      type: 'hero',
      props: {
        eyebrow: pageType === 'pricing' ? `${brand} Pricing` : `Introducing ${brand}`,
        heading: synthesizedHeading,
        subheading: synthesizedSubheading,
        primaryLabel: wantsPricing ? 'Compare Plans' : 'Get Started',
        primaryHref: wantsPricing ? '#pricing' : '#cta',
        secondaryLabel: 'See Capabilities',
        secondaryHref: '#features',
        align: 'center',
        imageUrl: '',
      },
    },
  ]

  if (wantsStats) {
    blocks.push({
      id: makeBlockId('stats', blocks.length),
      type: 'stats',
      props: defaultBlockProps('stats', brand),
    })
  }
  else {
    blocks.push({
      id: makeBlockId('logo-cloud', blocks.length),
      type: 'logo-cloud',
      props: defaultBlockProps('logo-cloud', brand),
    })
  }

  blocks.push({
    id: makeBlockId('features', blocks.length),
    type: 'features',
    props: {
      ...defaultBlockProps('features', brand),
      heading: `Why teams choose ${brand}`,
    },
  })

  if (wantsSplit) {
    blocks.push({
      id: makeBlockId('content-split', blocks.length),
      type: 'content-split',
      props: {
        ...defaultBlockProps('content-split', brand),
        heading: `Inside the ${brand} experience`,
      },
    })
  }

  if (wantsPricing) {
    blocks.push({
      id: makeBlockId('pricing', blocks.length),
      type: 'pricing',
      props: defaultBlockProps('pricing', brand),
    })
  }

  if (wantsTestimonials) {
    blocks.push({
      id: makeBlockId('testimonials', blocks.length),
      type: 'testimonials',
      props: defaultBlockProps('testimonials', brand),
    })
  }

  if (wantsFaq) {
    blocks.push({
      id: makeBlockId('faq', blocks.length),
      type: 'faq',
      props: defaultBlockProps('faq', brand),
    })
  }

  blocks.push(
    {
      id: makeBlockId('cta', blocks.length),
      type: 'cta',
      props: defaultBlockProps('cta', brand),
    },
    {
      id: makeBlockId('footer', blocks.length + 1),
      type: 'footer',
      props: defaultBlockProps('footer', brand),
    },
  )

  return normalizeBuilderDocument({
    version: 1,
    title: input.title?.trim() || brand,
    description: prompt.slice(0, 220),
    viewPath,
    palette,
    fontPair,
    blocks,
  }, viewPath)
}

function extractJsonObject(text: string): unknown | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = fenced?.[1]?.trim() || text.trim()
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace)
    return null

  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
  }
  catch {
    return null
  }
}

function pageBuilderAISystemPrompt(): string {
  return `You are the Stacks Visual Page Builder AI. Return ONLY a single valid JSON object matching this schema (no markdown commentary outside JSON):
{
  "title": "Page Title",
  "description": "Concise SEO meta description under 180 chars",
  "palette": "midnight" | "editorial" | "ocean" | "forest" | "sunset",
  "fontPair": "modern" | "serif" | "mono",
  "blocks": [
    { "type": "navbar", "props": { "brand": "...", "links": [{"label":"...","href":"#features"}], "ctaLabel": "...", "ctaHref": "#cta" } },
    { "type": "hero", "props": { "eyebrow": "...", "heading": "...", "subheading": "...", "primaryLabel": "...", "primaryHref": "#cta", "secondaryLabel": "...", "secondaryHref": "#features", "align": "center" } },
    { "type": "features", "props": { "eyebrow": "...", "heading": "...", "subheading": "...", "columns": 3, "items": [{"title":"...","description":"..."}] } }
  ]
}
Allowed block types: navbar, hero, logo-cloud, features, content-split, stats, pricing, testimonials, faq, cta, footer.
Tailor all copy specifically to the user's prompt. Keep URLs site-relative (e.g. /contact, #pricing).`
}

export async function generatePageWithAI(
  input: GeneratePageInput,
  aiConfig: ConfiguredAIOptions,
): Promise<GeneratePageResult> {
  const status = buddyProviderStatus(aiConfig)
  const blueprintFallback = synthesizeBlueprintPage(input)

  if (status.provider && status.configured) {
    try {
      const userPrompt = [
        `Brief: ${input.prompt.trim()}`,
        input.pageType ? `Page type: ${input.pageType}` : '',
        input.palette ? `Preferred palette: ${input.palette}` : '',
        input.title ? `Page title: ${input.title}` : '',
      ].filter(Boolean).join('\n')

      const result = await createAIClient(aiConfig, status.provider).generate(
        [{ role: 'user', content: userPrompt }],
        {
          system: pageBuilderAISystemPrompt(),
          maxTokens: 2_400,
        },
      )

      const parsed = extractJsonObject(result.content)

      if (parsed && typeof parsed === 'object') {
        const merged = normalizeBuilderDocument({
          ...(parsed as Record<string, unknown>),
          viewPath: blueprintFallback.viewPath,
          ...(isPageBuilderPalette(input.palette) ? { palette: input.palette } : {}),
        }, blueprintFallback.viewPath)

        return {
          document: merged,
          stxSource: compilePageBuilderToStx(merged),
          aiSource: 'provider',
          provider: status.provider,
          model: result.model || null,
        }
      }
    }
    catch (error) {
      console.warn('[dashboard/page-builder] AI provider call failed, falling back to blueprint synthesizer:', error)
    }
  }

  return {
    document: blueprintFallback,
    stxSource: compilePageBuilderToStx(blueprintFallback),
    aiSource: 'blueprint',
    provider: status.provider,
    model: null,
  }
}
