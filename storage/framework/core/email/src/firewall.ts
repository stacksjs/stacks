/**
 * Pre-send email firewall & message safety screening.
 *
 * Shared across REST, Bulk, HTTP Inject, SMTP submission, campaigns,
 * automations, and CommsShield so every channel applies identical recipient
 * hygiene and phishing-shape rules.
 */

export type FirewallCheckId
  = | 'temp_providers'
    | 'free_providers'
    | 'plus_addressing'
    | 'role_addresses'
    | 'no_mx'

export const AVAILABLE_FIREWALL_CHECKS: readonly FirewallCheckId[] = [
  'temp_providers',
  'free_providers',
  'plus_addressing',
  'role_addresses',
  'no_mx',
] as const

export interface FirewallEntry {
  list: 'allow' | 'deny'
  /** Domain (matches subdomains) or email address (matches plus-stripped mailbox). */
  value: string
}

export interface FirewallPolicy {
  enabledChecks: readonly FirewallCheckId[]
  entries: readonly FirewallEntry[]
  /** Optional custom disposable domains appended to the built-in catalog. */
  extraDisposableDomains?: readonly string[]
  /** Optional async MX resolver used only when `no_mx` check is enabled. */
  hasMx?: (domain: string) => Promise<boolean>
}

export interface FirewallVerdict {
  allowed: boolean
  matchedRule: string | null
  matchedList: 'allow' | 'deny' | 'check' | null
  canonicalEmail: string
  hasPlusTag: boolean
}

/** Curated catalog of common disposable / temporary email domains. */
export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '20minutemail.com',
  '33mail.com',
  'anonaddy.me',
  'binkmail.com',
  'burnermail.io',
  'crazymailing.com',
  'deadaddress.com',
  'discard.email',
  'dispostable.com',
  'dodgeit.com',
  'dropmail.me',
  'emailondeck.com',
  'fakeinbox.com',
  'fakemailgenerator.com',
  'getairmail.com',
  'getnada.com',
  'grr.la',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'harakirimail.com',
  'inboxalias.com',
  'incognitomail.org',
  'jetable.org',
  'mailcatch.com',
  'maildrop.cc',
  'mailexpire.com',
  'mailinator.com',
  'mailinator.net',
  'mailinator2.com',
  'mailnesia.com',
  'mailnull.com',
  'mailsac.com',
  'mintemail.com',
  'moakt.com',
  'mohmal.com',
  'mt2015.com',
  'mytemp.email',
  'nada.email',
  'nwytg.net',
  'pokemail.net',
  'sharklasers.com',
  'spam4.me',
  'spambox.us',
  'spamgourmet.com',
  'spamherelots.com',
  'temp-mail.io',
  'temp-mail.org',
  'tempail.com',
  'tempinbox.com',
  'tempmail.com',
  'tempmail.dev',
  'tempmail.net',
  'tempmailaddress.com',
  'tempmailo.com',
  'throwawaymail.com',
  'tmpmail.net',
  'tmpmail.org',
  'trashmail.com',
  'trashmail.de',
  'trashmail.me',
  'trashmail.net',
  'wegwerfmail.de',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
])

/** Curated catalog of consumer free mailbox providers. */
export const FREE_EMAIL_PROVIDERS: ReadonlySet<string> = new Set([
  'aim.com',
  'aol.com',
  'fastmail.com',
  'fastmail.fm',
  'gmail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'googlemail.com',
  'hey.com',
  'hotmail.co.uk',
  'hotmail.com',
  'hotmail.fr',
  'icloud.com',
  'inbox.com',
  'live.com',
  'mac.com',
  'mail.com',
  'mail.ru',
  'me.com',
  'msn.com',
  'naver.com',
  'outlook.com',
  'pm.me',
  'proton.me',
  'protonmail.ch',
  'protonmail.com',
  'qq.com',
  'tutanota.com',
  'tuta.io',
  'web.de',
  'yahoo.co.jp',
  'yahoo.co.uk',
  'yahoo.com',
  'yandex.com',
  'yandex.ru',
  'zoho.com',
  'zohomail.com',
])

export const ROLE_LOCAL_PARTS: ReadonlySet<string> = new Set([
  'abuse',
  'admin',
  'administrator',
  'billing',
  'compliance',
  'do-not-reply',
  'donotreply',
  'hostmaster',
  'info',
  'legal',
  'mailer-daemon',
  'marketing',
  'no-reply',
  'noreply',
  'postmaster',
  'privacy',
  'root',
  'sales',
  'security',
  'spam',
  'support',
  'sysadmin',
  'webmaster',
])

/**
 * Normalize an email address and strip any `+tag` suffix from the local part.
 * Returns `{ canonical, raw, local, rootLocal, domain, hasPlusTag }`.
 */
export function canonicalizePlusAddress(email: string): {
  raw: string
  canonical: string
  local: string
  rootLocal: string
  domain: string
  hasPlusTag: boolean
} | null {
  const raw = String(email ?? '').trim().toLowerCase()
  const at = raw.lastIndexOf('@')
  if (at <= 0 || at === raw.length - 1) return null
  const local = raw.slice(0, at)
  const domain = raw.slice(at + 1).replace(/\.$/, '')
  if (!domain.includes('.') || /\s/.test(raw)) return null
  const plus = local.indexOf('+')
  const hasPlusTag = plus > 0
  const rootLocal = hasPlusTag ? local.slice(0, plus) : local
  return {
    raw,
    canonical: `${rootLocal}@${domain}`,
    local,
    rootLocal,
    domain,
    hasPlusTag,
  }
}

function domainMatches(candidate: string, ruleDomain: string): boolean {
  const d = candidate.toLowerCase()
  const r = ruleDomain.toLowerCase().replace(/^@/, '').replace(/\.$/, '')
  return d === r || d.endsWith(`.${r}`)
}

function entryMatches(parsed: NonNullable<ReturnType<typeof canonicalizePlusAddress>>, value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (!normalized) return false

  if (normalized.includes('@')) {
    const ruleParsed = canonicalizePlusAddress(normalized)
    return ruleParsed ? ruleParsed.canonical === parsed.canonical : false
  }

  return domainMatches(parsed.domain, normalized)
}

export function isDisposableEmailDomain(domain: string, extra?: readonly string[]): boolean {
  const d = domain.trim().toLowerCase().replace(/\.$/, '')
  if (DISPOSABLE_EMAIL_DOMAINS.has(d)) return true

  for (const listed of DISPOSABLE_EMAIL_DOMAINS) {
    if (d.endsWith(`.${listed}`)) return true
  }

  if (extra) {
    for (const listed of extra) {
      if (domainMatches(d, listed)) return true
    }
  }

  return false
}

export function isFreeEmailProvider(domain: string): boolean {
  const d = domain.trim().toLowerCase().replace(/\.$/, '')
  return FREE_EMAIL_PROVIDERS.has(d)
}

/**
 * Evaluate a recipient against the team's email firewall policy.
 * Precedence: explicit `allow` wins over everything, then explicit `deny`,
 * then enabled catalog checks (`temp_providers`, `free_providers`,
 * `plus_addressing`, `role_addresses`, `no_mx`).
 */
export async function evaluateEmailFirewall(
  recipient: string,
  policy: FirewallPolicy,
): Promise<FirewallVerdict> {
  const parsed = canonicalizePlusAddress(recipient)
  if (!parsed) {
    return {
      allowed: false,
      matchedRule: 'invalid_email',
      matchedList: 'check',
      canonicalEmail: String(recipient ?? '').trim().toLowerCase(),
      hasPlusTag: false,
    }
  }

  for (const entry of policy.entries) {
    if (entry.list === 'allow' && entryMatches(parsed, entry.value)) {
      return {
        allowed: true,
        matchedRule: entry.value,
        matchedList: 'allow',
        canonicalEmail: parsed.canonical,
        hasPlusTag: parsed.hasPlusTag,
      }
    }
  }

  for (const entry of policy.entries) {
    if (entry.list === 'deny' && entryMatches(parsed, entry.value)) {
      return {
        allowed: false,
        matchedRule: `deny:${entry.value}`,
        matchedList: 'deny',
        canonicalEmail: parsed.canonical,
        hasPlusTag: parsed.hasPlusTag,
      }
    }
  }

  const enabled = new Set(policy.enabledChecks)

  if (enabled.has('temp_providers') && isDisposableEmailDomain(parsed.domain, policy.extraDisposableDomains)) {
    return {
      allowed: false,
      matchedRule: 'temp_providers',
      matchedList: 'check',
      canonicalEmail: parsed.canonical,
      hasPlusTag: parsed.hasPlusTag,
    }
  }

  if (enabled.has('free_providers') && isFreeEmailProvider(parsed.domain)) {
    return {
      allowed: false,
      matchedRule: 'free_providers',
      matchedList: 'check',
      canonicalEmail: parsed.canonical,
      hasPlusTag: parsed.hasPlusTag,
    }
  }

  if (enabled.has('plus_addressing') && parsed.hasPlusTag) {
    return {
      allowed: false,
      matchedRule: 'plus_addressing',
      matchedList: 'check',
      canonicalEmail: parsed.canonical,
      hasPlusTag: parsed.hasPlusTag,
    }
  }

  if (enabled.has('role_addresses') && ROLE_LOCAL_PARTS.has(parsed.rootLocal)) {
    return {
      allowed: false,
      matchedRule: 'role_addresses',
      matchedList: 'check',
      canonicalEmail: parsed.canonical,
      hasPlusTag: parsed.hasPlusTag,
    }
  }

  if (enabled.has('no_mx') && policy.hasMx) {
    const ok = await policy.hasMx(parsed.domain).catch(() => true)
    if (!ok) {
      return {
        allowed: false,
        matchedRule: 'no_mx',
        matchedList: 'check',
        canonicalEmail: parsed.canonical,
        hasPlusTag: parsed.hasPlusTag,
      }
    }
  }

  return {
    allowed: true,
    matchedRule: null,
    matchedList: null,
    canonicalEmail: parsed.canonical,
    hasPlusTag: parsed.hasPlusTag,
  }
}

export interface MessageScreenInput {
  fromName?: string
  fromAddress?: string
  ownDomain?: string | null
  html?: string
  text?: string
  blockedBrands?: readonly string[]
}

export interface MessageScreenResult {
  ok: boolean
  code?: 'sender_blocked' | 'phishing_shape'
  reason?: string
  matchedBrand?: string
}

const DEFAULT_BLOCKED_BRANDS: readonly string[] = [
  'paypal',
  'apple id',
  'microsoft account',
  'irs',
  'docusign',
  'bank of america',
  'chase bank',
  'wells fargo',
  'coinbase',
  'binance',
]

function hostOf(value: string): string | undefined {
  const text = value.trim()
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]|$)/i.test(text)) {
    return undefined
  }

  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
    return url.hostname.toLowerCase().replace(/^www\./, '') || undefined
  }
  catch {
    return undefined
  }
}

function sameSite(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').trim()
}

/**
 * Screen an outbound message for structural phishing shapes and brand spoofing:
 * email/URL masquerading in sender display name, embedded scripts/forms/password
 * inputs, javascript:/data: links, mismatched anchor text vs href host, and
 * impersonated high-abuse brand names.
 */
export function screenMessageContent(input: MessageScreenInput): MessageScreenResult {
  const name = String(input.fromName ?? '').trim()

  if (name) {
    if (/@/.test(name)) {
      return { ok: false, code: 'phishing_shape', reason: 'The sender name may not contain an email address' }
    }

    const nameHost = name.split(/\s+/).map(hostOf).find(Boolean)
    if (nameHost && !(input.ownDomain && sameSite(nameHost, input.ownDomain))) {
      return { ok: false, code: 'phishing_shape', reason: 'The sender name may not be a web address other than your own domain' }
    }

    const brands = input.blockedBrands ?? DEFAULT_BLOCKED_BRANDS
    const lowerName = name.toLowerCase()
    const lowerFrom = String(input.fromAddress ?? '').toLowerCase()

    for (const brand of brands) {
      const needle = brand.toLowerCase()
      const brandToken = needle.replace(/\s+/g, '')
      const ownsBrandDomain = Boolean(input.ownDomain && input.ownDomain.toLowerCase().includes(brandToken))
      if (!ownsBrandDomain && (lowerName.includes(needle) || lowerFrom.split('@')[0]?.includes(brandToken))) {
        return {
          ok: false,
          code: 'sender_blocked',
          matchedBrand: brand,
          reason: `The sender name or address references a protected brand (${brand})`,
        }
      }
    }
  }

  const html = input.html ?? ''
  if (!html) return { ok: true }

  if (/<\s*form\b/i.test(html) || /<\s*input\b[^>]*type\s*=\s*["']?password/i.test(html)) {
    return { ok: false, code: 'phishing_shape', reason: 'A message may not contain a form or password field' }
  }

  if (/<\s*(?:script|iframe|object|embed)\b/i.test(html)) {
    return { ok: false, code: 'phishing_shape', reason: 'A message may not contain scripts or embedded frames' }
  }

  for (const anchor of html.matchAll(/<\s*a\b([^>]*)>([\s\S]*?)<\s*\/\s*a\s*>/gi)) {
    const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(anchor[1] ?? '')
    const target = (href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim()
    if (/^(?:javascript|data|vbscript):/i.test(target)) {
      return { ok: false, code: 'phishing_shape', reason: 'A link may not execute script or carry a data URI' }
    }

    const shown = hostOf(stripTags(anchor[2] ?? ''))
    const actual = hostOf(target)
    if (shown && actual && !sameSite(shown, actual)) {
      return {
        ok: false,
        code: 'phishing_shape',
        reason: `A link shown as ${shown} leads to ${actual}`,
      }
    }
  }

  return { ok: true }
}
