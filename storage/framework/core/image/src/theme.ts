import type { ImageData, RGBA, SurfaceBackground } from 'ts-images'
import type { ImageBackgroundConfig, ImageColor, ImageDeviceConfig, ImagesConfig } from '@stacksjs/types'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { parseSVG, rasterize } from '@stacksjs/ts-svg'
import { createImageData, crop, decode, drawImage, parseColor } from 'ts-images'

/**
 * Turn the declarative half of `config/images.ts` into the shapes ts-images
 * takes.
 *
 * Configuration carries colours as strings and paths as project-relative, both
 * of which have to become something concrete before a pixel is drawn. Doing it
 * in one place means the three generators agree on what `background` means,
 * which is the point of having a shared palette at all.
 */

export function projectFile(path: string, root: string = process.cwd()): string {
  return isAbsolute(path) ? path : resolve(root, path)
}

/**
 * Resolve a configured asset, failing with something a person can act on.
 *
 * These paths point at things a build step produced — a capture of a running
 * app, an exported logo — so the common failure is not a typo but an ordering
 * mistake: generate before capture, or after a clean that wiped the captures.
 * Left to the codec, that surfaces as a bare ENOENT under ten frames of stack
 * with no mention of which slide or which config key is at fault.
 */
export function requireProjectFile(path: string, root: string, describe: string): string {
  const resolved = projectFile(path, root)
  if (!existsSync(resolved))
    throw new Error(`[image] ${describe} not found: ${path}\nLooked in ${resolved}. Capture it before generating - \`buddy generate:images\` frames existing captures, it does not take them.`)

  return resolved
}

/**
 * Resolve an asset path and enforce canonical containment strictly inside `root`
 * (blocking `../` traversal, external absolute paths, null bytes, and symlinks
 * escaping `root`).
 */
export function requireContainedProjectFile(path: string, root: string, describe: string): string {
  if (!path || path.includes('\0'))
    throw new Error(`[image] ${describe} path is invalid: ${path}`)

  const resolvedRoot = resolve(root)
  const resolved = isAbsolute(path) ? resolve(path) : resolve(resolvedRoot, path)
  const rel = relative(resolvedRoot, resolved)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error(`[image] ${describe} path must stay within project root: ${path}`)

  if (!existsSync(resolved))
    throw new Error(`[image] ${describe} not found: ${path}\nLooked in ${resolved}. Capture it before generating - \`buddy generate:images\` frames existing captures, it does not take them.`)

  const canonicalRoot = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot
  const canonicalTarget = realpathSync(resolved)
  const canonicalRel = relative(canonicalRoot, canonicalTarget)
  if (!canonicalRel || canonicalRel === '..' || canonicalRel.startsWith(`..${sep}`) || isAbsolute(canonicalRel))
    throw new Error(`[image] ${describe} resolves outside project root: ${path}`)

  if (!statSync(canonicalTarget).isFile())
    throw new Error(`[image] ${describe} must reference a regular file: ${path}`)

  return canonicalTarget
}

export function color(value: ImageColor | undefined): RGBA | undefined {
  return value === undefined ? undefined : parseColor(value)
}

export function background(value: ImageBackgroundConfig | undefined, root: string = process.cwd()): SurfaceBackground | undefined {
  if (!value)
    return undefined

  return {
    color: color(value.color),
    gradient: value.gradient && {
      angle: value.gradient.angle,
      stops: value.gradient.stops.map(stop => ({ offset: stop.offset, color: parseColor(stop.color) })),
    },
    glows: value.glows?.map(glow => ({ ...glow, color: parseColor(glow.color) })),
    image: value.image ? projectFile(value.image, root) : undefined,
  }
}

/**
 * `shadow` is tri-state in configuration and in the renderer: absent means
 * "the default shadow", `false` means "none", and an object means "this one".
 * `undefined` cannot express the middle case, so the translation is explicit.
 */
export function device(value: ImageDeviceConfig | undefined): {
  radius?: number
  borderColor?: RGBA
  scale?: number
  shadow?: { blur?: number, offsetX?: number, offsetY?: number, spread?: number, color?: RGBA }
} | undefined {
  if (!value)
    return undefined

  return {
    radius: value.radius,
    scale: value.scale,
    borderColor: color(value.borderColor),
    shadow: value.shadow === false
      ? undefined
      : { ...(value.shadow ?? {}), color: color(value.shadow?.color) },
  }
}

/**
 * Build a `drawMark` callback from an image path.
 *
 * ts-images hands back a box and lets the caller paint the mark, because a
 * library cannot know what a brand's mark looks like. For a Stacks project it
 * is nearly always a file already in the repository — the app icon — so the
 * callback is just a placement.
 */
export interface MarkPainter {
  draw: (canvas: ImageData, box: { x: number, y: number, size: number, width?: number }) => void
  /** Width divided by height, so the card can reserve the right box. */
  aspect: number
}

export interface MarkPainterOptions {
  /**
   * For an SVG mark: draw its `@media (prefers-color-scheme: dark)` rules, as
   * a browser would on a dark page, so a logo whose ink turns white in dark
   * mode stays visible on a dark card. @default 'light'
   */
  colorScheme?: 'light' | 'dark'
}

/**
 * An SVG mark, drawn by ts-svg at the size each card asks for rather than
 * scaled from one bitmap, so its edges stay sharp at any size. Its
 * proportions come from a render with the viewBox's padding trimmed, the
 * same as a raster mark's.
 */
function svgMark(source: string, colorScheme: 'light' | 'dark'): { render: (height: number) => ImageData, aspect: number } {
  const root = parseSVG(source, { colorScheme })
  const draw = (height: number): ImageData => {
    const frame = rasterize(root, { height: Math.max(1, Math.round(height)) })
    const image = createImageData(frame.width, frame.height)
    image.data.set(frame.data)
    return trimTransparentEdges(image)
  }
  const SAMPLE = 512
  const sample = draw(SAMPLE)
  // How much of the viewBox's height the drawing itself takes up.
  const fill = sample.height > 0 ? sample.height / SAMPLE : 1
  return {
    // Rendered so the drawing, padding trimmed, is `height` tall: no resampling.
    render: height => draw(height / fill),
    aspect: sample.height > 0 ? sample.width / sample.height : 1,
  }
}

export async function markPainter(
  path: string | undefined,
  root: string = process.cwd(),
  options: MarkPainterOptions = {},
): Promise<MarkPainter | undefined> {
  if (!path)
    return undefined

  const file = projectFile(path, root)

  if (/\.svg$/i.test(file)) {
    const { render, aspect } = svgMark(await readFile(file, 'utf8'), options.colorScheme ?? 'light')
    return {
      aspect,
      draw: (canvas, box) => {
        const mark = render(box.size)
        drawImage(canvas, mark, { x: box.x, y: box.y, width: box.width ?? box.size * aspect, height: box.size, fit: 'contain' })
      },
    }
  }

  const mark = trimTransparentEdges(await decode(new Uint8Array(await readFile(file))))

  /*
   * Keep the mark's own proportions rather than fitting it inside a square.
   *
   * `fit: 'contain'` in a square box is right for an icon and wrong for a
   * wordmark: a 2:1 logo comes out at half the box height, so the one asset
   * that carries the brand renders smaller than the text beside it. Scaling
   * off the height instead means a square mark is unchanged and a wide one
   * fills the height and takes the width it needs.
   */
  const aspect = mark.height > 0 ? mark.width / mark.height : 1

  return {
    aspect,
    draw: (canvas, box) => {
      drawImage(canvas, mark, {
        x: box.x,
        y: box.y,
        // The card reserves the width from `aspect` and passes it back; fall
        // back to computing it for a caller that does not.
        width: box.width ?? box.size * aspect,
        height: box.size,
        fit: 'contain',
      })
    },
  }
}

/**
 * Crop the transparent margin off a mark, keeping its own proportions.
 *
 * An app icon drawn on Apple's grid is a squircle inside a transparent margin
 * a fifth of its width, and a logo exported from a design tool often carries
 * padding too. Drawn as is, the visible shape comes out smaller than the box
 * the card sized for it, beside a wordmark that is exactly the size asked for.
 * Bounds are found on alpha alone, since a transparent pixel's colour channels
 * are whatever the encoder left there.
 */
export function trimTransparentEdges(image: ImageData, alphaThreshold = 8): ImageData {
  let left = image.width
  let top = image.height
  let right = -1
  let bottom = -1

  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      if ((image.data[(y * image.width + x) * 4 + 3] ?? 0) > alphaThreshold) {
        if (x < left)
          left = x
        if (x > right)
          right = x
        if (y < top)
          top = y
        if (y > bottom)
          bottom = y
      }
    }
  }

  // Fully transparent, or nothing to crop.
  if (right < 0 || (left === 0 && top === 0 && right === image.width - 1 && bottom === image.height - 1))
    return image

  return crop(image, { left, top, width: right - left + 1, height: bottom - top + 1 })
}

/** The palette keys a generator inherits from the top level of the config. */
export interface ImageTheme {
  background?: ImageBackgroundConfig
  color?: ImageColor
  mutedColor?: ImageColor
  accent?: ImageColor
  device?: ImageDeviceConfig
  brand?: string
  mark?: string
  markPlate?: false | ImageColor
}

/** Fold the shared palette into a generator's own, letting the generator win. */
export function themed<T extends ImageTheme>(images: ImagesConfig, section: T | undefined): T & ImageTheme {
  return {
    ...(section ?? {} as T),
    background: section?.background ?? images.background,
    color: section?.color ?? images.color,
    mutedColor: section?.mutedColor ?? images.mutedColor,
    // `accent` is declared on ImagesConfig as part of the shared palette, so
    // leaving it out here made it inert: a project that set one at the top
    // level got the card renderer's built-in orange and no way to tell why.
    accent: section?.accent ?? images.accent,
    device: section?.device ?? images.device,
    brand: section?.brand ?? images.brand,
    mark: section?.mark ?? images.mark,
    // `?? undefined` would swallow a deliberate `false`, which is the whole
    // point of the option: draw the mark with nothing behind it.
    markPlate: section?.markPlate !== undefined ? section.markPlate : images.markPlate,
  }
}
