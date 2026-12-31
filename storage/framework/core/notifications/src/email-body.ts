import type { EmailMessage } from '@stacksjs/types'
import { templateByName } from '@stacksjs/email'
import { NOTIFICATION_FRAME_STRINGS, type NotificationFrameStrings, type NotificationLocale, notificationFrameStrings, notificationLanguageTag } from './frame-strings'

/**
 * One run of a notification email paragraph: text, a link, inline code,
 * bold emphasis, or a line break.
 * A type, not an interface: template variables take index-signature types,
 * which an interface does not satisfy.
 */
// eslint-disable-next-line ts/consistent-type-definitions
export type EmailBodyPart = {
  text?: string
  url?: string
  code?: string
  strong?: string
  br?: boolean
}

/**
 * One structured metadata row rendered in a notification or alert email
 * (e.g. Project, Level, Where, Environment).
 */
// eslint-disable-next-line ts/consistent-type-definitions
export type NotificationDetailRow = {
  label: string
  value: string
  mono?: boolean
}

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error'

export type NotificationFieldsInput =
  | Record<string, string | number | boolean | null | undefined>
  | readonly NotificationDetailRow[]

/** Where a notification leads: the email's button. */
export interface NotificationAction {
  label: string
  url: string
}

/**
 * The two ways out a marketing notification carries (see `notify()`'s
 * `payload.unsubscribe`).
 */
export interface NotificationUnsubscribe {
  /** The footer link: usually a page that asks before it unsubscribes. */
  url: string
  /**
   * An endpoint that unsubscribes on a POST with no further interaction
   * (RFC 8058). When set, it becomes the `List-Unsubscribe` URL and the
   * email also carries `List-Unsubscribe-Post: List-Unsubscribe=One-Click`,
   * which is what Gmail and Apple Mail need to show their own button.
   * Without it, `List-Unsubscribe` points at `url`.
   */
  oneClickUrl?: string
  /** Where the person manages every preference, linked beside Unsubscribe. */
  preferencesUrl?: string
  /**
   * The footer sentence. Defaults to the frame's `unsubscribeNotice` in the
   * payload's `locale` ({@link DEFAULT_UNSUBSCRIBE_NOTICE} in English).
   */
  notice?: string
}

/**
 * The language of the frame a notification is sent in: its fixed footer,
 * link and button words (see `NotificationFrameStrings`). Without either, the
 * frame is English, exactly as before it could be localized.
 */
export interface NotificationFrameLocale {
  /**
   * The reader's language (`de`, `de-AT`, `en-GB`). Picks the built-in frame
   * strings, falling back `de-AT` → `de` → `en`, and becomes the email's
   * `<html lang>`.
   */
  locale?: NotificationLocale | null
  /** Frame strings that replace the built-in ones: a few, or a whole language Stacks does not ship. */
  strings?: Partial<NotificationFrameStrings>
}

/** The footer sentence of an email with an unsubscribe link, unless the payload names its own (English). */
export const DEFAULT_UNSUBSCRIBE_NOTICE: string = NOTIFICATION_FRAME_STRINGS.en.unsubscribeNotice

/**
 * The line a marketing text ends with, unless the payload names its own
 * (`smsOptOut`) or another language (`locale`). Carriers expect opt-out
 * instructions on marketing texts, and STOP is the keyword every provider and
 * `@stacksjs/sms` honour.
 */
export const DEFAULT_SMS_OPT_OUT: string = NOTIFICATION_FRAME_STRINGS.en.smsOptOut

/** A named STX email. The normal notification frame and text part stay shared. */
export interface NotificationEmailTemplate {
  name: string
  variables?: Record<string, unknown>
}

/** What the email builders read from a notification payload. */
export interface NotificationEmailPayload extends NotificationFrameLocale {
  subject?: string
  /** Subtle muted kicker rendered above the heading (e.g. "A new issue was just captured."). */
  eyebrow?: string
  /** Semantic severity/tone that tints the top accent bar, badge, and CTA. */
  level?: NotificationLevel
  /** Optional status pill shown in the brand header (e.g. "ALERT", "RESOLVED", "SECURITY"). */
  badge?: string
  /** Explicit accent hex colour overriding the level/app default. */
  accentColor?: string
  body: string
  /** Structured key-value metadata rows rendered cleanly below the body. */
  fields?: NotificationFieldsInput
  /** Optional multi-line monospace block (stack trace, log tail, error output). */
  codeBlock?: string
  /** Optional uppercase label above `codeBlock`. */
  codeLabel?: string
  /** Optional contextual note shown below the CTA (e.g. why the recipient received this alert). */
  footerNote?: string
  action?: NotificationAction
  unsubscribe?: NotificationUnsubscribe
  headers?: Record<string, string>
  emailTemplate?: NotificationEmailTemplate
}

const URL_CANDIDATE_PATTERN = /https?:\/\/[^\s<>"']+/g
const INLINE_TOKEN_PATTERN = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g

const MONO_FIELD_KEYS = new Set([
  'where',
  'location',
  'file',
  'frame',
  'stack',
  'commit',
  'sha',
  'trace',
  'trace_id',
  'trace id',
  'request_id',
  'request id',
  'ip',
  'host',
  'endpoint',
  'route',
  'version',
  'release',
  'error',
  'code',
])

const LOCATION_FIELD_KEYS = new Set(['where', 'location', 'frame', 'file'])

/**
 * Close unbalanced parentheses or brackets on location strings such as
 * `map (native` so truncated stack frame strings never render broken.
 */
function repairLocationDelimiters(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''

  const expected: string[] = []

  for (const ch of trimmed) {
    if (ch === '(') expected.push(')')
    else if (ch === '[') expected.push(']')
    else if ((ch === ')' || ch === ']') && expected.at(-1) === ch) expected.pop()
  }

  let fixed = trimmed
  while (expected.length > 0)
    fixed += expected.pop()!
  return fixed.replace(/\(\s*native\s*\)/gi, '(native)')
}

/**
 * Trim trailing sentence punctuation from a matched URL while preserving
 * balanced parentheses (e.g. `https://en.wikipedia.org/wiki/Foo_(bar)`).
 */
function trimUrlCandidate(candidate: string): string {
  let url = candidate

  while (url.length > 0) {
    const last = url[url.length - 1]!

    if (/[.,;:!?]/.test(last)) {
      url = url.slice(0, -1)
      continue
    }

    if (last === ')' || last === ']') {
      const open = last === ')' ? '(' : '['
      let opens = 0
      let closes = 0

      for (const ch of url) {
        if (ch === open) opens++
        else if (ch === last) closes++
      }

      if (closes > opens) {
        url = url.slice(0, -1)
        continue
      }
    }
    break
  }

  return url
}

function splitInlineFormatting(text: string): EmailBodyPart[] {
  if (!text) return []

  const parts: EmailBodyPart[] = []
  let last = 0

  for (const match of text.matchAll(INLINE_TOKEN_PATTERN)) {
    const idx = match.index!
    if (idx > last)
      parts.push({ text: text.slice(last, idx) })
    const token = match[0]!

    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      parts.push({ code: token.slice(1, -1) })
    }
    else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      parts.push({ strong: token.slice(2, -2) })
    }
    else {
      parts.push({ text: token })
    }

    last = idx + token.length
  }

  if (last < text.length)
    parts.push({ text: text.slice(last) })
  return parts
}

/**
 * Split a heading or single-line string into text and inline-code runs so
 * backtick-quoted identifiers (e.g. `` Expected `column`, `table.column` ``)
 * render as crisp monospace pills instead of literal backticks.
 */
export function emailInlineCodeParts(text: string): EmailBodyPart[] {
  const input = String(text ?? '')
  if (!input.includes('`'))
    return input ? [{ text: input }] : []

  const parts: EmailBodyPart[] = []
  let last = 0

  for (const match of input.matchAll(/`([^`\n]+)`/g)) {
    const idx = match.index!
    if (idx > last)
      parts.push({ text: input.slice(last, idx) })
    parts.push({ code: match[1]! })
    last = idx + match[0]!.length
  }

  if (last < input.length)
    parts.push({ text: input.slice(last) })
  return parts
}

/**
 * Normalize structured notification metadata (`fields`) into aligned rows.
 * Skips null/undefined/empty values, auto-marks technical keys as monospace,
 * and repairs truncated frame/location delimiters (e.g. `map (native` -> `map (native)`).
 */
export function normalizeNotificationFields(fields?: NotificationFieldsInput): NotificationDetailRow[] {
  if (!fields) return []

  const entries: NotificationDetailRow[] = Array.isArray(fields)
    ? fields
        .filter(row => row && String(row.label ?? '').trim() && String(row.value ?? '').trim())
        .map((row) => {
          const label = String(row.label).trim()
          const key = label.toLowerCase()
          const rawValue = String(row.value).trim()
          const value = LOCATION_FIELD_KEYS.has(key) ? repairLocationDelimiters(rawValue) : rawValue
          return {
            label,
            value,
            mono: row.mono ?? MONO_FIELD_KEYS.has(key),
          }
        })
    : Object.entries(fields)
        .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
        .map(([rawLabel, rawValue]) => {
          const label = rawLabel.trim()
          const key = label.toLowerCase()
          const strValue = String(rawValue).trim()
          const value = LOCATION_FIELD_KEYS.has(key) ? repairLocationDelimiters(strValue) : strValue
          return {
            label,
            value,
            mono: MONO_FIELD_KEYS.has(key),
          }
        })
  return entries
}

/**
 * A plain-text notification body as the paragraphs of its email. Blank lines
 * separate paragraphs, a single newline stays a line break, addresses become
 * links (preserving balanced parentheses), and inline `` `code` `` / `**bold**`
 * spans are tokenized cleanly. The template escapes every part, so a body is
 * never raw HTML.
 */
export function emailParagraphs(body: string): EmailBodyPart[][] {
  return String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map(paragraph => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => {
      const parts: EmailBodyPart[] = []
      paragraph.split('\n').forEach((line, index) => {
        if (index > 0)
          parts.push({ br: true })
        let last = 0

        for (const match of line.matchAll(URL_CANDIDATE_PATTERN)) {
          const start = match.index!
          const cleaned = trimUrlCandidate(match[0]!)
          if (!cleaned || cleaned === 'http://' || cleaned === 'https://')
            continue

          if (start > last)
            parts.push(...splitInlineFormatting(line.slice(last, start)))
          parts.push({ url: cleaned })
          last = start + cleaned.length
        }

        if (last < line.length)
          parts.push(...splitInlineFormatting(line.slice(last)))
      })
      return parts
    })
}

function escapeHtml(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c] as string))
}

/**
 * The HTML a notification is emailed as: the `notification` template (an
 * app's own resources/emails/notification first, else the framework's), in
 * the same layout as every other Stacks email. Falls back to minimal HTML
 * only if the template cannot be rendered.
 *
 * With `unsubscribe`, the footer says why the email came and links to
 * Unsubscribe (and the preferences page) instead of "do not reply".
 *
 * The footer, link and default button words are the frame's, in the
 * payload's `locale` (see {@link NotificationFrameLocale}); English without one.
 */
export async function notificationEmailHtml(payload: NotificationEmailPayload): Promise<string> {
  const safeActionUrl = payload.action?.url ? safeHeaderUrl(payload.action.url) : null
  const safeUnsubscribeUrl = payload.unsubscribe?.url ? safeHeaderUrl(payload.unsubscribe.url) : null
  const safePreferencesUrl = payload.unsubscribe?.preferencesUrl ? safeHeaderUrl(payload.unsubscribe.preferencesUrl) : null
  const unsubscribe = safeUnsubscribeUrl
    ? { ...payload.unsubscribe!, url: safeUnsubscribeUrl, preferencesUrl: safePreferencesUrl ?? undefined }
    : undefined
  const strings = notificationFrameStrings(payload.locale, payload.strings)
  const details = normalizeNotificationFields(payload.fields)
  const subject = payload.subject ?? ''
  const headingParts = subject.includes('`') ? emailInlineCodeParts(subject) : []
  const preheaderSource = String(payload.eyebrow || payload.body || subject || '').replace(/\s+/g, ' ').trim()

  try {
    const { html } = await templateByName(payload.emailTemplate?.name || 'notification', {
      subject,
      variables: {
        ...payload.emailTemplate?.variables,
        subject,
        headingParts,
        paragraphs: emailParagraphs(payload.body),
        // 140 code points: `slice` counts UTF-16 units and could end on half
        // an emoji, which mail clients show as a replacement character.
        preheader: Array.from(preheaderSource).slice(0, 140).join(''),
        lang: notificationLanguageTag(payload.locale),
        automatedNotice: strings.automatedNotice,
        copyrightNotice: strings.copyright,
        unsubscribeLabel: strings.unsubscribe,
        preferencesLabel: strings.preferences,
        ...(payload.eyebrow ? { eyebrow: payload.eyebrow } : {}),
        ...(payload.level ? { level: payload.level } : {}),
        ...(payload.badge ? { badge: payload.badge } : {}),
        ...(payload.accentColor ? { accentColor: payload.accentColor } : {}),
        ...(details.length > 0 ? { details } : {}),
        ...(payload.codeBlock ? { codeBlock: payload.codeBlock } : {}),
        ...(payload.codeLabel ? { codeLabel: payload.codeLabel } : {}),
        ...(payload.footerNote ? { footerNote: payload.footerNote } : {}),
        ...(safeActionUrl ? { actionUrl: safeActionUrl, actionLabel: payload.action?.label || strings.action } : {}),
        ...(unsubscribe
          ? {
              unsubscribeUrl: unsubscribe.url,
              unsubscribeNotice: unsubscribe.notice || strings.unsubscribeNotice,
              ...(unsubscribe.preferencesUrl ? { preferencesUrl: unsubscribe.preferencesUrl } : {}),
            }
          : {}),
      },
    })
    if (html)
      return html
  }
  catch {
    // The fallback below still carries the message.
  }

  const eyebrow = payload.eyebrow ? `<p>${escapeHtml(payload.eyebrow)}</p>` : ''
  const body = payload.body ? `<p>${escapeHtml(payload.body)}</p>` : ''
  const code = payload.codeBlock ? `<pre><code>${escapeHtml(payload.codeBlock)}</code></pre>` : ''
  const detailHtml = details.length
    ? `<dl>${details.map(row => `<dt>${escapeHtml(row.label)}</dt><dd>${escapeHtml(row.value)}</dd>`).join('')}</dl>`
    : ''
  const action = safeActionUrl ? `<p><a href="${escapeHtml(safeActionUrl)}">${escapeHtml(payload.action?.label || safeActionUrl)}</a></p>` : ''
  const note = payload.footerNote ? `<p>${escapeHtml(payload.footerNote)}</p>` : ''
  const footer = unsubscribe ? `<p>${escapeHtml(unsubscribe.notice || strings.unsubscribeNotice)} <a href="${escapeHtml(unsubscribe.url)}">${escapeHtml(strings.unsubscribe)}</a></p>` : ''
  return `${eyebrow}${body}${code}${detailHtml}${action}${note}${footer}`
}

/** The plain-text part, with structured fields, code block, action link and any unsubscribe link spelled out, in the payload's `locale`. */
export function notificationEmailText(payload: {
  body: string
  eyebrow?: string
  fields?: NotificationFieldsInput
  codeBlock?: string
  footerNote?: string
  action?: NotificationAction
  unsubscribe?: NotificationUnsubscribe
} & NotificationFrameLocale): string {
  const strings = notificationFrameStrings(payload.locale, payload.strings)
  const safeActionUrl = payload.action?.url ? safeHeaderUrl(payload.action.url) : null
  const safeUnsubUrl = payload.unsubscribe?.url ? safeHeaderUrl(payload.unsubscribe.url) : null
  const details = normalizeNotificationFields(payload.fields)

  const sections: string[] = []
  if (payload.eyebrow?.trim())
    sections.push(payload.eyebrow.trim())
  if (payload.body)
    sections.push(payload.body)
  if (payload.codeBlock?.trim())
    sections.push(payload.codeBlock.trim())
  if (details.length > 0)
    sections.push(details.map(row => `${row.label}: ${row.value}`).join('\n'))
  if (safeActionUrl)
    sections.push(`${payload.action?.label || strings.action}: ${safeActionUrl}`)
  if (payload.footerNote?.trim())
    sections.push(payload.footerNote.trim())
  if (safeUnsubUrl)
    sections.push(`${payload.unsubscribe?.notice || strings.unsubscribeNotice}\n${strings.unsubscribe}: ${safeUnsubUrl}`)
  return sections.join('\n\n')
}

/**
 * `List-Unsubscribe` for a payload's unsubscribe links (RFC 2369), plus
 * `List-Unsubscribe-Post` when there is a one-click endpoint (RFC 8058).
 * Empty without `unsubscribe`.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_UNSUBSCRIBE_URL = /[\r\n\0<>]/

function safeHeaderUrl(raw: string): string | null {
  if (!raw || UNSAFE_UNSUBSCRIBE_URL.test(raw))
    return null

  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return null

    return parsed.toString()
  }
  catch {
    return null
  }
}

export function listUnsubscribeHeaders(unsubscribe?: NotificationUnsubscribe): Record<string, string> {
  if (!unsubscribe?.url)
    return {}

  const safeOneClick = unsubscribe.oneClickUrl ? safeHeaderUrl(unsubscribe.oneClickUrl) : null
  const safeUrl = safeHeaderUrl(unsubscribe.url)
  const target = safeOneClick ?? safeUrl
  if (!target)
    return {}

  return {
    'List-Unsubscribe': `<${target}>`,
    ...(safeOneClick ? { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {}),
  }
}

/**
 * Everything `notify()` hands the mailer for one email: the text and HTML
 * parts, and the payload's own headers with the unsubscribe ones on top.
 */
export async function notificationEmailMessage(to: string, payload: NotificationEmailPayload): Promise<EmailMessage> {
  const headers = { ...payload.headers, ...listUnsubscribeHeaders(payload.unsubscribe) }
  return {
    to,
    subject: payload.subject ?? '',
    text: notificationEmailText(payload),
    html: await notificationEmailHtml(payload),
    ...(Object.keys(headers).length ? { headers } : {}),
  }
}

/** The longest sender name a text starts with; a longer one is cut. */
export const SMS_SENDER_MAX_LENGTH = 30

/**
 * The name a text starts with, as `{sender}: `: whitespace collapsed, and cut
 * to {@link SMS_SENDER_MAX_LENGTH} characters so a long name cannot eat the
 * message (no ellipsis: one character outside GSM-7 doubles the cost of the
 * whole text). Empty when there is no name.
 */
export function smsSenderPrefix(sender?: string): string {
  const name = String(sender ?? '').replace(/\s+/g, ' ').trim().slice(0, SMS_SENDER_MAX_LENGTH).trim()
  return name ? `${name}: ` : ''
}

/**
 * What a notification texts. With `smsSender` it starts with the sender's
 * name, so a text from a shared number says who it is from (carriers expect
 * the brand in every message). A `marketing` text ends with the frame's
 * `smsOptOut` line in the payload's `locale` ({@link DEFAULT_SMS_OPT_OUT} in
 * English) on its own line; `smsOptOut` replaces that line (and adds it to any
 * category), and `false` leaves it out. A body that already starts with the
 * name, or already contains the line, is left alone.
 */
export function notificationSmsBody(payload: { body: string, smsSender?: string, smsOptOut?: string | false } & NotificationFrameLocale, category?: string): string {
  let body = String(payload.body ?? '')
  const prefix = smsSenderPrefix(payload.smsSender)
  if (prefix && !body.trimStart().toLowerCase().startsWith(prefix.trim().toLowerCase()))
    body = `${prefix}${body.trimStart()}`
  if (payload.smsOptOut === false)
    return body

  const line = typeof payload.smsOptOut === 'string' ? payload.smsOptOut.trim() : category === 'marketing' ? notificationFrameStrings(payload.locale, payload.strings).smsOptOut : ''
  if (!line || body.toLowerCase().includes(line.toLowerCase()))
    return body

  return `${body.trimEnd()}\n\n${line}`
}
