/**
 * A file chosen for a model's field (`dashboard.fields.<name>.input:
 * 'upload'`): whether it is one the field takes, and where it is kept.
 */
import { detectMimeFromMagicBytes } from '@stacksjs/storage'

/** The largest file a field's upload takes. The same limit the Files page has. */
export const MODEL_UPLOAD_BYTES = 10 * 1024 * 1024

/** The image types an extension stands for, so `.png` is held to the same check `image/png` is. */
const IMAGE_EXTENSIONS: Record<string, string> = {
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

/**
 * What a file is, as far as it can be told.
 *
 * Its bytes say, for the formats that have a signature: that is what it is,
 * whatever it was sent as. A file sent as an image whose bytes are no image
 * this can recognise is not taken to be one: the type on a request is the
 * sender's word, and an image is where a wrong word matters (it is shown in
 * a page). An SVG is text and has no signature, so it is an image only to a
 * field that names it.
 */
export function uploadedType(file: { type?: string, bytes?: Uint8Array }): string {
  const detected = file.bytes ? detectMimeFromMagicBytes(file.bytes) : null
  if (detected)
    return detected

  const claimed = (file.type ?? '').split(';')[0]!.trim().toLowerCase()
  return claimed.startsWith('image/') && claimed !== 'image/svg+xml' ? '' : claimed
}

/**
 * Whether a file is of a kind the field accepts.
 *
 * `accept` is spelled as a file input spells it: a type (`image/png`), a
 * family (`image/*`), or an extension (`.pdf`). The browser's file chooser
 * reads the same list, but it is a hint there and a rule here: a request can
 * be made without the chooser, so the file is judged by what it is
 * ({@link uploadedType}) and not by what it was sent as. With no `accept`,
 * any file is one.
 */
const BLOCKED_ACTIVE_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.shtml', '.mhtml', '.svg', '.svgz',
  '.xml', '.xsl', '.xslt',
  '.js', '.mjs', '.cjs', '.jsx', '.php', '.phtml', '.asp', '.aspx', '.jsp', '.swf',
])
const BLOCKED_ACTIVE_MIMES = new Set([
  'text/html', 'application/xhtml+xml', 'image/svg+xml',
  'text/xml', 'application/xml',
  'text/javascript', 'application/javascript', 'application/x-javascript',
  'application/x-httpd-php',
])

function hasPdfMagicBytes(bytes?: Uint8Array): boolean {
  if (!bytes || bytes.byteLength < 5)
    return false
  // %PDF-
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2D
}

export function uploadAccepts(accept: string | undefined, file: { type?: string, name?: string, bytes?: Uint8Array }): boolean {
  const type = uploadedType(file)
  const name = (file.name ?? '').toLowerCase()
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot) : ''
  const isBlockedActive = BLOCKED_ACTIVE_EXTENSIONS.has(ext) || BLOCKED_ACTIVE_MIMES.has(type)
  const entries = (accept ?? '').split(',').map(entry => entry.trim().toLowerCase()).filter(Boolean)
  if (entries.length === 0)
    return !isBlockedActive

  return entries.some((entry) => {
    if (entry.startsWith('.')) {
      if (IMAGE_EXTENSIONS[entry])
        return type === IMAGE_EXTENSIONS[entry]
      // Never permit active web files via an extension list unless explicitly named,
      // and never allow active MIME types to masquerade under a safe extension.
      if (BLOCKED_ACTIVE_MIMES.has(type) || (BLOCKED_ACTIVE_EXTENSIONS.has(ext) && entry !== ext))
        return false
      if (!name.endsWith(entry) || type.startsWith('image/'))
        return false
      if (entry === '.pdf' && file.bytes)
        return hasPdfMagicBytes(file.bytes)

      return true
    }
    // Wildcard families (image/*, text/*, application/*) always reject active web content.
    if (entry.endsWith('/*'))
      return !isBlockedActive && type.startsWith(entry.slice(0, -1))
    // Explicit MIME opt-in (e.g. `image/svg+xml`): require exact MIME match and reject
    // mismatched active extensions (such as `.html` or `.php` sent as `text/plain`).
    if (type !== entry)
      return false
    if (entry === 'application/pdf' && file.bytes && !hasPdfMagicBytes(file.bytes))
      return false
    if (BLOCKED_ACTIVE_EXTENSIONS.has(ext))
      return (entry === 'image/svg+xml' && ext === '.svg') || BLOCKED_ACTIVE_MIMES.has(entry)

    return true
  })
}

/** What an `accept` reads as in a sentence: "image/*" is "an image", a list is itself. */
export function describeAccept(accept: string): string {
  const entries = accept.split(',').map(entry => entry.trim()).filter(Boolean)
  if (entries.length === 1 && entries[0]!.toLowerCase() === 'image/*')
    return 'an image'

  return `one of: ${entries.join(', ')}`
}

/** Where a field's files are kept on the disk: together, by table and column. */
export function uploadDirectory(table: string, column: string): string {
  const segment = (value: string) => value.toLowerCase().replace(/[^a-z\d_-]+/g, '-').replace(/^-+|-+$/g, '') || 'file'
  return `uploads/${segment(table)}/${segment(column)}`
}
