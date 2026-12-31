import type { ImageFormat, ImageManifest, ImageVariant } from './index'
import { splatHashToRgba } from 'ts-images'

export interface SrcsetEntry {
  url: string
  width?: number
  descriptor?: string
}

export type SrcsetInput =
  | ImageManifest
  | readonly ImageVariant[]
  | readonly SrcsetEntry[]
  | Record<string | number, string>

export interface RenderPictureOptions {
  manifest: ImageManifest
  alt: string
  sizes?: string
  className?: string
  imgClassName?: string
  loading?: 'lazy' | 'eager'
  decoding?: 'async' | 'sync' | 'auto'
  fetchPriority?: 'high' | 'low' | 'auto'
  width?: number
  height?: number
  lqip?: boolean | string
  style?: string
}

const FORMAT_ORDER: readonly ImageFormat[] = ['avif', 'webp', 'jpeg', 'png']
const FALLBACK_PREFERENCE: readonly ImageFormat[] = ['jpeg', 'png', 'webp', 'avif']
const FORMAT_MIME: Record<ImageFormat, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  png: 'image/png',
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function isImageManifest(input: SrcsetInput): input is ImageManifest {
  return typeof input === 'object' && input !== null && !Array.isArray(input) && 'variants' in input && Array.isArray((input as ImageManifest).variants)
}

/**
 * Build an HTML `srcset` attribute string from an ImageManifest, ImageVariant[],
 * array of `{ url, width?, descriptor? }`, or a width/descriptor -> URL map.
 */
export function buildSrcset(
  manifestOrUrls: SrcsetInput,
  format?: ImageFormat,
): string {
  if (isImageManifest(manifestOrUrls)) {
    const filtered = format
      ? manifestOrUrls.variants.filter(v => v.format === format)
      : manifestOrUrls.variants
    return buildSrcset(filtered)
  }

  if (Array.isArray(manifestOrUrls)) {
    const entries = [...manifestOrUrls]
      .filter(item => Boolean(item?.url))
      .map((item) => {
        const width = typeof item.width === 'number' ? item.width : undefined
        const descriptor = 'descriptor' in item && item.descriptor
          ? item.descriptor
          : width !== undefined
            ? `${width}w`
            : ''
        return { url: item.url, width: width ?? Number.POSITIVE_INFINITY, descriptor }
      })
      .sort((a, b) => a.width - b.width)

    return entries
      .map(entry => entry.descriptor ? `${entry.url} ${entry.descriptor}` : entry.url)
      .join(', ')
  }

  // Record<widthOrDescriptor, url>
  const entries = Object.entries(manifestOrUrls)
    .filter(([, url]) => typeof url === 'string' && url.length > 0)
    .map(([key, url]) => {
      const trimmed = key.trim()
      const numeric = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN
      const descriptor = Number.isFinite(numeric) ? `${numeric}w` : trimmed
      const sortKey = Number.isFinite(numeric)
        ? numeric
        : Number.parseFloat(trimmed) || Number.POSITIVE_INFINITY
      return { url, descriptor, sortKey }
    })
    .sort((a, b) => a.sortKey - b.sortKey)

  return entries
    .map(entry => entry.descriptor ? `${entry.url} ${entry.descriptor}` : entry.url)
    .join(', ')
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
  return `#${((1 << 24) + (clamp(r) << 16) + (clamp(g) << 8) + clamp(b)).toString(16).slice(1)}`
}

function decodePlaceholderBytes(placeholder: string | Uint8Array): Uint8Array | null {
  if (placeholder instanceof Uint8Array)
    return placeholder.byteLength > 0 ? placeholder : null

  const trimmed = placeholder.trim()
  if (!trimmed)
    return null

  try {
    const decoded = new Uint8Array(Buffer.from(trimmed, 'base64url'))
    return decoded.byteLength >= 16 ? decoded : null
  }
  catch {
    return null
  }
}

/**
 * Render an inline SVG blur placeholder `data:image/svg+xml;charset=utf-8,...` URI
 * from a SplatHash placeholder string (or bytes) produced by `ImageBuilder.generate()`.
 */
export function renderLqipSvgDataUri(
  placeholder: string | Uint8Array,
  width?: number,
  height?: number,
): string {
  if (typeof placeholder === 'string' && placeholder.startsWith('data:image/') && !/['"()\s<>\\]/.test(placeholder))
    return placeholder

  const safeWidth = typeof width === 'number' && Number.isFinite(width) && width > 0 ? Math.round(width) : 32
  const safeHeight = typeof height === 'number' && Number.isFinite(height) && height > 0 ? Math.round(height) : 32
  const viewW = Math.max(1, safeWidth)
  const viewH = Math.max(1, safeHeight)

  const bytes = decodePlaceholderBytes(placeholder)

  if (!bytes) {
    const fallbackColor = typeof placeholder === 'string' && /^#[0-9a-f]{3,8}$/i.test(placeholder.trim())
      ? placeholder.trim()
      : '#e5e7eb'
    const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewW} ${viewH}" preserveAspectRatio="none"><rect width="${viewW}" height="${viewH}" fill="${fallbackColor}"/></svg>`
    return `data:image/svg+xml;charset=utf-8,${encodeSvgDataUri(fallbackSvg)}`
  }

  let decoded: { width: number, height: number, rgba: Uint8Array | Uint8ClampedArray }

  try {
    decoded = splatHashToRgba(bytes)
  }
  catch {
    const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewW} ${viewH}" preserveAspectRatio="none"><rect width="${viewW}" height="${viewH}" fill="#e5e7eb"/></svg>`
    return `data:image/svg+xml;charset=utf-8,${encodeSvgDataUri(fallbackSvg)}`
  }

  // Sample a compact 4x4 grid of average cell colors and blur smoothly in SVG.
  const cols = 4
  const rows = 4
  const cellW = viewW / cols
  const cellH = viewH / rows
  const srcCellW = decoded.width / cols
  const srcCellH = decoded.height / rows

  const rects: string[] = []
  let totalR = 0
  let totalG = 0
  let totalB = 0

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x0 = Math.floor(col * srcCellW)
      const x1 = Math.max(x0 + 1, Math.floor((col + 1) * srcCellW))
      const y0 = Math.floor(row * srcCellH)
      const y1 = Math.max(y0 + 1, Math.floor((row + 1) * srcCellH))

      let sumR = 0
      let sumG = 0
      let sumB = 0
      let count = 0

      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const offset = (y * decoded.width + x) * 4
          sumR += decoded.rgba[offset] ?? 0
          sumG += decoded.rgba[offset + 1] ?? 0
          sumB += decoded.rgba[offset + 2] ?? 0
          count++
        }
      }

      const r = count ? sumR / count : 128
      const g = count ? sumG / count : 128
      const b = count ? sumB / count : 128
      totalR += r
      totalG += g
      totalB += b

      const x = Number((col * cellW).toFixed(2))
      const y = Number((row * cellH).toFixed(2))
      const w = Number((cellW + 0.5).toFixed(2))
      const h = Number((cellH + 0.5).toFixed(2))
      rects.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${rgbToHex(r, g, b)}"/>`)
    }
  }

  const avgHex = rgbToHex(totalR / (cols * rows), totalG / (cols * rows), totalB / (cols * rows))
  const stdDev = Number((Math.min(viewW, viewH) * 0.08).toFixed(2))
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewW} ${viewH}" preserveAspectRatio="none">`
    + `<defs><filter id="b" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="${Math.max(1, stdDev)}" edgeMode="duplicate"/></filter></defs>`
    + `<rect width="${viewW}" height="${viewH}" fill="${avgHex}"/>`
    + `<g filter="url(#b)">${rects.join('')}</g>`
    + '</svg>'

  return `data:image/svg+xml;charset=utf-8,${encodeSvgDataUri(svg)}`
}

/**
 * Percent-encode an SVG for a data URI. `encodeURIComponent` leaves `(`, `)`,
 * `'`, `!` and `*` alone, and the blur's `filter="url(#b)"` kept its
 * parentheses, so renderPictureHtml's CSS-safety check refused every real
 * placeholder and drew the flat gray fallback instead.
 */
function encodeSvgDataUri(svg: string): string {
  return encodeURIComponent(svg).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * Render a responsive `<picture>` element with format `<source>` elements,
 * `srcset`, `sizes`, width/height, loading/decoding hints, and optional inline SVG LQIP.
 */
export function renderPictureHtml(options: RenderPictureOptions): string {
  const {
    manifest,
    alt,
    sizes,
    className,
    imgClassName,
    loading = 'lazy',
    decoding = 'async',
    fetchPriority,
    width = manifest.source.width,
    height = manifest.source.height,
    lqip = false,
    style,
  } = options

  if (!manifest.variants.length)
    throw new Error('Cannot render <picture> from an empty ImageManifest')

  const byFormat = new Map<ImageFormat, ImageVariant[]>()

  for (const variant of manifest.variants) {
    const list = byFormat.get(variant.format) ?? []
    list.push(variant)
    byFormat.set(variant.format, list)
  }

  const fallbackFormat = FALLBACK_PREFERENCE.find(fmt => byFormat.has(fmt))
    ?? manifest.variants[0]!.format
  const fallbackVariants = [...(byFormat.get(fallbackFormat) ?? manifest.variants)].sort((a, b) => a.width - b.width)
  const fallbackVariant = fallbackVariants.at(-1)!

  const sourceTags: string[] = []

  for (const fmt of FORMAT_ORDER) {
    if (fmt === fallbackFormat)
      continue

    const variants = byFormat.get(fmt)
    if (!variants?.length)
      continue

    const srcset = buildSrcset(variants)
    const attrs = [
      `type="${FORMAT_MIME[fmt]}"`,
      `srcset="${escapeHtmlAttr(srcset)}"`,
    ]
    if (sizes)
      attrs.push(`sizes="${escapeHtmlAttr(sizes)}"`)
    sourceTags.push(`<source ${attrs.join(' ')}>`)
  }

  const imgAttrs: string[] = [
    `src="${escapeHtmlAttr(fallbackVariant.url)}"`,
  ]

  if (fallbackVariants.length > 1) {
    imgAttrs.push(`srcset="${escapeHtmlAttr(buildSrcset(fallbackVariants))}"`)
    if (sizes)
      imgAttrs.push(`sizes="${escapeHtmlAttr(sizes)}"`)
  }

  imgAttrs.push(`alt="${escapeHtmlAttr(alt)}"`)
  if (Number.isFinite(width) && width > 0)
    imgAttrs.push(`width="${Math.round(width)}"`)
  if (Number.isFinite(height) && height > 0)
    imgAttrs.push(`height="${Math.round(height)}"`)
  if (imgClassName)
    imgAttrs.push(`class="${escapeHtmlAttr(imgClassName)}"`)
  else if (className && !sourceTags.length)
    imgAttrs.push(`class="${escapeHtmlAttr(className)}"`)

  imgAttrs.push(`loading="${loading}"`)
  imgAttrs.push(`decoding="${decoding}"`)
  if (fetchPriority)
    imgAttrs.push(`fetchpriority="${fetchPriority}"`)

  const styles: string[] = []

  if (lqip) {
    const rawUri = typeof lqip === 'string'
      ? lqip
      : renderLqipSvgDataUri(manifest.placeholder, width, height)
    const safeUri = rawUri.startsWith('data:image/') && !/['"()\s<>\\]/.test(rawUri)
      ? rawUri
      : renderLqipSvgDataUri('#e5e7eb', width, height)
    styles.push(`background-image:url('${safeUri}')`, 'background-size:cover', 'background-position:center')
  }

  if (style)
    styles.push(style.replace(/;+$/, ''))
  if (styles.length)
    imgAttrs.push(`style="${escapeHtmlAttr(`${styles.join(';')};`)}"`)

  const pictureAttrs = className ? ` class="${escapeHtmlAttr(className)}"` : ''
  return `<picture${pictureAttrs}>${sourceTags.join('')}<img ${imgAttrs.join(' ')}></picture>`
}
