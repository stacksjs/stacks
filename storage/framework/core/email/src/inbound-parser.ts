import type { Address, Mailbox } from '@stacksjs/mail/mime'
import type { MalwareVerdict } from '@stacksjs/malware'
import { MimeParser } from '@stacksjs/mail/mime'
import { isClean, malwareConfig, quarantine, scan, scanEnabled } from '@stacksjs/malware'
import { inboundMailboxRecipient } from './inbox-mailbox'
import { inboxAttachmentContentType } from './sdk/inbox-attachments'

export { inboundMailboxRecipient } from './inbox-mailbox'

const MAX_RAW_EMAIL_BYTES = 50 * 1024 * 1024
const MAX_ATTACHMENTS = 1000

export interface ParsedInboundAttachment {
  name: string
  storageName: string
  contentType: string
  content: Uint8Array
  contentId?: string
  disposition?: string
  /**
   * The malware scan's verdict (stacksjs/stacks#3331), or `skipped` when the
   * `email` surface is off.
   */
  verdict: MalwareVerdict | 'skipped'
  /** Signature name for an `infected` or `suspicious` attachment. Never shown to the sender. */
  signature?: string
  /**
   * True when the attachment must not be stored or served: a detection
   * (quarantined) or a scan that could not answer while `failClosed` is on.
   */
  withheld: boolean
  /** Quarantine record for a detected attachment. */
  quarantineId?: string
}

export interface ParseInboundEmailOptions {
  /** Scan attachments. Defaults to the `email` switch in `config/malware.ts`. */
  scan?: boolean
  /** Recorded with any quarantined attachment, e.g. `{ messageId }`. */
  context?: Record<string, unknown>
}

export interface ParsedInboundEmail {
  from: string
  fromName: string
  recipients: string[]
  subject: string
  date?: string
  html: string
  text: string
  attachments: ParsedInboundAttachment[]
}

function flattenAddresses(addresses: Address[] | undefined): Mailbox[] {
  return (addresses || []).flatMap((address) => {
    if ('group' in address && Array.isArray(address.group))
      return address.group

    return [address as Mailbox]
  })
}

function mailbox(address: Address | undefined): Mailbox | undefined {
  if (!address)
    return undefined
  if ('group' in address && Array.isArray(address.group))
    return address.group[0]

  return address as Mailbox
}

export function inboundAttachmentName(filename: string | null | undefined, index: number): string {
  const normalized = String(filename || '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\\/]/g, '_')
    .trim()
    .slice(0, 220)

  if (!normalized || normalized === '.' || normalized === '..')
    return `attachment-${index + 1}`

  return normalized
}

export function inboundAttachmentStorageName(filename: string, index: number): string {
  return `stacks-${String(index + 1).padStart(4, '0')}--${encodeURIComponent(filename)}`
}

export function inboundMessageStorageId(messageId: string): string {
  const normalized = messageId
    .replace(/[\u0000-\u001F\u007F\\/]/g, '_')
    .trim()
    .slice(0, 240)
  if (!normalized || normalized === '.' || normalized === '..')
    throw new TypeError('Inbound email object has no safe message identifier.')

  return normalized
}

/**
 * SES's own verdict on a message (`receipt.virusVerdict.status`, recorded by
 * the inbound Lambda as `virusVerdict` in metadata.json). SES scanning and
 * ours are independent signals; either one is enough to refuse.
 */
export function sesMarkedInfected(metadata: { virusVerdict?: unknown } | null | undefined): boolean {
  return String(metadata?.virusVerdict ?? '').toUpperCase() === 'FAIL'
}

async function scanAttachments(attachments: ParsedInboundAttachment[], options: ParseInboundEmailOptions): Promise<void> {
  const enabled = options.scan ?? scanEnabled('email')
  if (!enabled) return

  const failClosed = malwareConfig().failClosed

  for (const attachment of attachments) {
    const result = await scan(attachment.content)
    attachment.verdict = result.verdict

    if (result.verdict === 'infected' || result.verdict === 'suspicious') {
      attachment.withheld = true
      attachment.signature = result.signature
      const record = await quarantine(attachment.content, result, {
        surface: 'email',
        originalName: attachment.name,
        context: options.context,
      }).catch(() => null)
      if (record) attachment.quarantineId = record.id
    }
    else if (!isClean(result, failClosed)) {
      attachment.withheld = true
    }
  }
}

export async function parseInboundEmail(rawEmail: string | Uint8Array, options: ParseInboundEmailOptions = {}): Promise<ParsedInboundEmail> {
  const byteLength = typeof rawEmail === 'string'
    ? Buffer.byteLength(rawEmail)
    : rawEmail.byteLength
  if (byteLength > MAX_RAW_EMAIL_BYTES)
    throw new RangeError(`Raw email exceeds the ${MAX_RAW_EMAIL_BYTES} byte parsing limit.`)

  const parsed = await MimeParser.parse(rawEmail, {
    attachmentEncoding: 'arraybuffer',
    maxHeadersSize: 512 * 1024,
    maxNestingDepth: 64,
    maxRfc822NestingDepth: 4,
  })
  if (parsed.attachments.length > MAX_ATTACHMENTS)
    throw new RangeError(`Email contains more than ${MAX_ATTACHMENTS} attachments.`)

  const sender = mailbox(parsed.from)
  const recipients = flattenAddresses(parsed.to)
    .map(recipient => recipient.address?.trim().toLowerCase())
    .filter((address): address is string => Boolean(address))
  if (parsed.deliveredTo)
    recipients.push(parsed.deliveredTo.trim().toLowerCase())

  const attachments: ParsedInboundAttachment[] = parsed.attachments.map((attachment, index) => {
    const name = inboundAttachmentName(attachment.filename, index)
    const content = typeof attachment.content === 'string'
      ? new TextEncoder().encode(attachment.content)
      : new Uint8Array(attachment.content)

    return {
      name,
      storageName: inboundAttachmentStorageName(name, index),
      contentType: inboxAttachmentContentType(attachment.mimeType),
      content,
      ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
      ...(attachment.disposition ? { disposition: attachment.disposition } : {}),
      verdict: 'skipped' as const,
      withheld: false,
    }
  })
  await scanAttachments(attachments, options)

  return {
    from: sender?.address?.trim().toLowerCase() || '',
    fromName: sender?.name?.trim() || '',
    recipients: [...new Set(recipients)],
    subject: parsed.subject?.trim() || 'No Subject',
    ...(parsed.date ? { date: parsed.date } : {}),
    html: parsed.html?.trim() || '',
    text: parsed.text?.trim() || '',
    attachments,
  }
}

export interface ParsedMailbox {
  address: string
  name: string
}

/**
 * Parse a single RFC 5322 mailbox header (e.g. `"Support Team" <help@example.com>`
 * or `help@example.com`) directly without synthesizing a full `.eml` message.
 */
export function parseMailbox(raw: string): ParsedMailbox | null {
  if (typeof raw !== 'string')
    return null

  const trimmed = raw.replace(/[\r\n]+/g, ' ').trim()
  if (!trimmed || trimmed.length > 512)
    return null

  const angleMatch = trimmed.match(/^(.*?)<\s*([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)\s*>\s*$/)

  if (angleMatch) {
    const rawName = (angleMatch[1] ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1').trim()
    const address = angleMatch[2]!.trim().toLowerCase()
    return { address, name: rawName }
  }

  if (/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(trimmed))
    return { address: trimmed.toLowerCase(), name: '' }

  return null
}
