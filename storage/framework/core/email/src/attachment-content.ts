import type { EmailAttachment } from '@stacksjs/types'
import { Buffer } from 'node:buffer'

/**
 * The bytes of an attachment, honouring its declared `encoding`.
 *
 * String content is text unless `encoding` says otherwise. Only the CommsHQ
 * driver used to read `encoding`: SMTP, SES, SendGrid, Mailtrap and Mailgun
 * treated a base64 string as UTF-8 text, so a PDF given as base64 arrived as
 * a file containing its own base64 text.
 */
export function attachmentBytes(attachment: Pick<EmailAttachment, 'content' | 'encoding'>): Buffer {
  const { content, encoding } = attachment

  if (typeof content === 'string') {
    if (encoding === 'base64')
      return Buffer.from(content, 'base64')
    if (encoding === 'hex')
      return Buffer.from(content, 'hex')
    if (encoding === 'binary')
      return Buffer.from(content, 'latin1')

    return Buffer.from(content, 'utf-8')
  }

  if (content instanceof Uint8Array)
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength)

  return Buffer.from(content as ArrayBuffer)
}

/** An attachment's bytes as base64, for providers and MIME parts that carry it encoded. */
export function attachmentBase64(attachment: Pick<EmailAttachment, 'content' | 'encoding'>): string {
  // Already base64: pass it through rather than decode and re-encode.
  if (typeof attachment.content === 'string' && attachment.encoding === 'base64')
    return attachment.content.replace(/\s+/g, '')

  return attachmentBytes(attachment).toString('base64')
}
