import { Buffer } from 'node:buffer'

/**
 * Byte-sniffed email attachment verifier.
 *
 * Determines attachment MIME type strictly from binary/text content rather than
 * trusting client-supplied `content_type`, enforces extension-to-content
 * agreement across the 25+ safe email attachment types, blocks polyglot scripts,
 * active PDF actions, and Office VBA macros, and enforces 10 files / 18 MB limits.
 */

export const MAX_EMAIL_ATTACHMENTS: number = 10
export const MAX_SINGLE_ATTACHMENT_BYTES: number = 18 * 1024 * 1024
export const MAX_TOTAL_ATTACHMENTS_BYTES: number = 18 * 1024 * 1024

export interface AttachmentVerifyInput {
  filename: string
  content: string | Uint8Array
  contentType?: string
}

export interface VerifiedEmailAttachment {
  filename: string
  contentType: string
  bytes: Uint8Array
  size: number
}

export type AttachmentVerifyResult
  = | { ok: true, attachments: VerifiedEmailAttachment[], totalBytes: number }
    | { ok: false, status: 413 | 422, code: 'payload_too_large' | 'invalid', field: string, message: string }

interface DetectedAttachment {
  mime: string
  extensions: readonly string[]
  unsafeReason?: string
}

const PDF_ACTIVE_RE = /\/(?:JavaScript|JS|OpenAction|Launch|AA)\b/
const SVG_SCRIPT_RE = /<script\b|javascript:|on[a-z]+\s*=/i
const MACRO_MARKER_RE = /vbaProject\.bin|macros\/_vba/i

function decodeBytes(content: string | Uint8Array): Uint8Array | null {
  if (content instanceof Uint8Array) return content
  if (typeof content !== 'string') return null

  const clean = content.replace(/\s+/g, '')
  if (!clean) return new Uint8Array(0)
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) return null

  return new Uint8Array(Buffer.from(clean, 'base64'))
}

function extensionOf(filename: string): string {
  const clean = filename.trim().toLowerCase()
  const dot = clean.lastIndexOf('.')
  return dot > 0 ? clean.slice(dot) : ''
}

function isMostlyText(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096))

  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]!
    if (b === 0) return false
    if (b < 0x09 || (b > 0x0D && b < 0x20 && b !== 0x1B)) return false
  }

  return true
}

/** Detect an attachment's true media type strictly from its bytes. */
export function sniffEmailAttachmentBytes(bytes: Uint8Array): DetectedAttachment | null {
  if (bytes.length === 0) return null

  // JPEG
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return { mime: 'image/jpeg', extensions: ['.jpg', '.jpeg'] }
  }

  // PNG
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  ) {
    return { mime: 'image/png', extensions: ['.png'] }
  }

  // GIF
  if (
    bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return { mime: 'image/gif', extensions: ['.gif'] }
  }

  // WebP
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', extensions: ['.webp'] }
  }

  // TIFF
  if (
    bytes.length >= 4
    && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2A && bytes[3] === 0x00)
      || (bytes[0] === 0x4D && bytes[1] === 0x4D && bytes[2] === 0x00 && bytes[3] === 0x2A))
  ) {
    return { mime: 'image/tiff', extensions: ['.tif', '.tiff'] }
  }

  // BMP
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4D) {
    return { mime: 'image/bmp', extensions: ['.bmp'] }
  }

  // ISO BMFF (HEIC / HEIF / AVIF)
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = Buffer.from(bytes.subarray(8, 12)).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return { mime: 'image/avif', extensions: ['.avif'] }

    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) {
      return { mime: 'image/heic', extensions: ['.heic', '.heif'] }
    }
  }

  // PDF
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    const latin = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 512 * 1024))).toString('latin1')
    return {
      mime: 'application/pdf',
      extensions: ['.pdf'],
      ...(PDF_ACTIVE_RE.test(latin) ? { unsafeReason: 'PDF contains active script or launch actions' } : {}),
    }
  }

  // ZIP-based containers (DOCX, XLSX, PPTX, ODT, ODS, ODP, EPUB, ZIP)
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) {
    const scanText = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 256 * 1024))).toString('latin1')
    const hasMacro = MACRO_MARKER_RE.test(scanText)

    if (scanText.includes('application/epub+zip')) {
      return { mime: 'application/epub+zip', extensions: ['.epub'] }
    }

    if (scanText.includes('word/document.xml') || scanText.includes('word/')) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        extensions: ['.docx'],
        ...(hasMacro ? { unsafeReason: 'Office document contains macros' } : {}),
      }
    }

    if (scanText.includes('xl/workbook.xml') || scanText.includes('xl/')) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        extensions: ['.xlsx'],
        ...(hasMacro ? { unsafeReason: 'Office spreadsheet contains macros' } : {}),
      }
    }

    if (scanText.includes('ppt/presentation.xml') || scanText.includes('ppt/')) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        extensions: ['.pptx'],
        ...(hasMacro ? { unsafeReason: 'Office presentation contains macros' } : {}),
      }
    }

    if (scanText.includes('application/vnd.oasis.opendocument.text')) {
      return { mime: 'application/vnd.oasis.opendocument.text', extensions: ['.odt'] }
    }

    if (scanText.includes('application/vnd.oasis.opendocument.spreadsheet')) {
      return { mime: 'application/vnd.oasis.opendocument.spreadsheet', extensions: ['.ods'] }
    }

    if (scanText.includes('application/vnd.oasis.opendocument.presentation')) {
      return { mime: 'application/vnd.oasis.opendocument.presentation', extensions: ['.odp'] }
    }

    return {
      mime: 'application/zip',
      extensions: ['.zip'],
      ...(hasMacro ? { unsafeReason: 'Archive contains Office macros' } : {}),
    }
  }

  // Legacy OLE2 Office (.doc, .xls, .ppt)
  if (
    bytes.length >= 8
    && bytes[0] === 0xD0 && bytes[1] === 0xCF && bytes[2] === 0x11 && bytes[3] === 0xE0
    && bytes[4] === 0xA1 && bytes[5] === 0xB1 && bytes[6] === 0x1A && bytes[7] === 0xE1
  ) {
    const scanText = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 256 * 1024))).toString('latin1')
    return {
      mime: 'application/msword',
      extensions: ['.doc', '.xls', '.ppt'],
      ...(/VBA|_VBA_PROJECT/i.test(scanText) ? { unsafeReason: 'Legacy Office document contains VBA macros' } : {}),
    }
  }

  // Text-based formats
  if (isMostlyText(bytes)) {
    const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 65536))).toString('utf8').trimStart()
    if (head.startsWith('{\\rtf')) {
      return { mime: 'application/rtf', extensions: ['.rtf'] }
    }

    if (head.startsWith('BEGIN:VCALENDAR')) {
      return { mime: 'text/calendar', extensions: ['.ics'] }
    }

    if (head.startsWith('BEGIN:VCARD')) {
      return { mime: 'text/vcard', extensions: ['.vcf'] }
    }

    if (/^(?:<\?xml[\s\S]{0,200})?<svg\b/i.test(head)) {
      return {
        mime: 'image/svg+xml',
        extensions: ['.svg'],
        ...(SVG_SCRIPT_RE.test(head) ? { unsafeReason: 'SVG contains embedded scripts or event handlers' } : {}),
      }
    }

    // Reject disguised HTML files
    if (/^(?:<!doctype\s+html|<html\b|<script\b)/i.test(head)) {
      return null
    }

    return { mime: 'text/plain', extensions: ['.txt', '.csv'] }
  }

  return null
}

/**
 * Validate and normalize an array of REST/dashboard attachments strictly by their bytes.
 */
export function verifyEmailAttachments(inputs: readonly AttachmentVerifyInput[] | undefined): AttachmentVerifyResult {
  if (!inputs || inputs.length === 0) {
    return { ok: true, attachments: [], totalBytes: 0 }
  }

  if (inputs.length > MAX_EMAIL_ATTACHMENTS) {
    return {
      ok: false,
      status: 422,
      code: 'invalid',
      field: 'attachments',
      message: `At most ${MAX_EMAIL_ATTACHMENTS} attachments are allowed per message`,
    }
  }

  const verified: VerifiedEmailAttachment[] = []
  let totalBytes = 0

  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i]!
    const filename = typeof item.filename === 'string' ? item.filename.trim() : ''
    if (!filename || filename.length > 255 || /[\\/\u0000-\u001F\u007F]/.test(filename)) {
      return { ok: false, status: 422, code: 'invalid', field: `attachments[${i}].filename`, message: 'Attachment filename is required and must be a safe basename' }
    }

    const ext = extensionOf(filename)
    if (!ext) {
      return { ok: false, status: 422, code: 'invalid', field: `attachments[${i}].filename`, message: 'Attachment filename must include a supported file extension' }
    }

    const bytes = decodeBytes(item.content)
    if (!bytes || bytes.byteLength === 0) {
      return { ok: false, status: 422, code: 'invalid', field: `attachments[${i}].content`, message: 'Attachment content must be non-empty base64 data' }
    }

    if (bytes.byteLength > MAX_SINGLE_ATTACHMENT_BYTES) {
      return { ok: false, status: 413, code: 'payload_too_large', field: 'attachments', message: 'Attachment exceeds the 18 MB per-file limit' }
    }

    totalBytes += bytes.byteLength

    if (totalBytes > MAX_TOTAL_ATTACHMENTS_BYTES) {
      return { ok: false, status: 413, code: 'payload_too_large', field: 'attachments', message: 'Total attachments exceed the 18 MB limit' }
    }

    const detected = sniffEmailAttachmentBytes(bytes)
    if (!detected) {
      return { ok: false, status: 422, code: 'invalid', field: `attachments[${i}]`, message: `Attachment ${filename} could not be identified as a supported file type` }
    }

    if (detected.unsafeReason) {
      return { ok: false, status: 422, code: 'invalid', field: `attachments[${i}]`, message: detected.unsafeReason }
    }

    if (!detected.extensions.includes(ext)) {
      return { ok: false, status: 422, code: 'invalid', field: `attachments[${i}].filename`, message: `Extension ${ext} does not match detected file type (${detected.mime})` }
    }

    const resolvedMime = ext === '.csv' && detected.mime === 'text/plain'
      ? 'text/csv'
      : ext === '.xls' && detected.mime === 'application/msword'
        ? 'application/vnd.ms-excel'
        : ext === '.ppt' && detected.mime === 'application/msword'
          ? 'application/vnd.ms-powerpoint'
          : detected.mime

    verified.push({
      filename,
      contentType: resolvedMime,
      bytes,
      size: bytes.byteLength,
    })
  }

  return { ok: true, attachments: verified, totalBytes }
}
