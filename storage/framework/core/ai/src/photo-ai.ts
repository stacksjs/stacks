/**
 * Photo AI - Consistent Portrait & Team Avatar Generation (stacksjs/stacks#847)
 *
 * Generates uniform portraits and team-page avatars from textual descriptions
 * and/or reference photos using a shared style profile, reference-preserving
 * image editing, malware/SSRF-checked inputs, and reproducible batch manifests.
 */

import type { ImageEditOptions, ImageGenerationOptions, ImageGenerationResult, ImageInput, ImageSize, VisionOptions, VisionResult } from './image'
import type { OpenAIImageQuality } from './utils/openai-image'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { assertClean } from '@stacksjs/malware'
import { storagePath } from '@stacksjs/path'
import { fetchPublicUrl } from '@stacksjs/security'
import { analyzeImage, editImage, generateImage } from './image'

// ============================================================================
// Types & Style Presets
// ============================================================================

export type PhotoAiPresetName =
  | 'corporate-headshot'
  | 'editorial-studio'
  | 'minimalist-monochrome'
  | 'outdoor-natural'
  | 'startup-casual'
  | 'illustrated-avatar'

export interface PhotoStyleProfile {
  /** Stable profile identifier recorded in manifests. */
  readonly name: string
  /** Lighting setup applied uniformly to every portrait. */
  readonly lighting: string
  /** Background description applied uniformly across the set. */
  readonly background: string
  /** Camera framing and subject alignment so team grids line up cleanly. */
  readonly framing: string
  /** Color grading and tonal palette. */
  readonly palette: string
  /** Camera lens / optical rendering cue. */
  readonly lens?: string
  /** Default wardrobe guidance when a subject does not specify attire. */
  readonly wardrobe?: string
  /** Consistency constraints describing what to avoid. */
  readonly negativeGuidance?: string
  /** Additional art-direction directives appended verbatim. */
  readonly extraDirectives?: readonly string[]
}

export const PHOTO_AI_PRESETS: Readonly<Record<PhotoAiPresetName, PhotoStyleProfile>> = {
  'corporate-headshot': {
    name: 'corporate-headshot',
    lighting: 'soft balanced three-point studio key light with subtle fill and clean catchlights',
    background: 'clean matte neutral slate-gray seamless studio backdrop with gentle vignette',
    framing: 'centered head-and-shoulders portrait, eyes aligned on the upper third, facing slightly toward camera',
    palette: 'natural true-to-life skin tones with crisp neutral contrast',
    lens: '85mm portrait lens at f/2.8 with shallow background separation',
    wardrobe: 'modern business attire in muted tones',
    negativeGuidance: 'no text, no watermarks, no borders, no heavy filters, no distorted proportions',
  },
  'editorial-studio': {
    name: 'editorial-studio',
    lighting: 'directional softbox key light from 45 degrees with subtle warm rim separation',
    background: 'architectural warm stone neutral backdrop with understated tonal texture',
    framing: 'chest-up editorial portrait with consistent headroom and eye-level camera angle',
    palette: 'refined warm neutral grading with rich midtones and crisp detail',
    lens: '50mm prime lens at f/2.2, natural depth of field',
    wardrobe: 'tailored minimalist studio clothing',
    negativeGuidance: 'no text, no watermarks, no synthetic plastic skin, no cluttered props',
  },
  'minimalist-monochrome': {
    name: 'minimalist-monochrome',
    lighting: 'sculpted studio key light with gentle rim highlight on shoulders and hair',
    background: 'uniform medium-dark charcoal seamless studio backdrop',
    framing: 'centered head-and-shoulders composition with consistent eye line across subjects',
    palette: 'timeless high-contrast monochrome black and white with smooth tonal gradation',
    lens: '85mm portrait lens, sharp focus on eyes',
    wardrobe: 'clean dark or neutral textured knitwear or blazer',
    negativeGuidance: 'no color cast, no sepia tint, no text, no watermarks, no heavy grain',
  },
  'outdoor-natural': {
    name: 'outdoor-natural',
    lighting: 'soft diffused late-afternoon natural daylight with gentle open-shade fill',
    background: 'softly blurred modern architectural courtyard with subtle greenery bokeh',
    framing: 'centered head-and-shoulders framing with uniform scale and eye-level perspective',
    palette: 'bright natural daylight color palette with balanced highlights',
    lens: '85mm portrait lens at f/2.0 with smooth creamy bokeh',
    wardrobe: 'smart-casual contemporary attire',
    negativeGuidance: 'no harsh midday shadows, no lens flare streaks, no text, no watermarks',
  },
  'startup-casual': {
    name: 'startup-casual',
    lighting: 'bright even diffused studio daylight with soft shadow roll-off',
    background: 'clean soft off-white seamless backdrop',
    framing: 'approachable shoulders-up portrait with consistent headroom and relaxed posture',
    palette: 'clean modern crisp tones with natural warmth',
    lens: '70mm portrait lens, tack-sharp eyes',
    wardrobe: 'clean contemporary casual shirt, sweater, or jacket',
    negativeGuidance: 'no logos, no graphic text on clothing, no watermarks, no distracting objects',
  },
  'illustrated-avatar': {
    name: 'illustrated-avatar',
    lighting: 'flat clean editorial shading with gentle two-tone highlight and shadow planes',
    background: 'solid soft pastel neutral background matching across every portrait',
    framing: 'centered bust avatar portrait with consistent proportions and circular-crop safe margins',
    palette: 'harmonized modern editorial vector palette with uniform line weight',
    wardrobe: 'simplified clean geometric silhouette clothing',
    negativeGuidance: 'no text, no signatures, no photorealistic textures, no cluttered details',
  },
}

export interface PhotoBrandStyle {
  /** Optional hex accent or wardrobe tie-in color (e.g. `#2563EB`). */
  readonly accentHex?: string
  /** Optional explicit background hex color (e.g. `#F4F5F7`) overriding preset background tone. */
  readonly backgroundHex?: string
  /** Optional brief organization aesthetic note (e.g. `"clean developer tools company"`). */
  readonly aesthetic?: string
}

export type PhotoReferenceInput = ImageInput | { readonly type: 'blob', readonly blob: Blob, readonly filename?: string }

export interface PhotoSubject {
  /** Stable identifier used for manifest keys and deterministic output filenames. */
  readonly id: string
  /** Display name (used only for manifest metadata and filename fallback, not rendered as text). */
  readonly name?: string
  /** Textual description of visual characteristics (used for generation or guidance). */
  readonly description?: string
  /** Optional role context to subtly align wardrobe/vibe without adding text overlays. */
  readonly role?: string
  /** Subject-specific attire override. */
  readonly attire?: string
  /** Desired facial expression (defaults to `"warm, confident, natural expression"`). */
  readonly expression?: string
  /** Optional reference photo used to preserve subject likeness via image editing. */
  readonly reference?: PhotoReferenceInput
}

export interface PhotoAiRunners {
  readonly generateImage?: (prompt: string, options?: ImageGenerationOptions) => Promise<ImageGenerationResult>
  readonly editImage?: (image: Blob | File, prompt: string, options?: ImageEditOptions) => Promise<ImageGenerationResult>
  readonly analyzeImage?: (image: ImageInput, prompt: string, options?: VisionOptions) => Promise<VisionResult>
}

export interface PhotoAiOptions {
  /** Preset name or custom style profile. Defaults to `'corporate-headshot'`. */
  readonly style?: PhotoAiPresetName | PhotoStyleProfile
  /** Optional shared brand color / background alignment across a set. */
  readonly brand?: PhotoBrandStyle
  /** Output image size. Defaults to `'1024x1024'`. */
  readonly size?: ImageSize
  /** Image generation quality. Defaults to `'high'`. */
  readonly quality?: OpenAIImageQuality
  /** Model override passed through to `@stacksjs/ai` image generation/editing. */
  readonly model?: string
  /** Number of variants per subject (`1..4`). Defaults to `1`. */
  readonly count?: number
  /** When true and a reference photo is supplied, extract concise non-identifying traits via Vision first. */
  readonly extractSubjectTraits?: boolean
  /** Vision options used when `extractSubjectTraits` is enabled. */
  readonly vision?: VisionOptions
  /** Allowed roots for `{ type: 'file' }` references. Defaults to `[storagePath()]`. */
  readonly fileRoots?: string[]
  /** Fetch security options for `{ type: 'url' }` references. */
  readonly fetch?: { allowHttp?: boolean, allowPrivate?: boolean, maxBytes?: number }
  /** Directory to write generated PNG files into (created if missing). */
  readonly outputDir?: string
  /** Cooperative cancellation signal. */
  readonly signal?: AbortSignal
  /** Injectable runners for deterministic offline tests or custom providers. */
  readonly runners?: PhotoAiRunners
}

export interface GeneratedAvatarImage {
  readonly index: number
  readonly b64_json?: string
  readonly url?: string
  readonly revisedPrompt?: string
  readonly filePath?: string
  readonly sha256?: string
  readonly bytes?: number
}

export interface GeneratedAvatarResult {
  readonly subjectId: string
  readonly subjectName?: string
  readonly mode: 'edit-reference' | 'text-to-image'
  readonly style: string
  readonly model: string
  readonly provider: string
  readonly prompt: string
  readonly promptSha256: string
  readonly extractedTraits?: string
  readonly images: readonly GeneratedAvatarImage[]
}

export interface TeamAvatarBatchOptions extends PhotoAiOptions {
  /** Maximum concurrent member generations (`1..8`). Defaults to `2`. */
  readonly concurrency?: number
  /** Continue generating remaining members if one fails. Defaults to `true`. */
  readonly continueOnError?: boolean
  /** Optional path to atomically write the reproducible JSON manifest. */
  readonly manifestPath?: string
}

export interface TeamAvatarManifestItem {
  readonly subjectId: string
  readonly subjectName?: string
  readonly status: 'ok' | 'failed' | 'cancelled'
  readonly mode?: 'edit-reference' | 'text-to-image'
  readonly promptSha256?: string
  readonly files?: ReadonlyArray<{
    readonly index: number
    readonly filePath?: string
    readonly sha256?: string
    readonly bytes?: number
    readonly url?: string
  }>
  readonly error?: string
}

export interface TeamAvatarManifest {
  readonly schemaVersion: 1
  readonly style: PhotoStyleProfile
  readonly brand?: PhotoBrandStyle
  readonly size: ImageSize
  readonly quality: OpenAIImageQuality
  readonly generatedAt: string
  readonly total: number
  readonly succeeded: number
  readonly failed: number
  readonly cancelled: number
  readonly items: readonly TeamAvatarManifestItem[]
}

// ============================================================================
// Style Resolution & Prompt Construction
// ============================================================================

const DEFAULT_MAX_REFERENCE_BYTES = 20 * 1024 * 1024
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp'])
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function resolvePhotoStyle(style: PhotoAiPresetName | PhotoStyleProfile = 'corporate-headshot'): PhotoStyleProfile {
  if (typeof style === 'string') {
    const preset = PHOTO_AI_PRESETS[style]
    if (!preset) {
      throw new Error(`Unknown Photo AI style preset "${style}". Available presets: ${Object.keys(PHOTO_AI_PRESETS).join(', ')}`)
    }

    return preset
  }

  if (!style || typeof style.name !== 'string' || !style.name.trim())
    throw new Error('Custom PhotoStyleProfile requires a non-empty name')
  if (!style.lighting?.trim() || !style.background?.trim() || !style.framing?.trim() || !style.palette?.trim())
    throw new Error('Custom PhotoStyleProfile requires lighting, background, framing, and palette')

  return style
}

export function sanitizeAvatarSlug(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  if (!slug || slug === '.' || slug === '..')
    throw new Error(`Invalid avatar subject identifier: "${value}"`)

  return slug
}

function validateBrandStyle(brand: PhotoBrandStyle | undefined): void {
  if (!brand) return
  if (brand.accentHex && !HEX_COLOR_RE.test(brand.accentHex))
    throw new Error(`Invalid brand accentHex "${brand.accentHex}": expected #RGB or #RRGGBB`)
  if (brand.backgroundHex && !HEX_COLOR_RE.test(brand.backgroundHex))
    throw new Error(`Invalid brand backgroundHex "${brand.backgroundHex}": expected #RGB or #RRGGBB`)
}

/**
 * Build a deterministic, uniform portrait prompt combining the shared style
 * profile, optional brand alignment, and individual subject characteristics.
 */
export function buildPhotoAiPrompt(
  subject: PhotoSubject,
  styleInput: PhotoAiPresetName | PhotoStyleProfile = 'corporate-headshot',
  options: {
    readonly brand?: PhotoBrandStyle
    readonly hasReference?: boolean
    readonly extractedTraits?: string
  } = {},
): string {
  const style = resolvePhotoStyle(styleInput)
  validateBrandStyle(options.brand)

  const parts: string[] = []

  if (options.hasReference) {
    parts.push('Portrait photograph based faithfully on the provided reference photo, preserving the subject\'s exact facial structure, features, age, skin tone, and likeness while standardizing studio lighting, framing, and backdrop.')
  }
  else {
    parts.push('Uniform professional portrait photograph for a cohesive team directory.')
  }

  const subjectDetails: string[] = []
  if (subject.description?.trim())
    subjectDetails.push(subject.description.trim())
  if (options.extractedTraits?.trim())
    subjectDetails.push(`Reference traits: ${options.extractedTraits.trim()}`)
  if (subject.role?.trim())
    subjectDetails.push(`Role context: ${subject.role.trim()} (do not render any text or name badge)`)
  subjectDetails.push(`Expression: ${subject.expression?.trim() || 'warm, confident, natural expression'}`)

  const attire = subject.attire?.trim() || style.wardrobe
  if (attire)
    subjectDetails.push(`Wardrobe: ${attire}`)

  parts.push(`Subject: ${subjectDetails.join('. ')}.`)

  const background = options.brand?.backgroundHex
    ? `${style.background} matched precisely to background color ${options.brand.backgroundHex}`
    : style.background

  parts.push(`Composition & Framing: ${style.framing}.`)
  parts.push(`Lighting: ${style.lighting}.`)
  parts.push(`Background: ${background}.`)
  parts.push(`Color & Tone: ${style.palette}.`)
  if (style.lens)
    parts.push(`Optics: ${style.lens}.`)
  if (options.brand?.accentHex)
    parts.push(`Subtle brand accent alignment: ${options.brand.accentHex} (used tastefully if fitting, never overwhelming).`)
  if (options.brand?.aesthetic?.trim())
    parts.push(`Brand aesthetic: ${options.brand.aesthetic.trim()}.`)
  if (style.extraDirectives?.length)
    parts.push(`Directives: ${style.extraDirectives.map(d => d.trim()).filter(Boolean).join('; ')}.`)
  if (style.negativeGuidance)
    parts.push(`Constraints: ${style.negativeGuidance}.`)

  return parts.join('\n')
}

// ============================================================================
// Safe Reference Image Resolution
// ============================================================================

async function resolveContainedFilePath(inputPath: string, roots: readonly string[]): Promise<string> {
  const candidate = resolve(inputPath)
  const resolvedCandidate = await realpath(candidate)

  for (const root of roots) {
    let resolvedRoot: string

    try {
      resolvedRoot = await realpath(resolve(root))
    }
    catch {
      continue
    }

    const rel = relative(resolvedRoot, resolvedCandidate)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel))
      return resolvedCandidate
  }

  throw new Error(`Refusing reference image outside allowed file roots: ${inputPath}`)
}

async function loadReferenceBlob(
  reference: PhotoReferenceInput,
  options: Pick<PhotoAiOptions, 'fileRoots' | 'fetch'>,
): Promise<{ blob: Blob, imageInput: ImageInput }> {
  const maxBytes = options.fetch?.maxBytes ?? DEFAULT_MAX_REFERENCE_BYTES

  if (reference.type === 'blob') {
    if (reference.blob.size > maxBytes)
      throw new Error(`Reference image exceeds maximum allowed size of ${maxBytes} bytes`)

    const bytes = new Uint8Array(await reference.blob.arrayBuffer())
    await assertClean(bytes, { surface: 'ai', originalName: reference.filename ?? 'reference.png' })
    const mediaType = (reference.blob.type || 'image/png').split(';')[0]!.trim().toLowerCase()
    if (!ALLOWED_IMAGE_MIME_TYPES.has(mediaType))
      throw new Error(`Unsupported reference image media type: ${reference.blob.type || 'unknown'}`)

    return {
      blob: reference.blob,
      imageInput: { type: 'base64', data: Buffer.from(bytes).toString('base64'), mediaType },
    }
  }

  if (reference.type === 'base64') {
    const mediaType = (reference.mediaType || '').split(';')[0]!.trim().toLowerCase()
    if (!ALLOWED_IMAGE_MIME_TYPES.has(mediaType))
      throw new Error(`Unsupported reference image media type: ${reference.mediaType}`)

    const bytes = Buffer.from(reference.data, 'base64')
    if (bytes.byteLength > maxBytes)
      throw new Error(`Reference image exceeds maximum allowed size of ${maxBytes} bytes`)

    await assertClean(new Uint8Array(bytes), { surface: 'ai', originalName: 'reference.png' })
    return {
      blob: new Blob([bytes], { type: mediaType }),
      imageInput: { type: 'base64', data: reference.data, mediaType },
    }
  }

  if (reference.type === 'url') {
    const response = await fetchPublicUrl(reference.url, {}, {
      allowHttp: options.fetch?.allowHttp,
      allowPrivate: options.fetch?.allowPrivate,
      maxBytes,
    })
    if (!response.ok)
      throw new Error(`Failed to fetch reference image from URL: ${reference.url} (HTTP ${response.status})`)

    const mediaType = (response.headers.get('content-type') || '').split(';')[0]!.trim().toLowerCase()
    if (!ALLOWED_IMAGE_MIME_TYPES.has(mediaType))
      throw new Error(`Refusing reference image URL with unsupported content-type "${mediaType || 'missing'}": ${reference.url}`)

    const bytes = new Uint8Array(await response.arrayBuffer())
    await assertClean(bytes, { surface: 'ai', originalName: reference.url.split('/').pop()?.split('?')[0] || 'reference.png', context: { url: reference.url } })
    return {
      blob: new Blob([bytes], { type: mediaType }),
      imageInput: { type: 'base64', data: Buffer.from(bytes).toString('base64'), mediaType },
    }
  }

  if (reference.type === 'file') {
    const safePath = await resolveContainedFilePath(reference.path, options.fileRoots ?? [storagePath()])
    const info = await stat(safePath)
    if (info.size > maxBytes)
      throw new Error(`Reference image file exceeds maximum allowed size of ${maxBytes} bytes`)

    const bytes = await readFile(safePath)
    await assertClean(new Uint8Array(bytes), { surface: 'ai', originalName: safePath.split('/').pop() || 'reference.png' })
    const ext = safePath.split('.').pop()?.toLowerCase() ?? 'png'
    const extMap: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
    }
    const mediaType = extMap[ext]
    if (!mediaType)
      throw new Error(`Unsupported reference image extension ".${ext}": use png, jpg, jpeg, or webp`)

    return {
      blob: new Blob([bytes], { type: mediaType }),
      imageInput: { type: 'base64', data: bytes.toString('base64'), mediaType },
    }
  }

  throw new Error('Unsupported PhotoReferenceInput')
}

// ============================================================================
// Avatar Generation & Uniform Team Batch Generation
// ============================================================================

const TRAIT_EXTRACTION_PROMPT = [
  'Describe the visual portrait traits of the person in this photo concisely in 1-2 neutral sentences for consistent studio lighting and framing reproduction.',
  'Include hair style/color, glasses if present, approximate framing, and visual styling cues. Do not guess personal identity or name.',
].join(' ')

/**
 * Generate one or more consistent styled avatars for a single subject.
 * Uses reference-guided editing when `subject.reference` is provided, or
 * uniform text-to-image generation when only textual characteristics are given.
 */
export async function generateAvatar(
  subject: PhotoSubject,
  options: PhotoAiOptions = {},
): Promise<GeneratedAvatarResult> {
  options.signal?.throwIfAborted()

  const slug = sanitizeAvatarSlug(subject.id)
  const style = resolvePhotoStyle(options.style)
  validateBrandStyle(options.brand)

  const count = options.count ?? 1
  if (!Number.isSafeInteger(count) || count < 1 || count > 4)
    throw new Error(`Photo AI count must be an integer between 1 and 4 (got ${count})`)

  if (!subject.reference && !subject.description?.trim())
    throw new Error(`Subject "${subject.id}" requires either a reference image or a textual description`)

  const size: ImageSize = options.size ?? '1024x1024'
  const quality: OpenAIImageQuality = options.quality ?? 'high'
  const runGenerate = options.runners?.generateImage ?? generateImage
  const runEdit = options.runners?.editImage ?? editImage
  const runAnalyze = options.runners?.analyzeImage ?? analyzeImage

  let referenceBlob: Blob | undefined
  let extractedTraits: string | undefined

  if (subject.reference) {
    const loaded = await loadReferenceBlob(subject.reference, options)
    options.signal?.throwIfAborted()
    referenceBlob = loaded.blob

    if (options.extractSubjectTraits) {
      const visionResult = await runAnalyze(loaded.imageInput, TRAIT_EXTRACTION_PROMPT, options.vision)
      options.signal?.throwIfAborted()
      extractedTraits = visionResult.content.trim() || undefined
    }
  }

  const mode: 'edit-reference' | 'text-to-image' = referenceBlob ? 'edit-reference' : 'text-to-image'
  const prompt = buildPhotoAiPrompt(subject, style, {
    brand: options.brand,
    hasReference: Boolean(referenceBlob),
    extractedTraits,
  })
  const promptSha256 = sha256Hex(prompt)

  const rawResult = referenceBlob
    ? await runEdit(referenceBlob, prompt, { model: options.model, size, quality, n: count })
    : await runGenerate(prompt, { model: options.model, size, quality, n: count })

  options.signal?.throwIfAborted()

  if (options.outputDir)
    await mkdir(resolve(options.outputDir), { recursive: true })

  const images: GeneratedAvatarImage[] = []

  for (let idx = 0; idx < rawResult.images.length; idx++) {
    const img = rawResult.images[idx]!
    let filePath: string | undefined
    let sha256: string | undefined
    let bytes: number | undefined

    if (img.b64_json) {
      const buf = Buffer.from(img.b64_json, 'base64')
      sha256 = sha256Hex(buf)
      bytes = buf.byteLength

      if (options.outputDir) {
        const filename = rawResult.images.length === 1 ? `${slug}.png` : `${slug}-${idx + 1}.png`
        const outDir = resolve(options.outputDir)
        const target = resolve(outDir, filename)
        const rel = relative(outDir, target)
        if (!rel || rel.startsWith('..') || isAbsolute(rel))
          throw new Error(`Unsafe avatar output path: ${filename}`)

        const tmpPath = `${target}.${process.pid}.${idx}.tmp`
        await writeFile(tmpPath, buf)
        await rename(tmpPath, target)
        filePath = target
      }
    }

    images.push({
      index: idx,
      ...(img.b64_json ? { b64_json: img.b64_json } : {}),
      ...(img.url ? { url: img.url } : {}),
      ...(img.revisedPrompt ? { revisedPrompt: img.revisedPrompt } : {}),
      ...(filePath ? { filePath } : {}),
      ...(sha256 ? { sha256 } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
    })
  }

  return {
    subjectId: subject.id,
    ...(subject.name ? { subjectName: subject.name } : {}),
    mode,
    style: style.name,
    model: rawResult.model,
    provider: rawResult.provider,
    prompt,
    promptSha256,
    ...(extractedTraits ? { extractedTraits } : {}),
    images,
  }
}

/**
 * Generate a uniform set of team-page portraits sharing a single resolved style
 * profile, with bounded concurrency, cooperative cancellation, per-member
 * failure isolation, and an optional atomic JSON manifest.
 */
export async function generateTeamAvatars(
  members: readonly PhotoSubject[],
  options: TeamAvatarBatchOptions = {},
): Promise<{ readonly results: readonly GeneratedAvatarResult[], readonly manifest: TeamAvatarManifest }> {
  if (!Array.isArray(members) || members.length === 0)
    throw new Error('generateTeamAvatars requires at least one team member')

  const style = resolvePhotoStyle(options.style)
  validateBrandStyle(options.brand)

  const seenSlugs = new Set<string>()
  for (const member of members) {
    const slug = sanitizeAvatarSlug(member.id)
    if (seenSlugs.has(slug))
      throw new Error(`Duplicate team member avatar slug "${slug}" (from id "${member.id}")`)

    seenSlugs.add(slug)
  }

  const concurrency = Math.min(8, Math.max(1, Math.floor(options.concurrency ?? 2)))
  const continueOnError = options.continueOnError ?? true
  const size: ImageSize = options.size ?? '1024x1024'
  const quality: OpenAIImageQuality = options.quality ?? 'high'

  const results: Array<GeneratedAvatarResult | undefined> = Array.from({ length: members.length })
  const items: Array<TeamAvatarManifestItem | undefined> = Array.from({ length: members.length })

  let nextIndex = 0
  let stopScheduling = false
  let fatalError: unknown

  async function worker(): Promise<void> {
    while (true) {
      if (stopScheduling || options.signal?.aborted)
        return

      const current = nextIndex++
      if (current >= members.length)
        return

      const member = members[current]!

      try {
        const res = await generateAvatar(member, { ...options, style })
        results[current] = res
        items[current] = {
          subjectId: member.id,
          ...(member.name ? { subjectName: member.name } : {}),
          status: 'ok',
          mode: res.mode,
          promptSha256: res.promptSha256,
          files: res.images.map(img => ({
            index: img.index,
            ...(img.filePath ? { filePath: img.filePath } : {}),
            ...(img.sha256 ? { sha256: img.sha256 } : {}),
            ...(img.bytes !== undefined ? { bytes: img.bytes } : {}),
            ...(img.url ? { url: img.url } : {}),
          })),
        }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const wasCancelled = Boolean(options.signal?.aborted)
        items[current] = {
          subjectId: member.id,
          ...(member.name ? { subjectName: member.name } : {}),
          status: wasCancelled ? 'cancelled' : 'failed',
          error: message,
        }

        if (!continueOnError && !wasCancelled) {
          stopScheduling = true
          fatalError = error
          return
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, members.length) }, () => worker()))

  for (let i = 0; i < members.length; i++) {
    if (!items[i]) {
      const member = members[i]!
      items[i] = {
        subjectId: member.id,
        ...(member.name ? { subjectName: member.name } : {}),
        status: 'cancelled',
        error: options.signal?.aborted ? 'Cancelled before generation started' : 'Skipped after earlier failure',
      }
    }
  }

  if (fatalError !== undefined)
    throw fatalError

  const finalItems = items as TeamAvatarManifestItem[]
  const finalResults = results.filter((entry): entry is GeneratedAvatarResult => entry !== undefined)
  const manifest: TeamAvatarManifest = {
    schemaVersion: 1,
    style,
    ...(options.brand ? { brand: options.brand } : {}),
    size,
    quality,
    generatedAt: new Date().toISOString(),
    total: members.length,
    succeeded: finalItems.filter(item => item.status === 'ok').length,
    failed: finalItems.filter(item => item.status === 'failed').length,
    cancelled: finalItems.filter(item => item.status === 'cancelled').length,
    items: finalItems,
  }

  if (options.manifestPath) {
    const resolvedManifest = resolve(options.manifestPath)
    await mkdir(resolve(resolvedManifest, '..'), { recursive: true })
    const tmp = `${resolvedManifest}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await rename(tmp, resolvedManifest)
  }

  return { results: finalResults, manifest }
}

/**
 * Convenience helper to list all built-in Photo AI style preset names and profiles.
 */
export function listPhotoAiPresets(): readonly PhotoStyleProfile[] {
  return Object.values(PHOTO_AI_PRESETS)
}

export function getPhotoAiPreset(name: PhotoAiPresetName): PhotoStyleProfile {
  return resolvePhotoStyle(name)
}

export function resolveOutputAvatarPath(outputDir: string, subjectId: string, variantIndex = 0, totalVariants = 1): string {
  const slug = sanitizeAvatarSlug(subjectId)
  const filename = totalVariants <= 1 ? `${slug}.png` : `${slug}-${variantIndex + 1}.png`
  return join(resolve(outputDir), filename)
}
