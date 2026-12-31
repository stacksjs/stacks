/**
 * `schema.file()` — chainable validator for uploaded files
 * (stacksjs/stacks#1856).
 *
 * Mirrors the ergonomics of `schema.string()` / `schema.number()` /
 * `schema.enum()` from ts-validation but targets the `UploadedFile`
 * shape that `req.file('avatar')` / `req.files` return. Conforms to the
 * `{ rule: { validate(value): { valid, errors? } } }` contract that the
 * Action layer ({@link `@stacksjs/router`} → `validateActionInput`)
 * iterates, so file validations slot into the same `validations:` block
 * as the rest of the field rules:
 *
 * @example
 * ```ts
 * new Action({
 *   method: 'POST',
 *   validations: {
 *     avatar: { rule: schema.file().image().maxBytes(2 * 1024 * 1024) },
 *   },
 *   async handle(req) {
 *     const file = req.file('avatar')!
 *     const { url } = await Storage.put(file, { disk: 'public', dir: 'avatars' })
 *     // …
 *   },
 * })
 * ```
 *
 * The validator is intentionally narrow on the input it accepts: an
 * object with `size: number` and either `mimetype` or `mimeType`,
 * optionally with `originalName` / `name`, that is not a plain object.
 * The router's wrapping `UploadedFile` class satisfies it; a plain
 * object is what a JSON body gives, and is refused.
 */

import type { RequiredMarker } from '@stacksjs/ts-validation'

/** Shape this validator runs against. */
export interface FileLike {
  size: number
  /** Snake-case mimetype (raw multipart shape). */
  mimetype?: string
  /** Class-style mimetype (router's `UploadedFile`). */
  mimeType?: string
  /** Original filename (raw shape). */
  originalName?: string
  /** Class-style filename (router's `UploadedFile`). */
  name?: string
}

interface ValidationError { message: string }
interface ValidationResult { valid: boolean, errors?: ValidationError[] }

/** A rule that needs the file's bytes, run by the router after the synchronous rules pass. */
type AsyncFileRule = (file: FileLike) => Promise<string | null>

/** The file's contents, however the upload exposes them. */
function blobOf(file: FileLike): Blob | undefined {
  const inner = (file as { file?: unknown }).file
  if (inner instanceof Blob) return inner
  if (file instanceof Blob) return file

  return undefined
}

async function leadingBytes(file: FileLike, count: number): Promise<Uint8Array | undefined> {
  const blob = blobOf(file)
  if (blob) return new Uint8Array(await blob.slice(0, count).arrayBuffer())

  const shaped = file as {
    slice?: (start?: number, end?: number) => { arrayBuffer?: () => Promise<ArrayBuffer>, bytes?: () => Promise<Uint8Array> }
    stream?: () => ReadableStream<Uint8Array>
    bytes?: () => Promise<Uint8Array>
    arrayBuffer?: () => Promise<ArrayBuffer>
    buffer?: ArrayBuffer | Uint8Array
  }

  if (typeof shaped.slice === 'function') {
    const sliced = shaped.slice(0, count)
    if (sliced && typeof sliced.bytes === 'function')
      return (await sliced.bytes()).slice(0, count)
    if (sliced && typeof sliced.arrayBuffer === 'function')
      return new Uint8Array(await sliced.arrayBuffer()).slice(0, count)
  }

  if (typeof shaped.stream === 'function') {
    const reader = shaped.stream().getReader()
    const chunks: Uint8Array[] = []
    let collected = 0

    try {
      while (collected < count) {
        const { done, value } = await reader.read()
        if (done || !value) break

        const needed = count - collected
        chunks.push(value.byteLength > needed ? value.subarray(0, needed) : value)
        collected += Math.min(value.byteLength, needed)
      }
    }
    finally {
      void reader.cancel().catch(() => {})
    }

    const out = new Uint8Array(collected)
    let offset = 0

    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }

    return out
  }

  if (shaped.buffer) {
    return shaped.buffer instanceof ArrayBuffer
      ? new Uint8Array(shaped.buffer, 0, Math.min(shaped.buffer.byteLength, count))
      : new Uint8Array(shaped.buffer.buffer, shaped.buffer.byteOffset, Math.min(shaped.buffer.byteLength, count))
  }

  if (typeof shaped.bytes === 'function') return (await shaped.bytes()).slice(0, count)
  if (typeof shaped.arrayBuffer === 'function') return new Uint8Array(await shaped.arrayBuffer()).slice(0, count)

  return undefined
}

async function scanInputOf(file: FileLike): Promise<Blob | Uint8Array | undefined> {
  const blob = blobOf(file)
  if (blob) return blob

  const shaped = file as { bytes?: () => Promise<Uint8Array>, arrayBuffer?: () => Promise<ArrayBuffer>, buffer?: ArrayBuffer | Uint8Array }
  if (typeof shaped.bytes === 'function') return await shaped.bytes()
  if (typeof shaped.arrayBuffer === 'function') return new Uint8Array(await shaped.arrayBuffer())
  if (shaped.buffer) return shaped.buffer instanceof ArrayBuffer ? new Uint8Array(shaped.buffer) : shaped.buffer

  return undefined
}

/**
 * `@stacksjs/storage` and `@stacksjs/malware` are loaded on first use, through
 * specifiers the bundler does not follow: the compiled validator must load
 * without them (the browser, a standalone dist), and only the two byte-reading
 * rules need them, on the server, where they are installed.
 */
const MIME_VERIFY_MODULE = '@stacksjs/storage/mime-verify'
const MALWARE_MODULE = '@stacksjs/malware'

async function loadModule<T>(specifier: string): Promise<T> {
  return await import(specifier) as T
}

/**
 * Whether sniffed bytes fit an allowed type. The sniffer reports a container
 * (`application/zip`, `video/mp4`, `video/webm`), and several types share
 * one: a .docx or .epub is a zip, a .mov or .m4a an ISO media file.
 */
function sameMime(detected: string, allowed: string): boolean {
  if (detected === allowed) return true
  if (detected === 'image/jpeg') return allowed === 'image/jpg' || allowed === 'image/pjpeg'
  if (detected === 'application/zip')
    return allowed.startsWith('application/vnd.openxmlformats-') || allowed.startsWith('application/vnd.oasis.opendocument.') || allowed === 'application/epub+zip' || allowed === 'application/java-archive' || allowed === 'application/x-zip-compressed'
  if (detected === 'video/mp4') return ['video/quicktime', 'audio/mp4', 'audio/x-m4a', 'video/x-m4v', 'video/3gpp'].includes(allowed)
  if (detected === 'video/webm') return allowed === 'audio/webm'
  if (detected === 'audio/wav') return allowed === 'audio/x-wav' || allowed === 'audio/wave'

  return false
}

/** Types the sniffer always recognises, so bytes it cannot place are not one of them. */
const SNIFFABLE = new Set([
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'application/pdf',
  'application/zip',
  'video/mp4',
  'video/webm',
  'audio/wav',
])

/**
 * True when `mime` (including container-backed formats such as `.docx`, `.xlsx`,
 * `.pptx`, `.epub`, `.mov`, `.m4a` handled by `sameMime()`) has a detectable
 * magic-byte signature. Prevents plain-text / HTML payloads from bypassing
 * `.mime()` by claiming an Office or ISO-media MIME type.
 */
function isSniffableMime(mime: string): boolean {
  const lower = mime.toLowerCase()
  if (SNIFFABLE.has(lower)) return true

  return sameMime('application/zip', lower)
    || sameMime('video/mp4', lower)
    || sameMime('video/webm', lower)
    || sameMime('audio/wav', lower)
    || sameMime('image/jpeg', lower)
}

/**
 * Mimetype list used by `.image()`. Intentionally limited to formats
 * the browser actually renders inline — SVG is deliberately omitted
 * because its scripting surface makes it a different validation
 * problem from raster images. Callers who want SVG can opt in via
 * `.mimeTypes(['image/svg+xml', ...])` explicitly.
 */
const IMAGE_MIMETYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
])

function mimetypeOf(file: FileLike): string | undefined {
  return file.mimetype ?? file.mimeType
}

/**
 * The type without its parameters, lowercased: `text/plain;charset=utf-8`
 * is `text/plain`. Bun labels multipart text parts with a charset, so an
 * exact comparison refused every plain-text and JSON upload.
 */
function mimeEssence(mime: string): string {
  return (mime.split(';')[0] ?? '').trim().toLowerCase()
}

function originalNameOf(file: FileLike): string | undefined {
  return file.originalName ?? file.name
}

function extensionOf(file: FileLike): string | null {
  const name = originalNameOf(file)
  if (!name) return null

  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1)
  if (!base) return null

  const idx = base.lastIndexOf('.')
  if (idx <= 0 || idx === base.length - 1) return null

  const ext = base.slice(idx + 1).toLowerCase()
  return /^[a-z0-9]+$/.test(ext) ? ext : null
}

/**
 * Chainable file validator. Each method returns `this` so callers can
 * stack constraints in any order; rules accumulate into an internal
 * list and run sequentially on `.validate()`.
 *
 * Designed to be cheap to construct — most validators in an Action's
 * `validations:` block are built once at module load. No I/O happens
 * here; image dimension / content-sniffing rules belong in a separate
 * `@stacksjs/storage/image` opt-in (deliverable 5 of #1856).
 */
export class FileValidator {
  private _required = false
  private _rules: Array<(file: FileLike) => string | null> = []
  private _asyncRules: AsyncFileRule[] = []

  /**
   * Present only once a rule needs the file's bytes (`mime()`, `clean()`).
   * The router runs it after every synchronous rule passed, so size limits
   * refuse a huge file before anything reads it. Rule order is size, then
   * mime, then clean.
   */
  validateAsync?: (value: unknown) => Promise<ValidationResult>

  private addAsync(rule: AsyncFileRule, position: 'mime' | 'clean'): void {
    // mime before clean whatever order they were chained in: a mislabelled
    // file is refused without paying for a scan.
    if (position === 'mime') this._asyncRules.unshift(rule)
    else this._asyncRules.push(rule)
    this.validateAsync ??= async (value: unknown): Promise<ValidationResult> => {
      const sync = this.validate(value)
      if (!sync.valid || value === null || value === undefined) return sync

      for (const asyncRule of this._asyncRules) {
        const message = await asyncRule(value as FileLike)
        if (message) return { valid: false, errors: [{ message }] }
      }

      return { valid: true }
    }
  }

  /** Reject `null` / `undefined`. By default an absent file is valid. */
  required(): this & RequiredMarker {
    this._required = true
    return this as this & RequiredMarker
  }

  /**
   * Restrict to common browser-renderable image mimetypes. Equivalent to
   * `.mimeTypes(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])`.
   */
  image(): this {
    this._rules.push((file) => {
      const mime = mimetypeOf(file)
      if (!mime || !IMAGE_MIMETYPES.has(mimeEssence(mime)))
        return `must be an image (got ${mime || 'no mimetype'})`

      return null
    })
    return this
  }

  /** Explicit mimetype allow-list. Case-insensitive; parameters such as `;charset=utf-8` are ignored. */
  mimeTypes(allowed: string[]): this {
    const normalized = new Set(allowed.map(mimeEssence))
    this._rules.push((file) => {
      const mime = mimetypeOf(file)
      if (!mime || !normalized.has(mimeEssence(mime)))
        return `must be one of: ${allowed.join(', ')} (got ${mime || 'no mimetype'})`

      return null
    })
    return this
  }

  /**
   * Allowed types, judged by the file's first bytes rather than the type the
   * client claimed (stacksjs/stacks#3329). The claimed type must be allowed,
   * and the bytes must sniff as an allowed type: a file claiming `image/png`
   * whose bytes are not a PNG is refused. Types the sniffer cannot recognise
   * (plain text, CSV) are judged by the claim alone.
   */
  mime(allowed: string[]): this {
    const normalized = allowed.map(mimeEssence)
    this.mimeTypes(allowed)
    this.addAsync(async (file) => {
      const bytes = await leadingBytes(file, 32)
      if (!bytes) return 'could not be read to check its type'

      const { detectMimeFromMagicBytes } = await loadModule<typeof import('@stacksjs/storage/mime-verify')>(MIME_VERIFY_MODULE)
      const detected = detectMimeFromMagicBytes(bytes)

      if (detected === null) {
        // Nothing recognisable. Refuse if the file's claimed MIME is one the
        // sniffer recognises (including ZIP/ISO-media Office & container formats
        // mapped by `sameMime()`) or if every allowed type is sniffable.
        const claimedType = mimetypeOf(file)
        const claimed = claimedType ? mimeEssence(claimedType) : undefined
        if ((claimed && isSniffableMime(claimed)) || normalized.every(m => isSniffableMime(m)))
          return `does not look like ${claimed && isSniffableMime(claimed) ? claimed : allowed.join(' or ')}`

        return null
      }

      return normalized.some(m => sameMime(detected, m)) ? null : `is ${detected}, not ${allowed.join(' or ')}`
    }, 'mime')
    return this
  }

  /**
   * Refuse anything the malware scanner does not call clean
   * (stacksjs/stacks#3329). Runs `@stacksjs/malware` on the uploaded bytes;
   * a detection is quarantined, and a scanner that cannot answer refuses the
   * file while `failClosed` is on. The verdict is remembered on the file, so
   * a later `Storage.put()` of the same upload does not scan again.
   */
  clean(): this {
    this.addAsync(async (file) => {
      const input = await scanInputOf(file)
      if (!input) return 'could not be read to check it for malware'

      const { assertClean } = await loadModule<typeof import('@stacksjs/malware')>(MALWARE_MODULE)

      try {
        await assertClean(input, { surface: 'validation', file: file as object, originalName: originalNameOf(file) })
        return null
      }
      catch (error) {
        const code = (error as { code?: string }).code
        if (code === 'MALWARE_DETECTED') return 'was rejected by the malware scanner'
        if (code === 'MALWARE_SCAN_FAILED') return 'could not be checked for malware, try again shortly'

        throw error
      }
    }, 'clean')
    return this
  }

  /** Maximum size in bytes. */
  maxBytes(max: number): this {
    if (!Number.isSafeInteger(max) || max < 0) throw new RangeError('maxBytes must be a non-negative safe integer')

    this._rules.push((file) => {
      if (typeof file.size !== 'number')
        return 'has no size - cannot enforce maxBytes'
      if (file.size > max)
        return `is too large: ${file.size} bytes exceeds the ${max}-byte cap`

      return null
    })

    return this
  }

  /** Minimum size in bytes. Useful to reject empty uploads. */
  minBytes(min: number): this {
    if (!Number.isSafeInteger(min) || min < 0) throw new RangeError('minBytes must be a non-negative safe integer')

    this._rules.push((file) => {
      if (typeof file.size !== 'number')
        return 'has no size - cannot enforce minBytes'
      if (file.size < min)
        return `is too small: ${file.size} bytes is below the ${min}-byte minimum`

      return null
    })

    return this
  }

  /**
   * Allowed file extensions (derived from `originalName`, lower-cased).
   * Compared against `originalName.split('.').pop()`; mimetype is not
   * consulted here so callers retain control over the spelling rule
   * (`.jpg` vs `.jpeg`, for example).
   */
  extensions(allowed: string[]): this {
    const normalized = new Set(allowed.map(e => e.toLowerCase().replace(/^\./, '')))
    this._rules.push((file) => {
      const ext = extensionOf(file)
      if (!ext || !normalized.has(ext))
        return `must have one of these extensions: ${allowed.join(', ')} (got ${ext ? `.${ext}` : 'no extension'})`

      return null
    })
    return this
  }

  /**
   * Custom predicate. Return `null` for valid; return an error message
   * (or any falsy → `null` for valid) for invalid.
   */
  custom(rule: (file: FileLike) => string | null): this {
    this._rules.push(rule)
    return this
  }

  /**
   * Boolean convenience matching `@stacksjs/ts-validation`'s `Validator.test()`
   * contract so `schema.array().each(schema.file())` works seamlessly.
   */
  test(value: unknown): boolean {
    return this.validate(value).valid
  }

  /**
   * Run all configured rules against a value. Returns the standard
   * `{ valid, errors }` shape the router's `validateActionInput`
   * expects.
   *
   * The router's input merging (stacksjs/stacks#1856) puts
   * `req.allFiles()` into the validation input, so a multipart field
   * named `avatar` shows up here as the `UploadedFile` instance.
   */
  validate(value: unknown): ValidationResult {
    if (value === null || value === undefined) {
      if (this._required)
        return { valid: false, errors: [{ message: 'is required' }] }

      return { valid: true }
    }

    // An upload arrives as a class instance (the router's `UploadedFile`),
    // never a plain object. The router validates a body field over a file of
    // the same name, so a JSON body of
    // `{"avatar":{"size":10,"mimetype":"image/png"}}` used to pass
    // `file().required().image()` while `req.file('avatar')` was null.
    if (typeof value !== 'object' || isPlainObject(value) || !Number.isSafeInteger((value as FileLike).size) || (value as FileLike).size < 0) {
      return { valid: false, errors: [{ message: 'must be an uploaded file' }] }
    }

    const file = value as FileLike

    for (const field of ['mimetype', 'mimeType', 'originalName', 'name'] as const) {
      const metadata = file[field]
      if (metadata !== undefined && typeof metadata !== 'string')
        return { valid: false, errors: [{ message: `has invalid ${field} metadata` }] }
    }

    const errors: ValidationError[] = []

    for (const rule of this._rules) {
      const msg = rule(file)
      if (msg) errors.push({ message: msg })
    }

    return errors.length === 0 ? { valid: true } : { valid: false, errors }
  }
}

/** What `JSON.parse` builds: an object whose prototype is `Object.prototype` or none. */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Factory matching ts-validation's `v.string()` / `v.number()` style. */
export function file(): FileValidator {
  return new FileValidator()
}
