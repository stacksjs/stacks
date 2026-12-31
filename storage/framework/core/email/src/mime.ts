/**
 * Shared MIME envelope builder.
 *
 * Used by:
 *   - the SMTP driver to construct the raw `DATA` section of an SMTP
 *     transaction
 *   - the SES driver to construct the body of a `SendRawEmail` call
 *     when the message has attachments or custom headers (the
 *     simpler `SendEmail` shape can't carry either)
 *
 * Centralizing the construction means both drivers agree on the wire
 * format — boundaries, encoding, header names — and a fix to one
 * benefits both. The previous code duplicated the multipart/alternative
 * envelope inside SMTP only, and SES silently dropped attachments
 * entirely (stacksjs/stacks#1871 M-2 / M-3).
 */

import type { EmailAttachment } from '@stacksjs/types'
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { assertHeaderValue, isHeaderName, PROTECTED_MIME_HEADERS } from './validation'
import { attachmentBase64 } from './attachment-content'

/**
 * Encode an SMTP header value with RFC 2047 base64 encoding when it
 * contains non-ASCII characters. Without this, subjects like
 * "Encore d'idées" or "你好" produce headers that violate RFC 5322
 * (which mandates 7-bit ASCII for headers) and get mangled or rejected
 * by downstream relays.
 */
export function encodeRfc2047IfNeeded(value: string): string {
  assertHeaderValue(value, 'encoded header')
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value

  return `=?UTF-8?B?${Buffer.from(value, 'utf-8').toString('base64')}?=`
}

/**
 * Like `encodeRfc2047IfNeeded`, for a header that may be folded (Subject).
 *
 * One encoded word for the whole value broke RFC 2047's 75-character limit
 * per word, and a long non-ASCII subject became a single 1,000+ character
 * line, past RFC 5322's 998. The UTF-8 bytes are split into words of at most
 * 45 bytes, never inside a character, joined by folding whitespace.
 */
export function encodeRfc2047Folded(value: string): string {
  assertHeaderValue(value, 'encoded header')
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value

  return encodedWords(value).join('\r\n ')
}

function encodedWords(value: string): string[] {
  const words: string[] = []
  let chunk = ''

  for (const char of value) {
    if (chunk && Buffer.byteLength(chunk + char, 'utf-8') > 45) {
      words.push(chunk)
      chunk = ''
    }

    chunk += char
  }

  if (chunk) words.push(chunk)
  return words.map(word => `=?UTF-8?B?${Buffer.from(word, 'utf-8').toString('base64')}?=`)
}

/**
 * An address header (`"Müller, José" <j@example.com>, b@example.com`) with its
 * non-ASCII display names encoded. Subjects were encoded and names were not, so
 * `José` went out as raw UTF-8, which relays mangle or refuse.
 *
 * Only names are touched: an encoded word is not allowed inside the quotes of
 * a quoted name, nor in the address itself.
 */
export function encodeAddressHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value

  return splitAddresses(value).map((entry) => {
    const match = entry.match(/^(.*\S)\s*(<[^<>]*>)$/)
    // eslint-disable-next-line no-control-regex
    if (!match || /^[\x00-\x7F]*$/.test(match[1]!)) return entry

    const name = match[1]!.replace(/^"([\s\S]*)"$/, (_, quoted: string) => quoted.replace(/\\(.)/g, '$1'))
    return `${encodedWords(name).join(' ')} ${match[2]}`
  }).join(', ')
}

/** Split an address list on the commas that are not inside a quoted name. */
function splitAddresses(value: string): string[] {
  const entries: string[] = []
  let entry = ''
  let quoted = false

  for (let i = 0; i < value.length; i++) {
    const char = value[i]!

    if (quoted && char === '\\') {
      entry += char + (value[++i] ?? '')
      continue
    }

    if (char === '"')
      quoted = !quoted

    if (char === ',' && !quoted) {
      entries.push(entry.trim())
      entry = ''
      continue
    }

    entry += char
  }

  entries.push(entry.trim())
  return entries.filter(Boolean)
}

/** An inline attachment's Content-ID, without the `cid:` or angle brackets it may be written with. */
export function attachmentContentId(attachment: EmailAttachment): string {
  return (attachment.cid || attachment.filename).replace(/^cid:/i, '').replace(/^<|>$/g, '')
}

/** Whether an attachment is shown in the body (`<img src="cid:logo">`) rather than listed. */
export function isInlineAttachment(attachment: EmailAttachment): boolean {
  return Boolean(attachment.cid) || attachment.disposition === 'inline'
}

export type MimeAttachment = EmailAttachment

export interface MimeMessageOptions {
  from: string
  to: string
  cc?: string
  replyTo?: string
  subject: string
  text?: string
  html?: string
  attachments?: MimeAttachment[]
  /**
   * Domain to use in the auto-generated `Message-ID` header. Falls back
   * to `localhost` when omitted.
   */
  messageIdDomain?: string
  /**
   * Pre-filtered map of extra outgoing headers (e.g. List-Unsubscribe).
   * The caller is expected to have already stripped CR/LF-bearing
   * entries via `filterStringHeaders`.
   */
  customHeaders?: Record<string, string>
}

/**
 * Build the full raw bytes for an RFC 5322 / 2045 email message.
 *
 * Returns a single string with CRLF line endings — both SMTP DATA and
 * SES `SendRawEmail.RawMessage.Data` consume this shape directly.
 *
 * Shape decision tree:
 *
 *   no attachments:
 *     - both html+text → multipart/alternative
 *     - one of either   → single-part
 *   with attachments:
 *     - multipart/mixed envelope wrapping the body (alternative or
 *       single-part) + one part per attachment
 */
export function buildMimeMessage(options: MimeMessageOptions): string {
  const {
    from,
    to,
    cc,
    replyTo,
    subject,
    text,
    html,
    attachments,
    messageIdDomain,
    customHeaders,
  } = options
  for (const [role, value] of Object.entries({ from, to, cc, replyTo, subject, messageIdDomain })) {
    if (value !== undefined)
      assertHeaderValue(value, role)
  }

  if (messageIdDomain !== undefined && /[\s<>@]/.test(messageIdDomain))
    throw new Error('Email messageIdDomain contains forbidden characters')

  for (const [name, value] of Object.entries(customHeaders ?? {})) {
    if (!isHeaderName(name))
      throw new Error('Email custom header name contains forbidden characters')
    if (PROTECTED_MIME_HEADERS.has(name.toLowerCase()))
      throw new Error(`Email custom header "${name}" cannot override a protected MIME header`)

    assertHeaderValue(value, name)
  }

  const lines: string[] = []
  const allAttachments = attachments ?? []
  const inlineAttachments = allAttachments.filter(isInlineAttachment)
  const regularAttachments = allAttachments.filter(att => !isInlineAttachment(att))
  const hasInline = inlineAttachments.length > 0
  const hasRegular = regularAttachments.length > 0
  const boundary = `----=_Part_${Date.now()}_${randomBytes(16).toString('hex')}`

  lines.push(`From: ${encodeAddressHeader(from)}`)
  lines.push(`To: ${encodeAddressHeader(to)}`)
  if (cc) lines.push(`Cc: ${encodeAddressHeader(cc)}`)
  if (replyTo) lines.push(`Reply-To: ${encodeAddressHeader(replyTo)}`)
  lines.push(`Subject: ${encodeRfc2047Folded(subject)}`)
  lines.push('MIME-Version: 1.0')
  lines.push(`Date: ${new Date().toUTCString()}`)
  lines.push(`Message-ID: <${Date.now()}.${randomBytes(8).toString('hex')}@${messageIdDomain || 'localhost'}>`)

  if (customHeaders) {
    for (const [k, v] of Object.entries(customHeaders)) {
      lines.push(`${k}: ${v}`)
    }
  }

  if (hasRegular && hasInline) {
    // RFC 2387 nesting: multipart/mixed -> multipart/related -> (body + inline) + regular attachments
    const mixedBoundary = boundary
    const relatedBoundary = `${boundary}_rel`
    const altBoundary = `${boundary}_alt`
    lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`)
    lines.push('')
    lines.push(`--${mixedBoundary}`)
    pushRelatedParts(lines, { text, html, inlineAttachments, relatedBoundary, altBoundary })

    for (const attachment of regularAttachments) {
      lines.push(`--${mixedBoundary}`)
      pushAttachmentPart(lines, attachment)
    }

    lines.push(`--${mixedBoundary}--`)
  }
  else if (hasInline) {
    const relatedBoundary = boundary
    const altBoundary = `${boundary}_alt`
    pushRelatedParts(lines, { text, html, inlineAttachments, relatedBoundary, altBoundary })
  }
  else if (hasRegular) {
    const mixedBoundary = boundary
    const altBoundary = `${boundary}_alt`
    lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`)
    lines.push('')
    lines.push(`--${mixedBoundary}`)
    pushBodyParts(lines, { text, html, altBoundary })

    for (const attachment of regularAttachments) {
      lines.push(`--${mixedBoundary}`)
      pushAttachmentPart(lines, attachment)
    }

    lines.push(`--${mixedBoundary}--`)
  }
  else {
    pushBodyParts(lines, { text, html, altBoundary: boundary })
  }

  return lines.join('\r\n')
}

function needsQuotedPrintable(content: string): boolean {
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i)
    if (code > 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13))
      return true
  }

  for (const line of content.split(/\r?\n/)) {
    if (line.length > 998)
      return true
  }

  return false
}

function encodeQuotedPrintable(content: string): string {
  const normalized = content.replace(/\r\n|\r|\n/g, '\n')
  const rawLines = normalized.split('\n')
  const outLines: string[] = []

  for (const rawLine of rawLines) {
    const bytes = Buffer.from(rawLine, 'utf-8')
    let line = ''

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!
      const isLast = i === bytes.length - 1
      const needsHex = b === 61 // '='
        || b < 32 && b !== 9
        || b > 126
        || (isLast && (b === 32 || b === 9))
      const token = needsHex ? `=${b.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(b)

      if (line.length + token.length > 75) {
        outLines.push(`${line}=`)
        line = token
      }
      else {
        line += token
      }
    }

    outLines.push(line)
  }

  return outLines.join('\r\n')
}

function encodeBodyPart(content: string): { encoding: '7bit' | 'quoted-printable', body: string } {
  if (!needsQuotedPrintable(content))
    return { encoding: '7bit', body: content.replace(/\r\n|\r|\n/g, '\r\n') }

  return { encoding: 'quoted-printable', body: encodeQuotedPrintable(content) }
}

/**
 * Emit a `multipart/related` (RFC 2387) container holding the message body
 * (single-part or `multipart/alternative`) followed by inline CID attachments.
 */
function pushRelatedParts(
  lines: string[],
  options: {
    text?: string
    html?: string
    inlineAttachments: MimeAttachment[]
    relatedBoundary: string
    altBoundary: string
  },
): void {
  const { text, html, inlineAttachments, relatedBoundary, altBoundary } = options
  lines.push(`Content-Type: multipart/related; boundary="${relatedBoundary}"`)
  lines.push('')
  lines.push(`--${relatedBoundary}`)
  pushBodyParts(lines, { text, html, altBoundary })

  for (const inlineAtt of inlineAttachments) {
    lines.push(`--${relatedBoundary}`)
    pushInlinePart(lines, inlineAtt)
  }

  lines.push(`--${relatedBoundary}--`)
}

/**
 * Emit the text/html body portion as either a single-part or a
 * multipart/alternative envelope.
 */
function pushBodyParts(
  lines: string[],
  options: { text?: string, html?: string, altBoundary: string },
): void {
  const { text, html, altBoundary } = options

  if (html && text) {
    const encodedText = encodeBodyPart(text)
    const encodedHtml = encodeBodyPart(html)
    lines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`)
    lines.push('')
    lines.push(`--${altBoundary}`)
    lines.push('Content-Type: text/plain; charset=UTF-8')
    lines.push(`Content-Transfer-Encoding: ${encodedText.encoding}`)
    lines.push('')
    lines.push(encodedText.body)
    lines.push('')
    lines.push(`--${altBoundary}`)
    lines.push('Content-Type: text/html; charset=UTF-8')
    lines.push(`Content-Transfer-Encoding: ${encodedHtml.encoding}`)
    lines.push('')
    lines.push(encodedHtml.body)
    lines.push('')
    lines.push(`--${altBoundary}--`)
  }
  else if (html) {
    const encodedHtml = encodeBodyPart(html)
    lines.push('Content-Type: text/html; charset=UTF-8')
    lines.push(`Content-Transfer-Encoding: ${encodedHtml.encoding}`)
    lines.push('')
    lines.push(encodedHtml.body)
  }
  else if (text) {
    const encodedText = encodeBodyPart(text)
    lines.push('Content-Type: text/plain; charset=UTF-8')
    lines.push(`Content-Transfer-Encoding: ${encodedText.encoding}`)
    lines.push('')
    lines.push(encodedText.body)
  }
  else {
    lines.push('Content-Type: text/plain; charset=UTF-8')
    lines.push('Content-Transfer-Encoding: 7bit')
    lines.push('')
  }
}

/**
 * Emit a single attachment as a base64-encoded MIME part within a
 * multipart/mixed envelope.
 *
 * Always base64-encode regardless of the caller-declared encoding —
 * inline binary in an SMTP DATA section without base64 wrapping
 * trips servers that scan for 8-bit content. Content-Type defaults
 * to `application/octet-stream`. Lines wrap at 76 cols per RFC 2045
 * §6.8 to stay within the SMTP line-length limit.
 */
function pushAttachmentPart(lines: string[], attachment: EmailAttachment): void {
  assertHeaderValue(attachment.filename, 'attachment filename')
  if (attachment.contentType)
    assertHeaderValue(attachment.contentType, 'attachment content type')
  const contentType = attachment.contentType || 'application/octet-stream'
  const encoded = encodeRfc2047IfNeeded(attachment.filename)
  const safeFilename = encoded.startsWith('=?UTF-8?B?')
    ? encoded
    : encoded.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  lines.push(`Content-Type: ${contentType}; name="${safeFilename}"`)
  lines.push(`Content-Disposition: attachment; filename="${safeFilename}"`)
  lines.push('Content-Transfer-Encoding: base64')
  lines.push('')

  const raw = attachmentBase64(attachment)
  const wrapped = raw.match(/.{1,76}/g)?.join('\r\n') ?? raw
  lines.push(wrapped)
  lines.push('')
}

/**
 * Emit an inline (CID) MIME part inside a `multipart/related` envelope.
 */
function pushInlinePart(lines: string[], attachment: MimeAttachment): void {
  assertHeaderValue(attachment.filename, 'inline attachment filename')
  if (attachment.contentType)
    assertHeaderValue(attachment.contentType, 'inline attachment content type')
  const rawCid = attachmentContentId(attachment)
  assertHeaderValue(rawCid, 'inline attachment content-id')
  if (/[\s<>]/.test(rawCid))
    throw new Error('Email inline attachment content-id contains forbidden characters')

  const contentType = attachment.contentType || 'application/octet-stream'
  const encoded = encodeRfc2047IfNeeded(attachment.filename)
  const safeFilename = encoded.startsWith('=?UTF-8?B?')
    ? encoded
    : encoded.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  lines.push(`Content-Type: ${contentType}; name="${safeFilename}"`)
  lines.push(`Content-ID: <${rawCid}>`)
  lines.push(`Content-Disposition: inline; filename="${safeFilename}"`)
  lines.push('Content-Transfer-Encoding: base64')
  lines.push('')

  const raw = attachmentBase64(attachment)
  const wrapped = raw.match(/.{1,76}/g)?.join('\r\n') ?? raw
  lines.push(wrapped)
  lines.push('')
}
