import { db, sqlDateTime } from '@stacksjs/database/runtime'
import { type InboundSmsKind, inboundSmsReply, matchSmsKeyword } from './keywords'
import { smsDefaultCountryCode } from './sms'

/**
 * US SMS compliance: STOP must stop, START must restart, HELP must answer.
 * Carriers enforce this at the shortcode/10DLC level, but the sender is
 * still required to honor it in their own records - and a school that
 * keeps texting after STOP is one parent complaint from a filtered number.
 *
 * Opt-outs are keyed by PHONE NUMBER, not user: the reply comes from a
 * handset, and whoever holds it has spoken for it regardless of which
 * family member the CRM thinks owns it.
 *
 * Table: `sms_opt_outs` (phone unique, opted_out_at, reason).
 */


export type InboundSmsResult
  = | {
      kind: Exclude<InboundSmsKind, 'message'>
      /** A compliance reply the webhook should send back. */
      reply: string
    }
    | {
      kind: 'message'
      reply?: undefined
    }

export interface HandleInboundSmsInput {
  from: string
  body: string
}

export interface HandleInboundSmsOptions {
  appName?: string
  helpContact?: string
}

export function normalizePhone(raw: string, defaultCountryCode?: string): string {
  const trimmed = raw.trim().replace(/^(?:whatsapp|tel|sms):/i, '').trim()
  if (!trimmed)
    return ''

  const hasLeadingPlus = trimmed.startsWith('+')
  const digits = trimmed.replace(/\D/g, '')
  if (!digits)
    return ''

  // Explicit international prefix (+<country><number>)
  if (hasLeadingPlus)
    return `+${digits}`

  // International 00-prefixed dialing (e.g. 0044 7911 123456 -> +447911123456)
  if (digits.startsWith('00') && digits.length >= 9)
    return `+${digits.slice(2)}`

  // Explicit default country code (strip optional single leading trunk '0')
  if (defaultCountryCode) {
    const cc = defaultCountryCode.replace(/^\+/, '').replace(/\D/g, '')

    if (cc) {
      // Italian numbers keep their leading 0 after +39.
      const local = cc !== '39' && digits.startsWith('0') && digits.length > 6 ? digits.slice(1) : digits
      return `+${cc}${local}`
    }
  }

  // Normalize bare US 10-digit and 11-digit 1-prefixed numbers to E.164
  if (digits.length === 10)
    return `+1${digits}`
  if (digits.length === 11 && digits.startsWith('1'))
    return `+${digits}`

  // Bare international E.164 without leading '+' (e.g. Vonage msisdn '447700900000' or '491701234567')
  if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith('0'))
    return `+${digits}`

  return digits
}

/**
 * The number an opt-out is stored and looked up under. Carriers report the
 * sender in E.164, while an app often holds the national form, so a national
 * number is read with `sms.defaultCountryCode`, the same way `formatE164`
 * reads it. Without it `07911 123456` never matched the STOP recorded for
 * `+447911123456`.
 */
async function optOutKey(phone: string): Promise<string> {
  const international = /^\s*(?:(?:whatsapp|tel|sms):\s*)?(?:\+|00)/i.test(phone)
  const code = international ? '1' : await smsDefaultCountryCode()
  const digits = phone.replace(/\D/g, '')
  // Already carries the code (`447911123456`), or a US number, which
  // `normalizePhone` reads with and without its leading 1.
  if (code === '1' || (digits.startsWith(code) && digits.length >= code.length + 9))
    return normalizePhone(phone)

  return normalizePhone(phone, code)
}

/** Whether the error says `sms_opt_outs` has not been migrated, on any database. */
export function isMissingOptOutTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /no such table:\s*(?:\w+\.)?sms_opt_outs\b/i.test(message) // SQLite
    || /(?:relation|table)\s+["'`]?(?:[\w.-]+\.)?sms_opt_outs["'`]?\s+(?:does not|doesn't) exist/i.test(message) // Postgres, MySQL
}

/**
 * Which keyword a message is, in any language `SMS_KEYWORDS` knows
 * (`STOP` and the German `STOPP` alike). See `matchSmsKeyword` for the
 * language that matched.
 */
export function classifyInboundSms(body: string): InboundSmsKind {
  return matchSmsKeyword(body).kind
}

/**
 * Record that a number replied STOP. Idempotent, and safe under concurrency:
 * one insert that does nothing when the number is already there (`phone` is
 * unique), so a provider retrying its webhook, or two STOPs handled at once,
 * leave exactly one row. The first opt-out's time and reason are kept.
 *
 * It used to delete and re-insert, and two webhooks racing between those two
 * statements made the second insert fail on the unique index: the webhook
 * answered 500 and the provider retried a STOP that had already been recorded.
 */
export async function optOutPhone(phone: string, reason = 'stop-keyword'): Promise<void> {
  const normalized = await optOutKey(phone)
  if (!normalized)
    return

  const now = sqlDateTime(new Date())
  // `ON CONFLICT DO NOTHING` on SQLite and Postgres, `INSERT IGNORE` on MySQL.
  await db.insertOrIgnore('sms_opt_outs', {
    phone: normalized,
    reason,
    opted_out_at: now,
    created_at: now,
    updated_at: now,
  } as never)
}

export async function optInPhone(phone: string): Promise<void> {
  const normalized = await optOutKey(phone)
  if (!normalized)
    return

  await db
    .deleteFrom('sms_opt_outs')
    .where('phone', '=', normalized)
    .execute()
}

/** Check before EVERY non-emergency send. */
export async function isPhoneOptedOut(phone: string): Promise<boolean> {
  const normalized = await optOutKey(phone)
  if (!normalized)
    return false

  const row = await db
    .selectFrom('sms_opt_outs')
    .where('phone', '=', normalized)
    .select(['id'])
    .executeTakeFirst()

  return !!row
}

/**
 * Process one inbound SMS (a provider webhook's job): record STOP/START,
 * return the compliance reply to send. Ordinary messages pass through as
 * `kind: 'message'` for the app to route (or ignore). For Twilio,
 * `handleTwilioInbound` does this and the signature check in one call. The
 * reply is in the language of the keyword (STOPP gets German).
 */
export async function handleInboundSms(input: HandleInboundSmsInput, options: HandleInboundSmsOptions = {}): Promise<InboundSmsResult> {
  const { kind, locale } = matchSmsKeyword(input.body)
  if (kind === 'message')
    return { kind: 'message' }

  if (kind === 'stop')
    await optOutPhone(input.from)
  if (kind === 'start')
    await optInPhone(input.from)
  const reply = inboundSmsReply(kind, { ...options, locale })
  return { kind, reply }
}
