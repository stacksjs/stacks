/**
 * Client-safe block catalog, theme presets, starter templates, and live `.stx`
 * source compiler for the Visual Page Builder (`/library/page-builder`).
 */

export type ClientBuilderPalette = 'midnight' | 'editorial' | 'ocean' | 'forest' | 'sunset'
export type ClientBuilderFontPair = 'modern' | 'serif' | 'mono'
export type ClientBuilderBlockType =
  | 'navbar'
  | 'hero'
  | 'logo-cloud'
  | 'features'
  | 'content-split'
  | 'stats'
  | 'pricing'
  | 'testimonials'
  | 'faq'
  | 'cta'
  | 'footer'
  | 'custom-component'

export interface ClientBuilderBlock {
  id: string
  type: ClientBuilderBlockType
  props: Record<string, any>
}

export interface ClientBuilderDocument {
  version: 1
  title: string
  description: string
  viewPath: string
  palette: ClientBuilderPalette
  fontPair: ClientBuilderFontPair
  blocks: ClientBuilderBlock[]
}

export interface BlockCatalogEntry {
  type: ClientBuilderBlockType
  label: string
  description: string
  icon: string
}

export interface PalettePreset {
  id: ClientBuilderPalette
  label: string
  swatch: string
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
}

export const BUILDER_PALETTE_PRESETS: readonly PalettePreset[] = [
  {
    id: 'midnight',
    label: 'Midnight',
    swatch: 'bg-slate-950 ring-indigo-400',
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
  {
    id: 'editorial',
    label: 'Editorial',
    swatch: 'bg-stone-100 ring-stone-700',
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
  {
    id: 'ocean',
    label: 'Ocean',
    swatch: 'bg-sky-950 ring-cyan-400',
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
  {
    id: 'forest',
    label: 'Forest',
    swatch: 'bg-emerald-950 ring-emerald-400',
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
  {
    id: 'sunset',
    label: 'Sunset',
    swatch: 'bg-orange-100 ring-orange-500',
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
]

export const BUILDER_BLOCK_CATALOG: readonly BlockCatalogEntry[] = [
  { type: 'navbar', label: 'Navigation Bar', description: 'Brand title, anchor links, and header CTA', icon: 'i-hugeicons-layout-top' },
  { type: 'hero', label: 'Hero Banner', description: 'High-impact headline, eyebrow badge, CTAs, and optional image', icon: 'i-hugeicons-sparkles' },
  { type: 'logo-cloud', label: 'Logo Cloud', description: 'Customer and partner brand social proof strip', icon: 'i-hugeicons-layers-01' },
  { type: 'features', label: 'Features Grid', description: '2, 3, or 4 column value proposition cards', icon: 'i-hugeicons-grid-view' },
  { type: 'content-split', label: 'Content Split', description: 'Two-column story section with checklist bullets', icon: 'i-hugeicons-paint-board' },
  { type: 'stats', label: 'Metrics Strip', description: 'Four bold KPI callouts with tabular numbers', icon: 'i-hugeicons-checkmark-circle-02' },
  { type: 'pricing', label: 'Pricing Tiers', description: 'Comparison plan cards with highlighted tier badge', icon: 'i-hugeicons-layers-01' },
  { type: 'testimonials', label: 'Testimonials', description: 'Customer quotes with author and role attribution', icon: 'i-hugeicons-sparkles' },
  { type: 'faq', label: 'FAQ Accordion', description: 'Expandable native disclosure Q&A items', icon: 'i-hugeicons-file-01' },
  { type: 'cta', label: 'Call to Action', description: 'Closing conversion card with primary & secondary actions', icon: 'i-hugeicons-magic-wand-01' },
  { type: 'footer', label: 'Footer', description: 'Brand summary, navigation links, and copyright', icon: 'i-hugeicons-layout-top' },
  { type: 'custom-component', label: './resources Component', description: 'Embed an existing STX component from ./resources/components', icon: 'i-hugeicons-source-code' },
]

export const AI_PROMPT_PRESETS = [
  {
    label: 'SaaS Product Launch',
    pageType: 'landing',
    palette: 'midnight' as ClientBuilderPalette,
    prompt: 'Create a modern SaaS product launch landing page for PulseCloud with hero, live metrics strip, 3 core features, pricing plans, customer testimonials, and FAQ',
  },
  {
    label: 'Pricing & Plans',
    pageType: 'pricing',
    palette: 'editorial' as ClientBuilderPalette,
    prompt: 'Build a clean editorial pricing and plans comparison page for StudioKit with transparent tiers, enterprise FAQ accordion, and closing call to action',
  },
  {
    label: 'Developer Platform',
    pageType: 'product',
    palette: 'ocean' as ClientBuilderPalette,
    prompt: 'Design a developer platform showcase for EdgeRun CLI with ocean palette, benchmark stats, workflow split section, feature grid, and documentation CTA',
  },
  {
    label: 'Climate & Health Brand',
    pageType: 'about',
    palette: 'forest' as ClientBuilderPalette,
    prompt: 'Generate an about and mission page for Veridian Health with forest palette, impact metrics, narrative content split, testimonials, and contact CTA',
  },
] as const

export function palettePresetFor(id: ClientBuilderPalette): PalettePreset {
  return BUILDER_PALETTE_PRESETS.find(p => p.id === id) || BUILDER_PALETTE_PRESETS[0]!
}

export function fontClassFor(fontPair: ClientBuilderFontPair): string {
  if (fontPair === 'serif') return 'font-serif'
  if (fontPair === 'mono') return 'font-mono'

  return 'font-sans'
}

export function fontStyleFor(fontPair: ClientBuilderFontPair): string {
  if (fontPair === 'serif')
    return 'font-family: Georgia, Cambria, "Times New Roman", Times, serif;'
  if (fontPair === 'mono')
    return 'font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;'

  return 'font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;'
}

export function blockLabelFor(type: ClientBuilderBlockType): string {
  return BUILDER_BLOCK_CATALOG.find(b => b.type === type)?.label || type
}

export function blockIconFor(type: ClientBuilderBlockType): string {
  return BUILDER_BLOCK_CATALOG.find(b => b.type === type)?.icon || 'i-hugeicons-layers-01'
}

export function routePreviewForViewPath(rawViewPath: string): string {
  const cleaned = rawViewPath
    .trim()
    .replace(/^resources\/views\//, '')
    .replace(/^\/+/, '')
    .replace(/\.stx$/i, '')
  if (!cleaned || cleaned === 'index')
    return '/'
  if (cleaned.endsWith('/index'))
    return `/${cleaned.slice(0, -'/index'.length)}`

  return `/${cleaned}`
}

let clientIdCounter = 100

export function createClientBlock(type: ClientBuilderBlockType, brand = 'Stacks App', extraProps: Record<string, any> = {}): ClientBuilderBlock {
  clientIdCounter += 1
  const id = `blk_${type.replace(/[^a-z0-9]/gi, '_')}_${clientIdCounter}`
  return {
    id,
    type,
    props: { ...createDefaultClientBlockProps(type, brand), ...extraProps },
  }
}

export function createDefaultClientBlockProps(type: ClientBuilderBlockType, brand = 'Stacks App'): Record<string, any> {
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

export function buildStarterTemplate(kind: 'saas' | 'pricing' | 'editorial' | 'showcase'): ClientBuilderDocument {
  if (kind === 'pricing') {
    return {
      version: 1,
      title: 'Pricing & Plans',
      description: 'Transparent pricing tiers and answers to common billing questions.',
      viewPath: 'pricing.stx',
      palette: 'editorial',
      fontPair: 'modern',
      blocks: [
        createClientBlock('navbar', 'StudioKit'),
        createClientBlock('pricing', 'StudioKit'),
        createClientBlock('faq', 'StudioKit'),
        createClientBlock('cta', 'StudioKit'),
        createClientBlock('footer', 'StudioKit'),
      ],
    }
  }

  if (kind === 'editorial') {
    return {
      version: 1,
      title: 'Our Story',
      description: 'Editorial brand story crafted with Stacks STX.',
      viewPath: 'about.stx',
      palette: 'sunset',
      fontPair: 'serif',
      blocks: [
        createClientBlock('navbar', 'Atelier'),
        createClientBlock('hero', 'Atelier', { align: 'left', eyebrow: 'Our Story' }),
        createClientBlock('content-split', 'Atelier'),
        createClientBlock('testimonials', 'Atelier'),
        createClientBlock('footer', 'Atelier'),
      ],
    }
  }

  if (kind === 'showcase') {
    return {
      version: 1,
      title: 'Platform Overview',
      description: 'Technical product showcase and live metrics.',
      viewPath: 'platform.stx',
      palette: 'ocean',
      fontPair: 'mono',
      blocks: [
        createClientBlock('navbar', 'EdgeRun'),
        createClientBlock('hero', 'EdgeRun'),
        createClientBlock('stats', 'EdgeRun'),
        createClientBlock('features', 'EdgeRun'),
        createClientBlock('content-split', 'EdgeRun'),
        createClientBlock('cta', 'EdgeRun'),
        createClientBlock('footer', 'EdgeRun'),
      ],
    }
  }

  return {
    version: 1,
    title: 'Launch Landing Page',
    description: 'Full-featured SaaS landing page linked to ./resources/views.',
    viewPath: 'launch.stx',
    palette: 'midnight',
    fontPair: 'modern',
    blocks: [
      createClientBlock('navbar', 'PulseCloud'),
      createClientBlock('hero', 'PulseCloud'),
      createClientBlock('logo-cloud', 'PulseCloud'),
      createClientBlock('features', 'PulseCloud'),
      createClientBlock('pricing', 'PulseCloud'),
      createClientBlock('faq', 'PulseCloud'),
      createClientBlock('cta', 'PulseCloud'),
      createClientBlock('footer', 'PulseCloud'),
    ],
  }
}

function escapeStxText(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function safeStxHref(value: unknown, fallback = '#'): string {
  if (typeof value !== 'string')
    return fallback

  const trimmed = value.trim()
  if (!trimmed || /^\s*(?:javascript|vbscript|data):/i.test(trimmed))
    return fallback
  if (trimmed.startsWith('#'))
    return escapeStxText(trimmed)

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\'))
      return fallback

    return escapeStxText(trimmed)
  }

  if (/^(?:https?:|mailto:)/i.test(trimmed))
    return escapeStxText(trimmed)

  return fallback
}

/**
 * Instant client-side `.stx` source preview so editing any property in the
 * Inspector updates the `.stx` code pane with zero network latency.
 */
export function compileClientStxPreview(doc: ClientBuilderDocument): string {
  const theme = palettePresetFor(doc.palette)
  const font = fontClassFor(doc.fontPair)
  const metaJson = JSON.stringify(doc, (_key, val) =>
    typeof val === 'string' && /^\s*(?:javascript|vbscript|data):/i.test(val) ? '#' : val,
  ).replaceAll('--}}', '--\\u007d\\u007d')

  const blockSnippets = doc.blocks.map((block) => {
    const p = block.props || {}

    switch (block.type) {
      case 'navbar': {
        const links = (Array.isArray(p.links) ? p.links : []) as Array<{ href?: unknown, label?: unknown } | null | undefined>
        return [
          `  <header data-builder-block="${escapeStxText(block.id)}" class="sticky top-0 z-30 backdrop-blur-md border-b ${theme.border}">`,
          '    <div class="flex flex-wrap gap-4 items-center justify-between mx-auto px-6 py-4 max-w-6xl">',
          `      <a href="/" class="font-bold text-lg tracking-tight ${theme.heading}">${escapeStxText(p.brand || 'Stacks')}</a>`,
          '      <nav aria-label="Page navigation" class="flex flex-wrap gap-6 items-center">',
          ...links.map(lnk => `        <a href="${safeStxHref(lnk?.href, '#')}" class="text-sm opacity-80 hover:opacity-100">${escapeStxText(lnk?.label || 'Link')}</a>`),
          p.ctaLabel ? `        <a href="${safeStxHref(p.ctaHref, '#cta')}" class="px-4 py-2 font-medium text-sm rounded-lg ${theme.accentBg}">${escapeStxText(p.ctaLabel)}</a>` : '',
          '      </nav>',
          '    </div>',
          '  </header>',
        ].filter(Boolean).join('\n')
      }
      case 'hero':
        return [
          `  <section data-builder-block="${escapeStxText(block.id)}" class="px-6 py-20 md:py-28">`,
          `    <div class="mx-auto max-w-5xl ${p.align === 'left' ? 'text-left' : 'text-center'}">`,
          p.eyebrow ? `      <span class="inline-flex items-center px-3 py-1 font-medium text-xs rounded-full ${theme.badge}">${escapeStxText(p.eyebrow)}</span>` : '',
          `      <h1 class="mt-5 font-bold text-4xl tracking-tight sm:text-5xl md:text-6xl ${theme.heading}">${escapeStxText(p.heading || '')}</h1>`,
          p.subheading ? `      <p class="mt-6 max-w-2xl text-lg ${p.align === 'left' ? '' : 'mx-auto'} ${theme.body}">${escapeStxText(p.subheading)}</p>` : '',
          (p.primaryLabel || p.secondaryLabel)
            ? [
                `      <div class="flex flex-wrap gap-3 items-center mt-9 ${p.align === 'left' ? 'justify-start' : 'justify-center'}">`,
                p.primaryLabel ? `        <a href="${safeStxHref(p.primaryHref, '#cta')}" class="px-6 py-3 font-semibold text-sm rounded-xl ${theme.accentBg}">${escapeStxText(p.primaryLabel)}</a>` : '',
                p.secondaryLabel ? `        <a href="${safeStxHref(p.secondaryHref, '#features')}" class="px-6 py-3 font-semibold text-sm rounded-xl ${theme.secondaryBtn}">${escapeStxText(p.secondaryLabel)}</a>` : '',
                '      </div>',
              ].filter(Boolean).join('\n')
            : '',
          typeof p.imageUrl === 'string' && p.imageUrl.trim()
            ? `      <div class="overflow-hidden mt-12 rounded-2xl ${theme.surface}"><img src="${escapeStxText(safeStxHref(p.imageUrl, ''))}" alt="${escapeStxText(p.heading || 'Hero preview')}" class="object-cover max-h-[460px] w-full"></div>`
            : '',
          '    </div>',
          '  </section>',
        ].filter(Boolean).join('\n')
      case 'content-split': {
        const bullets = Array.isArray(p.bullets) ? p.bullets : []
        const hasImg = typeof p.imageUrl === 'string' && p.imageUrl.trim().length > 0
        return [
          `  <section data-builder-block="${escapeStxText(block.id)}" class="px-6 py-20">`,
          '    <div class="grid gap-10 grid-cols-1 items-center lg:grid-cols-2 mx-auto max-w-6xl">',
          '      <div>',
          p.eyebrow ? `        <span class="font-semibold text-xs tracking-wider uppercase ${theme.accentText}">${escapeStxText(p.eyebrow)}</span>` : '',
          `        <h2 class="mt-2 font-bold text-3xl ${theme.heading}">${escapeStxText(p.heading || '')}</h2>`,
          p.body ? `        <p class="mt-4 text-base leading-relaxed ${theme.body}">${escapeStxText(p.body)}</p>` : '',
          bullets.length > 0 ? `        <ul class="mt-6 space-y-2 text-sm">\n${bullets.map((b: unknown) => `          <li>${escapeStxText(b)}</li>`).join('\n')}\n        </ul>` : '',
          '      </div>',
          hasImg
            ? `      <div class="overflow-hidden rounded-2xl ${theme.surface}"><img src="${escapeStxText(safeStxHref(p.imageUrl, ''))}" alt="${escapeStxText(p.heading || '')}" class="object-cover h-full w-full"></div>`
            : `      <div class="p-8 rounded-2xl ${theme.surface}"><p class="font-semibold ${theme.heading}">${escapeStxText(p.heading || '')}</p></div>`,
          '    </div>',
          '  </section>',
        ].filter(Boolean).join('\n')
      }
      case 'features': {
        const items = (Array.isArray(p.items) ? p.items : []) as Array<{ title?: unknown, description?: unknown } | null | undefined>
        const cols = Number(p.columns) === 2 ? 'md:grid-cols-2' : Number(p.columns) === 4 ? 'sm:grid-cols-2 lg:grid-cols-4' : 'md:grid-cols-3'
        return [
          `  <section id="features" data-builder-block="${escapeStxText(block.id)}" class="px-6 py-20">`,
          '    <div class="mx-auto max-w-6xl">',
          `      <h2 class="font-bold text-3xl text-center ${theme.heading}">${escapeStxText(p.heading || '')}</h2>`,
          `      <div class="grid gap-6 grid-cols-1 ${cols} mt-12">`,
          ...items.map(it => `        <article class="p-6 rounded-2xl ${theme.surface}">\n          <h3 class="font-semibold text-lg ${theme.heading}">${escapeStxText(it?.title || '')}</h3>\n          <p class="mt-2 text-sm ${theme.body}">${escapeStxText(it?.description || '')}</p>\n        </article>`),
          '      </div>',
          '    </div>',
          '  </section>',
        ].join('\n')
      }
      case 'pricing': {
        const tiers = (Array.isArray(p.tiers) ? p.tiers : []) as Array<{ name?: unknown, price?: unknown, period?: unknown } | null | undefined>
        return [
          `  <section id="pricing" data-builder-block="${escapeStxText(block.id)}" class="px-6 py-20">`,
          '    <div class="mx-auto max-w-6xl">',
          `      <h2 class="font-bold text-3xl text-center ${theme.heading}">${escapeStxText(p.heading || '')}</h2>`,
          '      <div class="grid gap-6 grid-cols-1 lg:grid-cols-3 mt-12">',
          ...tiers.map(tier => `        <article class="p-7 rounded-2xl ${theme.surface}">\n          <h3 class="font-semibold text-lg ${theme.heading}">${escapeStxText(tier?.name || '')}</h3>\n          <p class="mt-3 font-bold text-4xl ${theme.heading}">${escapeStxText(tier?.price || '$0')}<span class="font-normal text-sm ${theme.body}">${escapeStxText(tier?.period || '')}</span></p>\n        </article>`),
          '      </div>',
          '    </div>',
          '  </section>',
        ].join('\n')
      }
      case 'faq': {
        const items = (Array.isArray(p.items) ? p.items : []) as Array<{ question?: unknown, answer?: unknown } | null | undefined>
        return [
          `  <section id="faq" data-builder-block="${escapeStxText(block.id)}" class="px-6 py-20">`,
          '    <div class="mx-auto max-w-3xl">',
          `      <h2 class="font-bold text-3xl text-center ${theme.heading}">${escapeStxText(p.heading || '')}</h2>`,
          '      <div class="mt-10 space-y-3">',
          ...items.map(it => `        <details class="p-5 rounded-xl ${theme.surface}">\n          <summary class="font-semibold cursor-pointer ${theme.heading}">${escapeStxText(it?.question || '')}</summary>\n          <p class="mt-3 text-sm ${theme.body}">${escapeStxText(it?.answer || '')}</p>\n        </details>`),
          '      </div>',
          '    </div>',
          '  </section>',
        ].join('\n')
      }
      case 'custom-component': {
        const tag = String(p.componentName || 'Component').replace(/[^A-Za-z0-9]/g, '') || 'Component'
        const headingLine = typeof p.sectionHeading === 'string' && p.sectionHeading.trim()
          ? `      <h2 class="mb-6 font-bold text-2xl ${theme.heading}">${escapeStxText(p.sectionHeading)}</h2>\n`
          : ''
        return `  <section data-builder-block="${escapeStxText(block.id)}" class="px-6 py-12">\n    <div class="mx-auto max-w-6xl">\n${headingLine}      <${tag} />\n    </div>\n  </section>`
      }
      default: {
        const heading = p.heading || p.brand || p.label || blockLabelFor(block.type)
        return `  <section data-builder-block="${escapeStxText(block.id)}" class="px-6 py-16">\n    <div class="mx-auto max-w-6xl">\n      <h2 class="font-bold text-2xl ${theme.heading}">${escapeStxText(heading)}</h2>\n    </div>\n  </section>`
      }
    }
  }).join('\n\n')

  return [
    `{{-- @stacks-page-builder ${metaJson} --}}`,
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${escapeStxText(doc.title)}</title>`,
    doc.description ? `  <meta name="description" content="${escapeStxText(doc.description)}">` : '',
    '</head>',
    `<body class="min-h-screen antialiased ${font} ${theme.page}">`,
    '<main>',
    blockSnippets,
    '</main>',
    '</body>',
    '</html>',
  ].filter(Boolean).join('\n')
}

export const BUILDER_HISTORY_LIMIT = 40

export interface BuilderHistoryState {
  past: ClientBuilderDocument[]
  future: ClientBuilderDocument[]
}

export function cloneBuilderDocument(doc: ClientBuilderDocument): ClientBuilderDocument {
  return JSON.parse(JSON.stringify(doc)) as ClientBuilderDocument
}

export function createBuilderHistory(): BuilderHistoryState {
  return { past: [], future: [] }
}

export function pushBuilderHistory(
  history: BuilderHistoryState,
  snapshot: ClientBuilderDocument,
  limit: number = BUILDER_HISTORY_LIMIT,
): BuilderHistoryState {
  const maxEntries = Math.max(1, Math.floor(limit))
  const nextPast = [...history.past, cloneBuilderDocument(snapshot)]
  const trimmedPast = nextPast.length > maxEntries
    ? nextPast.slice(nextPast.length - maxEntries)
    : nextPast
  return {
    past: trimmedPast,
    future: [],
  }
}

export function undoBuilderHistory(
  history: BuilderHistoryState,
  current: ClientBuilderDocument,
  limit: number = BUILDER_HISTORY_LIMIT,
): { history: BuilderHistoryState, document: ClientBuilderDocument | null } {
  if (history.past.length === 0)
    return { history, document: null }
  const maxEntries = Math.max(1, Math.floor(limit))
  const nextPast = history.past.slice(0, -1)
  const restored = cloneBuilderDocument(history.past[history.past.length - 1]!)
  const nextFuture = [cloneBuilderDocument(current), ...history.future].slice(0, maxEntries)
  return {
    history: {
      past: nextPast,
      future: nextFuture,
    },
    document: restored,
  }
}

export function redoBuilderHistory(
  history: BuilderHistoryState,
  current: ClientBuilderDocument,
  limit: number = BUILDER_HISTORY_LIMIT,
): { history: BuilderHistoryState, document: ClientBuilderDocument | null } {
  if (history.future.length === 0)
    return { history, document: null }
  const maxEntries = Math.max(1, Math.floor(limit))
  const restored = cloneBuilderDocument(history.future[0]!)
  const nextFuture = history.future.slice(1)
  const nextPast = [...history.past, cloneBuilderDocument(current)]
  const trimmedPast = nextPast.length > maxEntries
    ? nextPast.slice(nextPast.length - maxEntries)
    : nextPast
  return {
    history: {
      past: trimmedPast,
      future: nextFuture,
    },
    document: restored,
  }
}

export function reorderBuilderBlocks(
  blocks: readonly ClientBuilderBlock[],
  sourceId: string,
  targetId: string,
): ClientBuilderBlock[] {
  const copy = [...blocks]
  if (!sourceId || !targetId || sourceId === targetId)
    return copy

  const fromIdx = copy.findIndex(b => b.id === sourceId)
  const toIdx = copy.findIndex(b => b.id === targetId)
  if (fromIdx === -1 || toIdx === -1)
    return copy

  const [moved] = copy.splice(fromIdx, 1)
  copy.splice(toIdx, 0, moved!)
  return copy
}

export function insertBuilderBlockAfter(
  blocks: readonly ClientBuilderBlock[],
  afterId: string | null | undefined,
  created: ClientBuilderBlock,
): ClientBuilderBlock[] {
  const next = [...blocks]

  if (afterId) {
    const idx = next.findIndex(b => b.id === afterId)

    if (idx !== -1) {
      next.splice(idx + 1, 0, created)
      return next
    }
  }

  const footerIndex = next.findIndex(b => b.type === 'footer')
  if (created.type !== 'footer' && footerIndex !== -1)
    next.splice(footerIndex, 0, created)
  else
    next.push(created)
  return next
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object')
    return false

  const candidate = target as { tagName?: unknown, isContentEditable?: unknown }
  if (candidate.isContentEditable === true)
    return true

  const tag = typeof candidate.tagName === 'string' ? candidate.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}
