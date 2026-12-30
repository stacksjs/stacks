/**
 * Deterministic SMTP / DSN / pre-send bounce and deferral classifier.
 *
 * Maps raw SMTP replies, RFC 3463 enhanced status codes, and pre-send drop
 * reasons into 7 canonical classifications with customer-pasteable plain
 * explanations, concrete next steps, automatic suppression recommendations,
 * and Support-role PII digit masking.
 */

export type BounceClassification
  = | 'invalid_address'
    | 'mailbox_unavailable'
    | 'reputation'
    | 'content'
    | 'frequency_volume'
    | 'technical'
    | 'unclassified'

export type MxProviderName
  = | 'gmail'
    | 'outlook'
    | 'yahoo'
    | 'icloud'
    | 'proofpoint'
    | 'mimecast'
    | 'fastmail'
    | 'other'

export interface ClassifyBounceInput {
  /** Raw SMTP reply or failure text. */
  response?: string | null
  /** 3-digit SMTP code (e.g. 550, 421, 452). */
  smtpCode?: number | string | null
  /** RFC 3463 enhanced status code (e.g. 5.1.1, 4.2.2). */
  enhancedCode?: string | null
  /** Receiving MX hostname or provider label when known. */
  mxHost?: string | null
  /** Pre-send event kind when the failure happened before SMTP. */
  dropReason?: string | null
  /** Whether the failure was a spam complaint / FBL report. */
  isComplaint?: boolean
}

export interface ClassifiedBounce {
  classification: BounceClassification
  bounceType: 'bounce' | 'blocked' | 'deferred' | 'dropped'
  shouldSuppress: boolean
  /** True when a forwarded alias bounced after acceptance; suppress only after 3 distinct days. */
  forwardRepeatSuppress: boolean
  provider: MxProviderName
  smtpCode?: string
  enhancedCode?: string
  explanation: string
  nextStep: string
}

export function detectMxProvider(mxHostOrResponse: string | null | undefined): MxProviderName {
  const text = String(mxHostOrResponse ?? '').toLowerCase()
  if (/aspmx|google\.com|googlemail|gmail-smtp|gsmtp/.test(text)) return 'gmail'
  if (/protection\.outlook\.com|olc\.protection\.outlook|hotmail|microsoft|eurprd|namprd/.test(text)) return 'outlook'
  if (/yahoodns|yahoo\.com|aol\.com|mta\d+\.am0\.yahoodns/.test(text)) return 'yahoo'
  if (/icloud\.com|me\.com|mac\.com|apple\.com|mail\.icloud/.test(text)) return 'icloud'
  if (/pphosted\.com|proofpoint/.test(text)) return 'proofpoint'
  if (/mimecast\.com|mimecast/.test(text)) return 'mimecast'
  if (/messagingengine\.com|fastmail/.test(text)) return 'fastmail'

  return 'other'
}

function providerDisplayName(provider: MxProviderName): string | null {
  switch (provider) {
    case 'gmail': return 'Gmail'
    case 'outlook': return 'Outlook'
    case 'yahoo': return 'Yahoo'
    case 'icloud': return 'iCloud'
    case 'proofpoint': return 'Proofpoint'
    case 'mimecast': return 'Mimecast'
    case 'fastmail': return 'Fastmail'
    default: return null
  }
}

export function extractStatusCodes(raw: string, smtpCode?: number | string | null, enhancedCode?: string | null): { smtp?: string, enhanced?: string } {
  const smtp = smtpCode !== undefined && smtpCode !== null && /^\d{3}$/.test(String(smtpCode).trim())
    ? String(smtpCode).trim()
    : /\b([245]\d{2})\b/.exec(raw)?.[1]
  const enhanced = enhancedCode && /^[245]\.\d{1,3}\.\d{1,3}$/.test(enhancedCode.trim())
    ? enhancedCode.trim()
    : /\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(raw)?.[1]
  return { smtp, enhanced }
}

/**
 * Mask runs of 4 or more consecutive digits (order numbers, account IDs, phone
 * numbers, verification codes) while preserving 3-digit SMTP codes and
 * RFC 3463 dotted status codes (like `550` and `5.1.1`).
 */
export function maskSupportPii(text: string): string {
  return String(text ?? '').replace(/(?<![.\d])\d{4,}(?![.\d])/g, match => '*'.repeat(match.length))
}

export function classifyBounce(input: ClassifyBounceInput): ClassifiedBounce {
  const raw = String(input.response ?? '').trim()
  const lower = raw.toLowerCase()
  const provider = detectMxProvider(`${input.mxHost ?? ''} ${raw}`)
  const label = providerDisplayName(provider)
  const codes = extractStatusCodes(raw, input.smtpCode, input.enhancedCode)
  const isTemp = Boolean(codes.smtp?.startsWith('4') || codes.enhanced?.startsWith('4.'))

  if (input.isComplaint) {
    return {
      classification: 'reputation',
      bounceType: 'blocked',
      shouldSuppress: true,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: 'The recipient marked this message as spam. We added the address to your suppression list.',
      nextStep: 'Do not email this recipient again unless they explicitly opt back in.',
    }
  }

  // Pre-send drops
  if (input.dropReason) {
    const drop = input.dropReason.toLowerCase()

    if (drop === 'suppressed') {
      return {
        classification: 'invalid_address',
        bounceType: 'dropped',
        shouldSuppress: false,
        forwardRepeatSuppress: false,
        provider,
        explanation: 'We did not send this message because the address is on your suppression list.',
        nextStep: 'Remove the address from suppressions only if the customer asked to receive mail again.',
      }
    }

    if (drop.startsWith('firewall')) {
      return {
        classification: 'unclassified',
        bounceType: 'dropped',
        shouldSuppress: false,
        forwardRepeatSuppress: false,
        provider,
        explanation: 'We did not send this message because the recipient matched a rule in your email firewall.',
        nextStep: 'Review your firewall settings or add the address or domain to your allowlist if it is legitimate.',
      }
    }

    if (drop === 'expired') {
      return {
        classification: 'frequency_volume',
        bounceType: 'dropped',
        shouldSuppress: false,
        forwardRepeatSuppress: false,
        provider,
        explanation: 'This bulk message waited 24 hours for cluster capacity and expired before it could be sent.',
        nextStep: 'Increase your cluster plan, purchase a 24-hour capacity boost, or split large sends across days.',
      }
    }

    if (drop === 'render_failed') {
      return {
        classification: 'content',
        bounceType: 'dropped',
        shouldSuppress: false,
        forwardRepeatSuppress: false,
        provider,
        explanation: 'We did not send this message because the template failed to render for this recipient.',
        nextStep: 'Check the recipient variables and template Liquid or STX syntax, then resend.',
      }
    }
  }

  // Forwarded / alias bounce after initial acceptance
  if (/forward|alias|auto-?forward/i.test(raw) && /bounce|undeliverable|failed/i.test(raw)) {
    return {
      classification: 'mailbox_unavailable',
      bounceType: 'blocked',
      shouldSuppress: false,
      forwardRepeatSuppress: true,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: 'The destination accepted this message. A forward or alias behind this mailbox then bounced it. We suppress the address only if that happens on three separate days.',
      nextStep: 'Ask the customer to fix or remove the broken forwarding rule on their mailbox.',
    }
  }

  // Invalid address (hard bounces)
  if (
    codes.enhanced === '5.1.1'
    || codes.enhanced === '5.1.10'
    || /user unknown|no such user|does not exist|mailbox not found|unknown user|recipient not found|address rejected|invalid recipient|doesn't have a .* account|account has been disabled or discontinued/i.test(lower)
  ) {
    const prefix = label ? `${label} says this mailbox does not exist.` : 'This mailbox does not exist.'
    return {
      classification: 'invalid_address',
      bounceType: 'bounce',
      shouldSuppress: true,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: `${prefix} We added the address to your suppression list.`,
      nextStep: 'Ask the customer for a current email address.',
    }
  }

  if (codes.enhanced === '5.1.2' || /bad destination mailbox|host not found|nxdomain|no mx|domain does not exist|unrouteable address/i.test(lower)) {
    return {
      classification: 'invalid_address',
      bounceType: 'bounce',
      shouldSuppress: true,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: 'The destination domain does not exist or cannot receive email. We added the address to your suppression list.',
      nextStep: 'Ask the customer to confirm the spelling of their email domain.',
    }
  }

  if (codes.enhanced === '5.1.6' || /mailbox has moved|no forwarding address/i.test(lower)) {
    return {
      classification: 'invalid_address',
      bounceType: 'bounce',
      shouldSuppress: true,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: 'This mailbox has moved and has no forwarding address. We added the address to your suppression list.',
      nextStep: 'Ask the customer for their new email address.',
    }
  }

  if (codes.enhanced === '5.1.3' || /syntax error|malformed address|bad destination mailbox address syntax/i.test(lower)) {
    return {
      classification: 'invalid_address',
      bounceType: 'bounce',
      shouldSuppress: false,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: 'The destination rejected the address as malformed. The address was not suppressed.',
      nextStep: 'Check the address for typos, stray spaces, or unsupported characters.',
    }
  }

  // Mailbox unavailable (full, disabled, quota)
  if (codes.enhanced === '4.2.2' || codes.enhanced === '5.2.2' || /over quota|mailbox full|out of storage|quota exceeded/i.test(lower)) {
    return {
      classification: 'mailbox_unavailable',
      bounceType: isTemp ? 'deferred' : 'blocked',
      shouldSuppress: false,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: isTemp
        ? 'The mailbox is full. This is a soft failure and we will continue retrying.'
        : 'The mailbox is full and rejected the message. The address was not suppressed.',
      nextStep: 'Ask the customer to free up inbox space or provide another address.',
    }
  }

  if (codes.enhanced === '5.2.1' || codes.enhanced === '4.2.1' || /mailbox disabled|mailbox unavailable|inactive mailbox/i.test(lower)) {
    return {
      classification: 'mailbox_unavailable',
      bounceType: isTemp ? 'deferred' : 'blocked',
      shouldSuppress: false,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: 'The receiving mailbox is temporarily disabled or unavailable.',
      nextStep: 'Confirm with the customer that their mailbox is active before resending.',
    }
  }

  // Frequency / Volume throttling
  if (
    codes.enhanced === '4.7.0'
    || codes.enhanced === '4.7.28'
    || /rate limit|too many messages|try again later|temporarily deferred|unusual rate of unsolicited|421.*too many|throttl/i.test(lower)
  ) {
    const who = label ?? 'The receiving provider'
    return {
      classification: 'frequency_volume',
      bounceType: isTemp ? 'deferred' : 'blocked',
      shouldSuppress: false,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: `${who} asked us to slow down because of sending volume. We will retry automatically.`,
      nextStep: 'Space out large sends, warm up new IPs gradually, or use a dedicated IP pool.',
    }
  }

  // Reputation / Auth / Policy blocks
  if (
    codes.enhanced?.startsWith('5.7.')
    || /spamhaus|blocklist|blacklist|reputation|dmarc|spf fail|dkim|policy rejection|blocked|suspected spam|rejected as spam/i.test(lower)
  ) {
    const who = label ?? 'The receiving provider'
    return {
      classification: 'reputation',
      bounceType: isTemp ? 'deferred' : 'blocked',
      shouldSuppress: false,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: `${who} refused this message due to sender reputation, authentication alignment, or policy rules.`,
      nextStep: 'Verify your SPF, DKIM, and DMARC records in the Deliverability Lab and check recent complaint rates.',
    }
  }

  // Content / Size / Attachment rejections
  if (
    codes.enhanced === '5.3.4'
    || codes.enhanced === '5.6.0'
    || /message too large|size limit|attachment|malware|virus|prohibited content|blocked for content/i.test(lower)
  ) {
    return {
      classification: 'content',
      bounceType: 'blocked',
      shouldSuppress: false,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: 'The receiving server refused this message because of its size, attachments, or content.',
      nextStep: 'Reduce attachment sizes, remove blocked file types, or simplify suspicious links and try again.',
    }
  }

  // Technical / Network / Timeout / TLS
  if (
    isTemp
    || codes.enhanced?.startsWith('4.4.')
    || codes.enhanced?.startsWith('5.4.')
    || /timed out|timeout|connection refused|connection reset|tls|dns|server error|service unavailable/i.test(lower)
  ) {
    return {
      classification: 'technical',
      bounceType: isTemp ? 'deferred' : 'blocked',
      shouldSuppress: false,
      forwardRepeatSuppress: false,
      provider,
      smtpCode: codes.smtp,
      enhancedCode: codes.enhanced,
      explanation: isTemp
        ? 'The receiving mail server had a temporary network or server problem. We will retry automatically.'
        : 'The receiving mail server could not be reached due to a network, DNS, or TLS error.',
      nextStep: 'Check that the recipient domain has reachable MX servers and retry later.',
    }
  }

  return {
    classification: 'unclassified',
    bounceType: isTemp ? 'deferred' : 'blocked',
    shouldSuppress: false,
    forwardRepeatSuppress: false,
    provider,
    smtpCode: codes.smtp,
    enhancedCode: codes.enhanced,
    explanation: 'The receiving server rejected this message with an unclassified response.',
    nextStep: 'Inspect the event details or contact support if the problem repeats for this domain.',
  }
}
