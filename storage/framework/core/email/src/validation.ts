/**
 * Email validation primitives shared by every driver + the base
 * driver class. Pulled into a module so the `ENVELOPE_ADDRESS` regex
 * lives in exactly one place — the audit (stacksjs/stacks#1871 M-6)
 * called out a copy in `drivers/base.ts` and a copy in `drivers/smtp.ts`,
 * and they were already starting to drift.
 */

/**
 * RFC 5321-ish envelope-address shape. Intentionally tighter than the
 * full RFC because the broader form (display names, comments, source
 * routes) has no business in the envelope slots that hit the wire as
 * raw header values: `to` / `cc` / `bcc` / `from` / `replyTo`.
 *
 * Rejects:
 *   - whitespace, including CR / LF / tab (header-injection vectors)
 *   - angle brackets / quotes / backslashes (header parser confusion)
 *
 * Requires a single `@` separating local part and domain.
 */
export const ENVELOPE_ADDRESS: RegExp = /^[^\s<>"\\@\x00-\x1f\x7f]+@[^\s<>"\\@\x00-\x1f\x7f]+$/

/**
 * Throw if `addr` isn't a clean envelope address. The error message
 * includes the role (`to` / `cc` / etc.) so log scrapers can grep for
 * the offending slot without parsing the rest.
 */
export function assertEnvelopeAddress(addr: unknown, role: string): void {
  if (typeof addr !== 'string' || !ENVELOPE_ADDRESS.test(addr)) {
    throw new Error(
      `Email ${role} address is malformed or contains forbidden characters: ${JSON.stringify(addr)}`,
    )
  }
}

/**
 * Reject subject lines containing CR or LF — they become header
 * fields on the wire, and a newline in the value lets an attacker
 * inject additional headers (BCC leak, Reply-To override).
 *
 * Centralized here so the check applies uniformly across drivers
 * (stacksjs/stacks#1871 M-6).
 */
export function assertHeaderSafeSubject(subject: string): void {
  if (/[\r\n\0]/.test(subject)) {
    throw new Error('Email subject contains forbidden control or line break characters (CR/LF/NUL)')
  }
}

/**
 * RFC 5322 / MIME envelope & authentication headers that custom `message.headers`
 * must never be allowed to override or inject.
 */
export const PROTECTED_MIME_HEADERS: ReadonlySet<string> = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'reply-to',
  'subject',
  'mime-version',
  'date',
  'message-id',
  'return-path',
  'dkim-signature',
  'content-type',
  'content-transfer-encoding',
])

export function isProtectedMimeHeader(name: string): boolean {
  return PROTECTED_MIME_HEADERS.has(name.trim().toLowerCase())
}

/**
 * Filter a `message.headers` map down to entries whose value is a
 * string, whose name is not a protected MIME header, and whose name/value
 * contain no CR/LF/NUL (header injection vector). Returns undefined when
 * nothing usable remains so call sites can spread the result without sending
 * an empty `headers: {}` payload field.
 *
 * Used by every driver that consumes {@link EmailMessage.headers}
 * (stacksjs/stacks#1871 M-5).
 */
export function filterStringHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined

  const out: Record<string, string> = {}

  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== 'string') continue
    // CR / LF / NUL or protected MIME headers would let a caller smuggle or
    // override envelope/auth headers. Drop them defensively.
    if (!isHeaderName(k) || isProtectedMimeHeader(k) || /[\r\n\0]/.test(v)) continue

    out[k] = v
  }

  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Validate an attachment's `filename` and `contentType` against header
 * injection (CR/LF/NUL) and path traversal (`/` / `\` / `..`).
 */
export function assertSafeAttachment(attachment: { filename?: unknown, contentType?: unknown }): void {
  const { filename, contentType } = attachment
  if (typeof filename !== 'string' || filename.trim().length === 0) {
    throw new Error('Email attachment filename must be a non-empty string')
  }

  if (/[\r\n\0/\\]/.test(filename) || filename === '.' || filename === '..' || filename.includes('..')) {
    throw new Error(`Email attachment filename contains forbidden characters or path separators: ${JSON.stringify(filename)}`)
  }

  if (contentType !== undefined) {
    if (typeof contentType !== 'string' || /[\r\n\0]/.test(contentType)) {
      throw new Error('Email attachment contentType contains forbidden header characters')
    }
  }
}

/** Validate one unfolded header value before any RFC 2047 encoding. */
export function assertHeaderValue(value: string, role: string): void {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value))
    throw new Error(`Email ${role} contains forbidden header characters`)
}

/** RFC 5322 field names cannot contain whitespace or a colon. */
export function isHeaderName(name: string): boolean {
  return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)
}
