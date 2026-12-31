import type { StorageAdapter, StorageManager } from '@stacksjs/storage'
import type { ImageFormat } from '@stacksjs/image'
import type { ImageData, ResizeFit } from 'ts-images'
import type { StorageItemTask, StorageMetadataStore } from './file-metadata'
import type { TaskDispatcher } from './file-manager'
import { posix } from 'node:path'
import { probeImageHeaderDimensions } from '@stacksjs/image'
import { resolveMime, Storage } from '@stacksjs/storage'
import {
  DashboardFileError,
  dispatchDashboardFileTasks,
  isReservedQuarantineDisk,
  normalizeDashboardFileName,
  normalizeDashboardFilePath,
} from './file-manager'
import { bareMime, variantsPathFor } from './file-metadata'
import { databaseMetadataStore } from './file-metadata-store'
import { claimedContentType } from './file-preview'

export const TRANSFORM_FITS = ['inside', 'cover', 'contain', 'fill', 'outside'] as const satisfies readonly ResizeFit[]
export const TRANSFORM_FORMATS = ['webp', 'png', 'jpeg', 'avif'] as const satisfies readonly ImageFormat[]
export const TRANSFORM_EFFECTS = ['none', 'grayscale', 'sepia', 'sharpen', 'blur'] as const
export const TRANSFORM_ROTATIONS = [0, 90, 180, 270] as const

export type DashboardImageEffect = (typeof TRANSFORM_EFFECTS)[number]
export type DashboardImageRotation = (typeof TRANSFORM_ROTATIONS)[number]

export interface DashboardMediaVariant {
  name: string
  path: string
  bytes: number
  url?: string
}

export interface DashboardMediaInspection {
  disk: string
  path: string
  mimeType: string
  bytes: number
  isRasterImage: boolean
  width: number | null
  height: number | null
  aspectRatio: string | null
  format: string | null
  dominantColor: string | null
  variants: DashboardMediaVariant[]
}

export interface DashboardImageTransformInput {
  disk?: string
  path: unknown
  width?: unknown
  height?: unknown
  fit?: unknown
  format?: unknown
  quality?: unknown
  rotate?: unknown
  flip?: unknown
  flop?: unknown
  effect?: unknown
  outputName?: unknown
}

export interface DashboardImageTransformResult {
  disk: string
  sourcePath: string
  path: string
  url?: string
  width: number
  height: number
  bytes: number
  format: ImageFormat
  mimeType: string
  tasks: StorageItemTask[]
}

const DEFAULT_DISK = 'public'
const MAX_TRANSFORM_SOURCE_BYTES = 20 * 1024 * 1024 // 20 MiB
const MAX_TRANSFORM_PIXELS = 40_000_000
const MAX_DOMINANT_COLOR_PIXELS = 16_000_000
const MAX_OUTPUT_DIMENSION = 8_192
const DECODABLE_IMAGE_MIMES = new Set([
  'image/png',
  'image/apng',
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/gif',
  'image/bmp',
  'image/x-bmp',
  'image/x-ms-bmp',
  'image/webp',
  'image/avif',
])
const FORMAT_EXTENSIONS: Record<ImageFormat, string> = {
  webp: 'webp',
  png: 'png',
  jpeg: 'jpg',
  avif: 'avif',
}
const FORMAT_MIMES: Record<ImageFormat, string> = {
  webp: 'image/webp',
  png: 'image/png',
  jpeg: 'image/jpeg',
  avif: 'image/avif',
}

type TransformManager = Pick<StorageManager, 'disk' | 'getConfiguredDisks' | 'getDiskConfig' | 'put'>

function resolveTransformDisk(manager: TransformManager, requested: unknown) {
  const name = typeof requested === 'string' && requested.trim() ? requested.trim() : DEFAULT_DISK
  if (isReservedQuarantineDisk(name))
    throw new DashboardFileError(`Storage disk "${name}" is restricted to Security -> Quarantine.`, 403)

  const configured = manager.getConfiguredDisks()
  if (!configured.includes(name))
    throw new DashboardFileError(`Storage disk "${name}" is not configured.`, 404)

  const diskConfig = manager.getDiskConfig(name)
  if (!diskConfig)
    throw new DashboardFileError(`Storage disk "${name}" is not configured.`, 404)

  return {
    name,
    config: diskConfig,
    adapter: manager.disk(name),
    public: diskConfig.visibility === 'public',
    servesProjectPublic: name === 'public' && diskConfig.driver === 'local',
  }
}

function publicUrlPath(path: string): string {
  return `/${path.split('/').map(segment => encodeURIComponent(segment)).join('/')}`
}

async function resolvePublicUrl(
  adapter: StorageAdapter,
  path: string,
  options: { public: boolean, servesProjectPublic: boolean },
): Promise<string | undefined> {
  if (!options.public)
    return undefined
  if (options.servesProjectPublic)
    return publicUrlPath(path)

  try {
    return await adapter.publicUrl(path)
  }
  catch {
    return undefined
  }
}

function computeAspectRatio(width: number, height: number): string {
  if (width <= 0 || height <= 0)
    return ''

  let a = Math.round(width)
  let b = Math.round(height)

  while (b !== 0) {
    const t = b
    b = a % b
    a = t
  }

  const divisor = Math.max(1, a)
  const rw = Math.round(width / divisor)
  const rh = Math.round(height / divisor)
  if (rw <= 32 && rh <= 32)
    return `${rw}:${rh}`

  return `${(width / height).toFixed(2)}:1`
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)))
  return `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`
}

function parseOptionalDimension(raw: unknown, field: 'width' | 'height'): number | undefined {
  if (raw === undefined || raw === null || raw === '')
    return undefined

  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isInteger(num) || num < 1 || num > MAX_OUTPUT_DIMENSION) {
    throw new DashboardFileError(
      `${field === 'width' ? 'Width' : 'Height'} must be an integer between 1 and ${MAX_OUTPUT_DIMENSION}.`,
      422,
      { [field]: `Enter a whole pixel size between 1 and ${MAX_OUTPUT_DIMENSION}.` },
    )
  }

  return num
}

function parseQuality(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '')
    return 85

  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isInteger(num) || num < 1 || num > 100)
    throw new DashboardFileError('Quality must be an integer between 1 and 100.', 422, { quality: 'Choose a quality between 1 and 100.' })

  return num
}

function parseFit(raw: unknown): ResizeFit {
  if (raw === undefined || raw === null || raw === '')
    return 'inside'

  const val = String(raw).trim().toLowerCase() as ResizeFit
  if (!TRANSFORM_FITS.includes(val))
    throw new DashboardFileError(`Unsupported resize fit "${val}".`, 422, { fit: `Choose one of ${TRANSFORM_FITS.join(', ')}.` })

  return val
}

function parseFormat(raw: unknown, fallbackMime: string): ImageFormat {
  if (raw === undefined || raw === null || raw === '') {
    if (fallbackMime === 'image/png') return 'png'
    if (fallbackMime === 'image/jpeg' || fallbackMime === 'image/jpg') return 'jpeg'
    if (fallbackMime === 'image/avif') return 'avif'

    return 'webp'
  }

  const normalized = String(raw).trim().toLowerCase()
  const mapped = normalized === 'jpg' ? 'jpeg' : normalized
  if (!TRANSFORM_FORMATS.includes(mapped as ImageFormat))
    throw new DashboardFileError(`Unsupported output format "${normalized}".`, 422, { format: `Choose one of ${TRANSFORM_FORMATS.join(', ')}.` })

  return mapped as ImageFormat
}

function parseRotation(raw: unknown): DashboardImageRotation {
  if (raw === undefined || raw === null || raw === '')
    return 0

  const num = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!TRANSFORM_ROTATIONS.includes(num as DashboardImageRotation))
    throw new DashboardFileError('Rotation must be 0, 90, 180, or 270 degrees.', 422, { rotate: 'Choose 0, 90, 180, or 270.' })

  return num as DashboardImageRotation
}

function parseEffect(raw: unknown): DashboardImageEffect {
  if (raw === undefined || raw === null || raw === '')
    return 'none'

  const val = String(raw).trim().toLowerCase() as DashboardImageEffect
  if (!TRANSFORM_EFFECTS.includes(val))
    throw new DashboardFileError(`Unsupported image effect "${val}".`, 422, { effect: `Choose one of ${TRANSFORM_EFFECTS.join(', ')}.` })

  return val
}

function normalizeListedVariantPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')
}

async function listGeneratedVariants(
  adapter: StorageAdapter,
  path: string,
  options: { public: boolean, servesProjectPublic: boolean },
): Promise<DashboardMediaVariant[]> {
  const variantDir = variantsPathFor(path)

  try {
    if (!(await adapter.directoryExists(variantDir)))
      return []
  }
  catch {
    return []
  }

  const variants: DashboardMediaVariant[] = []

  try {
    for await (const entry of adapter.list(variantDir, { deep: true })) {
      if (entry.type !== 'file')
        continue

      const variantPath = normalizeListedVariantPath(String(entry.path))
      if (!variantPath)
        continue

      let bytes = 0

      try {
        const meta = await adapter.stat(variantPath)
        bytes = Number(meta.size) || 0
      }
      catch {
        bytes = 0
      }

      const url = await resolvePublicUrl(adapter, variantPath, options)
      variants.push({
        name: posix.basename(variantPath),
        path: variantPath,
        bytes,
        ...(url ? { url } : {}),
      })
    }
  }
  catch {
    return variants
  }

  variants.sort((a, b) => a.name.localeCompare(b.name))
  return variants
}

const ACTIVE_MARKUP_RE = /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<script\b|<svg\b|<\?xml\b|<\?php\b)/i

function assertRasterImageBytes(bytes: Uint8Array, path: string, claimedMime: string): void {
  if (claimedMime === 'image/svg+xml') {
    throw new DashboardFileError(
      'SVG markup cannot be rasterized or transformed through the image pipeline.',
      422,
      { path: 'Select a raster image (PNG, JPEG, WebP, AVIF, GIF, or BMP).' },
    )
  }

  const headText = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
  if (ACTIVE_MARKUP_RE.test(headText)) {
    throw new DashboardFileError(
      'SVG or markup files cannot be transformed through the raster image pipeline.',
      422,
      { path: 'Select a genuine raster image (PNG, JPEG, WebP, AVIF, GIF, or BMP).' },
    )
  }

  const sniffed = resolveMime(bytes, path)
  const effectiveMime = sniffed.source === 'magic-bytes' ? bareMime(sniffed.mime) : claimedMime
  if (!DECODABLE_IMAGE_MIMES.has(effectiveMime)) {
    throw new DashboardFileError(
      `Cannot transform "${posix.basename(path)}" (${effectiveMime || 'unknown type'}). Only raster images are supported.`,
      422,
      { path: 'Select a PNG, JPEG, WebP, AVIF, GIF, or BMP image.' },
    )
  }
}

async function pickNonCollidingOutputPath(
  adapter: StorageAdapter,
  sourcePath: string,
  options: {
    format: ImageFormat
    width?: number
    height?: number
    rotate: DashboardImageRotation
    flip: boolean
    flop: boolean
    effect: DashboardImageEffect
    outputName?: unknown
  },
): Promise<string> {
  const dir = posix.dirname(sourcePath)
  const ext = FORMAT_EXTENSIONS[options.format]

  if (options.outputName !== undefined && options.outputName !== null && String(options.outputName).trim() !== '') {
    let customName = normalizeDashboardFileName(options.outputName)
    const lowerExt = posix.extname(customName).toLowerCase()
    if (!lowerExt || !['.webp', '.png', '.jpg', '.jpeg', '.avif'].includes(lowerExt))
      customName = `${customName}.${ext}`
    const target = dir === '.' ? customName : `${dir}/${customName}`
    if (await adapter.fileExists(target) || await adapter.directoryExists(target))
      throw new DashboardFileError(`An asset named "${customName}" already exists in this folder.`, 409, { outputName: 'Choose a different filename.' })

    return target
  }

  const base = posix.basename(sourcePath)
  const existingExt = posix.extname(base)
  const stem = existingExt ? base.slice(0, -existingExt.length) : base

  const tags: string[] = []
  if (options.width && options.height)
    tags.push(`${options.width}x${options.height}`)
  else if (options.width)
    tags.push(`${options.width}w`)
  else if (options.height)
    tags.push(`${options.height}h`)
  if (options.rotate !== 0)
    tags.push(`r${options.rotate}`)
  if (options.flip)
    tags.push('flip')
  if (options.flop)
    tags.push('flop')
  if (options.effect !== 'none')
    tags.push(options.effect)
  if (tags.length === 0)
    tags.push(options.format)

  const baseName = `${stem}-${tags.join('-')}`

  for (let attempt = 1; attempt <= 50; attempt++) {
    const suffix = attempt === 1 ? '' : `-${attempt}`
    const candidateName = `${baseName}${suffix}.${ext}`
    const candidatePath = dir === '.' ? candidateName : `${dir}/${candidateName}`
    if (!(await adapter.fileExists(candidatePath)) && !(await adapter.directoryExists(candidatePath)))
      return candidatePath
  }

  throw new DashboardFileError('Could not allocate a unique filename for the transformed image.', 409)
}

/**
 * Inspects a stored asset for MediaHQ: pixel dimensions, aspect ratio, format,
 * dominant brand color, and any generated `.variants/<path>/` derivatives.
 */
export async function inspectDashboardMediaAsset(
  input: { disk?: string, path: unknown },
  manager: TransformManager = Storage,
): Promise<DashboardMediaInspection> {
  const selected = resolveTransformDisk(manager, input.disk)
  const path = normalizeDashboardFilePath(input.path)

  if (!(await selected.adapter.fileExists(path)))
    throw new DashboardFileError(`Storage item "${path}" was not found.`, 404)

  const stat = await selected.adapter.stat(path)
  const bytes = Number(stat.size) || 0
  const mimeType = claimedContentType(path, stat.mimeType ?? await selected.adapter.mimeType(path).catch(() => undefined))
  const variants = await listGeneratedVariants(selected.adapter, path, selected)

  const isRasterImage = DECODABLE_IMAGE_MIMES.has(mimeType)

  if (!isRasterImage || bytes === 0 || bytes > MAX_TRANSFORM_SOURCE_BYTES) {
    return {
      disk: selected.name,
      path,
      mimeType,
      bytes,
      isRasterImage,
      width: null,
      height: null,
      aspectRatio: null,
      format: null,
      dominantColor: null,
      variants,
    }
  }

  const rawBytes = new Uint8Array(await selected.adapter.readToBuffer(path))
  const sniffed = resolveMime(rawBytes, path)
  const verifiedMime = sniffed.source === 'magic-bytes' ? bareMime(sniffed.mime) : mimeType

  if (!DECODABLE_IMAGE_MIMES.has(verifiedMime)) {
    return {
      disk: selected.name,
      path,
      mimeType: verifiedMime || mimeType,
      bytes,
      isRasterImage: false,
      width: null,
      height: null,
      aspectRatio: null,
      format: null,
      dominantColor: null,
      variants,
    }
  }

  let width: number | null = null
  let height: number | null = null
  let format: string | null = verifiedMime.replace('image/', '')
  let dominantColor: string | null = null

  const headerDims = probeImageHeaderDimensions(rawBytes)

  if (headerDims && headerDims.width > 0 && headerDims.height > 0) {
    width = headerDims.width
    height = headerDims.height
  }

  try {
    const { decode, getDominantColor, getMetadata } = await import('ts-images')
    const meta = await getMetadata(rawBytes).catch(() => undefined)

    if (meta && meta.width > 0 && meta.height > 0) {
      width = meta.width
      height = meta.height
      if (meta.format)
        format = String(meta.format).toLowerCase()
    }

    if (width && height && width * height <= MAX_DOMINANT_COLOR_PIXELS) {
      const decoded = await decode(rawBytes)
      width = decoded.width
      height = decoded.height
      const rgb = getDominantColor(decoded)
      if (rgb && Number.isFinite(rgb.r) && Number.isFinite(rgb.g) && Number.isFinite(rgb.b))
        dominantColor = rgbToHex(rgb.r, rgb.g, rgb.b)
    }
  }
  catch {
    // Keep header dimensions and variants even when decoding is unsupported.
  }

  return {
    disk: selected.name,
    path,
    mimeType: verifiedMime,
    bytes,
    isRasterImage: true,
    width,
    height,
    aspectRatio: width && height ? computeAspectRatio(width, height) : null,
    format,
    dominantColor,
    variants,
  }
}

/**
 * Applies Meema-style non-destructive image transformations (resize, format,
 * quality, rotate, flip/flop, and visual effects) and writes the derivative
 * beside the original on the selected storage disk.
 */
export async function transformDashboardImage(
  input: DashboardImageTransformInput,
  manager: TransformManager = Storage,
  store: StorageMetadataStore = databaseMetadataStore,
  dispatch?: TaskDispatcher,
): Promise<DashboardImageTransformResult> {
  const selected = resolveTransformDisk(manager, input.disk)
  const path = normalizeDashboardFilePath(input.path)

  if (!(await selected.adapter.fileExists(path)))
    throw new DashboardFileError(`Storage item "${path}" was not found.`, 404)

  const stat = await selected.adapter.stat(path)
  const sourceSize = Number(stat.size) || 0
  if (sourceSize <= 0)
    throw new DashboardFileError('Source image is empty.', 422)
  if (sourceSize > MAX_TRANSFORM_SOURCE_BYTES)
    throw new DashboardFileError('Source image exceeds the 20 MB transform limit.', 413)

  const claimedMime = claimedContentType(path, stat.mimeType ?? await selected.adapter.mimeType(path).catch(() => undefined))
  const width = parseOptionalDimension(input.width, 'width')
  const height = parseOptionalDimension(input.height, 'height')
  const fit = parseFit(input.fit)
  const format = parseFormat(input.format, claimedMime)
  const quality = parseQuality(input.quality)
  const rotate = parseRotation(input.rotate)
  const flipVertical = Boolean(input.flip)
  const flopHorizontal = Boolean(input.flop)
  const effect = parseEffect(input.effect)

  const sourceBytes = new Uint8Array(await selected.adapter.readToBuffer(path))
  assertRasterImageBytes(sourceBytes, path, claimedMime)

  const headerDims = probeImageHeaderDimensions(sourceBytes)
  if (headerDims && headerDims.width * headerDims.height > MAX_TRANSFORM_PIXELS)
    throw new DashboardFileError(`Image dimensions (${headerDims.width}x${headerDims.height}) exceed the ${MAX_TRANSFORM_PIXELS} pixel transform limit.`, 413)

  const tsImages = await import('ts-images')
  const meta = await tsImages.getMetadata(sourceBytes).catch(() => undefined)
  if (meta && meta.width * meta.height > MAX_TRANSFORM_PIXELS)
    throw new DashboardFileError(`Image dimensions (${meta.width}x${meta.height}) exceed the ${MAX_TRANSFORM_PIXELS} pixel transform limit.`, 413)

  let img: ImageData

  try {
    img = await tsImages.decode(sourceBytes)
  }
  catch {
    throw new DashboardFileError(
      `"${posix.basename(path)}" could not be decoded as a supported raster image.`,
      422,
      { path: 'Upload or select a valid PNG, JPEG, WebP, AVIF, GIF, or BMP image.' },
    )
  }

  if (img.width * img.height > MAX_TRANSFORM_PIXELS)
    throw new DashboardFileError(`Decoded image (${img.width}x${img.height}) exceeds the ${MAX_TRANSFORM_PIXELS} pixel transform limit.`, 413)

  if (width !== undefined || height !== undefined)
    img = tsImages.resize(img, { width, height, fit })

  if (rotate === 90)
    img = tsImages.rotate90(img)
  else if (rotate === 180)
    img = tsImages.rotate180(img)
  else if (rotate === 270)
    img = tsImages.rotate270(img)

  if (flipVertical)
    img = tsImages.flip(img)
  if (flopHorizontal)
    img = tsImages.flop(img)

  if (effect === 'grayscale')
    img = tsImages.grayscale(img)
  else if (effect === 'sepia')
    img = tsImages.sepia(img)
  else if (effect === 'sharpen')
    img = tsImages.sharpen(img)
  else if (effect === 'blur')
    img = tsImages.blur(img, 2)

  const encoded = await tsImages.encode(img, format, { quality, progressive: true })
  const outputPath = await pickNonCollidingOutputPath(selected.adapter, path, {
    format,
    width: width ?? undefined,
    height: height ?? undefined,
    rotate,
    flip: flipVertical,
    flop: flopHorizontal,
    effect,
    outputName: input.outputName,
  })

  await selected.adapter.write(outputPath, encoded)

  const mimeType = FORMAT_MIMES[format]
  const tasks = await dispatchDashboardFileTasks(
    { disk: selected.name, path: outputPath, contentType: mimeType },
    manager,
    store,
    dispatch,
  ).catch(() => [])

  const url = await resolvePublicUrl(selected.adapter, outputPath, selected)

  return {
    disk: selected.name,
    sourcePath: path,
    path: outputPath,
    ...(url ? { url } : {}),
    width: img.width,
    height: img.height,
    bytes: encoded.byteLength,
    format,
    mimeType,
    tasks,
  }
}
