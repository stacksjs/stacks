import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

/**
 * Binary Magic-Byte File Verifier, Polyglot Script Blocker & Lossless JPEG EXIF Stripper.
 *
 * Prevents MIME-spoofed uploads (e.g., HTML/SVG disguised as `.jpg` or `.png`)
 * and strips JPEG APP1 (EXIF/XMP) GPS/camera metadata before public or external sharing.
 */

export type DetectedFileType = 'jpeg' | 'png' | 'webp' | 'pdf' | 'zip' | 'tiff' | 'unknown'

export interface BinaryInspectionResult {
  detectedType: DetectedFileType
  mimeType: string
  byteLength: number
  polyglotScriptDetected: boolean
  allowed: boolean
  reason?: string
  sha256: string
}

const MIME_MAP: Record<DetectedFileType, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
  zip: 'application/zip',
  tiff: 'image/tiff',
  unknown: 'application/octet-stream',
}

const POLYGLOT_PATTERNS = [
  /<script\b/i,
  /<svg\b/i,
  /<!doctype\s+html/i,
  /<html\b/i,
  /javascript:/i,
  /onload\s*=/i,
]

export function detectBinaryMagic(bytes: Uint8Array): DetectedFileType {
  if (bytes.length < 4)
    return 'unknown'

  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF)
    return 'jpeg'

  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  ) {
    return 'png'
  }

  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'webp'
  }

  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)
    return 'pdf'

  if (bytes[0] === 0x50 && bytes[1] === 0x4B && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07))
    return 'zip'

  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2A && bytes[3] === 0x00)
    || (bytes[0] === 0x4D && bytes[1] === 0x4D && bytes[2] === 0x00 && bytes[3] === 0x2A)
  ) {
    return 'tiff'
  }

  return 'unknown'
}

const PDF_ACTIVE_PATTERNS = [
  /\/JavaScript\b/i,
  /\/JS\b/,
  /\/OpenAction\b/i,
  /\/Launch\b/i,
  /\/AA\b/,
]

const CHUNK_SIZE = 1024 * 1024
const CHUNK_OVERLAP = 64

function scanChunks(bytes: Uint8Array, patterns: readonly RegExp[]): boolean {
  if (bytes.length <= CHUNK_SIZE) {
    const text = Buffer.from(bytes).toString('latin1')
    return patterns.some(re => re.test(text))
  }

  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE - CHUNK_OVERLAP) {
    const end = Math.min(bytes.length, offset + CHUNK_SIZE)
    const text = Buffer.from(bytes.subarray(offset, end)).toString('latin1')
    if (patterns.some(re => re.test(text)))
      return true
    if (end >= bytes.length)
      break
  }

  return false
}

export function containsPolyglotScript(bytes: Uint8Array): boolean {
  return scanChunks(bytes, POLYGLOT_PATTERNS)
}

export function containsPdfActiveContent(bytes: Uint8Array): boolean {
  return scanChunks(bytes, PDF_ACTIVE_PATTERNS)
}

function findJpegEoiEnd(bytes: Uint8Array, startOffset: number): number {
  for (let i = startOffset; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0xFF && bytes[i + 1] === 0xD9) {
      return i + 2
    }
  }

  return bytes.length
}

/**
 * Losslessly removes JPEG APP1 (0xFFE1, EXIF/XMP), APP12 (0xFFEC), APP13
 * (0xFFED, IPTC/Photoshop), and COM (0xFFFE) metadata segments as well as
 * trailing bytes appended after the EOI marker (0xFFD9).
 */
export function stripJpegExifMetadata(bytes: Uint8Array): { bytes: Uint8Array, strippedSegments: number } {
  if (detectBinaryMagic(bytes) !== 'jpeg')
    return { bytes, strippedSegments: 0 }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: Uint8Array[] = [bytes.subarray(0, 2)] // SOI 0xFFD8
  let offset = 2
  let strippedSegments = 0

  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xFF) {
      out.push(bytes.subarray(offset))
      break
    }

    // Skip ITU-T T.81 consecutive 0xFF marker fill bytes before reading the marker byte.
    let markerPos = offset + 1
    while (markerPos < bytes.length && bytes[markerPos] === 0xFF)
      markerPos += 1

    if (markerPos >= bytes.length) {
      out.push(bytes.subarray(offset))
      break
    }

    const marker = view.getUint8(markerPos)
    // Start of Scan (0xDA) or End of Image (0xD9): copy up to EOI and truncate post-EOI trailers.
    if (marker === 0xDA || marker === 0xD9) {
      const eoiEnd = marker === 0xD9 ? markerPos + 1 : findJpegEoiEnd(bytes, markerPos + 1)
      if (eoiEnd < bytes.length)
        strippedSegments += 1
      out.push(bytes.subarray(offset, eoiEnd))
      break
    }

    // Standalone restart/padding markers without length field.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) {
      out.push(bytes.subarray(offset, markerPos + 1))
      offset = markerPos + 1
      continue
    }

    if (markerPos + 2 >= bytes.length) {
      out.push(bytes.subarray(offset))
      break
    }

    const segLength = view.getUint16(markerPos + 1)
    const nextOffset = markerPos + 1 + segLength

    if (segLength < 2 || nextOffset > bytes.length) {
      out.push(bytes.subarray(offset))
      break
    }

    // Drop APP1 (0xE1 EXIF/XMP), APP12 (0xEC), APP13 (0xED IPTC/Photoshop), and COM (0xFE).
    if (marker === 0xE1 || marker === 0xEC || marker === 0xED || marker === 0xFE) {
      strippedSegments += 1
    }
    else {
      out.push(bytes.subarray(offset, nextOffset))
    }

    offset = nextOffset
  }

  return {
    bytes: new Uint8Array(Buffer.concat(out.map(chunk => Buffer.from(chunk)))),
    strippedSegments,
  }
}

export function inspectUploadedBinary(
  bytes: Uint8Array,
  options: { allowedTypes?: DetectedFileType[], maxBytes?: number } = {},
): BinaryInspectionResult {
  const allowedTypes = options.allowedTypes ?? ['jpeg', 'png', 'webp', 'pdf', 'zip', 'tiff']
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024
  const detectedType = detectBinaryMagic(bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')

  if (bytes.length === 0 || bytes.length > maxBytes) {
    return {
      detectedType,
      mimeType: MIME_MAP[detectedType],
      byteLength: bytes.length,
      polyglotScriptDetected: false,
      allowed: false,
      reason: bytes.length === 0 ? 'empty_file' : 'file_too_large',
      sha256,
    }
  }

  const polyglotScriptDetected = detectedType === 'pdf'
    ? containsPdfActiveContent(bytes) || containsPolyglotScript(bytes)
    : containsPolyglotScript(bytes)

  if (polyglotScriptDetected) {
    return {
      detectedType,
      mimeType: MIME_MAP[detectedType],
      byteLength: bytes.length,
      polyglotScriptDetected: true,
      allowed: false,
      reason: 'polyglot_script_detected',
      sha256,
    }
  }

  if (!allowedTypes.includes(detectedType)) {
    return {
      detectedType,
      mimeType: MIME_MAP[detectedType],
      byteLength: bytes.length,
      polyglotScriptDetected: false,
      allowed: false,
      reason: `disallowed_file_type:${detectedType}`,
      sha256,
    }
  }

  return {
    detectedType,
    mimeType: MIME_MAP[detectedType],
    byteLength: bytes.length,
    polyglotScriptDetected: false,
    allowed: true,
    sha256,
  }
}
