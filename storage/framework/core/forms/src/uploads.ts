import type { FormDefinition, FormFieldDefinition } from './types'
import { config } from '@stacksjs/config'

/**
 * File uploads for a form's `file` fields.
 *
 * `config/forms.ts` has declared `uploads: { disk, maxSizeMb, allowedTypes }`
 * since the bundle shipped, fully typed and documented — and nothing read any
 * of it. An app could set `maxSizeMb: 2` and `allowedTypes: ['pdf']` and
 * neither was ever applied, because the only check on a `file` field was that
 * its value is a string under 1024 characters. stacksjs/stacks#2406.
 *
 * Enforced server-side rather than through a presigned policy, deliberately.
 * A presign lets the browser upload straight to storage, which means the size
 * ceiling has to be expressed in the policy and the type ceiling cannot really
 * be expressed at all — S3 checks the `Content-Type` the CLIENT declared. Here
 * the server has the bytes, so both limits are checked against what actually
 * arrived, and the same code path works on a local disk. A public form is not
 * a bulk-upload surface; 10MB through the app is not the bottleneck.
 */

/** Resolved ceilings for one file field. */
export interface UploadLimits {
  /** Storage disk to write to. */
  disk?: string
  /** Per-file ceiling in bytes. */
  maxBytes: number
  /** Allowed extensions, lowercase and without a dot. Empty means "any". */
  allowedTypes: string[]
  /** Disjoint nonempty restrictions permit no uploads, even though the intersection is empty. */
  denyAll?: boolean
}

const DEFAULT_MAX_SIZE_MB = 10
const DEFAULT_ALLOWED_TYPES = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'doc', 'docx']

interface FormsUploadConfig {
  disk?: string
  maxSizeMb?: number
  allowedTypes?: string[]
}

function uploadConfig(): FormsUploadConfig {
  return (config as { forms?: { uploads?: FormsUploadConfig } }).forms?.uploads ?? {}
}

/** Lowercase extension of a filename, without the dot. `''` when it has none. */
export function extensionOf(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/**
 * The ceilings for one field: the field's own options win over the app's
 * defaults, which win over the framework's.
 *
 * A field saying `accept: ['pdf']` on a form whose config allows images is
 * asking for something narrower, and narrower is the answer that cannot
 * surprise anyone. The reverse — a field widening past the app's config — is
 * NOT honoured: the config is the app's ceiling and a form builder should not
 * be able to raise it.
 */
export function resolveUploadLimits(field: FormFieldDefinition): UploadLimits {
  const appConfig = uploadConfig()
  const appMaxMb = appConfig.maxSizeMb ?? DEFAULT_MAX_SIZE_MB
  const appTypes = (appConfig.allowedTypes ?? DEFAULT_ALLOWED_TYPES).map(type => type.toLowerCase().replace(/^\./, ''))

  const fieldMaxMb = field.options?.maxSizeMb
  const maxMb = typeof fieldMaxMb === 'number' && Number.isFinite(fieldMaxMb) && fieldMaxMb > 0
    ? Math.min(fieldMaxMb, appMaxMb)
    : appMaxMb

  const fieldTypes = field.options?.accept?.map(type => type.toLowerCase().replace(/^\./, ''))
  const allowedTypes = fieldTypes?.length
    ? appTypes.length ? fieldTypes.filter(type => appTypes.includes(type)) : fieldTypes
    : appTypes

  return { disk: appConfig.disk, maxBytes: Math.round(maxMb * 1024 * 1024), allowedTypes, denyAll: Boolean(appTypes.length && fieldTypes?.length && !allowedTypes.length) }
}

/**
 * The storage prefix that owns a form's uploads.
 *
 * `validate.ts` has always said "the prefix pins it to this form's upload
 * area, so a submission cannot reference someone else's file" — while checking
 * only the value's length. This is the prefix that comment was describing, and
 * `checkField` now actually tests it.
 */
export function formUploadPrefix(form: Pick<FormDefinition, 'uuid'>): string {
  return `forms/${form.uuid}`
}

/** Is this stored path inside the form's own upload area? */
export function isOwnedUploadPath(form: Pick<FormDefinition, 'uuid'>, path: unknown): boolean {
  if (typeof form.uuid !== 'string' || form.uuid.length === 0 || form.uuid.includes('/') || form.uuid.includes('\\') || form.uuid.includes('..') || /[\u0000-\u001F\u007F]/.test(form.uuid))
    return false
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024)
    return false

  // No traversal, no absolute paths, no protocol-relative or absolute URLs, no control bytes.
  if (path.includes('..') || path.startsWith('/') || path.includes('://') || path.includes('\\') || /[\u0000-\u001F\u007F]/.test(path))
    return false

  const prefix = `${formUploadPrefix(form)}/`
  return path.startsWith(prefix) && path.length > prefix.length && !path.endsWith('/')
}

/**
 * Why an upload was refused, in the shape the endpoint answers with.
 *
 * The status is the literal union rather than `number` so the route can hand
 * it straight to `response.json`, whose `ResponseStatus` is a union of literal
 * codes. A widened `number` there forces a cast at the call site, and a cast
 * is how a status nobody intended eventually gets returned.
 */
export interface UploadRejection {
  /** 413 for a file over the ceiling, 422 for anything else about it. */
  status: 413 | 422
  message: string
}

const EXPECTED_MAGIC_BY_EXTENSION: Record<string, readonly string[]> = {
  pdf: ['application/pdf'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  avif: ['image/avif'],
  zip: ['application/zip'],
  docx: ['application/zip'],
  xlsx: ['application/zip'],
  pptx: ['application/zip'],
  odt: ['application/zip'],
  ods: ['application/zip'],
  odp: ['application/zip'],
  epub: ['application/zip'],
  doc: ['application/x-ole-storage', 'application/zip'],
  xls: ['application/x-ole-storage', 'application/zip'],
  ppt: ['application/x-ole-storage', 'application/zip'],
  mp4: ['video/mp4'],
  mov: ['video/mp4'],
  m4a: ['video/mp4'],
  webm: ['video/webm'],
  wav: ['audio/wav'],
}

function sniffMagicBytesMime(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null
  // PDF: %PDF-
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)
    return 'application/pdf'
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A)
    return 'image/png'
  // JPEG: FF D8 FF
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF)
    return 'image/jpeg'
  // GIF: GIF87a / GIF89a
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61)
    return 'image/gif'
  // RIFF (WEBP / WAV)
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)
      return 'image/webp'
    if (bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45)
      return 'audio/wav'
  }
  // ZIP / OOXML / ODF / EPUB: PK\x03\x04 / PK\x05\x06 / PK\x07\x08
  if (bytes[0] === 0x50 && bytes[1] === 0x4B && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08)))
    return 'application/zip'
  // Legacy MS Office OLE Compound File: D0 CF 11 E0 A1 B1 1A E1
  if (bytes.length >= 8 && bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0 && bytes[4] === 0xA1 && bytes[5] === 0xB1 && bytes[6] === 0x1A && bytes[7] === 0xE1)
    return 'application/x-ole-storage'
  // WebM / EBML: 1A 45 DF A3
  if (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3)
    return 'video/webm'
  // ISO BMFF (MP4 / MOV / M4A / AVIF): ....ftyp
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
    if (brand === 'avif' || brand === 'avis')
      return 'image/avif'

    return 'video/mp4'
  }

  return null
}

/**
 * Check one incoming file against a field's ceilings (size, extension, and
 * leading magic bytes when `bytes` are provided).
 *
 * Returns null when it is acceptable. The size check comes first: an oversized
 * file of a disallowed type should report the size, because that is the one
 * the person cannot fix by renaming.
 */
export function checkUpload(
  field: FormFieldDefinition,
  file: { name?: string, size?: number, bytes?: Uint8Array },
  limits: UploadLimits = resolveUploadLimits(field),
): UploadRejection | null {
  const size = Number(file.size ?? 0)
  if (!Number.isFinite(size) || size <= 0)
    return { status: 422, message: `${field.label} upload is empty.` }

  if (size > limits.maxBytes) {
    const mb = (limits.maxBytes / (1024 * 1024)).toFixed(limits.maxBytes % (1024 * 1024) === 0 ? 0 : 1)
    return { status: 413, message: `${field.label} must be ${mb} MB or smaller.` }
  }

  if (limits.denyAll)
    return { status: 422, message: `${field.label} has no permitted upload types.` }

  const extension = extensionOf(String(file.name ?? ''))
  if (limits.allowedTypes.length > 0 && !limits.allowedTypes.includes(extension)) {
    return {
      status: 422,
      message: `${field.label} must be one of: ${limits.allowedTypes.join(', ')}.`,
    }
  }

  if (file.bytes instanceof Uint8Array && extension) {
    const expectedMimes = EXPECTED_MAGIC_BY_EXTENSION[extension]

    if (expectedMimes) {
      const detected = sniffMagicBytesMime(file.bytes)
      if (!detected || !expectedMimes.includes(detected)) {
        return {
          status: 422,
          message: `${field.label} file content does not match the .${extension} file type.`,
        }
      }
    }
  }

  return null
}

/** The `file` field with this name on a form, or null. */
export function fileFieldNamed(form: FormDefinition, name: unknown): FormFieldDefinition | null {
  if (typeof name !== 'string' || !name)
    return null

  const field = form.fields.find(candidate => candidate.name === name)
  return field && field.type === 'file' ? field : null
}

/**
 * What to answer when the malware scanner refused a form upload
 * (stacksjs/stacks#3328): 422 for a detection, 503 when the scanner could not
 * answer, or `null` when the error is something else. The message names the
 * field and nothing about the scan: an anonymous visitor never sees the
 * signature, which the scanner logs server side.
 *
 * Duck-typed on the error's `code` so this package does not depend on
 * `@stacksjs/malware`.
 */
export function malwareUploadRefusal(error: unknown, field: Pick<FormFieldDefinition, 'label'>): { status: 422 | 503, message: string } | null {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'MALWARE_DETECTED')
    return { status: 422, message: `${field.label} could not be accepted.` }
  if (code === 'MALWARE_SCAN_FAILED')
    return { status: 503, message: `${field.label} could not be checked. Try again shortly.` }

  return null
}
