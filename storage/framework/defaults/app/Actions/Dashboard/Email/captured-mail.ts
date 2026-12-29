import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { log as logDriver, parseArmoredEncryptedEmail } from '@stacksjs/email'
import { decodeHtmlEntities } from '@stacksjs/strings'

const { LogEmailDriver } = logDriver

export interface CapturedMailSummary {
  id: string
  source: 'memory' | 'disk'
  from: string
  to: string
  cc: string
  bcc: string
  subject: string
  preview: string
  sentAt: string
  hasHtml: boolean
  hasText: boolean
  size: number
  isEncrypted?: boolean
  encryptionAlgorithm?: string
  recipientCount?: number
  senderSigned?: boolean
}

function inspectEncryptedCapture(html: string, text: string): {
  isEncrypted: boolean
  encryptionAlgorithm?: string
  recipientCount?: number
  senderSigned?: boolean
} {
  for (const candidate of [text, html]) {
    if (!candidate || !candidate.includes('BEGIN STACKS ENCRYPTED EMAIL'))
      continue

    try {
      const envelope = parseArmoredEncryptedEmail(candidate)
      if (!envelope)
        return { isEncrypted: true }

      return {
        isEncrypted: true,
        encryptionAlgorithm: envelope.cipher,
        recipientCount: envelope.recipients.length,
        senderSigned: Boolean(envelope.signature),
      }
    }
    catch {
      return { isEncrypted: true }
    }
  }
  return { isEncrypted: false }
}

export interface CapturedMailMessage extends CapturedMailSummary {
  html: string
  text: string
}

export interface CapturedMailProblem {
  /** The capture that could not be read: a disk filename, or `mem:<index>`. */
  capture: string
  reason: string
}

export interface CapturedMailListing {
  messages: CapturedMailSummary[]
  problems: CapturedMailProblem[]
}

// The driver's own answer, so the page reads exactly where captures are written.
function capturedMailDirectory(): string {
  return LogEmailDriver.directory()
}

function formatAddress(value: unknown): string {
  if (!value)
    return ''
  if (typeof value === 'string')
    return value
  if (Array.isArray(value))
    return value.map(formatAddress).filter(Boolean).join(', ')
  if (typeof value !== 'object')
    throw new TypeError('Captured email address data must be a string or address object.')

  const address = (value as { address?: unknown }).address
  const name = (value as { name?: unknown }).name
  if (typeof address !== 'string')
    throw new TypeError('Captured email address objects must contain an address string.')
  if (name !== undefined && typeof name !== 'string')
    throw new TypeError('Captured email address names must be strings.')

  return name ? `${name} <${address}>` : address
}

/**
 * The first 140 characters a reader would see. Character references are
 * decoded after the tags go, or an order email previewed as
 * `Trail Runner &times; 3`; the list prints it as text, so a decoded `<` stays
 * text.
 */
function previewFor(input: string): string {
  const stripped = input
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
  return textPreview(decodeHtmlEntities(stripped))
}

function textPreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140)
}

function validTimestamp(value: string, source: string): string {
  const time = new Date(value).getTime()
  if (!Number.isFinite(time))
    throw new TypeError(`${source} contains an invalid capture timestamp.`)

  return new Date(time).toISOString()
}

const MAX_CAPTURED_FILE_BYTES = 2 * 1024 * 1024

function reasonFor(error: unknown): string {
  if (error instanceof TypeError)
    return error.message

  const code = (error as NodeJS.ErrnoException)?.code
  return code ? `Could not read captured email (${code}).` : 'Could not read captured email.'
}

function headerValue(header: string, label: string): string {
  const match = header.match(new RegExp(`^[ \\t]*${label}:[ \\t]*(.*)$`, 'im'))
  return match?.[1]?.trim() || ''
}

async function diskMessage(name: string, directory: string): Promise<CapturedMailMessage | null> {
  const safeName = basename(name)
  if (safeName !== name || !safeName.endsWith('.html'))
    throw new TypeError('Captured disk email ids must reference one HTML filename.')

  const filePath = join(directory, safeName)
  let body: string
  let metadata

  try {
    metadata = await lstat(filePath)
    if (metadata.isSymbolicLink() || !metadata.isFile())
      throw new TypeError(`Captured mail file ${safeName} must be a regular file.`)
    if (metadata.size > MAX_CAPTURED_FILE_BYTES)
      throw new TypeError(`Captured mail file ${safeName} exceeds the 2 MB preview limit.`)

    body = await readFile(filePath, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return null

    throw error
  }

  const headerMatch = body.match(/^<!--([\s\S]*?)-->/)
  if (!headerMatch?.[1])
    throw new TypeError(`Captured mail file ${safeName} is missing its log-driver header.`)

  const header = headerMatch[1]
  const capturedAt = header.match(/Captured by @stacksjs\/email log driver at\s+(\S+)/i)?.[1]
  if (!capturedAt)
    throw new TypeError(`Captured mail file ${safeName} is missing its capture timestamp.`)

  const visible = body.slice(headerMatch[0].length).trim()
  const from = headerValue(header, 'From')
  const to = headerValue(header, 'To')
  const subject = headerValue(header, 'Subject')
  if (!from || !to || !subject)
    throw new TypeError(`Captured mail file ${safeName} is missing required message headers.`)

  const encryption = inspectEncryptedCapture(visible, '')
  const preview = encryption.isEncrypted
    ? `End-to-end encrypted message${encryption.recipientCount ? ` (${encryption.recipientCount} recipient${encryption.recipientCount === 1 ? '' : 's'})` : ''}`
    : previewFor(visible)

  return {
    id: `disk:${safeName}`,
    source: 'disk',
    from,
    to,
    cc: headerValue(header, 'Cc'),
    bcc: headerValue(header, 'Bcc'),
    subject,
    preview,
    sentAt: validTimestamp(capturedAt, safeName),
    hasHtml: /<[a-z][\w-]*(?=[\s/>])/i.test(visible),
    hasText: false,
    size: metadata.size,
    ...(encryption.isEncrypted ? encryption : {}),
    html: visible,
    text: '',
  }
}

type CapturedLogEmail = ReturnType<typeof LogEmailDriver.captured>[number]

function memoryMessage(email: CapturedLogEmail, index: number): CapturedMailMessage {
  if (!(email.sentAt instanceof Date) || !Number.isFinite(email.sentAt.getTime()))
    throw new TypeError('Captured in-memory email contains an invalid timestamp.')
  if (typeof email.subject !== 'string' || !email.subject.trim())
    throw new TypeError('Captured in-memory email is missing its subject.')

  const html = email.rendered?.html ?? email.html ?? ''
  const text = email.rendered?.text ?? email.text ?? ''
  if (typeof html !== 'string' || typeof text !== 'string')
    throw new TypeError('Captured in-memory email bodies must be strings.')

  const from = formatAddress(email.from)
  const to = formatAddress(email.to)
  if (!from || !to)
    throw new TypeError('Captured in-memory email is missing its sender or recipient.')

  const sentAt = email.sentAt.toISOString()
  const encryption = inspectEncryptedCapture(html, text)
  const preview = encryption.isEncrypted
    ? `End-to-end encrypted message${encryption.recipientCount ? ` (${encryption.recipientCount} recipient${encryption.recipientCount === 1 ? '' : 's'})` : ''}`
    : (html ? previewFor(html) : textPreview(text))

  return {
    id: `mem:${email.sentAt.getTime()}:${index}`,
    source: 'memory',
    from,
    to,
    cc: formatAddress(email.cc),
    bcc: formatAddress(email.bcc),
    subject: email.subject,
    preview,
    sentAt,
    hasHtml: Boolean(html),
    hasText: Boolean(text),
    size: Buffer.byteLength(html, 'utf8') + Buffer.byteLength(text, 'utf8'),
    ...(encryption.isEncrypted ? encryption : {}),
    html,
    text,
  }
}

function dedupeKey(message: CapturedMailSummary): string {
  return JSON.stringify([message.sentAt, message.from, message.to, message.cc, message.bcc, message.subject.trim(), message.preview])
}

function memoryMessages(problems?: CapturedMailProblem[]): CapturedMailMessage[] {
  const memory: CapturedMailMessage[] = []
  LogEmailDriver.captured().forEach((email, index) => {
    try {
      memory.push(memoryMessage(email, index))
    }
    catch (error) {
      problems?.push({ capture: `mem:${index}`, reason: reasonFor(error) })
    }
  })
  return memory
}

function withText(disk: CapturedMailMessage, memory: CapturedMailMessage): CapturedMailMessage {
  return { ...disk, text: memory.text, hasText: true }
}

/**
 * List every capture the log mail driver has taken.
 *
 * One unreadable capture must not take down the listing. A stale or
 * hand-edited file in the capture directory is an ordinary condition, and
 * failing the whole request over it returned a 503 that hid every other
 * captured email - on a real directory of 29 files, a single one written
 * before the header format settled was enough to empty the inbox.
 *
 * Skipping it silently would be the other wrong answer, so the capture is
 * reported in `problems` and the dashboard says what it could not read.
 * Nothing is fabricated for it, which is what the strict parse was for.
 *
 * `showCapturedMail` still throws for a capture the caller asked for by id:
 * there the broken file IS the answer, so the reason belongs in the response
 * rather than behind an empty result.
 */
export async function listCapturedMail(directory = capturedMailDirectory()): Promise<CapturedMailListing> {
  let names: string[]

  try {
    names = await readdir(directory)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      names = []
    else
      throw error
  }

  const problems: CapturedMailProblem[] = []
  const htmlNames = names
    .filter(name => name.endsWith('.html'))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, 200)

  const disk: Array<CapturedMailMessage | null> = []
  const BATCH_SIZE = 16

  for (let i = 0; i < htmlNames.length; i += BATCH_SIZE) {
    const batch = await Promise.all(
      htmlNames.slice(i, i + BATCH_SIZE).map(async (name) => {
        try {
          return await diskMessage(name, directory)
        }
        catch (error) {
          problems.push({ capture: name, reason: reasonFor(error) })
          return null
        }
      }),
    )
    disk.push(...batch)
  }

  // Each send can have a disk and a memory copy. Match these one-to-one,
  // never collapse distinct sends within either source.
  const diskCopies = new Map<string, number[]>()
  const merged = disk.filter((entry): entry is CapturedMailMessage => entry !== null)
  merged.forEach((message, index) => {
    const key = dedupeKey(message)
    const copies = diskCopies.get(key) ?? []
    copies.push(index)
    diskCopies.set(key, copies)
  })

  for (const message of memoryMessages(problems)) {
    const index = diskCopies.get(dedupeKey(message))?.pop()
    if (index === undefined)
      merged.push(message)
    else if (message.hasText)
      merged[index] = withText(merged[index]!, message)
  }

  const messages: CapturedMailSummary[] = []

  for (const message of merged) {
    messages.push({
      id: message.id,
      source: message.source,
      from: message.from,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      subject: message.subject,
      preview: message.preview,
      sentAt: message.sentAt,
      hasHtml: message.hasHtml,
      hasText: message.hasText,
      size: message.size,
      ...(message.isEncrypted
        ? {
            isEncrypted: true,
            ...(message.encryptionAlgorithm ? { encryptionAlgorithm: message.encryptionAlgorithm } : {}),
            ...(message.recipientCount !== undefined ? { recipientCount: message.recipientCount } : {}),
            ...(message.senderSigned !== undefined ? { senderSigned: message.senderSigned } : {}),
          }
        : {}),
    })
  }

  return {
    messages: messages.sort((left, right) =>
      new Date(right.sentAt).getTime() - new Date(left.sentAt).getTime(),
    ),
    // Settled in filename order rather than whichever read rejected first, so
    // the same directory always produces the same response.
    problems: problems.sort((left, right) => left.capture.localeCompare(right.capture)),
  }
}

export async function showCapturedMail(id: string, directory = capturedMailDirectory()): Promise<CapturedMailMessage | null> {
  if (id.startsWith('disk:')) {
    const disk = await diskMessage(id.slice(5), directory)
    if (!disk)
      return null

    // The bounded log buffer can rotate between listing and opening a message.
    const key = dedupeKey(disk)
    const memory = memoryMessages().find(message => message.hasText && dedupeKey(message) === key)
    return memory ? withText(disk, memory) : disk
  }

  const memoryMatch = id.match(/^mem:(\d+):(\d+)$/)

  if (memoryMatch) {
    const timestamp = Number(memoryMatch[1])
    const index = Number(memoryMatch[2])
    const raw = LogEmailDriver.captured()[index]
    if (!raw)
      return null

    const message = memoryMessage(raw, index)
    return message.id === `mem:${timestamp}:${index}` ? message : null
  }

  throw new TypeError('Captured email id must use the disk or memory format.')
}
