import { createHash } from 'node:crypto'

export interface InboxAttachment {
  id: string
  name: string
  size: number
  lastModified?: string
  /**
   * The malware scanner or SES refused this attachment (stacksjs/stacks#3331).
   * A withheld one was never stored and has an empty `id`.
   */
  blocked?: boolean
}

export interface StoredInboxAttachment extends InboxAttachment {
  key: string
}

export interface InboxAttachmentObject {
  Key: string
  Size?: number
  LastModified?: string
}

export function inboxAttachmentPrefix(basePath: string): string {
  return `${basePath.replace(/\/+$/, '')}/attachments/`
}

export function inboxAttachmentId(key: string): string {
  return createHash('sha256').update(key).digest('base64url').slice(0, 22)
}

export function inboxAttachmentName(key: string, prefix: string): string {
  const rawStoredName = key.startsWith(prefix) ? key.slice(prefix.length) : key.split('/').pop() || ''
  const storedName = rawStoredName.replace(/^stacks-\d{4}--/, '')
  let decodedName = storedName

  try {
    decodedName = decodeURIComponent(storedName)
  }
  catch {
    // S3 object names are not required to be URI encoded.
  }

  const safeName = decodedName
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\\/]/g, '_')
    .trim()

  return safeName.slice(0, 240) || 'attachment'
}

export function mapInboxAttachmentObjects(
  basePath: string,
  objects: InboxAttachmentObject[],
): StoredInboxAttachment[] {
  const prefix = inboxAttachmentPrefix(basePath)

  return objects
    .filter(object => object.Key.startsWith(prefix) && object.Key.length > prefix.length && !object.Key.endsWith('/'))
    .map(object => ({
      id: inboxAttachmentId(object.Key),
      key: object.Key,
      name: inboxAttachmentName(object.Key, prefix),
      size: Math.max(0, Number(object.Size) || 0),
      ...(object.LastModified ? { lastModified: object.LastModified } : {}),
    }))
    .sort((left, right) => left.name.localeCompare(right.name))
}

export function inboxAttachmentContentDisposition(filename: string): string {
  const asciiName = filename
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/["\\]/g, '_')
    .trim() || 'attachment'
  const utf8Name = encodeURIComponent(filename).replace(/['()]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)

  return `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`
}

export function inboxAttachmentContentType(contentType?: string): string {
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase() || ''
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mediaType)
    ? mediaType
    : 'application/octet-stream'
}

/**
 * A download refused because the message or the attachment is marked
 * infected (stacksjs/stacks#3331): SES said `FAIL`, or our scan withheld it.
 */
export class InboxAttachmentRefusedError extends Error {
  readonly code = 'ATTACHMENT_REFUSED'
  readonly status = 403

  constructor(message = 'This attachment was blocked by the malware scanner.') {
    super(message)
    this.name = 'InboxAttachmentRefusedError'
  }
}

/** Whether metadata.json marks this message or this attachment as unsafe to serve. */
export function inboxAttachmentBlocked(metadata: Record<string, unknown> | null | undefined, attachmentName: string): boolean {
  if (!metadata) return false
  if (String(metadata.virusVerdict ?? '').toUpperCase() === 'FAIL' || metadata.infected === true) return true

  const listed = Array.isArray(metadata.attachments) ? metadata.attachments as Array<Record<string, unknown>> : []
  return listed.some(entry => entry?.name === attachmentName && (entry.withheld === true || entry.verdict === 'infected' || entry.verdict === 'suspicious'))
}

/**
 * The stored attachments with `blocked` set from metadata.json, plus a
 * `blocked` entry for each attachment the scan withheld and never stored, so
 * the inbox can say an attachment existed and why it cannot be opened.
 */
export function withAttachmentVerdicts(attachments: InboxAttachment[], metadata: Record<string, unknown> | null | undefined): InboxAttachment[] {
  const marked = attachments.map(attachment => inboxAttachmentBlocked(metadata, attachment.name) ? { ...attachment, blocked: true } : attachment)
  const listed = Array.isArray(metadata?.attachments) ? metadata.attachments as Array<Record<string, unknown>> : []
  const stored = new Set(attachments.map(attachment => attachment.name))

  for (const entry of listed) {
    if (entry?.withheld === true && typeof entry.name === 'string' && !stored.has(entry.name))
      marked.push({ id: '', name: entry.name, size: Math.max(0, Number(entry.size) || 0), blocked: true })
  }

  return marked
}
