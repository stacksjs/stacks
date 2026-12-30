import { createHash } from 'node:crypto'
import { signDkim, type DkimSigningOptions } from './dkim'
import { isDisposableEmailDomain } from './firewall'
import type { ParsedInboundEmail } from './inbound-parser'
import { buildMimeMessage } from './mime'

/**
 * Inbound email spam, authentication, virus, loop-detection, threading,
 * and ARC/DKIM forwarding re-signer engine.
 */

export type SpamReasonCode
  = | 'url_on_blocklist'
    | 'sender_address_on_blocklist'
    | 'sender_ip_on_blocklist'
    | 'suspicious_attachment'
    | 'known_spam'
    | 'spf_fail'
    | 'dkim_fail'
    | 'dmarc_fail'
    | 'arc_fail'
    | 'mismatched_link'
    | 'suspicious_link'
    | 'envelope_mismatch'
    | 'reply_to_mismatch'
    | 'forged_headers'
    | 'hidden_content'
    | 'image_only_content'
    | 'scam_wording'
    | 'suspicious_subject'
    | 'spammy_mailer'
    | 'malformed_headers'
    | 'malformed_body'
    | 'suspicious_sending_host'
    | 'disposable_address'
    | 'other'

export interface InboundAuthVerdict {
  spf: { result: 'pass' | 'softfail' | 'fail' | 'neutral' | 'none', domain?: string }
  dkim: Array<{ result: 'pass' | 'fail' | 'none', domain?: string, selector?: string }>
  dmarc: { result: 'pass' | 'fail' | 'none', policy?: string, aligned: boolean }
  arc: { result: 'pass' | 'fail' | 'none' }
}

export interface InboundSpamVerdict {
  status: 'clean' | 'suspect' | 'reject' | 'not_scanned'
  why: 'scanner_unavailable' | 'scanner_off' | 'filter_off' | 'not_recorded' | null
  score: number | null
  reasons: Array<{ code: SpamReasonCode, weight: number }>
}

export interface InboundVirusVerdict {
  status: 'clean' | 'infected' | 'not_scanned'
  why: 'scanner_unavailable' | 'scanner_off' | 'filter_off' | 'not_recorded' | 'scan_failed' | null
}

export interface ScanInboundOptions {
  envelopeFrom?: string
  envelopeTo?: string
  headers?: Record<string, string>
  authentication?: InboundAuthVerdict
  /** Optional hook returning true when a link domain is on a blocklist (e.g. Spamhaus DBL). */
  isBlockedDomain?: (domain: string) => Promise<boolean> | boolean
  /** Threshold at or above which a message is flagged `suspect`. Default 6. */
  suspectThreshold?: number
  /** Threshold at or above which a message is refused at SMTP (`reject`). Default 15. */
  rejectThreshold?: number
}

export interface InboundScanResult {
  spam: InboundSpamVerdict
  virus: InboundVirusVerdict
  authentication: InboundAuthVerdict
}

const SCAM_PHRASE_RE = /\b(?:urgent wire transfer|verify your bank account immediately|bitcoin ransom|claim your lottery|suspended your account click below|gift card code urgently)\b/i
const HIDDEN_STYLE_RE = /font-size\s*:\s*0(?:px|pt|em)?\b|display\s*:\s*none\b|visibility\s*:\s*hidden\b/i
const RAW_IP_LINK_RE = /https?:\/\/\d{1,3}(?:\.\d{1,3}){3}(?:[:/]|$)/i

export async function scanInboundMessage(
  parsed: ParsedInboundEmail,
  options: ScanInboundOptions = {},
): Promise<InboundScanResult> {
  const suspectThreshold = options.suspectThreshold ?? 6
  const rejectThreshold = options.rejectThreshold ?? 15
  const reasons: Array<{ code: SpamReasonCode, weight: number }> = []
  let score = 0

  const add = (code: SpamReasonCode, weight: number) => {
    score += weight
    reasons.push({ code, weight })
  }

  const auth: InboundAuthVerdict = options.authentication ?? {
    spf: { result: 'none' },
    dkim: [],
    dmarc: { result: 'none', aligned: false },
    arc: { result: 'none' },
  }

  if (auth.spf.result === 'fail') add('spf_fail', 4.5)
  else if (auth.spf.result === 'softfail') add('spf_fail', 2.0)

  if (auth.dkim.length > 0 && auth.dkim.every(d => d.result === 'fail')) add('dkim_fail', 4.0)
  if (auth.dmarc.result === 'fail') add('dmarc_fail', 4.5)
  if (auth.arc.result === 'fail') add('arc_fail', 2.0)

  const fromDomain = parsed.from.split('@')[1]?.toLowerCase() ?? ''

  if (fromDomain && isDisposableEmailDomain(fromDomain)) {
    add('disposable_address', 3.5)
  }

  if (options.envelopeFrom) {
    const envDomain = options.envelopeFrom.trim().toLowerCase().split('@')[1]

    if (envDomain && fromDomain && envDomain !== fromDomain && !fromDomain.endsWith(`.${envDomain}`) && !envDomain.endsWith(`.${fromDomain}`)) {
      add('envelope_mismatch', 1.2)
    }
  }

  const subject = parsed.subject || ''

  if (!subject.trim() || (subject.length >= 12 && subject === subject.toUpperCase() && /[A-Z]{6}/.test(subject))) {
    add('suspicious_subject', 1.5)
  }

  const combinedText = `${subject} ${parsed.text}`

  if (SCAM_PHRASE_RE.test(combinedText)) {
    add('scam_wording', 4.0)
  }

  if (parsed.html) {
    if (HIDDEN_STYLE_RE.test(parsed.html)) add('hidden_content', 2.0)
    const links = [...parsed.html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(m => m[1]!)

    if (links.some(l => RAW_IP_LINK_RE.test(l)) || links.length > 40) {
      add('suspicious_link', 2.5)
    }

    if (options.isBlockedDomain) {
      const checkedHosts = new Set<string>()

      for (const link of links.slice(0, 20)) {
        try {
          const host = new URL(link).hostname.toLowerCase()
          if (!host || checkedHosts.has(host)) continue

          checkedHosts.add(host)

          if (await options.isBlockedDomain(host)) {
            add('url_on_blocklist', 6.5)
            break
          }
        }
        catch { /* ignore non-URL hrefs */ }
      }
    }

    const imgCount = (parsed.html.match(/<img\b/gi) ?? []).length

    if (imgCount >= 1 && parsed.text.trim().length < 20) {
      add('image_only_content', 1.5)
    }
  }

  const infectedAttachment = parsed.attachments.find(a => a.verdict === 'infected' || a.verdict === 'suspicious')
  const virus: InboundVirusVerdict = infectedAttachment
    ? { status: 'infected', why: null }
    : parsed.attachments.some(a => a.verdict === 'error')
      ? { status: 'not_scanned', why: 'scan_failed' }
      : { status: 'clean', why: null }

  if (infectedAttachment) {
    add('suspicious_attachment', 10.0)
  }

  reasons.sort((a, b) => b.weight - a.weight)
  const rounded = Math.round(score * 10) / 10
  const status: InboundSpamVerdict['status'] = rounded >= rejectThreshold
    ? 'reject'
    : rounded >= suspectThreshold
      ? 'suspect'
      : 'clean'

  return {
    spam: { status, why: null, score: rounded, reasons },
    virus,
    authentication: auth,
  }
}

/** Extract the `+tag` from an inbound recipient address (`support+tkt_42@example.com` -> `tkt_42`). */
export function extractPlusTag(recipient: string): string | null {
  const local = String(recipient ?? '').trim().toLowerCase().split('@')[0] ?? ''
  const plus = local.indexOf('+')
  if (plus <= 0 || plus === local.length - 1) return null

  return local.slice(plus + 1)
}

/**
 * Compute a stable conversation `thread_id` matching PostShiba & RFC 5322 rules:
 * 1. Recipient `+tag` when present
 * 2. Root `References` message id
 * 3. `In-Reply-To` message id
 * 4. Message's own `Message-ID`
 * 5. Deterministic hash of normalized subject + sender
 */
export function computeInboundThreadId(input: {
  plusTag?: string | null
  inReplyTo?: string | null
  references?: readonly string[]
  messageId?: string | null
  subject?: string
  from?: string
}): string {

  if (input.plusTag && input.plusTag.trim()) return input.plusTag.trim()

  const cleanId = (v: string | null | undefined) => String(v ?? '').trim().replace(/^<|>$/g, '')
  const rootRef = input.references?.map(cleanId).find(Boolean)
  if (rootRef) return rootRef

  const inReply = cleanId(input.inReplyTo)
  if (inReply) return inReply

  const ownId = cleanId(input.messageId)
  if (ownId) return ownId

  const normalizedSubject = String(input.subject ?? '').replace(/^(?:re|fwd|fw)\s*:\s*/gi, '').trim().toLowerCase()
  return `thr_${createHash('sha256').update(`${normalizedSubject}|${String(input.from ?? '').toLowerCase()}`).digest('hex').slice(0, 16)}`
}

/**
 * Detect mail forwarding / auto-responder loops before firing webhooks or forwards.
 */
export function detectMailLoop(
  headers: Record<string, string | string[] | undefined>,
  inboxAddress: string,
  forwardTo?: string | null,
): { isLoop: boolean, reason?: string } {
  const lowerHeaders = new Map<string, string[]>()
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue

    lowerHeaders.set(k.toLowerCase(), Array.isArray(v) ? v : [v])
  }

  const receivedCount = lowerHeaders.get('received')?.length ?? 0
  if (receivedCount > 25) {
    return { isLoop: true, reason: `Received hop count (${receivedCount}) exceeded 25` }
  }

  const loopMarker = lowerHeaders.get('x-commshq-forward-loop') ?? []
  const target = inboxAddress.trim().toLowerCase()
  if (loopMarker.some(v => v.toLowerCase().includes(target))) {
    return { isLoop: true, reason: 'X-CommsHQ-Forward-Loop already contains this inbox' }
  }

  const deliveredTo = lowerHeaders.get('delivered-to') ?? []
  if (deliveredTo.filter(v => v.toLowerCase().includes(target)).length >= 2) {
    return { isLoop: true, reason: 'Duplicate Delivered-To header for this inbox' }
  }

  if (forwardTo && forwardTo.trim().toLowerCase() === target) {
    return { isLoop: true, reason: 'Inbox forward_to targets itself' }
  }

  return { isLoop: false }
}

export interface ForwardInboundOptions {
  /** Verified sending address used as the forwarded From (`mailbox@verified-domain`). */
  fromAddress: string
  /** Target recipient address (`forward_to`). */
  forwardTo: string
  /** Original inbox address stamped into `X-CommsHQ-Forward-Loop`. */
  inboxAddress: string
  /** DKIM signing options for the verified sending domain. */
  dkim?: DkimSigningOptions
}

/**
 * Re-compose and DKIM re-sign an inbound message for forwarding:
 * - `From` is set to the verified sending domain so SPF/DKIM/DMARC pass
 * - `Reply-To` is set to the original sender
 * - `X-CommsHQ-Forward-Loop` prevents forwarding cycles
 */
export function buildForwardedMessage(
  parsed: ParsedInboundEmail,
  options: ForwardInboundOptions,
): string {
  const raw = buildMimeMessage({
    from: parsed.fromName ? `${parsed.fromName} <${options.fromAddress}>` : options.fromAddress,
    to: options.forwardTo,
    replyTo: parsed.from || undefined,
    subject: parsed.subject,
    text: parsed.text || undefined,
    html: parsed.html || undefined,
    customHeaders: {
      'X-CommsHQ-Forward-Loop': options.inboxAddress.trim().toLowerCase(),
      'X-Original-Sender': parsed.from || 'unknown',
    },
    messageIdDomain: options.fromAddress.split('@')[1] || 'commshq.org',
  })
  return options.dkim ? signDkim(raw, options.dkim) : raw
}
