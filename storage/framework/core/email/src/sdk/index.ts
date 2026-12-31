/**
 * Email SDK for Stacks Applications
 *
 * Provides programmatic access to email functionality:
 * - Send emails
 * - Get inbox emails
 * - Search emails
 * - Delete emails
 */

import { email as emailConfig } from '@stacksjs/config'
import { getErrorMessage } from '@stacksjs/utils'
import {
  type InboxMailboxPath,
  inboxMailboxPath,
  inboxMessagePath,
} from '../inbox-mailbox'
import { normalizeEmailHtmlBody, normalizeEmailTextBody } from '../mime-preview'
import {
  type InboxAttachment,
  inboxAttachmentBlocked,
  inboxAttachmentPrefix,
  InboxAttachmentRefusedError,
  mapInboxAttachmentObjects,
  withAttachmentVerdicts,
} from './inbox-attachments'

export * from './inbox-attachments'

export interface EmailAddress {
  name?: string
  address: string
}

export interface EmailMessage {
  from?: EmailAddress | string
  to: string | string[] | EmailAddress[]
  cc?: string | string[] | EmailAddress[]
  bcc?: string | string[] | EmailAddress[]
  replyTo?: string | EmailAddress
  subject: string
  text?: string
  html?: string
  attachments?: EmailAttachment[]
}

export interface EmailAttachment {
  filename: string
  content: string | Buffer
  contentType?: string
  encoding?: 'base64' | 'binary'
}

export interface InboxEmail {
  messageId: string
  from: string
  fromName?: string
  to: string
  subject: string
  date: string
  read: boolean
  preview?: string
  hasAttachments?: boolean
  path: string
}

export interface InboxStats {
  total: number
  unread: number
  read: number
}

function inboxString(value: unknown, field: string, index: number): string {
  if (typeof value !== 'string')
    throw new TypeError(`Inbox entry ${index} has an invalid ${field}.`)

  const normalized = value.trim()
  if (!normalized || /[\u0000-\u001F\u007F]/.test(normalized))
    throw new TypeError(`Inbox entry ${index} has an invalid ${field}.`)

  return normalized
}

function normalizeInboxEntry(value: unknown, index: number, mailbox: InboxMailboxPath): InboxEmail {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`Inbox entry ${index} must be an object.`)

  const entry = value as Record<string, unknown>
  const messageId = inboxString(entry.messageId, 'messageId', index)
  if (messageId.length > 512)
    throw new TypeError(`Inbox entry ${index} has an invalid messageId.`)

  const path = inboxMessagePath(inboxString(entry.path, 'path', index), mailbox)
  return {
    messageId,
    from: inboxString(entry.from, 'from', index),
    ...(typeof entry.fromName === 'string' && entry.fromName.trim() ? { fromName: entry.fromName.trim() } : {}),
    to: inboxString(entry.to, 'to', index),
    subject: typeof entry.subject === 'string' ? entry.subject : '',
    date: inboxString(entry.date, 'date', index),
    read: entry.read === true,
    ...(typeof entry.preview === 'string' ? { preview: entry.preview } : {}),
    hasAttachments: entry.hasAttachments === true,
    path,
  }
}

export interface EmailSearchOptions {
  from?: string
  to?: string
  subject?: string
  after?: Date
  before?: Date
  hasAttachments?: boolean
  limit?: number
  offset?: number
}

export interface SendResult {
  success: boolean
  messageId?: string
  error?: string
}

export type EmailStorageClient = Pick<import('@stacksjs/ts-cloud').S3Client,
  'deleteObjects' | 'getObject' | 'getObjectBytes' | 'listObjects' | 'putObject'>

export interface EmailSDKOptions {
  bucket?: string
  region?: string
  domain?: string
  storage?: () => EmailStorageClient | Promise<EmailStorageClient>
}

/**
 * Email SDK class for Stacks applications
 */
export class EmailSDK {
  private bucket: string
  private region: string
  private domain: string
  private storageFactory?: EmailSDKOptions['storage']

  constructor(options?: EmailSDKOptions) {
    const appName = (process.env.APP_NAME || 'stacks').toLowerCase().replace(/[^a-z0-9-]/g, '-')
    this.bucket = options?.bucket || process.env.AWS_BUCKET || `${appName}-production-email`
    this.region = options?.region || process.env.AWS_REGION || 'us-east-1'
    const fromAddress = emailConfig?.from?.address
    const parsedDomain = fromAddress?.includes('@') ? fromAddress.split('@')[1] : undefined
    this.domain = options?.domain || emailConfig?.domain || parsedDomain || 'stacksjs.com'
    this.storageFactory = options?.storage
  }

  /**
   * Send an email
   */
  async send(message: EmailMessage): Promise<SendResult> {
    try {
      const { SESClient } = await import('@stacksjs/ts-cloud')
      const ses = new SESClient(this.region)

      // Normalize from address
      const from = this.normalizeAddress(message.from || emailConfig?.from || { address: `noreply@${this.domain}` })

      // Normalize recipients
      const toAddresses = this.normalizeAddresses(message.to)
      const ccAddresses = message.cc ? this.normalizeAddresses(message.cc) : undefined
      const bccAddresses = message.bcc ? this.normalizeAddresses(message.bcc) : undefined

      const result = await ses.sendEmail({
        FromEmailAddress: typeof from === 'string' ? from : `${from.name} <${from.address}>`,
        Destination: {
          ToAddresses: toAddresses,
          CcAddresses: ccAddresses,
          BccAddresses: bccAddresses,
        },
        ReplyToAddresses: message.replyTo
          ? [typeof message.replyTo === 'string' ? message.replyTo : message.replyTo.address]
          : undefined,
        Content: {
          Simple: {
            Subject: {
              Data: message.subject,
              Charset: 'UTF-8',
            },
            Body: {
              ...(message.html && {
                Html: {
                  Data: message.html,
                  Charset: 'UTF-8',
                },
              }),
              ...(message.text && {
                Text: {
                  Data: message.text,
                  Charset: 'UTF-8',
                },
              }),
            },
          },
        },
      })

      return {
        success: true,
        messageId: result.MessageId,
      }
    }
    catch (error: unknown) {
      return {
        success: false,
        error: getErrorMessage(error),
      }
    }
  }

  /**
   * Send a templated email
   */
  async sendTemplate(options: {
    to: string | string[]
    template: string
    data: Record<string, unknown>
    from?: EmailAddress | string
    subject?: string
  }): Promise<SendResult> {
    // For now, just render the template and send
    // In the future, this could use SES templates
    const html = this.renderTemplate(options.template, options.data)
    const subject = options.subject || options.template

    return this.send({
      to: options.to,
      from: options.from,
      subject,
      html,
    })
  }

  private async loadFullInbox(mailbox: string): Promise<InboxEmail[]> {
    try {
      const mailboxPath = inboxMailboxPath(mailbox, this.domain)
      const s3 = await this.storage()
      const result = await s3.getObject(this.bucket, mailboxPath.indexKey)

      if (!result) {
        return []
      }

      const parsed = JSON.parse(result) as unknown
      if (!Array.isArray(parsed))
        throw new TypeError('Inbox index must be a JSON array.')

      return parsed.map((entry, index) => normalizeInboxEntry(entry, index, mailboxPath))
    }
    catch (error: unknown) {
      if (getErrorMessage(error).includes('NoSuchKey') || getErrorMessage(error).includes('404')) {
        return []
      }

      throw error
    }
  }

  /**
   * Get inbox emails for a mailbox
   */
  async getInbox(mailbox: string, options?: { limit?: number; offset?: number }): Promise<InboxEmail[]> {
    const inbox = await this.loadFullInbox(mailbox)

    // Apply pagination
    const offset = Math.max(0, Math.trunc(Number(options?.offset) || 0))
    const limit = Math.min(1000, Math.max(1, Math.trunc(Number(options?.limit) || 50)))

    return inbox.slice(offset, offset + limit)
  }

  /**
   * Get aggregate inbox statistics for a mailbox
   */
  async getInboxStats(mailbox: string): Promise<InboxStats> {
    const inbox = await this.loadFullInbox(mailbox)
    const unread = inbox.filter(e => !e.read).length
    return {
      total: inbox.length,
      unread,
      read: inbox.length - unread,
    }
  }

  /**
   * Get the number of unread messages in a mailbox
   */
  async getUnreadCount(mailbox: string): Promise<number> {
    const stats = await this.getInboxStats(mailbox)
    return stats.unread
  }

  /**
   * Get a specific email
   */
  async getEmail(mailbox: string, messageId: string): Promise<{
    metadata: Record<string, unknown>
    html?: string
    text?: string
    raw?: string
    attachments: InboxAttachment[]
  } | null> {
    try {
      // First get the full inbox to find the email path
      const inbox = await this.loadFullInbox(mailbox)
      const email = inbox.find(e => e.messageId === messageId)

      if (!email) {
        return null
      }

      const s3 = await this.storage()
      const basePath = email.path

      // Get metadata
      const metaResult = await s3.getObject(this.bucket, `${basePath}/metadata.json`)
      let metadata: Record<string, unknown> = {}

      if (metaResult) {
        try {
          metadata = JSON.parse(metaResult) as Record<string, unknown>
        }
        catch (parseError: unknown) {
          console.debug(`[email-sdk] Failed to parse email metadata: ${getErrorMessage(parseError)}`)
        }
      }

      // Try to get HTML body
      let html: string | undefined

      try {
        const htmlResult = await s3.getObject(this.bucket, `${basePath}/body.html`)
        html = htmlResult ? normalizeEmailHtmlBody(htmlResult) : undefined
      }
      catch (error: unknown) {
        // Expected when email has no HTML version (NoSuchKey)
        if (!getErrorMessage(error)?.includes('NoSuchKey') && !getErrorMessage(error)?.includes('404')) {
          console.debug(`[email-sdk] Failed to fetch HTML body: ${getErrorMessage(error)}`)
        }
      }

      // Try to get text body
      let text: string | undefined

      try {
        const textResult = await s3.getObject(this.bucket, `${basePath}/body.txt`)
        text = textResult ? normalizeEmailTextBody(textResult) : undefined
      }
      catch (error: unknown) {
        // Expected when email has no text version (NoSuchKey)
        if (!getErrorMessage(error)?.includes('NoSuchKey') && !getErrorMessage(error)?.includes('404')) {
          console.debug(`[email-sdk] Failed to fetch text body: ${getErrorMessage(error)}`)
        }
      }

      const attachments = withAttachmentVerdicts(await this.listAttachments(s3, email), metadata)

      return { metadata, html, text, attachments }
    }
    catch (error: unknown) {
      if (getErrorMessage(error).includes('NoSuchKey') || getErrorMessage(error).includes('404')) {
        return null
      }

      throw error
    }
  }

  /**
   * List the downloadable attachments stored for an inbox email.
   */
  async getAttachments(mailbox: string, messageId: string): Promise<InboxAttachment[] | null> {
    const inbox = await this.loadFullInbox(mailbox)
    const email = inbox.find(entry => entry.messageId === messageId)

    if (!email)
      return null

    return this.listAttachments(await this.storage(), email)
  }

  /**
   * Read one attachment by its opaque SDK identifier. The identifier is matched
   * against the mailbox's stored objects before any bytes are fetched, so a
   * request can never select an arbitrary S3 key.
   */
  async getAttachment(mailbox: string, messageId: string, attachmentId: string): Promise<{
    attachment: InboxAttachment
    body: Uint8Array
    contentType: string
  } | null> {
    const inbox = await this.loadFullInbox(mailbox)
    const email = inbox.find(entry => entry.messageId === messageId)

    if (!email)
      return null

    const s3 = await this.storage()
    const stored = await this.listStoredAttachments(s3, email)
    const attachment = stored.find(item => item.id === attachmentId)
    if (!attachment)
      return null

    // Refuse before reading the bytes when SES or our scan marked the message
    // or this attachment infected (stacksjs/stacks#3331). Fail closed if the
    // metadata verdict cannot be read or parsed.
    let metadata: Record<string, unknown> | null = null
    try {
      const raw = await s3.getObject(this.bucket, `${email.path}/metadata.json`)

      if (raw) {
        const parsed = JSON.parse(raw) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new InboxAttachmentRefusedError('Attachment safety metadata is invalid.')

        metadata = parsed as Record<string, unknown>
      }
    }
    catch (error: unknown) {
      if (error instanceof InboxAttachmentRefusedError)
        throw error

      const msg = getErrorMessage(error)
      if (!msg.includes('NoSuchKey') && !msg.includes('404'))
        throw new InboxAttachmentRefusedError('Attachment safety metadata could not be verified.')
    }
    if (inboxAttachmentBlocked(metadata, attachment.name))
      throw new InboxAttachmentRefusedError()

    const result = await s3.getObjectBytes(this.bucket, attachment.key)
    return {
      attachment: {
        id: attachment.id,
        name: attachment.name,
        size: attachment.size || result.contentLength || result.body.byteLength,
        ...(attachment.lastModified ? { lastModified: attachment.lastModified } : {}),
      },
      body: result.body,
      contentType: result.contentType || 'application/octet-stream',
    }
  }

  /**
   * Search emails
   */
  async search(mailbox: string, options: EmailSearchOptions): Promise<InboxEmail[]> {
    const inbox = await this.loadFullInbox(mailbox)

    let results = inbox

    if (options.from) {
      const fromLower = options.from.toLowerCase()
      results = results.filter(e => e.from.toLowerCase().includes(fromLower))
    }

    if (options.subject) {
      const subjectLower = options.subject.toLowerCase()
      results = results.filter(e => e.subject.toLowerCase().includes(subjectLower))
    }

    if (options.after) {
      results = results.filter(e => new Date(e.date) >= options.after!)
    }

    if (options.before) {
      results = results.filter(e => new Date(e.date) <= options.before!)
    }

    if (options.hasAttachments !== undefined) {
      results = results.filter(e => e.hasAttachments === options.hasAttachments)
    }

    // Apply pagination
    const offset = options.offset || 0
    const limit = options.limit || 50

    return results.slice(offset, offset + limit)
  }

  /**
   * Delete an email
   */
  async delete(mailbox: string, messageId: string): Promise<boolean> {
    const mailboxPath = inboxMailboxPath(mailbox, this.domain)
    const s3 = await this.storage()

    // Get full unpaginated inbox so writing the index back never truncates mailboxes >1000 items.
    const inbox = await this.loadFullInbox(mailbox)
    const emailIndex = inbox.findIndex(e => e.messageId === messageId)

    if (emailIndex === -1) {
      return false
    }

    const email = inbox[emailIndex]
    if (!email)
      return false

    const basePath = email.path
    const keysToDelete = await this.listStoredObjectKeys(s3, `${basePath}/`)
    for (let offset = 0; offset < keysToDelete.length; offset += 1000)
      await s3.deleteObjects(this.bucket, keysToDelete.slice(offset, offset + 1000))

    // Update inbox index only after every stored object was removed.
    inbox.splice(emailIndex, 1)

    await s3.putObject({
      bucket: this.bucket,
      key: mailboxPath.indexKey,
      body: JSON.stringify(inbox, null, 2),
      contentType: 'application/json',
    })

    return true
  }

  private async listAttachments(s3: EmailStorageClient, email: InboxEmail): Promise<InboxAttachment[]> {
    const attachments = await this.listStoredAttachments(s3, email)
    return attachments.map(attachment => ({
      id: attachment.id,
      name: attachment.name,
      size: attachment.size,
      ...(attachment.lastModified ? { lastModified: attachment.lastModified } : {}),
    }))
  }

  private async listStoredAttachments(s3: EmailStorageClient, email: InboxEmail) {
    const result = await s3.listObjects({
      bucket: this.bucket,
      prefix: inboxAttachmentPrefix(email.path),
      maxKeys: 1000,
    })

    return mapInboxAttachmentObjects(email.path, result.objects)
  }

  private async listStoredObjectKeys(s3: EmailStorageClient, prefix: string): Promise<string[]> {
    const keys: string[] = []
    let continuationToken: string | undefined

    do {
      const result = await s3.listObjects({
        bucket: this.bucket,
        prefix,
        maxKeys: 1000,
        ...(continuationToken ? { continuationToken } : {}),
      })
      keys.push(...result.objects.map(object => object.Key).filter(Boolean))
      continuationToken = result.nextContinuationToken
    } while (continuationToken)

    return keys
  }

  /**
   * Mark email as read
   */
  async markAsRead(mailbox: string, messageId: string): Promise<boolean> {
    return this.updateEmailStatus(mailbox, messageId, { read: true })
  }

  /**
   * Mark email as unread
   */
  async markAsUnread(mailbox: string, messageId: string): Promise<boolean> {
    return this.updateEmailStatus(mailbox, messageId, { read: false })
  }

  private async updateEmailStatus(mailbox: string, messageId: string, updates: Partial<InboxEmail>): Promise<boolean> {
    const mailboxPath = inboxMailboxPath(mailbox, this.domain)
    const s3 = await this.storage()

    const inbox = await this.loadFullInbox(mailbox)
    const emailIndex = inbox.findIndex(e => e.messageId === messageId)

    if (emailIndex === -1) {
      return false
    }

    Object.assign(inbox[emailIndex]!, updates)

    await s3.putObject({
      bucket: this.bucket,
      key: mailboxPath.indexKey,
      body: JSON.stringify(inbox, null, 2),
      contentType: 'application/json',
    })

    return true
  }

  private async storage(): Promise<EmailStorageClient> {
    if (this.storageFactory)
      return this.storageFactory()

    const { S3Client } = await import('@stacksjs/ts-cloud')
    return new S3Client(this.region)
  }

  private normalizeAddress(addr: EmailAddress | string): EmailAddress {
    if (typeof addr === 'string') {
      const match = addr.match(/^(.+?)\s*<(.+)>$/)
      if (match) {
        return { name: match[1]!.trim(), address: match[2]!.trim() }
      }

      return { address: addr }
    }

    return addr
  }

  private normalizeAddresses(addrs: string | string[] | EmailAddress[]): string[] {
    const arr = Array.isArray(addrs) ? addrs : [addrs]
    return arr.map(a => {
      if (typeof a === 'string') return a

      return a.name ? `${a.name} <${a.address}>` : a.address
    })
  }

  private renderTemplate(template: string, data: Record<string, unknown>): string {
    const escapeHtml = (input: string): string => input
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')

    let result = template

    for (const [key, value] of Object.entries(data)) {
      // Escape special regex characters in the key to prevent regex injection
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const safeValue = escapeHtml(String(value ?? ''))
      result = result.replace(new RegExp(`{{\\s*${escapedKey}\\s*}}`, 'g'), () => safeValue)
    }

    return result
  }
}

// Export singleton instance
export const emailSDK: EmailSDK = new EmailSDK()

// Export convenience functions
export const sendEmail = (message: EmailMessage): Promise<SendResult> => emailSDK.send(message)
export const getInbox = (mailbox: string, options?: { limit?: number; offset?: number }): Promise<InboxEmail[]> =>
  emailSDK.getInbox(mailbox, options)
export const getInboxStats = (mailbox: string): Promise<InboxStats> => emailSDK.getInboxStats(mailbox)
export const getUnreadCount = (mailbox: string): Promise<number> => emailSDK.getUnreadCount(mailbox)
export const searchEmails = (mailbox: string, options: EmailSearchOptions): Promise<InboxEmail[]> => emailSDK.search(mailbox, options)
export const deleteEmail = (mailbox: string, messageId: string): Promise<boolean> => emailSDK.delete(mailbox, messageId)

export default EmailSDK
