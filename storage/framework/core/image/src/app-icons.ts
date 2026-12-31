import type { DesktopConfig, ImagesConfig, MobileConfig } from '@stacksjs/types'
import type { AppIconResult, FaviconOptions, FaviconResult } from 'ts-images'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import process from 'node:process'
import { parseSVG, rasterize } from '@stacksjs/ts-svg'
import { createImageData, decode, encode, generateAppIcons, generateFavicons, resize, trimTransparentMargin } from 'ts-images'
import { projectFile, requireProjectFile } from './theme'

/**
 * Generate and validate platform icon sets and web favicons from one canonical
 * source so web tabs, macOS bundles, and mobile builds never drift apart.
 */
export interface AppIconSetResult {
  icons: AppIconResult[]
  favicons: FaviconResult[]
  /** Path to the derived `favicon.svg`, when emitted alongside `favicon.ico`. */
  svgPath?: string
  /** Resolved canonical source path used for generation, when available. */
  source?: string
}

export type CanonicalAppIconOrigin =
  | 'appIcons'
  | 'desktop.macos'
  | 'desktop.webview'
  | 'mobile.ios'
  | 'mobile.android'
  | 'convention'

export interface CanonicalAppIconSources {
  source?: string
  images?: Pick<ImagesConfig, 'appIcons' | 'brand'>
  desktop?: Pick<DesktopConfig, 'macos' | 'webview'>
  mobile?: Pick<MobileConfig, 'ios' | 'android'>
}

export interface ResolvedCanonicalAppIcon {
  /** Absolute path to the canonical app icon source file. */
  path: string
  /** POSIX path relative to the project root (or the absolute path if outside root). */
  relativePath: string
  /** Where the canonical icon path came from. */
  origin: CanonicalAppIconOrigin
}

/** Conventional icon paths checked when no config file names one explicitly. */
export const CANONICAL_APP_ICON_CONVENTIONS = [
  'resources/desktop/icon.png',
  'resources/desktop/icon.svg',
  'resources/assets/images/app-icon.png',
  'resources/assets/images/icon.png',
] as const

const RASTER_OR_SVG_EXT = new Set(['.png', '.svg', '.webp', '.jpg', '.jpeg'])
const SVG_SOURCE_SHA_ATTR = /data-stacks-icon-sha256="([0-9a-f]{64})"/i

function fileSha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function normalizedRelative(root: string, filePath: string): string {
  const rel = relative(root, filePath).replace(/\\/g, '/')
  return rel && !rel.startsWith('..') ? rel : filePath
}

function isWebDerivableIcon(filePath: string): boolean {
  return RASTER_OR_SVG_EXT.has(extname(filePath).toLowerCase())
}

/**
 * Resolve the single canonical app icon for a Stacks project in deterministic
 * priority order:
 * 1. Explicit `source` / `images.appIcons.source`
 * 2. `desktop.macos.icon` (skipping `.icns` containers when deriving web assets)
 * 3. `desktop.webview.icon`
 * 4. `mobile.ios.appIcon`
 * 5. `mobile.android.appIcon`
 * 6. Conventional paths (`resources/desktop/icon.png`, etc.)
 */
export function resolveCanonicalAppIcon(
  sources: CanonicalAppIconSources = {},
  root: string = process.cwd(),
): ResolvedCanonicalAppIcon | null {
  const candidates: Array<{ value: string | undefined, origin: CanonicalAppIconOrigin }> = [
    { value: sources.source, origin: 'appIcons' },
    { value: sources.images?.appIcons?.source, origin: 'appIcons' },
    { value: sources.desktop?.macos?.icon, origin: 'desktop.macos' },
    { value: sources.desktop?.webview?.icon, origin: 'desktop.webview' },
    { value: sources.mobile?.ios?.appIcon, origin: 'mobile.ios' },
    { value: sources.mobile?.android?.appIcon, origin: 'mobile.android' },
    ...CANONICAL_APP_ICON_CONVENTIONS.map(value => ({ value, origin: 'convention' as const })),
  ]

  for (const candidate of candidates) {
    const raw = candidate.value?.trim()
    if (!raw)
      continue

    const resolved = projectFile(raw, root)
    if (!existsSync(resolved))
      continue
    if (!isWebDerivableIcon(resolved))
      continue

    return {
      path: resolved,
      relativePath: normalizedRelative(root, resolved),
      origin: candidate.origin,
    }
  }

  return null
}

/**
 * Render `favicon.svg` from a canonical app icon source:
 * - For an `.svg` source, preserves the vector SVG directly (trimmed with trailing newline).
 * - For a raster source (`.png`, `.webp`, `.jpg`), trims optional transparent margins,
 *   resizes cleanly to a crisp square icon (default 64px), and embeds it inside an SVG
 *   tagged with `data-stacks-icon-sha256` so drift checks can verify provenance in O(1).
 */
export async function renderFaviconSvg(
  sourcePath: string,
  options: { trim?: boolean, size?: number } = {},
): Promise<string> {
  if (extname(sourcePath).toLowerCase() === '.svg')
    return `${readFileSync(sourcePath, 'utf8').trim()}\n`

  const size = options.size ?? 64
  const sourceBytes = new Uint8Array(readFileSync(sourcePath))
  const sha = createHash('sha256').update(sourceBytes).digest('hex')
  let decoded = await decode(sourceBytes)
  if (options.trim !== false)
    decoded = trimTransparentMargin(decoded)
  const scaled = decoded.width === size && decoded.height === size
    ? decoded
    : resize(decoded, { width: size, height: size, fit: 'contain' })
  const pngBytes = await encode(scaled, 'png')
  const base64 = Buffer.from(pngBytes).toString('base64')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" data-stacks-icon-sha256="${sha}"><image width="${size}" height="${size}" href="data:image/png;base64,${base64}"/></svg>\n`
}

/**
 * Prepare a raster PNG path for `generateAppIcons` / `generateFavicons`,
 * rasterizing `.svg` sources cleanly to a 1024px square PNG in a scratch dir.
 */
async function withRasterIconSource<T>(sourcePath: string, fn: (rasterPath: string) => Promise<T>): Promise<T> {
  if (extname(sourcePath).toLowerCase() !== '.svg')
    return await fn(sourcePath)

  const scratch = mkdtempSync(join(tmpdir(), 'stacks-svg-icon-'))

  try {
    const svg = parseSVG(readFileSync(sourcePath, 'utf8'))
    const frame = rasterize(svg, { width: 1024, height: 1024 })
    const image = createImageData(frame.width, frame.height)
    image.data.set(frame.data)
    const pngPath = join(scratch, 'icon-1024.png')
    writeFileSync(pngPath, await encode(image, 'png'))
    return await fn(pngPath)
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export interface SyncWebFaviconsOptions extends CanonicalAppIconSources {
  /** Output directory for web favicons. @default 'public' */
  faviconDir?: string
  /** Crop transparent margins around apple-squircle icons. @default true */
  trim?: boolean
  /** Also write `favicon.svg` beside `favicon.ico`. @default true */
  svg?: boolean
  /** Forwarded to `ts-images` `generateFavicons`. */
  manifest?: FaviconOptions['manifest']
  /** Forwarded to `ts-images` `generateFavicons`. */
  sizes?: number[]
  /** When `true`, return an empty result instead of throwing if no canonical icon exists. */
  allowMissing?: boolean
}

export interface SyncWebFaviconsResult {
  source: ResolvedCanonicalAppIcon | null
  favicons: FaviconResult[]
  svgPath?: string
}

/**
 * Derive web favicons (`favicon.ico`, PNG sizes, `apple-touch-icon.png`,
 * `favicon.svg`, and optional `site.webmanifest`) from the project's canonical
 * app icon so the web favicon always matches the desktop and mobile app icon.
 */
export async function syncWebFavicons(
  options: SyncWebFaviconsOptions = {},
  root: string = process.cwd(),
): Promise<SyncWebFaviconsResult> {
  const explicit = options.source ?? options.images?.appIcons?.source
  let resolved: ResolvedCanonicalAppIcon | null

  if (explicit) {
    const path = requireProjectFile(explicit, root, 'App icon source')
    resolved = { path, relativePath: normalizedRelative(root, path), origin: 'appIcons' }
  }
  else {
    resolved = resolveCanonicalAppIcon(options, root)
  }

  if (!resolved) {
    if (options.allowMissing)
      return { source: null, favicons: [] }

    throw new Error(
      '[image] No canonical app icon found to derive web favicons. Set `images.appIcons.source`, `desktop.macos.icon`, `desktop.webview.icon`, `mobile.ios.appIcon`, or add `resources/desktop/icon.png`.',
    )
  }

  const outDir = projectFile(options.faviconDir ?? options.images?.appIcons?.faviconDir ?? 'public', root)
  mkdirSync(outDir, { recursive: true })

  const trim = options.trim ?? options.images?.appIcons?.trim
  const manifestOption = options.manifest !== undefined
    ? options.manifest
    : options.images?.appIcons?.manifest === false
      ? false
      : { name: options.images?.brand, ...(options.images?.appIcons?.manifest ?? {}) }

  const favicons = await withRasterIconSource(resolved.path, rasterPath =>
    generateFavicons(rasterPath, outDir, {
      ...(options.sizes ? { sizes: options.sizes } : {}),
      trim,
      manifest: manifestOption,
    }))

  let svgPath: string | undefined
  const writeSvg = options.svg ?? options.images?.appIcons?.svg ?? true

  if (writeSvg) {
    svgPath = join(outDir, 'favicon.svg')
    writeFileSync(svgPath, await renderFaviconSvg(resolved.path, { trim }))
  }

  return { source: resolved, favicons, ...(svgPath ? { svgPath } : {}) }
}

export type WebFaviconIssueReason = 'missing-source' | 'missing' | 'stale' | 'unmanaged-svg'

export interface WebFaviconIssue {
  file: string
  reason: WebFaviconIssueReason
  message: string
}

export interface ValidateWebFaviconsOptions extends CanonicalAppIconSources {
  /** Directory containing web favicons. @default 'public' */
  faviconDir?: string
  /** Whether margins are trimmed when generating favicons. @default true */
  trim?: boolean
  /** Validate `favicon.svg` matches the canonical app icon. @default true */
  svg?: boolean
  /** Validate `apple-touch-icon.png` matches the canonical app icon. @default true */
  requireAppleTouchIcon?: boolean
}

export interface ValidateWebFaviconsResult {
  ok: boolean
  source: ResolvedCanonicalAppIcon | null
  issues: WebFaviconIssue[]
}

/**
 * Verify that `public/favicon.ico`, `public/favicon.svg`, and
 * `public/apple-touch-icon.png` exist and match the project's canonical app
 * icon without drift.
 */
export async function validateWebFavicons(
  options: ValidateWebFaviconsOptions = {},
  root: string = process.cwd(),
): Promise<ValidateWebFaviconsResult> {
  const explicit = options.source ?? options.images?.appIcons?.source
  let source: ResolvedCanonicalAppIcon | null = null

  if (explicit) {
    const resolved = projectFile(explicit, root)
    if (existsSync(resolved) && isWebDerivableIcon(resolved))
      source = { path: resolved, relativePath: normalizedRelative(root, resolved), origin: 'appIcons' }
  }
  else {
    source = resolveCanonicalAppIcon(options, root)
  }

  if (!source) {
    return {
      ok: false,
      source: null,
      issues: [{
        file: explicit ?? 'resources/desktop/icon.png',
        reason: 'missing-source',
        message: explicit
          ? `Canonical app icon source not found or unsupported for web favicons: ${explicit}`
          : 'No canonical app icon found in config/images.ts, config/desktop.ts, config/mobile.ts, or resources/desktop/icon.png.',
      }],
    }
  }

  const outDir = projectFile(options.faviconDir ?? options.images?.appIcons?.faviconDir ?? 'public', root)
  const trim = options.trim ?? options.images?.appIcons?.trim
  const checkSvg = options.svg ?? options.images?.appIcons?.svg ?? true
  const checkTouch = options.requireAppleTouchIcon !== false
  const issues: WebFaviconIssue[] = []

  const icoPath = join(outDir, 'favicon.ico')
  const touchPath = join(outDir, 'apple-touch-icon.png')
  const svgPath = join(outDir, 'favicon.svg')

  const hasIco = existsSync(icoPath)
  const hasTouch = existsSync(touchPath)

  if (!hasIco) {
    issues.push({
      file: normalizedRelative(root, icoPath),
      reason: 'missing',
      message: `Missing favicon.ico in ${normalizedRelative(root, outDir)} (expected from ${source.relativePath}).`,
    })
  }

  if (checkTouch && !hasTouch) {
    issues.push({
      file: normalizedRelative(root, touchPath),
      reason: 'missing',
      message: `Missing apple-touch-icon.png in ${normalizedRelative(root, outDir)} (expected from ${source.relativePath}).`,
    })
  }

  if (hasIco || (checkTouch && hasTouch)) {
    const scratch = mkdtempSync(join(tmpdir(), 'stacks-favicon-verify-'))

    try {
      await withRasterIconSource(source.path, rasterPath =>
        generateFavicons(rasterPath, scratch, {
          sizes: [16, 32, 48, 180],
          trim,
          manifest: false,
        }))

      if (hasIco && fileSha256(icoPath) !== fileSha256(join(scratch, 'favicon.ico'))) {
        issues.push({
          file: normalizedRelative(root, icoPath),
          reason: 'stale',
          message: `${normalizedRelative(root, icoPath)} does not match canonical icon ${source.relativePath}. Regenerate with \`buddy generate:app-icons\`.`,
        })
      }

      if (checkTouch && hasTouch && fileSha256(touchPath) !== fileSha256(join(scratch, 'apple-touch-icon.png'))) {
        issues.push({
          file: normalizedRelative(root, touchPath),
          reason: 'stale',
          message: `${normalizedRelative(root, touchPath)} does not match canonical icon ${source.relativePath}. Regenerate with \`buddy generate:app-icons\`.`,
        })
      }
    }
    finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  if (checkSvg) {
    if (!existsSync(svgPath)) {
      issues.push({
        file: normalizedRelative(root, svgPath),
        reason: 'missing',
        message: `Missing favicon.svg in ${normalizedRelative(root, outDir)} (expected from ${source.relativePath}).`,
      })
    }
    else if (extname(source.path).toLowerCase() === '.svg') {
      const actual = readFileSync(svgPath, 'utf8').trim()
      const expected = readFileSync(source.path, 'utf8').trim()

      if (actual !== expected) {
        issues.push({
          file: normalizedRelative(root, svgPath),
          reason: 'stale',
          message: `${normalizedRelative(root, svgPath)} differs from canonical SVG icon ${source.relativePath}.`,
        })
      }
    }
    else {
      const actualSvg = readFileSync(svgPath, 'utf8')
      const match = SVG_SOURCE_SHA_ATTR.exec(actualSvg)
      const expectedSha = fileSha256(source.path)

      if (!match) {
        issues.push({
          file: normalizedRelative(root, svgPath),
          reason: 'unmanaged-svg',
          message: `${normalizedRelative(root, svgPath)} was not derived from canonical icon ${source.relativePath} (missing provenance hash). Regenerate with \`buddy generate:app-icons\` so browsers do not show a stale SVG.`,
        })
      }
      else if (match[1]!.toLowerCase() !== expectedSha) {
        issues.push({
          file: normalizedRelative(root, svgPath),
          reason: 'stale',
          message: `${normalizedRelative(root, svgPath)} was derived from an older version of ${source.relativePath}. Regenerate with \`buddy generate:app-icons\`.`,
        })
      }
    }
  }

  return { ok: issues.length === 0, source, issues }
}

export async function generateAppIconSet(
  images: ImagesConfig,
  root: string = process.cwd(),
  extraSources?: Pick<CanonicalAppIconSources, 'desktop' | 'mobile'>,
): Promise<AppIconSetResult> {
  const appIcons = images.appIcons
  if (appIcons?.enabled !== true)
    return { icons: [], favicons: [] }

  const resolvedSource = appIcons.source
    ? requireProjectFile(appIcons.source, root, 'App icon source')
    : resolveCanonicalAppIcon({ images, ...extraSources }, root)?.path

  if (!resolvedSource)
    return { icons: [], favicons: [] }

  /*
   * An explicit `[]` means no platform icon sets at all.
   *
   * It used to fall through to "both", because the check was on length rather
   * than on presence - so a web project that wanted the favicons and said so
   * by asking for no platforms got an iOS and a macOS asset catalog it had no
   * use for, and no way to decline them short of leaving `appIcons` off and
   * losing the favicons with it.
   */
  const platforms = appIcons.platforms ?? (['ios', 'macos'] as const)

  const icons = platforms.length === 0
    ? []
    : await withRasterIconSource(resolvedSource, rasterPath =>
        generateAppIcons(rasterPath, {
          outputDir: projectFile(appIcons.outputDir ?? 'resources/app-icons', root),
          // ts-images takes one platform or 'all'; asking for both is 'all'.
          platform: platforms.length === 1 ? platforms[0] : 'all',
        }))

  let favicons: FaviconResult[] = []
  let svgPath: string | undefined

  if (appIcons.favicon) {
    const faviconDir = projectFile(appIcons.faviconDir ?? 'public', root)
    favicons = await withRasterIconSource(resolvedSource, rasterPath =>
      generateFavicons(rasterPath, faviconDir, {
        // Crop the source's transparent margin so the icon fills a 16px tab.
        trim: appIcons.trim,
        /*
         * Forwarded rather than left to the renderer's defaults, which name
         * the application "App" and paint it a colour belonging to no brand -
         * values a project could previously only correct by rewriting the
         * manifest after every build.
         *
         * `brand` is the fallback for the name because it is already the one
         * word this config uses for the product, on every generated card.
         */
        manifest: appIcons.manifest === false
          ? false
          : { name: images.brand, ...(appIcons.manifest ?? {}) },
      }))

    if (appIcons.svg !== false) {
      svgPath = join(faviconDir, 'favicon.svg')
      writeFileSync(svgPath, await renderFaviconSvg(resolvedSource, { trim: appIcons.trim }))
    }
  }

  return {
    icons,
    favicons,
    ...(svgPath ? { svgPath } : {}),
    source: resolvedSource,
  }
}
