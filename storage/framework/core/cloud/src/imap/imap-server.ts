/**
 * IMAP-to-S3 Bridge Server
 * Provides IMAP access to emails stored in S3 via SES receipt rules
 *
 * This allows email clients like Mail.app to access emails that are
 * stored in S3 buckets through SES inbound email processing.
 */

import * as net from 'node:net'
import * as tls from 'node:tls'
import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import { S3Client } from '@stacksjs/ts-cloud'

/**
 * Pattern configuration for a single email category
 */
export interface CategoryPatternConfig {
  domains?: string[]
  substrings?: string[]
  headers?: Record<string, string[]>
}

/**
 * Configuration for all email categories
 */
export interface CategorizationConfig {
  enabled?: boolean
  social?: CategoryPatternConfig
  forums?: CategoryPatternConfig
  updates?: CategoryPatternConfig
  promotions?: CategoryPatternConfig
}

export interface ImapServerConfig {
  port?: number
  sslPort?: number
  host?: string
  region?: string
  bucket: string
  prefix?: string
  domain: string
  users: Record<string, { password: string; email: string }>
  tls?: {
    key: string
    cert: string
  }
  /**
   * Email categorization configuration.
   * When enabled, emails are automatically sorted into Social, Forums, Updates, Promotions folders.
   * You can customize the patterns or use the defaults from the stacks config.
   */
  categorization?: CategorizationConfig
  /** Explicitly opt in to plaintext LOGIN without TLS (unsafe on public networks; default: false). */
  allowInsecureAuth?: boolean
  /** Maximum concurrent connections allowed (default: 500). */
  maxConnections?: number
  /** Maximum failed LOGIN attempts per IP per window before temporary lockout (default: 10). */
  maxAuthFailures?: number
  /** Sliding window in ms for failed auth tracking (default: 15 minutes). */
  authFailureWindowMs?: number
  /** Lockout duration in ms after exceeding maxAuthFailures (default: 15 minutes). */
  authBlockMs?: number
}

/**
 * Email category types for automatic classification
 */
export type EmailCategory = 'social' | 'forums' | 'updates' | 'promotions' | 'primary'

/**
 * Known sender patterns for automatic email categorization
 * These patterns match common email senders to categorize emails like Gmail does
 */
export const CATEGORY_PATTERNS: Record<Exclude<EmailCategory, 'primary'>, {
  domains: string[]
  substrings: string[]
  headers?: Record<string, string[]>
}> = {
  // Social networks and social media platforms
  social: {
    domains: [
      'facebookmail.com', 'facebook.com', 'fb.com',
      'twitter.com', 'x.com',
      'linkedin.com', 'linkedinmail.com',
      'instagram.com',
      'tiktok.com',
      'snapchat.com',
      'pinterest.com',
      'reddit.com', 'redditmail.com',
      'tumblr.com',
      'discord.com', 'discordapp.com',
      'slack.com',
      'whatsapp.com',
      'telegram.org',
      'signal.org',
      'nextdoor.com',
      'meetup.com',
      'bumble.com', 'tinder.com', 'hinge.co',
      'strava.com',
      'twitch.tv',
      'mastodon.social',
      'threads.net',
      'bluesky.social',
    ],
    substrings: [
      'notification', 'noreply', 'no-reply',
      '@social.', '@notify.',
    ],
    headers: {
      'x-mailer': ['facebook', 'twitter', 'linkedin'],
    },
  },

  // Mailing lists, forums, and discussion groups
  forums: {
    domains: [
      'googlegroups.com', 'groups.google.com',
      'groups.io',
      'yahoogroups.com',
      'discourse.org',
      'mailman.', 'lists.',
      'freelists.org',
      'topica.com',
      'listserv.',
      'gaggle.email',
      'simplelists.com',
      'mailchimp.com', // when used for mailing lists
      'stackexchange.com', 'stackoverflow.com',
      'quora.com',
      'dev.to',
      'hackernews.com',
      'lobste.rs',
      'producthunt.com',
    ],
    substrings: [
      '-list@', '-users@', '-dev@', '-announce@',
      'mailing-list', 'mailinglist',
      'discussion@', 'forum@', 'community@',
      '@lists.', '@list.',
    ],
    headers: {
      'list-unsubscribe': [''], // Presence indicates mailing list
      'list-id': [''],
      'x-mailing-list': [''],
      'precedence': ['list', 'bulk'],
    },
  },

  // Transactional updates, notifications, confirmations
  updates: {
    domains: [
      // Development & DevOps
      'github.com', 'gitlab.com', 'bitbucket.org',
      'circleci.com', 'travis-ci.com',
      'vercel.com', 'netlify.com', 'heroku.com',
      'aws.amazon.com', 'amazonses.com',
      'cloud.google.com', 'azure.microsoft.com',
      'digitalocean.com', 'linode.com',
      'sentry.io', 'bugsnag.com',
      'datadog.com', 'newrelic.com',
      'pagerduty.com', 'opsgenie.com',
      'atlassian.com', 'jira.com',
      'notion.so', 'clickup.com', 'asana.com',
      'linear.app',

      // Finance & Banking
      'paypal.com', 'venmo.com', 'cashapp.com',
      'stripe.com', 'squareup.com',
      'intuit.com', 'quickbooks.com',
      'chase.com', 'wellsfargo.com', 'bankofamerica.com',
      'capitalone.com', 'citi.com', 'discover.com',
      'americanexpress.com', 'amex.com',

      // Shipping & Logistics
      'ups.com', 'fedex.com', 'usps.com', 'dhl.com',
      'amazon.com', // shipping notifications

      // Travel & Reservations
      'booking.com', 'airbnb.com', 'vrbo.com',
      'expedia.com', 'kayak.com', 'tripadvisor.com',
      'uber.com', 'lyft.com',
      'delta.com', 'united.com', 'aa.com', 'southwest.com',

      // Services & Subscriptions
      'apple.com', 'google.com', 'microsoft.com',
      'dropbox.com', 'box.com',
      'zoom.us', 'calendly.com',
      'docusign.com', 'hellosign.com',
    ],
    substrings: [
      'alert@', 'alerts@', 'notification@', 'notifications@',
      'update@', 'updates@', 'status@',
      'confirm@', 'confirmation@', 'receipt@',
      'invoice@', 'billing@', 'payment@',
      'security@', 'account@', 'verify@',
      'shipping@', 'delivery@', 'tracking@',
      'support@', 'help@', 'service@',
      'donotreply@', 'do-not-reply@', 'do_not_reply@',
      '@mail.', '@email.', '@e.', '@em.',
    ],
    headers: {
      'x-auto-response-suppress': [''],
      'auto-submitted': ['auto-generated', 'auto-replied'],
    },
  },

  // Marketing, promotional, and commercial emails
  promotions: {
    domains: [
      // Marketing platforms
      'mailchimp.com', 'sendgrid.net', 'sendgrid.com',
      'constantcontact.com', 'mailgun.org', 'mailgun.com',
      'mailjet.com', 'sendinblue.com', 'brevo.com',
      'hubspot.com', 'hubspotemail.net',
      'klaviyo.com', 'omnisend.com',
      'activecampaign.com', 'drip.com',
      'convertkit.com', 'aweber.com', 'getresponse.com',
      'campaignmonitor.com', 'createsend.com',
      'sailthru.com', 'iterable.com',
      'marketo.com', 'eloqua.com', 'pardot.com',

      // Retail & E-commerce
      'amazonses.com', 'amazon.com',
      'ebay.com', 'etsy.com',
      'walmart.com', 'target.com', 'bestbuy.com',
      'macys.com', 'nordstrom.com', 'kohls.com',
      'nike.com', 'adidas.com',
      'gap.com', 'oldnavy.com', 'zara.com', 'hm.com',
      'sephora.com', 'ulta.com',
      'wayfair.com', 'overstock.com',
      'homedepot.com', 'lowes.com',
      'costco.com', 'samsclub.com',

      // Food & Delivery
      'doordash.com', 'grubhub.com', 'ubereats.com',
      'postmates.com', 'instacart.com',
      'dominos.com', 'pizzahut.com', 'papajohns.com',
      'starbucks.com', 'dunkindonuts.com', 'chipotle.com',

      // Entertainment & Media
      'netflix.com', 'hulu.com', 'disneyplus.com',
      'hbomax.com', 'peacocktv.com', 'paramountplus.com',
      'spotify.com', 'apple.com',
      'audible.com', 'kindle.com',
      'ticketmaster.com', 'stubhub.com', 'eventbrite.com',

      // Deals & Coupons
      'groupon.com', 'livingsocial.com',
      'retailmenot.com', 'slickdeals.net',
      'honey.com', 'rakuten.com',
    ],
    substrings: [
      'promo@', 'promotions@', 'marketing@',
      'deals@', 'offers@', 'sale@', 'sales@',
      'newsletter@', 'news@', 'digest@',
      'shop@', 'store@', 'order@', 'orders@',
      'rewards@', 'loyalty@', 'members@',
      '@promo.', '@marketing.', '@deals.',
      '@offers.', '@shop.', '@store.',
      'unsubscribe', // presence in from/to often indicates marketing
    ],
    headers: {
      'x-campaign': [''],
      'x-mailchimp-': [''],
      'x-sg-': [''], // SendGrid
      'x-ses-': [''], // Amazon SES (often marketing)
    },
  },
}

/**
 * Merge custom patterns with defaults
 * @param defaults - Default patterns
 * @param custom - Custom patterns from config (if provided)
 * @returns Merged patterns
 */
function mergePatterns(
  defaults: typeof CATEGORY_PATTERNS,
  custom?: CategorizationConfig
): typeof CATEGORY_PATTERNS {
  if (!custom) return defaults

  const result = { ...defaults }

  for (const category of ['social', 'forums', 'updates', 'promotions'] as const) {
    const customCat = custom[category]

    if (customCat) {
      result[category] = {
        domains: customCat.domains || defaults[category].domains,
        substrings: customCat.substrings || defaults[category].substrings,
        headers: customCat.headers || defaults[category].headers,
      }
    }
  }

  return result
}

/**
 * Categorize an email based on sender patterns and headers
 * @param from - The From header value
 * @param headers - All email headers
 * @param customPatterns - Optional custom patterns from config
 * @returns The category for the email
 */
function extractSenderDomain(fromLower: string): string {
  const angle = fromLower.match(/<[^>]*@([^>\s]+)>/)
  if (angle?.[1])
    return angle[1]

  const plain = fromLower.match(/@([^\s>,;]+)/)
  if (plain?.[1])
    return plain[1]

  return fromLower.trim()
}

function matchesDomainPattern(senderDomain: string, pattern: string): boolean {
  const p = pattern.toLowerCase()
  if (!senderDomain || !p)
    return false
  if (p.endsWith('.'))
    return senderDomain.startsWith(p) || senderDomain.includes(`.${p}`)

  return senderDomain === p || senderDomain.endsWith(`.${p}`)
}

function splitHeaderBody(raw: string): { header: string, body: string } {
  const match = raw.match(/\r?\n\r?\n/)
  if (!match || match.index === undefined)
    return { header: raw, body: '' }

  return {
    header: raw.slice(0, match.index),
    body: raw.slice(match.index + match[0].length),
  }
}

export function categorizeEmail(
  from: string,
  headers: Record<string, string>,
  customPatterns?: CategorizationConfig
): EmailCategory {
  const fromLower = from.toLowerCase()
  const senderDomain = extractSenderDomain(fromLower)
  const patterns = mergePatterns(CATEGORY_PATTERNS, customPatterns)
  const normalizedHeaders = new Map<string, string>()

  for (const [k, v] of Object.entries(headers)) {
    normalizedHeaders.set(k.toLowerCase(), v)
  }

  // Check each category's patterns
  for (const [category, categoryPatterns] of Object.entries(patterns)) {
    // Check domain patterns on domain boundaries
    for (const domain of categoryPatterns.domains) {
      if (matchesDomainPattern(senderDomain, domain)) {
        return category as EmailCategory
      }
    }

    // Check substring patterns
    for (const substring of categoryPatterns.substrings) {
      if (fromLower.includes(substring.toLowerCase())) {
        return category as EmailCategory
      }
    }

    // Check header patterns
    if (categoryPatterns.headers) {
      for (const [headerName, headerValues] of Object.entries(categoryPatterns.headers)) {
        const lowerName = headerName.toLowerCase()
        const matchedValues: string[] = []

        if (lowerName.endsWith('-')) {
          for (const [k, v] of normalizedHeaders) {
            if (k.startsWith(lowerName) && v)
              matchedValues.push(v)
          }
        }
        else {
          const val = normalizedHeaders.get(lowerName)
          if (val)
            matchedValues.push(val)
        }

        for (const headerValue of matchedValues) {
          // If headerValues is empty, presence of header is enough
          if (headerValues.length === 0 || headerValues[0] === '') {
            return category as EmailCategory
          }
          // Otherwise check if header value matches any pattern
          for (const value of headerValues) {
            if (headerValue.toLowerCase().includes(value.toLowerCase())) {
              return category as EmailCategory
            }
          }
        }
      }
    }
  }

  // Default to primary inbox if no patterns match
  return 'primary'
}

interface PendingLiteral {
  tag: string
  command: string
  args: string
  size: number
  chunks: Buffer[]
  collected: number
  mailbox?: string
  flags?: string[]
  date?: string
}

interface ImapSession {
  id: string
  socket: net.Socket
  state: 'not_authenticated' | 'authenticated' | 'selected' | 'logout'
  username?: string
  email?: string
  selectedMailbox?: string
  readOnly?: boolean
  tag?: string
  idling?: boolean
  idleTag?: string
  pendingLiteral?: PendingLiteral
  buffer: string
  rawBuffer?: Buffer
  tlsUpgraded?: boolean
  tlsUpgrading?: boolean
  processing?: Promise<void>
}

interface ImapAuthFailureRecord {
  count: number
  windowStart: number
  blockedUntil: number
}

interface EmailMessage {
  uid: number
  key: string
  size: number
  date: Date
  flags: string[]
  from?: string
  to?: string
  subject?: string
  raw?: string
}

/**
 * IMAP Server that reads emails from S3
 */
export class ImapServer {
  private config: ImapServerConfig
  private s3: S3Client
  private server?: net.Server
  private tlsServer?: tls.Server
  private sessions: Map<string, ImapSession> = new Map()
  private messageCache: Map<string, Map<string, EmailMessage[]>> = new Map() // email -> folder -> messages
  private flagsCache: Map<string, Record<string, string[]>> = new Map() // email -> {s3Key: flags[]}
  private categorizedCache: Map<string, Set<string>> = new Map() // email -> set of already-categorized S3 keys
  private tombstonesCache: Map<string, Set<string>> = new Map() // email -> set of per-user deleted shared incoming keys
  private uidMappingCache: Map<string, Record<string, number>> = new Map() // email -> {s3Key: uid}
  private nextUidCache: Map<string, number> = new Map() // email -> nextUid
  private metadataLocks: Map<string, Promise<void>> = new Map() // lowercased email -> tail promise for serialized S3 metadata writes
  private cacheTimestamp: Map<string, number> = new Map()
  private cacheOrder: Map<string, { email: string, folder: string }> = new Map()
  private uidIndexCache: Map<string, Map<number, { msg: EmailMessage, seqIdx: number }>> = new Map() // "email:FOLDER" -> uid -> {msg, seqIdx}
  private uidCounter: Map<string, Map<string, number>> = new Map() // email -> folder -> uidCounter
  private authFailures: Map<string, ImapAuthFailureRecord> = new Map()
  private cachedTlsCredentials?: { key: Buffer, cert: Buffer }
  private readonly CACHE_TTL_MS = 10000 // 10 seconds cache TTL
  private readonly MAX_CACHED_FOLDERS = 64
  private readonly MAX_CACHED_USERS = 128
  private readonly MAX_CACHED_RAW_BYTES = 2 * 1024 * 1024 // 2 MiB per message in-memory raw cache cap
  private readonly MAX_TOTAL_CACHED_RAW_BYTES = 32 * 1024 * 1024 // 32 MiB total in-memory raw cache cap
  private readonly MAX_AUTH_FAILURE_TRACKED_IPS = 4096
  private readonly S3_READ_CONCURRENCY = 8
  private readonly DEFAULT_MAX_CONNECTIONS = 500
  private readonly DEFAULT_MAX_AUTH_FAILURES = 10
  private readonly DEFAULT_AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000
  private readonly DEFAULT_AUTH_BLOCK_MS = 15 * 60 * 1000
  private readonly DUMMY_PASSWORD = Buffer.from('stacks-imap-dummy-constant-time-secret-padding', 'utf-8')

  constructor(config: ImapServerConfig) {
    this.config = {
      port: 143,
      sslPort: 993,
      host: '0.0.0.0',
      prefix: 'incoming/',
      ...config,
    }
    this.s3 = new S3Client(config.region || 'us-east-1')
  }

  /**
   * Start the IMAP server
   */
  async start(): Promise<void> {
    // Start plain IMAP server
    this.server = net.createServer((socket) => {
      this.handleConnection(socket)
    })

    this.server.listen(this.config.port, this.config.host, () => {
      console.log(`IMAP server listening on ${this.config.host}:${this.config.port}`)
    })

    // Start TLS IMAP server if certificates provided
    if (this.config.tls?.key && this.config.tls?.cert) {
      const creds = this.getTlsCredentials()
      const tlsOptions: tls.TlsOptions = {
        key: creds.key,
        cert: creds.cert,
      }

      this.tlsServer = tls.createServer(tlsOptions, (socket) => {
        this.handleConnection(socket)
      })

      this.tlsServer.listen(this.config.sslPort, this.config.host, () => {
        console.log(`IMAPS server listening on ${this.config.host}:${this.config.sslPort}`)
      })
    }
  }

  /**
   * Stop the IMAP server
   */
  async stop(): Promise<void> {
    if (this.server) {
      this.server.close()
    }

    if (this.tlsServer) {
      this.tlsServer.close()
    }

    for (const session of this.sessions.values()) {
      session.socket.destroy()
    }

    this.sessions.clear()
  }

  private readonly MAX_COMMAND_LINE_BYTES = 16 * 1024 // 16 KiB max command line
  private readonly MAX_APPEND_LITERAL_BYTES = 25 * 1024 * 1024 // 25 MiB max message literal

  private getTlsCredentials(): { key: Buffer, cert: Buffer } {
    if (!this.cachedTlsCredentials) {
      if (!this.config.tls?.key || !this.config.tls?.cert)
        throw new Error('TLS credentials not configured')

      this.cachedTlsCredentials = {
        key: fs.readFileSync(this.config.tls.key),
        cert: fs.readFileSync(this.config.tls.cert),
      }
    }
    return this.cachedTlsCredentials
  }

  private folderCacheKey(email: string, folder: string): string {
    return `${email.toLowerCase()}:${folder.toUpperCase()}`
  }

  private async withUserMetadataLock<T>(email: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = email.toLowerCase()
    const prev = this.metadataLocks.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const next = prev.catch(() => {}).then(() => gate)
    this.metadataLocks.set(lockKey, next)
    await prev.catch(() => {})
    try {
      return await fn()
    }
    finally {
      release()

      if (this.metadataLocks.get(lockKey) === next) {
        this.metadataLocks.delete(lockKey)
      }
    }
  }

  private async listAllObjectsForPrefix(prefix: string): Promise<Array<{ Key?: string, Size?: number, LastModified?: Date | string }>> {
    const s3Any = this.s3 as unknown as {
      listAllObjects?: (opts: { bucket: string, prefix?: string, maxKeys?: number }) => Promise<Array<{ Key?: string, Size?: number, LastModified?: Date | string }>>
      list: (opts: { bucket: string, prefix?: string, maxKeys?: number }) => Promise<Array<{ Key?: string, Size?: number, LastModified?: Date | string }>>
    }
    if (typeof s3Any.listAllObjects === 'function') {
      return s3Any.listAllObjects({
        bucket: this.config.bucket,
        prefix,
        maxKeys: 1000,
      })
    }
    return s3Any.list({
      bucket: this.config.bucket,
      prefix,
      maxKeys: 1000,
    })
  }

  private isSharedIncomingKey(key: string): boolean {
    const sharedPrefix = this.config.prefix || 'incoming/'
    return key.startsWith(sharedPrefix)
  }

  private async deleteOrTombstoneKey(email: string, key: string): Promise<void> {
    if (this.isSharedIncomingKey(key)) {
      await this.withUserMetadataLock(email, async () => {
        const tombstones = await this.loadTombstones(email)
        tombstones.add(key)
        await this.saveTombstonesLocked(email)
      })
      return
    }

    await this.s3.deleteObject(this.config.bucket, key)
  }

  private isValidImapTag(tag: string): boolean {
    // RFC 3501 tag = 1*<any ASTRING-CHAR except "+"> (no whitespace, CTLs, parens, quotes, wildcards, braces, backslash, +)
    return tag.length > 0 && tag.length <= 64 && /^[A-Za-z0-9!#$%&',\-./:;<=>?@^_`|~]+$/.test(tag)
  }

  private isValidImapFlag(flag: string): boolean {
    return flag.length > 0 && flag.length <= 64 && /^\\?[A-Za-z0-9$!#&',\-./:;<=>?@^_`|~]+$/.test(flag)
  }

  private isValidMailboxName(mailbox: string): boolean {
    return mailbox.length > 0 && !/[\x00-\x1F\x7F]/.test(mailbox)
  }

  private sanitizeImapQuoted(value: string): string {
    return value.replace(/[\x00-\x1F\x7F]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  }

  private isAuthenticated(session: ImapSession): session is ImapSession & { email: string } {
    return (session.state === 'authenticated' || session.state === 'selected') && Boolean(session.email)
  }

  private isSelected(session: ImapSession): session is ImapSession & { email: string, selectedMailbox: string } {
    return session.state === 'selected' && Boolean(session.email) && Boolean(session.selectedMailbox)
  }

  private getClientIp(session: ImapSession): string {
    return session.socket?.remoteAddress || 'unknown'
  }

  private isAuthRateLimited(ip: string): boolean {
    const rec = this.authFailures.get(ip)
    if (!rec) return false

    const now = Date.now()
    if (rec.blockedUntil > now) return true

    const windowMs = this.config.authFailureWindowMs ?? this.DEFAULT_AUTH_FAILURE_WINDOW_MS

    if (now - rec.windowStart > windowMs) {
      this.authFailures.delete(ip)
    }

    return false
  }

  private recordAuthFailure(ip: string): void {
    const now = Date.now()
    const windowMs = this.config.authFailureWindowMs ?? this.DEFAULT_AUTH_FAILURE_WINDOW_MS
    const maxFailures = this.config.maxAuthFailures ?? this.DEFAULT_MAX_AUTH_FAILURES
    const blockMs = this.config.authBlockMs ?? this.DEFAULT_AUTH_BLOCK_MS

    let rec = this.authFailures.get(ip)

    if (!rec || now - rec.windowStart > windowMs) {
      rec = { count: 1, windowStart: now, blockedUntil: 0 }
    }
    else {
      rec.count += 1
    }

    if (rec.count >= maxFailures) {
      rec.blockedUntil = now + blockMs
    }

    this.authFailures.delete(ip)
    this.authFailures.set(ip, rec)

    while (this.authFailures.size > this.MAX_AUTH_FAILURE_TRACKED_IPS) {
      const oldestKey = this.authFailures.keys().next().value
      if (oldestKey === undefined) break

      this.authFailures.delete(oldestKey)
    }
  }

  private clearAuthFailures(ip: string): void {
    this.authFailures.delete(ip)
  }

  private setBoundedUserCache<V>(cache: Map<string, V>, email: string, value: V): void {
    cache.delete(email)
    cache.set(email, value)

    while (cache.size > this.MAX_CACHED_USERS) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break

      cache.delete(oldest)
    }
  }

  private async mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    if (items.length === 0) return []
    const results: R[] = Array.from({ length: items.length })
    let nextIdx = 0
    const workerCount = Math.min(Math.max(1, limit), items.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++
        if (idx >= items.length) return

        results[idx] = await fn(items[idx]!)
      }
    })
    await Promise.all(workers)
    return results
  }

  private constantTimeEqualUtf8(expected: Buffer, actual: Buffer): boolean {
    const maxLen = Math.max(expected.length, actual.length, 1)

    if (expected.length === actual.length && expected.length > 0) {
      return crypto.timingSafeEqual(expected, actual)
    }

    const a = Buffer.alloc(maxLen)
    const b = Buffer.alloc(maxLen)
    a.set(expected)
    b.set(actual)
    crypto.timingSafeEqual(a, b)
    return expected.length === 0 && actual.length === 0
  }

  /**
   * Handle new connection
   */
  private handleConnection(socket: net.Socket): void {
    const maxConnections = this.config.maxConnections ?? this.DEFAULT_MAX_CONNECTIONS

    if (this.sessions.size >= maxConnections) {
      if (!socket.destroyed) {
        socket.write('* BYE Too many connections\r\n')
        socket.end()
      }

      return
    }

    const sessionId = crypto.randomUUID()
    const session: ImapSession = {
      id: sessionId,
      socket,
      state: 'not_authenticated',
      buffer: '',
      rawBuffer: Buffer.alloc(0),
      tlsUpgraded: socket instanceof tls.TLSSocket,
    }

    this.sessions.set(sessionId, session)

    // Advertise LOGINDISABLED whenever TLS is not active and insecure auth is not explicitly opted in
    const canLogin = Boolean(session.tlsUpgraded || this.config.allowInsecureAuth)
    const greetingCaps = canLogin
      ? 'IMAP4rev1 AUTH=PLAIN'
      : (this.config.tls?.key ? 'IMAP4rev1 STARTTLS LOGINDISABLED' : 'IMAP4rev1 LOGINDISABLED')
    this.send(session, `* OK [CAPABILITY ${greetingCaps}] ${this.config.domain} IMAP4rev1 ready`)

    this.attachSocketListeners(session, socket)
  }

  private attachSocketListeners(session: ImapSession, socket: net.Socket): void {
    socket.setTimeout(30 * 60 * 1000)
    socket.on('timeout', () => {
      if (session.socket === socket) {
        this.send(session, '* BYE Autologout; idle for too long')
        socket.end()
      }
    })

    socket.on('data', (data) => {
      const chunk = typeof data === 'string' ? Buffer.from(data) : data
      // Pause socket while handling chunk asynchronously to enforce backpressure
      socket.pause()
      session.processing = (session.processing ?? Promise.resolve())
        .then(() => this.handleSocketData(session, socket, chunk))
        .catch((err) => {
          console.error(`Error processing socket data: ${err}`)
          if (session.socket === socket && !socket.destroyed)
            this.send(session, '* BAD Internal server error')
        })
        .finally(() => {
          if (session.socket === socket && !socket.destroyed)
            socket.resume()
        })
    })

    socket.on('close', () => {
      if (session.socket === socket)
        this.sessions.delete(session.id)
    })

    socket.on('error', (err) => {
      console.error(`Socket error: ${err}`)
      if (session.socket === socket)
        this.sessions.delete(session.id)
    })
  }

  /**
   * Process incoming socket data serially using Buffer-based framing so split
   * multi-byte UTF-8 sequences and binary APPEND literals are never corrupted.
   */
  private async handleSocketData(session: ImapSession, socket: net.Socket, initialChunk: Buffer): Promise<void> {
    if (session.socket !== socket || socket.destroyed)
      return

    let buf: Buffer = session.rawBuffer && session.rawBuffer.length > 0
      ? Buffer.concat([session.rawBuffer, initialChunk])
      : (session.buffer.length > 0 ? Buffer.concat([Buffer.from(session.buffer, 'utf8'), initialChunk]) : initialChunk)
    session.rawBuffer = Buffer.alloc(0)
    session.buffer = ''

    while (buf.length > 0) {
      if (session.socket !== socket || socket.destroyed)
        return

      if (session.pendingLiteral) {
        const pending = session.pendingLiteral
        const bytesToRead = Math.min(buf.length, pending.size - pending.collected)

        if (bytesToRead > 0) {
          pending.chunks.push(Buffer.from(buf.subarray(0, bytesToRead)))
          pending.collected += bytesToRead
          buf = buf.subarray(bytesToRead)
        }

        if (pending.collected >= pending.size) {
          session.pendingLiteral = undefined
          // Consume the command-terminating CRLF immediately following the literal if present
          if (buf.length >= 2 && buf[0] === 0x0D && buf[1] === 0x0A) {
            buf = buf.subarray(2)
          }

          try {
            await this.completeAppend(session, pending)
          }
          catch (err) {
            console.error(`Error completing APPEND: ${err}`)
            this.send(session, `${pending.tag} NO APPEND failed: ${err}`)
          }
          continue
        }

        session.rawBuffer = buf
        return
      }

      const lineEnd = buf.indexOf('\r\n')

      if (lineEnd === -1) {
        if (buf.length > this.MAX_COMMAND_LINE_BYTES) {
          this.send(session, '* BAD Command line too long')
          socket.destroy()
          return
        }
        // Reject bare LF or bare CR (other than a single trailing CR awaiting LF)
        if (buf.includes(0x0A) || buf.includes(0x00)) {
          this.send(session, '* BAD Bare LF or NUL not allowed in command')
          socket.destroy()
          return
        }

        const crIdx = buf.indexOf(0x0D)

        if (crIdx !== -1 && crIdx < buf.length - 1) {
          this.send(session, '* BAD Bare CR not allowed in command')
          socket.destroy()
          return
        }

        session.rawBuffer = buf
        return
      }

      if (lineEnd > this.MAX_COMMAND_LINE_BYTES) {
        this.send(session, '* BAD Command line too long')
        socket.destroy()
        return
      }

      const lineBytes = buf.subarray(0, lineEnd)
      buf = buf.subarray(lineEnd + 2)

      if (lineBytes.includes(0x0D) || lineBytes.includes(0x0A) || lineBytes.includes(0x00)) {
        this.send(session, '* BAD Bare CR, LF, or NUL not allowed in command')
        socket.destroy()
        return
      }

      const line = lineBytes.toString('utf8')

      try {
        await this.processCommand(session, line)
      }
      catch (err) {
        console.error(`Error processing command: ${err}`)
        this.send(session, `* BAD Internal server error`)
      }

      if (session.socket !== socket || socket.destroyed)
        return
    }
  }

  /**
   * Send response to client
   */
  private send(session: ImapSession, message: string): void {
    if (!session.socket || session.socket.destroyed || !session.socket.writable)
      return

    try {
      session.socket.write(`${message}\r\n`)
    }
    catch {
      // Ignore write errors on closing sockets
    }
  }

  /**
   * Process IMAP command
   */
  private async processCommand(session: ImapSession, line: string): Promise<void> {
    // Log command for debugging with credentials redacted
    const redactedLine = /^(\S+)\s+(LOGIN|AUTHENTICATE)\b/i.test(line)
      ? line.replace(/^(\S+\s+(?:LOGIN|AUTHENTICATE))(?:\s+.*)?$/i, '$1 [REDACTED]')
      : line
    console.log(`IMAP CMD [${session.username || 'unauth'}]: ${redactedLine}`)

    // Handle DONE command (ends IDLE state) - no tag required
    if (line.toUpperCase() === 'DONE') {
      if (session.idling && session.idleTag) {
        session.idling = false
        this.send(session, `${session.idleTag} OK IDLE terminated`)
        session.idleTag = undefined
      }

      return
    }

    // Parse: TAG COMMAND [ARGS...]
    const match = line.match(/^(\S+)\s+(\S+)(?:\s+(.*))?$/)

    if (!match) {
      this.send(session, '* BAD Invalid command')
      return
    }

    const [, tag = '', command = '', args] = match

    if (!this.isValidImapTag(tag)) {
      this.send(session, '* BAD Invalid command tag')
      return
    }

    const cmd = command.toUpperCase()

    switch (cmd) {
      case 'CAPABILITY':
        await this.handleCapability(session, tag)
        break
      case 'NOOP':
        await this.handleNoop(session, tag)
        break
      case 'LOGOUT':
        await this.handleLogout(session, tag)
        break
      case 'LOGIN':
        await this.handleLogin(session, tag, args || '')
        break
      case 'AUTHENTICATE':
        await this.handleAuthenticate(session, tag, args || '')
        break
      case 'SELECT':
        await this.handleSelect(session, tag, args || '')
        break
      case 'EXAMINE':
        await this.handleExamine(session, tag, args || '')
        break
      case 'LIST':
        await this.handleList(session, tag, args || '')
        break
      case 'LSUB':
        await this.handleLsub(session, tag, args || '')
        break
      case 'STATUS':
        await this.handleStatus(session, tag, args || '')
        break
      case 'FETCH':
        await this.handleFetch(session, tag, args || '')
        break
      case 'UID':
        await this.handleUid(session, tag, args || '')
        break
      case 'SEARCH':
        await this.handleSearch(session, tag, args || '')
        break
      case 'CLOSE':
        await this.handleClose(session, tag)
        break
      case 'UNSELECT':
        await this.handleUnselect(session, tag)
        break
      case 'EXPUNGE':
        await this.handleExpunge(session, tag)
        break
      case 'STORE':
        await this.handleStore(session, tag, args || '')
        break
      case 'COPY':
        await this.handleCopy(session, tag, args || '')
        break
      case 'IDLE':
        await this.handleIdle(session, tag)
        break
      case 'STARTTLS':
        await this.handleStartTls(session, tag)
        break
      case 'NAMESPACE':
        await this.handleNamespace(session, tag)
        break
      case 'XLIST':
        // XLIST is deprecated Gmail extension but some clients use it
        await this.handleXlist(session, tag, args || '')
        break
      case 'CREATE':
        await this.handleCreate(session, tag, args || '')
        break
      case 'DELETE':
        await this.handleDelete(session, tag, args || '')
        break
      case 'SUBSCRIBE':
        await this.handleSubscribe(session, tag, args || '')
        break
      case 'UNSUBSCRIBE':
        await this.handleUnsubscribe(session, tag, args || '')
        break
      case 'RENAME':
        await this.handleRename(session, tag, args || '')
        break
      case 'APPEND':
        await this.handleAppend(session, tag, args || '')
        break
      case 'CHECK':
        await this.handleCheck(session, tag)
        break
      case 'MOVE':
        await this.handleMove(session, tag, args || '')
        break
      default:
        this.send(session, `${tag} BAD Unknown command ${cmd}`)
    }
  }

  /**
   * Handle CAPABILITY command
   */
  private async handleCapability(session: ImapSession, tag: string): Promise<void> {
    const capabilities = ['IMAP4rev1']
    const canLogin = Boolean(session.tlsUpgraded || this.config.allowInsecureAuth)

    if (!canLogin) {
      if (this.config.tls?.key && !session.tlsUpgraded) {
        capabilities.push('STARTTLS')
      }

      capabilities.push('LOGINDISABLED')
    }
    else {
      capabilities.push('AUTH=PLAIN', 'AUTH=LOGIN')
    }

    capabilities.push(
      'IDLE',
      'NAMESPACE',
      'UIDPLUS',
      'UNSELECT',
      'CHILDREN',
      'SPECIAL-USE',
      'MOVE',
    )
    this.send(session, `* CAPABILITY ${capabilities.join(' ')}`)
    this.send(session, `${tag} OK CAPABILITY completed`)
  }

  /**
   * Handle LOGOUT command
   */
  private async handleLogout(session: ImapSession, tag: string): Promise<void> {
    this.send(session, `* BYE ${this.config.domain} IMAP4rev1 server logging out`)
    this.send(session, `${tag} OK LOGOUT completed`)
    session.state = 'logout'
    session.socket.end()
  }

  /**
   * Handle LOGIN command
   */
  private async handleLogin(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!session.tlsUpgraded && !this.config.allowInsecureAuth) {
      this.send(session, `${tag} NO [PRIVACYREQUIRED] STARTTLS required before LOGIN`)
      return
    }

    const clientIp = this.getClientIp(session)

    if (this.isAuthRateLimited(clientIp)) {
      this.send(session, `${tag} NO [AUTHENTICATIONFAILED] Too many failed login attempts; try again later`)
      return
    }

    // Parse IMAP LOGIN username password (supports quoted strings with spaces and escaped characters)
    const tokenPattern = /"((?:\\.|[^"\\])*)"|([^\s"]+)/g
    const tokens: string[] = []
    let m: RegExpExecArray | null

    while ((m = tokenPattern.exec(args)) !== null) {
      const value = m[1] !== undefined
        ? m[1].replace(/\\(["\\])/g, '$1')
        : (m[2] ?? '')
      tokens.push(value)
    }

    if (tokens.length !== 2) {
      this.send(session, `${tag} BAD Invalid LOGIN syntax`)
      return
    }

    const [username = '', password = ''] = tokens
    const user = Object.hasOwn(this.config.users, username) ? this.config.users[username] : undefined

    // Constant-time comparison even when username does not exist to prevent timing enumeration
    const expected = user ? Buffer.from(user.password, 'utf8') : this.DUMMY_PASSWORD
    const actual = Buffer.from(password, 'utf8')
    const equal = this.constantTimeEqualUtf8(expected, actual)
    const passwordsMatch = Boolean(user && equal)

    if (!user || !passwordsMatch) {
      this.recordAuthFailure(clientIp)
      this.send(session, `${tag} NO LOGIN failed`)
      return
    }

    this.clearAuthFailures(clientIp)
    session.username = username
    session.email = user.email
    session.state = 'authenticated'
    this.send(session, `${tag} OK LOGIN completed`)
  }

  /**
   * Handle AUTHENTICATE command
   */
  private async handleAuthenticate(session: ImapSession, tag: string, args: string): Promise<void> {
    // For simplicity, reject AUTHENTICATE and require LOGIN
    this.send(session, `${tag} NO Use LOGIN command`)
  }

  /**
   * Handle SELECT command
   */
  private async handleSelect(session: ImapSession, tag: string, args: string): Promise<void> {
    await this.selectMailbox(session, tag, args, false)
  }

  /**
   * Handle EXAMINE command (read-only SELECT)
   */
  private async handleExamine(session: ImapSession, tag: string, args: string): Promise<void> {
    await this.selectMailbox(session, tag, args, true)
  }

  private async selectMailbox(session: ImapSession, tag: string, args: string, readOnly: boolean): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    // Parse mailbox name (might be quoted)
    const rawMailbox = args.replace(/^"(.*)"$/, '$1')

    if (!this.isValidMailboxName(rawMailbox)) {
      this.send(session, `${tag} BAD Invalid mailbox name`)
      return
    }

    const mailbox = rawMailbox.toUpperCase()

    session.selectedMailbox = mailbox
    session.readOnly = readOnly
    session.state = 'selected'

    // Load messages from S3 for this folder (force refresh on SELECT/EXAMINE)
    await this.loadMessages(session, true)
    const messages = this.getMessagesForFolder(session.email || '', mailbox)

    const exists = messages.length
    const recent = 0
    const unseenIdx = messages.findIndex(m => !m.flags.includes('\\Seen'))
    const unseen = unseenIdx >= 0 ? unseenIdx + 1 : 0
    const uidnext = Math.max(
      this.getUidCounterForFolder(session.email || '', mailbox) + 1,
      this.nextUidCache.get(session.email || '') ?? 1,
    )
    const uidvalidity = this.getUidValidity(session.email || '')

    this.send(session, `* ${exists} EXISTS`)
    this.send(session, `* ${recent} RECENT`)

    if (unseen > 0) {
      this.send(session, `* OK [UNSEEN ${unseen}] First unseen message`)
    }

    this.send(session, `* OK [UIDVALIDITY ${uidvalidity}]`)
    this.send(session, `* OK [UIDNEXT ${uidnext}]`)
    this.send(session, `* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)`)

    if (readOnly) {
      this.send(session, `* OK [PERMANENTFLAGS ()]`)
      this.send(session, `${tag} OK [READ-ONLY] EXAMINE completed`)
    }
    else {
      this.send(session, `* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)]`)
      this.send(session, `${tag} OK [READ-WRITE] SELECT completed`)
    }
  }

  /**
   * Handle NOOP command - check for new messages
   */
  private async handleNoop(session: ImapSession, tag: string): Promise<void> {
    if (session.state === 'selected' && session.selectedMailbox === 'INBOX') {
      // Get old message count
      const oldMessages = this.getMessagesForFolder(session.email || '', session.selectedMailbox)
      const oldCount = oldMessages.length

      // Force refresh to check for new messages
      await this.loadMessages(session, true)
      const newMessages = this.getMessagesForFolder(session.email || '', session.selectedMailbox)
      const newCount = newMessages.length

      // Notify client of changes
      if (newCount !== oldCount) {
        this.send(session, `* ${newCount} EXISTS`)
        // RECENT is always 0 - we don't track session-level \Recent flags
        this.send(session, `* 0 RECENT`)
      }
    }

    this.send(session, `${tag} OK NOOP completed`)
  }

  /**
   * Handle CHECK command - request a checkpoint/sync
   */
  private async handleCheck(session: ImapSession, tag: string): Promise<void> {
    // CHECK requests a checkpoint, we use it to refresh the cache
    if (session.state === 'selected') {
      await this.loadMessages(session, true)
      const messages = this.getMessagesForFolder(session.email || '', session.selectedMailbox || 'INBOX')
      this.send(session, `* ${messages.length} EXISTS`)
    }

    this.send(session, `${tag} OK CHECK completed`)
  }

  /**
   * Handle LIST command
   */
  private async handleList(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    // Parse reference and pattern
    const match = args.match(/^"?([^"]*)"?\s+"?([^"]*)"?$/)

    if (!match) {
      this.send(session, `${tag} BAD Invalid LIST syntax`)
      return
    }

    const [, reference = '', pattern = ''] = match

    // Return standard mailboxes with SPECIAL-USE attributes
    // These attributes help email clients identify folder purposes
    if (pattern === '*' || pattern === '%' || pattern === '') {
      // INBOX - main inbox
      this.send(session, `* LIST (\\HasNoChildren) "/" "INBOX"`)
      // Sent - sent messages
      this.send(session, `* LIST (\\HasNoChildren \\Sent) "/" "Sent"`)
      // Drafts - draft messages
      this.send(session, `* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"`)
      // Trash - deleted messages
      this.send(session, `* LIST (\\HasNoChildren \\Trash) "/" "Trash"`)
      // Junk/Spam - spam messages
      this.send(session, `* LIST (\\HasNoChildren \\Junk) "/" "Junk"`)
      // Archive - archived messages
      this.send(session, `* LIST (\\HasNoChildren \\Archive) "/" "Archive"`)
      // All Mail - all messages (Gmail-style)
      this.send(session, `* LIST (\\HasNoChildren \\All) "/" "All Mail"`)
      // Starred - flagged/important messages (virtual folder)
      this.send(session, `* LIST (\\HasNoChildren \\Flagged) "/" "Starred"`)
      // Important - high priority messages (virtual folder)
      this.send(session, `* LIST (\\HasNoChildren \\Important) "/" "Important"`)

      // Gmail-style Categories (real folders with S3 storage)
      this.send(session, `* LIST (\\HasNoChildren) "/" "Social"`)
      this.send(session, `* LIST (\\HasNoChildren) "/" "Forums"`)
      this.send(session, `* LIST (\\HasNoChildren) "/" "Updates"`)
      this.send(session, `* LIST (\\HasNoChildren) "/" "Promotions"`)
    }
    else if (pattern.toUpperCase() === 'INBOX') {
      this.send(session, `* LIST (\\HasNoChildren) "/" "INBOX"`)
    }
    else {
      // Check for specific folder patterns
      const upperPattern = pattern.toUpperCase()

      if (upperPattern === 'SENT' || upperPattern === '*SENT*') {
        this.send(session, `* LIST (\\HasNoChildren \\Sent) "/" "Sent"`)
      }

      if (upperPattern === 'DRAFTS' || upperPattern === '*DRAFT*') {
        this.send(session, `* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"`)
      }

      if (upperPattern === 'TRASH' || upperPattern === '*TRASH*') {
        this.send(session, `* LIST (\\HasNoChildren \\Trash) "/" "Trash"`)
      }

      if (upperPattern === 'JUNK' || upperPattern === 'SPAM' || upperPattern === '*JUNK*' || upperPattern === '*SPAM*') {
        this.send(session, `* LIST (\\HasNoChildren \\Junk) "/" "Junk"`)
      }

      if (upperPattern === 'ARCHIVE' || upperPattern === '*ARCHIVE*') {
        this.send(session, `* LIST (\\HasNoChildren \\Archive) "/" "Archive"`)
      }
    }

    this.send(session, `${tag} OK LIST completed`)
  }

  /**
   * Handle LSUB command (subscribed folders)
   */
  private async handleLsub(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    // Parse reference and pattern
    const match = args.match(/^"?([^"]*)"?\s+"?([^"]*)"?$/)

    if (!match) {
      this.send(session, `${tag} BAD Invalid LSUB syntax`)
      return
    }

    const [, reference = '', pattern = ''] = match

    // Return all folders as subscribed
    if (pattern === '*' || pattern === '%' || pattern === '') {
      this.send(session, `* LSUB (\\HasNoChildren) "/" "INBOX"`)
      this.send(session, `* LSUB (\\HasNoChildren \\Sent) "/" "Sent"`)
      this.send(session, `* LSUB (\\HasNoChildren \\Drafts) "/" "Drafts"`)
      this.send(session, `* LSUB (\\HasNoChildren \\Trash) "/" "Trash"`)
      this.send(session, `* LSUB (\\HasNoChildren \\Junk) "/" "Junk"`)
      this.send(session, `* LSUB (\\HasNoChildren \\Archive) "/" "Archive"`)
      this.send(session, `* LSUB (\\HasNoChildren \\All) "/" "All Mail"`)
    }
    else if (pattern.toUpperCase() === 'INBOX') {
      this.send(session, `* LSUB (\\HasNoChildren) "/" "INBOX"`)
    }

    this.send(session, `${tag} OK LSUB completed`)
  }

  /**
   * Handle STATUS command
   */
  private async handleStatus(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    const match = args.match(/^"?([^"]+)"?\s+\(([^)]+)\)$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid STATUS syntax`)
      return
    }

    const [, mailbox = '', itemsStr = ''] = match

    if (!this.isValidMailboxName(mailbox)) {
      this.send(session, `${tag} BAD Invalid mailbox name`)
      return
    }

    // Load messages for the requested mailbox
    await this.loadMessagesForFolder(session, mailbox)
    const messages = this.getMessagesForFolder(session.email || '', mailbox) || []
    const items = itemsStr.toUpperCase().split(/\s+/)
    const results: string[] = []

    for (const item of items) {
      switch (item) {
        case 'MESSAGES':
          results.push(`MESSAGES ${messages.length}`)
          break
        case 'RECENT':
          // RECENT is always 0 - we don't track session-level \Recent flags per RFC 3501
          results.push(`RECENT 0`)
          break
        case 'UIDNEXT':
          results.push(`UIDNEXT ${Math.max(this.getUidCounterForFolder(session.email || '', mailbox) + 1, this.nextUidCache.get(session.email || '') ?? 1)}`)
          break
        case 'UIDVALIDITY':
          results.push(`UIDVALIDITY ${this.getUidValidity(session.email || '')}`)
          break
        case 'UNSEEN':
          results.push(`UNSEEN ${messages.filter(m => !m.flags.includes('\\Seen')).length}`)
          break
      }
    }

    this.send(session, `* STATUS "${this.sanitizeImapQuoted(mailbox)}" (${results.join(' ')})`)
    this.send(session, `${tag} OK STATUS completed`)
  }

  /**
   * Handle FETCH command
   */
  private async handleFetch(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    // Parse sequence set and items
    const match = args.match(/^(\S+)\s+(.+)$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid FETCH syntax`)
      return
    }

    const [, sequenceSet = '', itemsStr = ''] = match
    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email || '', folder)
    const indices = this.parseSequenceSet(sequenceSet, messages.length)

    for (const idx of indices) {
      const msg = messages[idx - 1] // 1-indexed
      if (!msg)
        continue

      const fetchData = await this.buildFetchResponse(session, msg, idx, itemsStr)
      this.send(session, `* ${idx} FETCH ${fetchData}`)
    }

    this.send(session, `${tag} OK FETCH completed`)
  }

  /**
   * Handle UID command (UID FETCH, UID SEARCH, etc.)
   */
  private async handleUid(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    const match = args.match(/^(\S+)\s+(.+)$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid UID syntax`)
      return
    }

    const [, subCommand = '', subArgs = ''] = match

    switch (subCommand.toUpperCase()) {
      case 'FETCH':
        await this.handleUidFetch(session, tag, subArgs)
        break
      case 'SEARCH':
        await this.handleUidSearch(session, tag, subArgs)
        break
      case 'STORE':
        await this.handleUidStore(session, tag, subArgs)
        break
      case 'COPY':
        await this.handleUidCopy(session, tag, subArgs)
        break
      case 'MOVE':
        await this.handleUidMove(session, tag, subArgs)
        break
      case 'EXPUNGE':
        await this.handleUidExpunge(session, tag, subArgs)
        break
      default:
        this.send(session, `${tag} BAD Unknown UID command`)
    }
  }

  /**
   * Handle UID FETCH
   */
  private async handleUidFetch(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    const match = args.match(/^(\S+)\s+(.+)$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid UID FETCH syntax`)
      return
    }

    const [, uidSet = '', itemsStr = ''] = match
    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, folder)
    const uidIndex = this.getUidIndexForFolder(session.email, folder, messages)

    // Parse UID set against existing message UIDs (never allocate 1..maxUid)
    const existingUids = messages.map(m => m.uid)
    const maxUid = existingUids.length > 0 ? existingUids[existingUids.length - 1]! : 0
    const uids = this.parseSequenceSet(uidSet, maxUid, existingUids)

    for (const uid of uids) {
      const entry = uidIndex.get(uid)
      if (!entry)
        continue

      const fetchData = await this.buildFetchResponse(session, entry.msg, entry.seqIdx + 1, itemsStr, true)
      this.send(session, `* ${entry.seqIdx + 1} FETCH ${fetchData}`)
    }

    this.send(session, `${tag} OK UID FETCH completed`)
  }

  /**
   * Handle SEARCH command (RFC 3501 criteria evaluation)
   */
  private async handleSearch(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, folder)
    const results = this.executeSearch(messages, args, false)

    if (results.length === 0) {
      this.send(session, '* SEARCH')
    }
    else {
      this.send(session, `* SEARCH ${results.join(' ')}`)
    }

    this.send(session, `${tag} OK SEARCH completed`)
  }

  /**
   * Handle UID SEARCH (RFC 3501 criteria evaluation)
   */
  private async handleUidSearch(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, folder)
    const results = this.executeSearch(messages, args, true)

    if (results.length === 0) {
      this.send(session, '* SEARCH')
    }
    else {
      this.send(session, `* SEARCH ${results.join(' ')}`)
    }

    this.send(session, `${tag} OK UID SEARCH completed`)
  }

  /**
   * Tokenize an IMAP SEARCH argument string into atoms, quoted strings, and parentheses.
   */
  private tokenizeSearchArgs(args: string): string[] {
    const tokens: string[] = []
    let i = 0

    while (i < args.length) {
      const ch = args[i]!

      if (/\s/.test(ch)) {
        i++
        continue
      }

      if (ch === '(' || ch === ')') {
        tokens.push(ch)
        i++
        continue
      }

      if (ch === '"') {
        let val = ''
        i++

        while (i < args.length) {
          if (args[i] === '\\' && i + 1 < args.length) {
            val += args[i + 1]
            i += 2
          }
          else if (args[i] === '"') {
            i++
            break
          }
          else {
            val += args[i]
            i++
          }
        }

        tokens.push(val)
        continue
      }

      let start = i

      while (i < args.length && !/[\s()]/.test(args[i]!)) {
        i++
      }

      tokens.push(args.slice(start, i))
    }

    return tokens
  }

  /**
   * Parse an IMAP search date (DD-Mon-YYYY) into a UTC midnight day timestamp.
   */
  private parseImapSearchDate(dateStr: string): number | null {
    const match = dateStr.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/)
    if (!match) return null

    const months: Record<string, number> = {
      jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
      jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
    }
    const day = Number.parseInt(match[1]!, 10)
    const month = months[match[2]!.toLowerCase()]
    const year = Number.parseInt(match[3]!, 10)
    if (month === undefined || day < 1 || day > 31) return null

    return Date.UTC(year, month, day)
  }

  private toUtcDayTimestamp(date: Date): number {
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  }

  /**
   * Evaluate RFC 3501 SEARCH criteria across messages.
   */
  private executeSearch(messages: EmailMessage[], args: string, returnUids: boolean): number[] {
    const tokens = this.tokenizeSearchArgs(args.trim())
    const existingUids = messages.map(m => m.uid)
    const maxUid = existingUids.length > 0 ? existingUids[existingUids.length - 1]! : 0

    type Predicate = (msg: EmailMessage, seqNum: number) => boolean

    let pos = 0
    // Optional CHARSET <charset> prefix per RFC 3501 §6.4.4
    if (tokens.length >= 2 && tokens[0]!.toUpperCase() === 'CHARSET') {
      pos = 2
    }

    const parseOne = (): Predicate => {
      if (pos >= tokens.length) return () => true

      const rawToken = tokens[pos++]!

      if (rawToken === '(') {
        const inner: Predicate[] = []

        while (pos < tokens.length && tokens[pos] !== ')') {
          inner.push(parseOne())
        }

        if (pos < tokens.length && tokens[pos] === ')') pos++
        return (msg, seq) => inner.every(fn => fn(msg, seq))
      }

      const key = rawToken.toUpperCase()
      const hasFlag = (msg: EmailMessage, flag: string) =>
        msg.flags.some(f => f.toLowerCase() === flag.toLowerCase())

      switch (key) {
        case 'ALL':
          return () => true
        case 'SEEN':
          return msg => hasFlag(msg, '\\Seen')
        case 'UNSEEN':
          return msg => !hasFlag(msg, '\\Seen')
        case 'FLAGGED':
          return msg => hasFlag(msg, '\\Flagged')
        case 'UNFLAGGED':
          return msg => !hasFlag(msg, '\\Flagged')
        case 'DELETED':
          return msg => hasFlag(msg, '\\Deleted')
        case 'UNDELETED':
          return msg => !hasFlag(msg, '\\Deleted')
        case 'ANSWERED':
          return msg => hasFlag(msg, '\\Answered')
        case 'UNANSWERED':
          return msg => !hasFlag(msg, '\\Answered')
        case 'DRAFT':
          return msg => hasFlag(msg, '\\Draft')
        case 'UNDRAFT':
          return msg => !hasFlag(msg, '\\Draft')
        case 'RECENT':
          return msg => hasFlag(msg, '\\Recent')
        case 'NEW':
          return msg => hasFlag(msg, '\\Recent') && !hasFlag(msg, '\\Seen')
        case 'OLD':
          return msg => !hasFlag(msg, '\\Recent')
        case 'NOT': {
          const inner = parseOne()
          return (msg, seq) => !inner(msg, seq)
        }
        case 'OR': {
          const left = parseOne()
          const right = parseOne()
          return (msg, seq) => left(msg, seq) || right(msg, seq)
        }
        case 'FROM': {
          const needle = (tokens[pos++] ?? '').toLowerCase()
          return msg => (msg.from || '').toLowerCase().includes(needle)
        }
        case 'TO': {
          const needle = (tokens[pos++] ?? '').toLowerCase()
          return msg => (msg.to || '').toLowerCase().includes(needle)
        }
        case 'SUBJECT': {
          const needle = (tokens[pos++] ?? '').toLowerCase()
          return msg => (msg.subject || '').toLowerCase().includes(needle)
        }
        case 'CC':
        case 'BCC': {
          const needle = (tokens[pos++] ?? '').toLowerCase()
          const field = key.toLowerCase()
          return (msg) => {
            if (!msg.raw) return false

            const headers = this.parseHeaders(msg.raw)
            return (headers[field] || '').toLowerCase().includes(needle)
          }
        }
        case 'HEADER': {
          const field = (tokens[pos++] ?? '').toLowerCase()
          const needle = (tokens[pos++] ?? '').toLowerCase()
          return (msg) => {
            if (!msg.raw) {
              if (field === 'from') return (msg.from || '').toLowerCase().includes(needle)
              if (field === 'to') return (msg.to || '').toLowerCase().includes(needle)
              if (field === 'subject') return (msg.subject || '').toLowerCase().includes(needle)

              return false
            }

            const headers = this.parseHeaders(msg.raw)
            if (!(field in headers)) return false

            return needle === '' || (headers[field] || '').toLowerCase().includes(needle)
          }
        }
        case 'BODY': {
          const needle = (tokens[pos++] ?? '').toLowerCase()
          return (msg) => {
            if (!msg.raw) return false

            const { body } = splitHeaderBody(msg.raw)
            return body.toLowerCase().includes(needle)
          }
        }
        case 'TEXT': {
          const needle = (tokens[pos++] ?? '').toLowerCase()
          return (msg) => {
            if (msg.raw) return msg.raw.toLowerCase().includes(needle)

            return `${msg.from || ''}\n${msg.to || ''}\n${msg.subject || ''}`.toLowerCase().includes(needle)
          }
        }
        case 'LARGER': {
          const threshold = Number.parseInt(tokens[pos++] ?? '0', 10)
          return msg => Number.isFinite(threshold) && msg.size > threshold
        }
        case 'SMALLER': {
          const threshold = Number.parseInt(tokens[pos++] ?? '0', 10)
          return msg => Number.isFinite(threshold) && msg.size < threshold
        }
        case 'SINCE':
        case 'SENTSINCE': {
          const targetDay = this.parseImapSearchDate(tokens[pos++] ?? '')
          return msg => targetDay !== null && this.toUtcDayTimestamp(msg.date) >= targetDay
        }
        case 'BEFORE':
        case 'SENTBEFORE': {
          const targetDay = this.parseImapSearchDate(tokens[pos++] ?? '')
          return msg => targetDay !== null && this.toUtcDayTimestamp(msg.date) < targetDay
        }
        case 'ON':
        case 'SENTON': {
          const targetDay = this.parseImapSearchDate(tokens[pos++] ?? '')
          return msg => targetDay !== null && this.toUtcDayTimestamp(msg.date) === targetDay
        }
        case 'UID': {
          const uidSetStr = tokens[pos++] ?? ''
          const allowedUids = new Set(this.parseSequenceSet(uidSetStr, maxUid, existingUids))
          return msg => allowedUids.has(msg.uid)
        }
        case 'KEYWORD': {
          const kw = (tokens[pos++] ?? '').toLowerCase()
          return msg => msg.flags.some(f => f.toLowerCase() === kw)
        }
        case 'UNKEYWORD': {
          const kw = (tokens[pos++] ?? '').toLowerCase()
          return msg => !msg.flags.some(f => f.toLowerCase() === kw)
        }
        default: {
          // Bare sequence set (e.g. "1:5", "2,4", "1:*")
          if (/^[\d,*:]+$/.test(rawToken)) {
            const allowedSeqs = new Set(this.parseSequenceSet(rawToken, messages.length))
            return (_msg, seq) => allowedSeqs.has(seq)
          }
          return () => true
        }
      }
    }

    const predicates: Predicate[] = []

    while (pos < tokens.length) {
      if (tokens[pos] === ')') {
        pos++
        continue
      }

      predicates.push(parseOne())
    }

    const matched: number[] = []

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!
      const seqNum = i + 1

      if (predicates.every(fn => fn(msg, seqNum))) {
        matched.push(returnUids ? msg.uid : seqNum)
      }
    }

    return matched
  }

  /**
   * Handle STORE command
   * STORE sequence-set flags-operation flags
   * Example: STORE 1 +FLAGS (\Deleted)
   */
  private async handleStore(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    if (session.readOnly) {
      this.send(session, `${tag} NO Mailbox is read-only`)
      return
    }

    // Parse: sequence-set flags-operation flags
    // Example: 1 +FLAGS (\Deleted)
    // Example: 1:* FLAGS.SILENT (\Seen)
    const match = args.trim().match(/^(\S+)\s+([+-]?FLAGS(?:\.SILENT)?)\s+\(([^)]*)\)$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid STORE syntax`)
      return
    }

    const [, sequenceSet = '', operation = '', flagsStr = ''] = match
    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email || '', folder)
    const indices = this.parseSequenceSet(sequenceSet, messages.length)
    const silent = operation.toUpperCase().includes('.SILENT')
    const flags = flagsStr.split(/\s+/).filter(Boolean)

    if (flags.some(flag => !this.isValidImapFlag(flag))) {
      this.send(session, `${tag} BAD Invalid flag syntax`)
      return
    }

    await this.withUserMetadataLock(session.email || '', async () => {
      // Load persisted flags
      const persistedFlags = await this.loadFlags(session.email || '')

      // For each message, update flags and send FETCH response (unless SILENT)
      for (const idx of indices) {
        const msg = messages[idx - 1]
        if (!msg) continue

        // Update flags based on operation
        if (operation.startsWith('+')) {
          // Add flags
          for (const flag of flags) {
            if (!msg.flags.includes(flag)) {
              msg.flags.push(flag)
            }
          }
        } else if (operation.startsWith('-')) {
          // Remove flags
          msg.flags = msg.flags.filter(f => !flags.includes(f))
        } else {
          // Replace flags
          msg.flags = [...flags]
        }

        // Persist flags
        persistedFlags[msg.key] = [...msg.flags]

        // Send FETCH response unless SILENT
        if (!silent) {
          this.send(session, `* ${idx} FETCH (FLAGS (${msg.flags.join(' ')}))`)
        }
      }

      // Save flags to S3
      await this.saveFlagsLocked(session.email || '')
    })

    this.send(session, `${tag} OK STORE completed`)
  }

  /**
   * Handle UID STORE
   * UID STORE uid-set flags-operation flags
   */
  private async handleUidStore(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    if (session.readOnly) {
      this.send(session, `${tag} NO Mailbox is read-only`)
      return
    }

    // Parse: uid-set flags-operation flags
    const match = args.trim().match(/^(\S+)\s+([+-]?FLAGS(?:\.SILENT)?)\s+\(([^)]*)\)$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid UID STORE syntax`)
      return
    }

    const [, uidSet = '', operation = '', flagsStr = ''] = match
    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, folder)
    const uidIndex = this.getUidIndexForFolder(session.email, folder, messages)
    const existingUids = messages.map(m => m.uid)
    const maxUid = existingUids.length > 0 ? existingUids[existingUids.length - 1]! : 0
    const uids = this.parseSequenceSet(uidSet, maxUid, existingUids)
    const silent = operation.toUpperCase().includes('.SILENT')
    const flags = flagsStr.split(/\s+/).filter(Boolean)

    if (flags.some(flag => !this.isValidImapFlag(flag))) {
      this.send(session, `${tag} BAD Invalid flag syntax`)
      return
    }

    await this.withUserMetadataLock(session.email, async () => {
      // Load persisted flags
      const persistedFlags = await this.loadFlags(session.email)

      // For each message, update flags and send FETCH response (unless SILENT)
      for (const uid of uids) {
        const entry = uidIndex.get(uid)
        if (!entry) continue

        const { msg, seqIdx } = entry

        // Update flags based on operation
        if (operation.startsWith('+')) {
          // Add flags
          for (const flag of flags) {
            if (!msg.flags.includes(flag)) {
              msg.flags.push(flag)
            }
          }
        } else if (operation.startsWith('-')) {
          // Remove flags
          msg.flags = msg.flags.filter(f => !flags.includes(f))
        } else {
          // Replace flags
          msg.flags = [...flags]
        }

        // Persist flags
        persistedFlags[msg.key] = [...msg.flags]

        // Send FETCH response unless SILENT
        if (!silent) {
          this.send(session, `* ${seqIdx + 1} FETCH (UID ${msg.uid} FLAGS (${msg.flags.join(' ')}))`)
        }
      }

      // Save flags to S3
      await this.saveFlagsLocked(session.email)
    })

    this.send(session, `${tag} OK UID STORE completed`)
  }

  /**
   * Handle COPY command
   * COPY sequence-set mailbox
   */
  private async handleCopy(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    // Parse: sequence-set mailbox
    const match = args.match(/^(\S+)\s+"?([^"]+)"?$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid COPY syntax`)
      return
    }

    const [, sequenceSet = '', destMailbox = ''] = match
    const destPrefix = this.getWritableFolderPrefix(destMailbox, session.email)

    if (!destPrefix) {
      this.send(session, `${tag} NO [CANNOT] Cannot COPY to virtual folder`)
      return
    }

    const sourceFolder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, sourceFolder)
    const indices = this.parseSequenceSet(sequenceSet, messages.length)

    // Copy messages to destination folder
    for (const idx of indices) {
      const msg = messages[idx - 1]
      if (!msg) continue

      try {
        // Get the message content
        const content = msg.raw || await this.s3.getObject(this.config.bucket, msg.key)

        // Generate new key for destination folder
        const filename = msg.key.split('/').pop() || `${Date.now()}`
        const newKey = `${destPrefix}${filename}`

        // Copy to destination
        await this.s3.putObject({
          bucket: this.config.bucket,
          key: newKey,
          body: content,
          contentType: 'message/rfc822',
        })

        console.log(`Copied message from ${msg.key} to ${newKey}`)
      } catch (err) {
        console.error(`Failed to copy message: ${err}`)
      }
    }

    this.send(session, `${tag} OK COPY completed`)
  }

  /**
   * Handle UID COPY
   * UID COPY uid-set mailbox
   */
  private async handleUidCopy(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    // Parse: uid-set mailbox
    const match = args.match(/^(\S+)\s+"?([^"]+)"?$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid UID COPY syntax`)
      return
    }

    const [, uidSet = '', destMailbox = ''] = match
    const destPrefix = this.getWritableFolderPrefix(destMailbox, session.email)

    if (!destPrefix) {
      this.send(session, `${tag} NO [CANNOT] Cannot COPY to virtual folder`)
      return
    }

    const sourceFolder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, sourceFolder)
    const uidIndex = this.getUidIndexForFolder(session.email, sourceFolder, messages)
    const existingUids = messages.map(m => m.uid)
    const maxUid = existingUids.length > 0 ? existingUids[existingUids.length - 1]! : 0
    const uids = this.parseSequenceSet(uidSet, maxUid, existingUids)

    // Copy messages to destination folder
    for (const uid of uids) {
      const msg = uidIndex.get(uid)?.msg
      if (!msg) continue

      try {
        // Get the message content
        const content = msg.raw || await this.s3.getObject(this.config.bucket, msg.key)

        // Generate new key for destination folder
        const filename = msg.key.split('/').pop() || `${Date.now()}`
        const newKey = `${destPrefix}${filename}`

        // Copy to destination
        await this.s3.putObject({
          bucket: this.config.bucket,
          key: newKey,
          body: content,
          contentType: 'message/rfc822',
        })

        console.log(`UID COPY: Copied message from ${msg.key} to ${newKey}`)
      } catch (err) {
        console.error(`Failed to copy message: ${err}`)
      }
    }

    this.send(session, `${tag} OK UID COPY completed`)
  }

  /**
   * Handle MOVE command (RFC 6851)
   * MOVE sequence-set mailbox
   */
  private async handleMove(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    if (session.readOnly) {
      this.send(session, `${tag} NO Mailbox is read-only`)
      return
    }

    // Parse sequence set and destination mailbox
    const match = args.match(/^(\S+)\s+"?([^"]+)"?$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid MOVE syntax`)
      return
    }

    const [, sequenceSet = '', destMailbox = ''] = match
    const destPrefix = this.getWritableFolderPrefix(destMailbox, session.email)

    if (!destPrefix) {
      this.send(session, `${tag} NO [CANNOT] Cannot MOVE to virtual folder`)
      return
    }

    const sourceFolder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, sourceFolder)
    const indices = this.parseSequenceSet(sequenceSet, messages.length)

    const movedIndices: number[] = []

    // Copy messages to destination then delete from source
    for (const idx of indices) {
      const msg = messages[idx - 1]
      if (!msg) continue

      try {
        const content = msg.raw || await this.s3.getObject(this.config.bucket, msg.key)
        const filename = msg.key.split('/').pop() || `${Date.now()}`
        const newKey = `${destPrefix}${filename}`

        // Copy to destination
        await this.s3.putObject({
          bucket: this.config.bucket,
          key: newKey,
          body: content,
          contentType: 'message/rfc822',
        })

        // Delete private source or tombstone shared incoming key for this user only
        await this.deleteOrTombstoneKey(session.email, msg.key)
        console.log(`MOVE: ${msg.key} -> ${newKey}`)
        movedIndices.push(idx)
      } catch (err) {
        console.error(`Failed to move message: ${err}`)
      }
    }

    // Send EXPUNGE responses for moved messages (in reverse order per RFC)
    const sortedIndices = [...movedIndices].sort((a, b) => b - a)

    for (const idx of sortedIndices) {
      this.send(session, `* ${idx} EXPUNGE`)
    }

    // Update cache
    const movedSet = new Set(movedIndices)
    const remainingMessages = messages.filter((_, i) => !movedSet.has(i + 1))
    this.setMessagesForFolder(session.email, sourceFolder, remainingMessages)

    // Update EXISTS count
    this.send(session, `* ${remainingMessages.length} EXISTS`)

    this.send(session, `${tag} OK MOVE completed`)
  }

  /**
   * Handle UID MOVE command (RFC 6851)
   * UID MOVE uid-set mailbox
   */
  private async handleUidMove(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    if (session.readOnly) {
      this.send(session, `${tag} NO Mailbox is read-only`)
      return
    }

    // Parse UID set and destination mailbox
    const match = args.match(/^(\S+)\s+"?([^"]+)"?$/i)

    if (!match) {
      this.send(session, `${tag} BAD Invalid UID MOVE syntax`)
      return
    }

    const [, uidSet = '', destMailbox = ''] = match
    const destPrefix = this.getWritableFolderPrefix(destMailbox, session.email)

    if (!destPrefix) {
      this.send(session, `${tag} NO [CANNOT] Cannot MOVE to virtual folder`)
      return
    }

    const sourceFolder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, sourceFolder)
    const uidIndex = this.getUidIndexForFolder(session.email, sourceFolder, messages)
    const existingUids = messages.map(m => m.uid)
    const maxUid = existingUids.length > 0 ? existingUids[existingUids.length - 1]! : 0
    const uids = this.parseSequenceSet(uidSet, maxUid, existingUids)

    const movedIndices: number[] = []

    // Copy messages to destination then delete from source
    for (const uid of uids) {
      const entry = uidIndex.get(uid)
      if (!entry) continue

      const { msg, seqIdx } = entry

      try {
        const content = msg.raw || await this.s3.getObject(this.config.bucket, msg.key)
        const filename = msg.key.split('/').pop() || `${Date.now()}`
        const newKey = `${destPrefix}${filename}`

        // Copy to destination
        await this.s3.putObject({
          bucket: this.config.bucket,
          key: newKey,
          body: content,
          contentType: 'message/rfc822',
        })

        // Delete private source or tombstone shared incoming key for this user only
        await this.deleteOrTombstoneKey(session.email, msg.key)
        console.log(`UID MOVE: ${msg.key} -> ${newKey}`)
        movedIndices.push(seqIdx + 1)
      } catch (err) {
        console.error(`Failed to move message: ${err}`)
      }
    }

    // Send EXPUNGE responses for moved messages (in reverse order per RFC)
    const sortedIndices = [...movedIndices].sort((a, b) => b - a)

    for (const idx of sortedIndices) {
      this.send(session, `* ${idx} EXPUNGE`)
    }

    // Update cache
    const movedSet = new Set(movedIndices)
    const remainingMessages = messages.filter((_, i) => !movedSet.has(i + 1))
    this.setMessagesForFolder(session.email, sourceFolder, remainingMessages)

    // Update EXISTS count
    this.send(session, `* ${remainingMessages.length} EXISTS`)

    this.send(session, `${tag} OK UID MOVE completed`)
  }

  /**
   * Handle UID EXPUNGE command (UIDPLUS extension)
   * UID EXPUNGE uid-set - expunges only specified UIDs
   */
  private async handleUidExpunge(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    if (session.readOnly) {
      this.send(session, `${tag} NO Mailbox is read-only`)
      return
    }

    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email, folder)

    // Parse UID set from args against existing UIDs
    const uidSet = args.trim()
    const existingUids = messages.map(m => m.uid)
    const maxUid = existingUids.length > 0 ? existingUids[existingUids.length - 1]! : 0
    const uidFilter = new Set(this.parseSequenceSet(uidSet, maxUid, existingUids))

    const indicesToExpunge: number[] = []
    const keysToDelete: string[] = []

    // Find messages with specified UIDs that are marked as \Deleted
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (!msg) continue

      if (uidFilter.has(msg.uid) && msg.flags.includes('\\Deleted')) {
        indicesToExpunge.push(i + 1) // 1-indexed
        keysToDelete.push(msg.key)
      }
    }

    // Delete private objects or tombstone shared incoming keys for this user
    for (const key of keysToDelete) {
      try {
        await this.deleteOrTombstoneKey(session.email, key)
        console.log(`Deleted from S3: ${key}`)
      } catch (err) {
        console.error(`Failed to delete from S3: ${key}`, err)
      }
    }

    // Send EXPUNGE responses (already in reverse order)
    for (const idx of indicesToExpunge) {
      this.send(session, `* ${idx} EXPUNGE`)
    }

    // Remove deleted messages from cache
    const expungedSet = new Set(indicesToExpunge)
    const remainingMessages = messages.filter((_, i) => !expungedSet.has(i + 1))
    this.setMessagesForFolder(session.email, folder, remainingMessages)

    // Send EXISTS if messages were removed
    if (indicesToExpunge.length > 0) {
      this.send(session, `* ${remainingMessages.length} EXISTS`)
    }

    this.send(session, `${tag} OK UID EXPUNGE completed`)
  }

  /**
   * Handle CLOSE command (RFC 3501 §6.4.2: silently expunge \Deleted messages when writable, then deselect)
   */
  private async handleClose(session: ImapSession, tag: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    const email = session.email
    const folder = session.selectedMailbox || 'INBOX'

    if (!session.readOnly) {
      const messages = this.getMessagesForFolder(email, folder)
      const toDelete = messages.filter(m => m.flags.includes('\\Deleted'))

      if (toDelete.length > 0) {
        for (const msg of toDelete) {
          try {
            await this.deleteOrTombstoneKey(email, msg.key)
          }
          catch (err) {
            console.error(`CLOSE: Failed to expunge ${msg.key}`, err)
          }
        }

        const remaining = messages.filter(m => !m.flags.includes('\\Deleted'))
        this.setMessagesForFolder(email, folder, remaining)
      }
    }

    const mutableSession: ImapSession = session
    mutableSession.state = 'authenticated'
    mutableSession.selectedMailbox = undefined
    mutableSession.readOnly = false
    this.send(session, `${tag} OK CLOSE completed`)
  }

  /**
   * Handle UNSELECT command (RFC 3691: deselect mailbox WITHOUT expunging \Deleted messages)
   */
  private async handleUnselect(session: ImapSession, tag: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    const mutableSession: ImapSession = session
    mutableSession.state = 'authenticated'
    mutableSession.selectedMailbox = undefined
    mutableSession.readOnly = false
    this.send(session, `${tag} OK UNSELECT completed`)
  }

  /**
   * Handle EXPUNGE command
   * Removes messages marked with \Deleted flag
   */
  private async handleExpunge(session: ImapSession, tag: string): Promise<void> {
    if (!this.isSelected(session)) {
      this.send(session, `${tag} NO Must select mailbox first`)
      return
    }

    if (session.readOnly) {
      this.send(session, `${tag} NO Mailbox is read-only`)
      return
    }

    const folder = session.selectedMailbox || 'INBOX'
    const messages = this.getMessagesForFolder(session.email || '', folder)
    const indicesToExpunge: number[] = []
    const keysToDelete: string[] = []

    // Find messages marked with \Deleted (in reverse order for correct EXPUNGE responses)
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]

      if (message?.flags.includes('\\Deleted')) {
        indicesToExpunge.push(i + 1) // 1-indexed
        keysToDelete.push(message.key)
      }
    }

    // Delete private objects or tombstone shared incoming keys for this user
    for (const key of keysToDelete) {
      try {
        await this.deleteOrTombstoneKey(session.email || '', key)
        console.log(`EXPUNGE: Deleted from S3: ${key}`)
      } catch (err) {
        console.error(`Failed to delete from S3: ${key}`, err)
      }
    }

    // Send EXPUNGE responses (already in reverse order)
    for (const idx of indicesToExpunge) {
      this.send(session, `* ${idx} EXPUNGE`)
    }

    // Remove deleted messages from cache
    const remainingMessages = messages.filter(m => !m.flags.includes('\\Deleted'))
    this.setMessagesForFolder(session.email || '', folder, remainingMessages)

    // Send EXISTS if messages were removed
    if (indicesToExpunge.length > 0) {
      this.send(session, `* ${remainingMessages.length} EXISTS`)
    }

    this.send(session, `${tag} OK EXPUNGE completed`)
  }

  /**
   * Handle IDLE command
   */
  private async handleIdle(session: ImapSession, tag: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    session.idling = true
    session.idleTag = tag
    this.send(session, `+ idling`)
    // Client will send DONE to exit IDLE state
    // When DONE is received, we'll send the OK response with the saved tag
  }

  /**
   * Handle STARTTLS command
   */
  private async handleStartTls(session: ImapSession, tag: string): Promise<void> {
    if (session.tlsUpgraded || session.tlsUpgrading) {
      this.send(session, `${tag} BAD TLS already active`)
      return
    }

    if (session.state !== 'not_authenticated') {
      this.send(session, `${tag} BAD STARTTLS only allowed before authentication`)
      return
    }

    if (!this.config.tls?.key || !this.config.tls?.cert) {
      this.send(session, `${tag} NO TLS not configured`)
      return
    }

    let creds: { key: Buffer, cert: Buffer }

    try {
      creds = this.getTlsCredentials()
    }
    catch {
      this.send(session, `${tag} NO TLS not available`)
      return
    }

    this.send(session, `${tag} OK Begin TLS negotiation`)

    // Clear any pre-STARTTLS buffered plaintext to prevent STARTTLS command injection
    session.buffer = ''
    session.rawBuffer = Buffer.alloc(0)
    session.tlsUpgrading = true
    const rawSocket = session.socket
    rawSocket.removeAllListeners('data')
    rawSocket.removeAllListeners('close')
    rawSocket.removeAllListeners('error')
    rawSocket.removeAllListeners('timeout')

    // Upgrade connection to TLS (server side) using cached PEM credentials.
    // Resume rawSocket because the plaintext data handler paused it for backpressure,
    // and `.finally()` will not resume it once `session.socket` switches to `tlsSocket`.
    const tlsOptions: tls.TLSSocketOptions = {
      key: creds.key,
      cert: creds.cert,
      isServer: true,
    }

    rawSocket.resume()
    const tlsSocket = new tls.TLSSocket(rawSocket, tlsOptions)
    session.socket = tlsSocket as net.Socket
    // Mark tlsUpgraded ONLY after the TLS handshake actually succeeds
    tlsSocket.once('secure', () => {
      session.tlsUpgraded = true
      session.tlsUpgrading = false
    })
    tlsSocket.once('error', () => {
      session.tlsUpgraded = false
      session.tlsUpgrading = false
    })
    this.attachSocketListeners(session, session.socket)
  }

  /**
   * Handle NAMESPACE command
   */
  private async handleNamespace(session: ImapSession, tag: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    this.send(session, `* NAMESPACE (("" "/")) NIL NIL`)
    this.send(session, `${tag} OK NAMESPACE completed`)
  }

  /**
   * Load messages from S3 for the selected folder
   */
  private async loadMessages(session: ImapSession, forceRefresh = false): Promise<void> {
    const email = session.email
    const folder = session.selectedMailbox || 'INBOX'
    if (!email)
      return

    // Check cache freshness
    const cacheKey = this.folderCacheKey(email, folder)
    const lastUpdate = this.cacheTimestamp.get(cacheKey) || 0
    const now = Date.now()
    const cacheAge = now - lastUpdate

    // Use cache if fresh and not forcing refresh
    if (!forceRefresh && cacheAge < this.CACHE_TTL_MS) {
      const cached = this.getMessagesForFolder(email, folder)
      if (cached.length > 0) {
        return
      }
    }

    // Load persisted flags, tombstones, and UID mapping
    const persistedFlags = await this.loadFlags(email)
    const tombstones = await this.loadTombstones(email)
    await this.loadUidMapping(email)

    try {
      // Handle "All Mail" virtual folder - aggregate from all folders
      if (this.isAllMailFolder(folder)) {
        await this.loadAllMailFolder(email, persistedFlags)
        return
      }

      // Handle "Starred" virtual folder - shows flagged messages
      if (this.isStarredFolder(folder)) {
        await this.loadStarredFolder(email, persistedFlags)
        return
      }

      // Handle "Important" virtual folder - shows important messages
      if (this.isImportantFolder(folder)) {
        await this.loadImportantFolder(email, persistedFlags)
        return
      }

      // Determine S3 prefix(es) for this folder.
      // INBOX reads both shared SES incoming/ (recipient-filtered) and private user-written users/<email>/inbox/.
      const sharedIncomingPrefix = this.config.prefix || 'incoming/'
      const prefixes = folder.toUpperCase() === 'INBOX'
        ? [sharedIncomingPrefix, this.getPrivateInboxPrefix(email)]
        : [this.getFolderPrefix(folder, email)]

      const existingCachedByKey = new Map<string, EmailMessage>()

      for (const cachedMsg of this.getMessagesForFolder(email, folder)) {
        existingCachedByKey.set(cachedMsg.key, cachedMsg)
      }

      const listedEntries: Array<{ obj: { Key?: string, Size?: number, LastModified?: Date | string }, isSharedIncoming: boolean }> = []
      const seenKeys = new Set<string>()

      for (const prefix of prefixes) {
        const objects = await this.listAllObjectsForPrefix(prefix)
        const isShared = prefix === sharedIncomingPrefix

        for (const obj of objects) {
          if (!obj.Key || seenKeys.has(obj.Key)) continue
          if (isShared && tombstones.has(obj.Key)) continue

          seenKeys.add(obj.Key)
          listedEntries.push({ obj, isSharedIncoming: isShared })
        }
      }

      let hasNewMessages = false

      const loaded = await this.mapWithConcurrency(listedEntries, this.S3_READ_CONCURRENCY, async ({ obj, isSharedIncoming }): Promise<EmailMessage | null> => {
        const key = obj.Key!
        const flags = persistedFlags[key] || []
        const cached = existingCachedByKey.get(key)
        const objDate = new Date(obj.LastModified || Date.now())

        if (cached && cached.raw !== undefined && (!obj.Size || cached.size === obj.Size)) {
          return {
            ...cached,
            flags: [...flags],
          }
        }

        let raw = ''

        try {
          raw = await this.s3.getObject(this.config.bucket, key)
        }
        catch {
          return null
        }

        const headers = this.parseHeaders(raw)

        // For shared incoming/, verify this email is addressed to this user (To/Cc/Bcc/Delivered-To/X-Original-To)
        if (isSharedIncoming) {
          if (!this.matchesRecipientHeaders(headers, email)) {
            return null
          }

          if (this.config.categorization?.enabled) {
            await this.autoCategorizeEmail(email, key, headers.from || '', headers, raw)
          }
        }

        const existingUid = this.uidMappingCache.get(email)?.[key]
        const uid = this.getOrAssignUid(email, key)

        if (!existingUid) {
          hasNewMessages = true
        }

        const rawBytes = Buffer.byteLength(raw, 'utf8')
        return {
          uid,
          key,
          size: obj.Size || rawBytes,
          date: objDate,
          flags: [...flags],
          from: headers.from,
          to: headers.to,
          subject: headers.subject,
          raw: rawBytes <= this.MAX_CACHED_RAW_BYTES ? raw : undefined,
        }
      })

      const messages: EmailMessage[] = loaded.filter((m): m is EmailMessage => m !== null)

      // Sort messages by UID (ascending) for correct sequence numbers
      messages.sort((a, b) => a.uid - b.uid)

      // Save UID mapping if new messages were added
      if (hasNewMessages) {
        await this.saveUidMapping(email)
      }

      // Update UID counter for folder to max UID
      const maxUid = messages.length > 0 ? Math.max(...messages.map(m => m.uid)) : 0
      this.setUidCounterForFolder(email, folder, maxUid)
      this.setMessagesForFolder(email, folder, messages)
      this.cacheTimestamp.set(cacheKey, Date.now())
      console.log(`Loaded ${messages.length} messages for ${email} in ${folder} from S3 (hasNewMessages=${hasNewMessages})`)
    }
    catch (err) {
      console.error(`Error loading messages from S3: ${err}`)
    }
  }

  /**
   * Load all messages from all folders for the 'All Mail' virtual folder
   * Uses persistent UIDs for stable message identification across sessions
   */
  private async loadAllMailFolder(email: string, persistedFlags: Record<string, string[]>): Promise<void> {
    const folder = 'ALL MAIL'
    const cacheKey = this.folderCacheKey(email, folder)

    // Load tombstones and UID mapping for persistent UIDs
    const tombstones = await this.loadTombstones(email)
    await this.loadUidMapping(email)

    // All tenant-scoped folder prefixes to aggregate
    const sharedIncomingPrefix = this.config.prefix || 'incoming/'
    const userScope = `users/${encodeURIComponent(email.toLowerCase())}/`
    const allPrefixes = [
      sharedIncomingPrefix, // Shared SES INBOX (filtered per recipient)
      `${userScope}inbox/`, // User-written private INBOX items
      `${userScope}sent/`,
      `${userScope}trash/`,
      `${userScope}drafts/`,
      `${userScope}junk/`,
      `${userScope}archive/`,
    ]

    const existingCachedByKey = new Map<string, EmailMessage>()

    for (const cachedMsg of this.getMessagesForFolder(email, folder)) {
      existingCachedByKey.set(cachedMsg.key, cachedMsg)
    }

    const seenKeys = new Set<string>()
    const listedEntries: Array<{ obj: { Key?: string, Size?: number, LastModified?: Date | string }, isSharedIncoming: boolean }> = []

    for (const prefix of allPrefixes) {
      try {
        const objects = await this.listAllObjectsForPrefix(prefix)
        const isShared = prefix === sharedIncomingPrefix

        for (const obj of objects) {
          if (!obj.Key || seenKeys.has(obj.Key)) continue
          if (isShared && tombstones.has(obj.Key)) continue

          seenKeys.add(obj.Key)
          listedEntries.push({ obj, isSharedIncoming: isShared })
        }
      }
      catch (err) {
        console.error(`Error loading messages from prefix ${prefix}: ${err}`)
      }
    }

    let hasNewMessages = false
    const loaded = await this.mapWithConcurrency(listedEntries, this.S3_READ_CONCURRENCY, async ({ obj, isSharedIncoming }): Promise<EmailMessage | null> => {
      const key = obj.Key!
      const flags = persistedFlags[key] || []
      const cached = existingCachedByKey.get(key)
      if (cached && cached.raw !== undefined && (!obj.Size || cached.size === obj.Size)) {
        return { ...cached, flags: [...flags] }
      }

      let raw = ''

      try {
        raw = await this.s3.getObject(this.config.bucket, key)
      }
      catch {
        return null
      }

      const headers = this.parseHeaders(raw)

      if (isSharedIncoming) {
        if (!this.matchesRecipientHeaders(headers, email)) {
          return null
        }
      }

      const existingUid = this.uidMappingCache.get(email)?.[key]
      const uid = this.getOrAssignUid(email, key)

      if (!existingUid) {
        hasNewMessages = true
      }

      const rawBytes = Buffer.byteLength(raw, 'utf8')
      return {
        uid,
        key,
        size: obj.Size || rawBytes,
        date: new Date(obj.LastModified || Date.now()),
        flags: [...flags],
        from: headers.from,
        to: headers.to,
        subject: headers.subject,
        raw: rawBytes <= this.MAX_CACHED_RAW_BYTES ? raw : undefined,
      }
    })

    const allMessages: EmailMessage[] = loaded.filter((m): m is EmailMessage => m !== null)

    // Sort messages by UID (ascending) for correct sequence numbers
    allMessages.sort((a, b) => a.uid - b.uid)

    // Save UID mapping if new messages were added
    if (hasNewMessages) {
      await this.saveUidMapping(email)
    }

    // Update UID counter for folder to max UID
    const maxUid = allMessages.length > 0 ? Math.max(...allMessages.map(m => m.uid)) : 0
    this.setUidCounterForFolder(email, folder, maxUid)
    this.setMessagesForFolder(email, folder, allMessages)
    this.cacheTimestamp.set(cacheKey, Date.now())
    console.log(`Loaded ${allMessages.length} total messages for ${email} in All Mail from S3 (hasNewMessages=${hasNewMessages})`)
  }

  /**
   * Load the Starred virtual folder - shows messages with \Flagged flag
   * Uses persistent UIDs for stable message identification across sessions
   */
  private async loadStarredFolder(email: string, persistedFlags: Record<string, string[]>): Promise<void> {
    const folder = 'STARRED'
    const cacheKey = this.folderCacheKey(email, folder)

    // Load tombstones and UID mapping for persistent UIDs
    const tombstones = await this.loadTombstones(email)
    await this.loadUidMapping(email)

    // All tenant-scoped folder prefixes to search through
    const sharedIncomingPrefix = this.config.prefix || 'incoming/'
    const userScope = `users/${encodeURIComponent(email.toLowerCase())}/`
    const allPrefixes = [
      sharedIncomingPrefix, // INBOX (filtered per recipient)
      `${userScope}inbox/`,
      `${userScope}sent/`,
      `${userScope}trash/`,
      `${userScope}drafts/`,
      `${userScope}junk/`,
      `${userScope}archive/`,
      `${userScope}categories/social/`,
      `${userScope}categories/forums/`,
      `${userScope}categories/updates/`,
      `${userScope}categories/promotions/`,
    ]

    const seenKeys = new Set<string>()
    const listedEntries: Array<{ obj: { Key?: string, Size?: number, LastModified?: Date | string }, isSharedIncoming: boolean, flags: string[] }> = []

    for (const prefix of allPrefixes) {
      try {
        const objects = await this.listAllObjectsForPrefix(prefix)
        const isShared = prefix === sharedIncomingPrefix

        for (const obj of objects) {
          if (!obj.Key || seenKeys.has(obj.Key))
            continue
          if (isShared && tombstones.has(obj.Key))
            continue

          seenKeys.add(obj.Key)

          // Check if this message has the \Flagged flag before downloading
          const flags = persistedFlags[obj.Key] || []
          if (!flags.includes('\\Flagged'))
            continue

          listedEntries.push({ obj, isSharedIncoming: isShared, flags })
        }
      }
      catch (err) {
        console.error(`Error loading starred messages from prefix ${prefix}: ${err}`)
      }
    }

    let hasNewMessages = false
    const loaded = await this.mapWithConcurrency(listedEntries, this.S3_READ_CONCURRENCY, async ({ obj, isSharedIncoming, flags }): Promise<EmailMessage | null> => {
      const key = obj.Key!
      let raw = ''

      try {
        raw = await this.s3.getObject(this.config.bucket, key)
      }
      catch {
        return null
      }

      const headers = this.parseHeaders(raw)

      if (isSharedIncoming) {
        if (!this.matchesRecipientHeaders(headers, email)) {
          return null
        }
      }

      const existingUid = this.uidMappingCache.get(email)?.[key]
      const uid = this.getOrAssignUid(email, key)

      if (!existingUid) {
        hasNewMessages = true
      }

      const rawBytes = Buffer.byteLength(raw, 'utf8')
      return {
        uid,
        key,
        size: obj.Size || rawBytes,
        date: new Date(obj.LastModified || Date.now()),
        flags: [...flags],
        from: headers.from,
        to: headers.to,
        subject: headers.subject,
        raw: rawBytes <= this.MAX_CACHED_RAW_BYTES ? raw : undefined,
      }
    })

    const starredMessages: EmailMessage[] = loaded.filter((m): m is EmailMessage => m !== null)

    // Sort messages by UID (ascending) for correct sequence numbers
    starredMessages.sort((a, b) => a.uid - b.uid)

    // Save UID mapping if new messages were added
    if (hasNewMessages) {
      await this.saveUidMapping(email)
    }

    // Update UID counter for folder to max UID
    const maxUid = starredMessages.length > 0 ? Math.max(...starredMessages.map(m => m.uid)) : 0
    this.setUidCounterForFolder(email, folder, maxUid)
    this.setMessagesForFolder(email, folder, starredMessages)
    this.cacheTimestamp.set(cacheKey, Date.now())
    console.log(`Loaded ${starredMessages.length} starred messages for ${email} (hasNewMessages=${hasNewMessages})`)
  }

  /**
   * Load the Important virtual folder - shows messages with \Important flag or $Important keyword
   * Uses persistent UIDs for stable message identification across sessions
   */
  private async loadImportantFolder(email: string, persistedFlags: Record<string, string[]>): Promise<void> {
    const folder = 'IMPORTANT'
    const cacheKey = this.folderCacheKey(email, folder)

    // Load tombstones and UID mapping for persistent UIDs
    const tombstones = await this.loadTombstones(email)
    await this.loadUidMapping(email)

    // All tenant-scoped folder prefixes to search through
    const sharedIncomingPrefix = this.config.prefix || 'incoming/'
    const userScope = `users/${encodeURIComponent(email.toLowerCase())}/`
    const allPrefixes = [
      sharedIncomingPrefix, // INBOX (filtered per recipient)
      `${userScope}inbox/`,
      `${userScope}sent/`,
      `${userScope}trash/`,
      `${userScope}drafts/`,
      `${userScope}junk/`,
      `${userScope}archive/`,
      `${userScope}categories/social/`,
      `${userScope}categories/forums/`,
      `${userScope}categories/updates/`,
      `${userScope}categories/promotions/`,
    ]

    const seenKeys = new Set<string>()
    const listedEntries: Array<{ obj: { Key?: string, Size?: number, LastModified?: Date | string }, isSharedIncoming: boolean, flags: string[] }> = []

    for (const prefix of allPrefixes) {
      try {
        const objects = await this.listAllObjectsForPrefix(prefix)
        const isShared = prefix === sharedIncomingPrefix

        for (const obj of objects) {
          if (!obj.Key || seenKeys.has(obj.Key))
            continue
          if (isShared && tombstones.has(obj.Key))
            continue

          seenKeys.add(obj.Key)

          // Check if this message has the \Important flag or $Important keyword before downloading
          const flags = persistedFlags[obj.Key] || []
          const isImportant = flags.includes('\\Important') || flags.includes('$Important')
          if (!isImportant)
            continue

          listedEntries.push({ obj, isSharedIncoming: isShared, flags })
        }
      }
      catch (err) {
        console.error(`Error loading important messages from prefix ${prefix}: ${err}`)
      }
    }

    let hasNewMessages = false
    const loaded = await this.mapWithConcurrency(listedEntries, this.S3_READ_CONCURRENCY, async ({ obj, isSharedIncoming, flags }): Promise<EmailMessage | null> => {
      const key = obj.Key!
      let raw = ''

      try {
        raw = await this.s3.getObject(this.config.bucket, key)
      }
      catch {
        return null
      }

      const headers = this.parseHeaders(raw)

      if (isSharedIncoming) {
        if (!this.matchesRecipientHeaders(headers, email)) {
          return null
        }
      }

      const existingUid = this.uidMappingCache.get(email)?.[key]
      const uid = this.getOrAssignUid(email, key)

      if (!existingUid) {
        hasNewMessages = true
      }

      const rawBytes = Buffer.byteLength(raw, 'utf8')
      return {
        uid,
        key,
        size: obj.Size || rawBytes,
        date: new Date(obj.LastModified || Date.now()),
        flags: [...flags],
        from: headers.from,
        to: headers.to,
        subject: headers.subject,
        raw: rawBytes <= this.MAX_CACHED_RAW_BYTES ? raw : undefined,
      }
    })

    const importantMessages: EmailMessage[] = loaded.filter((m): m is EmailMessage => m !== null)

    // Sort messages by UID (ascending) for correct sequence numbers
    importantMessages.sort((a, b) => a.uid - b.uid)

    // Save UID mapping if new messages were added
    if (hasNewMessages) {
      await this.saveUidMapping(email)
    }

    // Update UID counter for folder to max UID
    const maxUid = importantMessages.length > 0 ? Math.max(...importantMessages.map(m => m.uid)) : 0
    this.setUidCounterForFolder(email, folder, maxUid)
    this.setMessagesForFolder(email, folder, importantMessages)
    this.cacheTimestamp.set(cacheKey, Date.now())
    console.log(`Loaded ${importantMessages.length} important messages for ${email} (hasNewMessages=${hasNewMessages})`)
  }

  /**
   * Load messages from S3 for a specific folder (used by STATUS command)
   * Uses persistent UIDs for stable message identification across sessions
   */
  private async loadMessagesForFolder(session: ImapSession, folder: string): Promise<void> {
    const email = session.email
    if (!email)
      return

    const cacheKey = this.folderCacheKey(email, folder)
    const lastUpdate = this.cacheTimestamp.get(cacheKey) || 0
    const now = Date.now()
    const cacheAge = now - lastUpdate

    // Use cached data if fresh
    if (cacheAge < this.CACHE_TTL_MS) {
      const cached = this.getMessagesForFolder(email, folder)
      if (cached.length > 0) {
        return
      }
    }

    const persistedFlags = await this.loadFlags(email)
    const tombstones = await this.loadTombstones(email)
    await this.loadUidMapping(email)

    // Handle "All Mail" virtual folder - aggregate from all folders
    if (this.isAllMailFolder(folder)) {
      await this.loadAllMailFolder(email, persistedFlags)
      return
    }

    // Handle "Starred" virtual folder - shows flagged messages
    if (this.isStarredFolder(folder)) {
      await this.loadStarredFolder(email, persistedFlags)
      return
    }

    // Handle "Important" virtual folder - shows important messages
    if (this.isImportantFolder(folder)) {
      await this.loadImportantFolder(email, persistedFlags)
      return
    }

    try {
      const sharedIncomingPrefix = this.config.prefix || 'incoming/'
      const prefixes = folder.toUpperCase() === 'INBOX'
        ? [sharedIncomingPrefix, this.getPrivateInboxPrefix(email)]
        : [this.getFolderPrefix(folder, email)]

      const existingCachedByKey = new Map<string, EmailMessage>()

      for (const cachedMsg of this.getMessagesForFolder(email, folder)) {
        existingCachedByKey.set(cachedMsg.key, cachedMsg)
      }

      const listedEntries: Array<{ obj: { Key?: string, Size?: number, LastModified?: Date | string }, isSharedIncoming: boolean }> = []
      const seenKeys = new Set<string>()

      for (const prefix of prefixes) {
        const objects = await this.listAllObjectsForPrefix(prefix)
        const isShared = prefix === sharedIncomingPrefix

        for (const obj of objects) {
          if (!obj.Key || seenKeys.has(obj.Key)) continue
          if (isShared && tombstones.has(obj.Key)) continue

          seenKeys.add(obj.Key)
          listedEntries.push({ obj, isSharedIncoming: isShared })
        }
      }

      let hasNewMessages = false
      const loaded = await this.mapWithConcurrency(listedEntries, this.S3_READ_CONCURRENCY, async ({ obj, isSharedIncoming }): Promise<EmailMessage | null> => {
        const key = obj.Key!
        const flags = persistedFlags[key] || []
        const cached = existingCachedByKey.get(key)
        if (cached && cached.raw !== undefined && (!obj.Size || cached.size === obj.Size)) {
          return { ...cached, flags: [...flags] }
        }

        let raw = ''

        try {
          raw = await this.s3.getObject(this.config.bucket, key)
        }
        catch {
          return null
        }

        const headers = this.parseHeaders(raw)

        if (isSharedIncoming) {
          if (!this.matchesRecipientHeaders(headers, email)) {
            return null
          }
        }

        const existingUid = this.uidMappingCache.get(email)?.[key]
        const uid = this.getOrAssignUid(email, key)

        if (!existingUid) {
          hasNewMessages = true
        }

        const rawBytes = Buffer.byteLength(raw, 'utf8')
        return {
          uid,
          key,
          size: obj.Size || rawBytes,
          date: new Date(obj.LastModified || Date.now()),
          flags: [...flags],
          from: headers.from,
          to: headers.to,
          subject: headers.subject,
          raw: rawBytes <= this.MAX_CACHED_RAW_BYTES ? raw : undefined,
        }
      })

      const messages: EmailMessage[] = loaded.filter((m): m is EmailMessage => m !== null)

      // Sort messages by UID (ascending) for correct sequence numbers
      messages.sort((a, b) => a.uid - b.uid)

      // Save UID mapping if new messages were added
      if (hasNewMessages) {
        await this.saveUidMapping(email)
      }

      // Update UID counter for folder to max UID
      const maxUid = messages.length > 0 ? Math.max(...messages.map(m => m.uid)) : 0
      this.setUidCounterForFolder(email, folder, maxUid)
      this.setMessagesForFolder(email, folder, messages)
      this.cacheTimestamp.set(cacheKey, Date.now())
    }
    catch (err) {
      console.error(`Error loading messages for folder ${folder}: ${err}`)
      // Set empty array so we don't return undefined
      this.setMessagesForFolder(email, folder, [])
    }
  }

  /**
   * Parse email headers
   */
  private parseHeaders(raw: string): Record<string, string> {
    const headers: Record<string, string> = Object.create(null)
    const { header: headerSection } = splitHeaderBody(raw)

    const lines = headerSection.split(/\r?\n/)
    let currentHeader = ''
    let currentValue = ''

    const multiRecipientHeaders = new Set(['to', 'cc', 'bcc', 'delivered-to', 'x-original-to', 'envelope-to', 'resent-to'])
    const saveHeader = () => {
      const key = currentHeader.toLowerCase()

      if (key && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        if (multiRecipientHeaders.has(key) && headers[key]) {
          headers[key] = `${headers[key]}, ${currentValue}`
        }
        else {
          headers[key] = currentValue
        }
      }
    }

    for (const line of lines) {
      if (line.startsWith(' ') || line.startsWith('\t')) {
        // Continuation
        if (currentHeader)
          currentValue += ` ${line.trim()}`
      }
      else {
        // Save previous header
        saveHeader()

        // Parse new header
        const colonIdx = line.indexOf(':')

        if (colonIdx > 0) {
          currentHeader = line.substring(0, colonIdx).trim()
          currentValue = line.substring(colonIdx + 1).trim()
        }
        else {
          currentHeader = ''
          currentValue = ''
        }
      }
    }

    // Save last header
    saveHeader()

    return headers
  }

  /**
   * Build FETCH response
   */
  private async buildFetchResponse(
    session: ImapSession,
    msg: EmailMessage,
    seqNum: number,
    itemsStr: string,
    includeUid = false,
  ): Promise<string> {
    const items = itemsStr.toUpperCase()
    const results: string[] = []

    if (includeUid || items.includes('UID')) {
      results.push(`UID ${msg.uid}`)
    }

    if (items.includes('FLAGS')) {
      results.push(`FLAGS (${msg.flags.join(' ')})`)
    }

    if (items.includes('RFC822.SIZE')) {
      results.push(`RFC822.SIZE ${msg.size}`)
    }

    if (items.includes('INTERNALDATE')) {
      results.push(`INTERNALDATE "${this.formatImapDate(msg.date)}"`)
    }

    if (items.includes('ENVELOPE')) {
      const envelope = this.buildEnvelope(msg)
      results.push(`ENVELOPE ${envelope}`)
    }

    if (items.includes('BODYSTRUCTURE') || items.includes('BODY.PEEK[STRUCTURE]')) {
      results.push(`BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${msg.size} ${Math.ceil(msg.size / 80)} NIL NIL NIL)`)
    }

    if (items.includes('BODY[]') || items.includes('BODY.PEEK[]') || /\bRFC822\b(?!\.)/.test(items)) {
      const raw = msg.raw || await this.s3.getObject(this.config.bucket, msg.key)
      results.push(`BODY[] {${Buffer.byteLength(raw, 'utf8')}}\r\n${raw}`)
    }

    if (items.includes('BODY[HEADER]') || items.includes('BODY.PEEK[HEADER]')) {
      const raw = msg.raw || await this.s3.getObject(this.config.bucket, msg.key)
      const { header } = splitHeaderBody(raw)
      results.push(`BODY[HEADER] {${Buffer.byteLength(header, 'utf8') + 2}}\r\n${header}\r\n`)
    }

    if (items.includes('BODY[TEXT]') || items.includes('BODY.PEEK[TEXT]')) {
      const raw = msg.raw || await this.s3.getObject(this.config.bucket, msg.key)
      const { body: text } = splitHeaderBody(raw)
      results.push(`BODY[TEXT] {${Buffer.byteLength(text, 'utf8')}}\r\n${text}`)
    }

    return `(${results.join(' ')})`
  }

  /**
   * Build ENVELOPE response
   */
  private buildEnvelope(msg: EmailMessage): string {
    const escapeQuoted = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ')
    const quote = (s?: string) => s ? `"${escapeQuoted(s)}"` : 'NIL'

    const date = quote(msg.date.toUTCString())
    const subject = quote(msg.subject)
    // eslint-disable-next-line pickier/no-unused-vars
    const parseAddr = (addr: string) => {
      const angle = addr.match(/<([^>]+)>/)
      const email = angle?.[1]?.trim() ?? addr.trim()
      const atIdx = email.indexOf('@')
      const local = atIdx >= 0 ? email.slice(0, atIdx) : email
      const domain = atIdx >= 0 ? email.slice(atIdx + 1) : ''
      return `((NIL NIL "${escapeQuoted(local)}" "${escapeQuoted(domain)}"))`
    }
    const from = msg.from ? parseAddr(msg.from) : 'NIL'
    const to = msg.to ? parseAddr(msg.to) : 'NIL'

    return `(${date} ${subject} ${from} ${from} ${from} ${to} NIL NIL NIL NIL)`
  }

  /**
   * Format date for IMAP
   */
  private formatImapDate(date: Date): string {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    const d = date.getUTCDate().toString().padStart(2, '0')
    const m = months[date.getUTCMonth()]
    const y = date.getUTCFullYear()
    const h = date.getUTCHours().toString().padStart(2, '0')
    const min = date.getUTCMinutes().toString().padStart(2, '0')
    const s = date.getUTCSeconds().toString().padStart(2, '0')
    const tz = '+0000'
    return `${d}-${m}-${y} ${h}:${min}:${s} ${tz}`
  }

  /**
   * Check whether a To/Cc/Bcc/Delivered-To/X-Original-To header contains an exact RFC 5322 address match for `email`.
   */
  private matchesRecipientAddress(header: string, email: string): boolean {
    const target = email.trim().toLowerCase()
    if (!target || !header)
      return false

    const addresses = header.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []
    return addresses.some(addr => addr.toLowerCase() === target)
  }

  private matchesRecipientHeaders(headers: Record<string, string>, email: string): boolean {
    for (const field of ['to', 'cc', 'bcc', 'delivered-to', 'x-original-to', 'envelope-to', 'resent-to']) {
      const val = headers[field]
      if (val && this.matchesRecipientAddress(val, email))
        return true
    }

    return false
  }

  /**
   * Parse IMAP sequence set (e.g., '1:*', '1,3,5', '1:10').
   * When `existingValues` is provided (e.g. sparse UIDs), evaluates ranges directly
   * against those values instead of materializing a dense `1..max` array.
   */
  private parseSequenceSet(set: string, max: number, existingValues?: readonly number[]): number[] {
    if (max <= 0)
      return []

    const ranges: Array<{ lo: number, hi: number }> = []

    for (const part of set.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue

      if (trimmed.includes(':')) {
        const [start = '', end = ''] = trimmed.split(':')
        const s = start === '*' ? max : Number.parseInt(start, 10)
        const e = end === '*' ? max : Number.parseInt(end, 10)
        if (!Number.isFinite(s) || !Number.isFinite(e))
          continue

        const lo = Math.max(1, Math.min(s, e))
        const hi = Math.min(max, Math.max(s, e))
        if (lo <= hi)
          ranges.push({ lo, hi })
      }
      else {
        const n = trimmed === '*' ? max : Number.parseInt(trimmed, 10)

        if (Number.isFinite(n) && n > 0 && n <= max) {
          ranges.push({ lo: n, hi: n })
        }
      }
    }

    if (ranges.length === 0)
      return []

    if (existingValues) {
      const matched = new Set<number>()

      for (const val of existingValues) {
        if (ranges.some(r => val >= r.lo && val <= r.hi))
          matched.add(val)
      }

      return [...matched].sort((a, b) => a - b)
    }

    const results = new Set<number>()

    for (const { lo, hi } of ranges) {
      for (let i = lo; i <= hi; i++) {
        results.add(i)
      }
    }

    return [...results].sort((a, b) => a - b)
  }

  /**
   * Get UID validity value for a mailbox
   */
  private getUidValidity(email: string): number {
    // Use a hash of the email to generate a stable UID validity
    let hash = 0

    for (let i = 0; i < email.length; i++) {
      hash = ((hash << 5) - hash) + email.charCodeAt(i)
      hash = hash & hash // Convert to 32-bit integer
    }

    return Math.abs(hash) || 1
  }

  /**
   * Private per-user INBOX prefix for user-written messages (APPEND/COPY/MOVE),
   * preventing cross-tenant injection into the shared SES `incoming/` prefix.
   */
  private getPrivateInboxPrefix(email: string): string {
    return `users/${encodeURIComponent(email.toLowerCase())}/inbox/`
  }

  /**
   * Return a tenant-isolated writable S3 prefix for APPEND/COPY/MOVE, or null
   * if the target is a virtual folder (ALL MAIL, STARRED, IMPORTANT).
   */
  private getWritableFolderPrefix(folder: string, email: string): string | null {
    if (!email) return null
    if (this.isVirtualFolder(folder)) return null

    if (folder.toUpperCase() === 'INBOX') {
      return this.getPrivateInboxPrefix(email)
    }

    const prefix = this.getFolderPrefix(folder, email)
    return prefix || null
  }

  /**
   * Get the S3 prefix for a folder, isolated per user email for non-INBOX folders.
   */
  private getFolderPrefix(folder: string, email?: string): string {
    const normalizedFolder = folder.toUpperCase()
    const userScope = email ? `users/${encodeURIComponent(email.toLowerCase())}/` : ''

    switch (normalizedFolder) {
      case 'INBOX':
        return this.config.prefix || 'incoming/'
      case 'TRASH':
        return `${userScope}trash/`
      case 'SENT':
        return `${userScope}sent/`
      case 'DRAFTS':
        return `${userScope}drafts/`
      case 'JUNK':
        return `${userScope}junk/`
      case 'ARCHIVE':
        return `${userScope}archive/`
      case 'ALL MAIL':
        return '' // All Mail is a virtual folder - handled specially
      case 'STARRED':
        return '' // Starred is a virtual folder - shows flagged messages
      case 'IMPORTANT':
        return '' // Important is a virtual folder - shows important messages
      // Gmail-style Categories
      case 'SOCIAL':
        return `${userScope}categories/social/`
      case 'FORUMS':
        return `${userScope}categories/forums/`
      case 'UPDATES':
        return `${userScope}categories/updates/`
      case 'PROMOTIONS':
        return `${userScope}categories/promotions/`
      default: {
        const safeFolder = folder
          .toLowerCase()
          .replace(/\\/g, '/')
          .split('/')
          .filter(segment => segment && segment !== '.' && segment !== '..')
          .map(segment => encodeURIComponent(segment))
          .join('/')
        if (!safeFolder)
          throw new Error('Invalid mailbox folder name')
        return `${userScope}folders/${safeFolder}/`
      }
    }
  }

  /**
   * Check if a folder is a virtual folder (computed from flags, not S3 storage)
   */
  private isVirtualFolder(folder: string): boolean {
    const virtualFolders = ['ALL MAIL', 'STARRED', 'IMPORTANT']
    return virtualFolders.includes(folder.toUpperCase())
  }

  /**
   * Check if a folder is the Starred folder (shows flagged messages)
   */
  private isStarredFolder(folder: string): boolean {
    return folder.toUpperCase() === 'STARRED'
  }

  /**
   * Check if a folder is the Important folder
   */
  private isImportantFolder(folder: string): boolean {
    return folder.toUpperCase() === 'IMPORTANT'
  }

  /**
   * Check if a folder is the virtual 'All Mail' folder
   */
  private isAllMailFolder(folder: string): boolean {
    return folder.toUpperCase() === 'ALL MAIL'
  }

  /**
   * Auto-categorize an email and copy to the appropriate category folder
   * This mimics Gmail's automatic inbox categorization
   * @param email - User's email address
   * @param s3Key - S3 key of the email
   * @param from - From header value
   * @param headers - All email headers
   * @param raw - Raw email content
   * @returns The category the email was assigned to, or 'primary' if not categorized
   */
  private async autoCategorizeEmail(
    email: string,
    s3Key: string,
    from: string,
    headers: Record<string, string>,
    raw: string
  ): Promise<EmailCategory> {
    // Skip if auto-categorization is disabled
    if (!this.config.categorization?.enabled) {
      return 'primary'
    }

    return this.withUserMetadataLock(email, async () => {
      // Get or create the set of already-categorized keys for this user
      let categorizedKeys = this.categorizedCache.get(email)

      if (!categorizedKeys) {
        categorizedKeys = await this.loadCategorizedKeys(email)
        this.setBoundedUserCache(this.categorizedCache, email, categorizedKeys)
      }

      // Skip if already categorized (checked inside lock to avoid duplicate copies under concurrent loads)
      if (categorizedKeys.has(s3Key)) {
        return 'primary'
      }

      // Categorize the email using config-provided patterns
      const category = categorizeEmail(from, headers, this.config.categorization)

      // If it's a category folder, copy the email there (tenant-scoped per user)
      if (category !== 'primary') {
        const destPrefix = this.getCategoryPrefix(email, category)
        const filename = s3Key.split('/').pop() || `${Date.now()}`
        const newKey = `${destPrefix}${filename}`

        try {
          await this.s3.putObject({
            bucket: this.config.bucket,
            key: newKey,
            body: raw,
            contentType: 'message/rfc822',
          })
          console.log(`Auto-categorized ${s3Key} -> ${category} (${newKey})`)

          categorizedKeys.add(s3Key)
          await this.saveCategorizedKeysLocked(email)
        } catch (err) {
          console.error(`Failed to auto-categorize email to ${category}:`, err)
        }
      }

      return category
    })
  }

  /**
   * Get the tenant-scoped S3 prefix for a category folder
   */
  private getCategoryPrefix(email: string, category: EmailCategory): string {
    const userScope = email ? `users/${encodeURIComponent(email.toLowerCase())}/` : ''

    switch (category) {
      case 'social':
        return `${userScope}categories/social/`
      case 'forums':
        return `${userScope}categories/forums/`
      case 'updates':
        return `${userScope}categories/updates/`
      case 'promotions':
        return `${userScope}categories/promotions/`
      default:
        return this.config.prefix || 'incoming/'
    }
  }

  /**
   * Load the set of already-categorized S3 keys from S3
   */
  private async loadCategorizedKeys(email: string): Promise<Set<string>> {
    try {
      const key = `categorized/${email.replace('@', '_at_')}.json`
      const content = await this.s3.getObject(this.config.bucket, key)
      const data = JSON.parse(content)
      return new Set(data.keys || [])
    } catch {
      return new Set()
    }
  }

  /**
   * Load the set of per-user tombstoned shared incoming/ S3 keys
   */
  private async loadTombstones(email: string): Promise<Set<string>> {
    const cached = this.tombstonesCache.get(email)
    if (cached) return cached

    try {
      const key = `tombstones/${encodeURIComponent(email.toLowerCase())}.json`
      const content = await this.s3.getObject(this.config.bucket, key)
      const data = JSON.parse(content)
      const set = new Set<string>(Array.isArray(data.keys) ? data.keys : [])
      this.setBoundedUserCache(this.tombstonesCache, email, set)
      return set
    }
    catch {
      const empty = new Set<string>()
      this.setBoundedUserCache(this.tombstonesCache, email, empty)
      return empty
    }
  }

  /**
   * Save per-user tombstoned shared incoming/ keys (caller must hold metadata lock)
   */
  private async saveTombstonesLocked(email: string): Promise<void> {
    const tombstones = this.tombstonesCache.get(email)
    if (!tombstones) return

    try {
      const key = `tombstones/${encodeURIComponent(email.toLowerCase())}.json`
      await this.s3.putObject({
        bucket: this.config.bucket,
        key,
        body: JSON.stringify({ keys: Array.from(tombstones) }),
        contentType: 'application/json',
      })
    }
    catch (err) {
      console.error(`Failed to save tombstones for ${email}:`, err)
    }
  }

  /**
   * Save the set of categorized S3 keys to S3 (serialized via per-user metadata lock)
   */
  private async saveCategorizedKeys(email: string): Promise<void> {
    await this.withUserMetadataLock(email, () => this.saveCategorizedKeysLocked(email))
  }

  private async saveCategorizedKeysLocked(email: string): Promise<void> {
    const categorizedKeys = this.categorizedCache.get(email)
    if (!categorizedKeys) return

    try {
      const key = `categorized/${email.replace('@', '_at_')}.json`
      await this.s3.putObject({
        bucket: this.config.bucket,
        key,
        body: JSON.stringify({ keys: Array.from(categorizedKeys) }),
        contentType: 'application/json',
      })
    } catch (err) {
      console.error(`Failed to save categorized keys for ${email}:`, err)
    }
  }

  /**
   * Load flags from S3
   */
  private async loadFlags(email: string): Promise<Record<string, string[]>> {
    const cached = this.flagsCache.get(email)
    if (cached) return cached

    try {
      const flagsKey = `flags/${email.replace('@', '_at_')}.json`
      const content = await this.s3.getObject(this.config.bucket, flagsKey)
      const flags = JSON.parse(content)
      this.setBoundedUserCache(this.flagsCache, email, flags)
      return flags
    } catch {
      // No flags file yet
      const empty: Record<string, string[]> = {}
      this.setBoundedUserCache(this.flagsCache, email, empty)
      return empty
    }
  }

  /**
   * Save flags to S3 (serialized via per-user metadata lock)
   * Note: \Recent flag is NOT persisted per IMAP RFC 3501 - it's a session-level flag
   */
  private async saveFlags(email: string): Promise<void> {
    await this.withUserMetadataLock(email, () => this.saveFlagsLocked(email))
  }

  private async saveFlagsLocked(email: string): Promise<void> {
    const flags = this.flagsCache.get(email)
    if (!flags) return

    try {
      // Filter out \Recent from all flag arrays before saving
      // Per IMAP RFC 3501, \Recent should never be persisted
      const persistableFlags: Record<string, string[]> = {}

      for (const [key, flagList] of Object.entries(flags)) {
        persistableFlags[key] = flagList.filter(f => f !== '\\Recent')
      }

      const flagsKey = `flags/${email.replace('@', '_at_')}.json`
      await this.s3.putObject({
        bucket: this.config.bucket,
        key: flagsKey,
        body: JSON.stringify(persistableFlags),
        contentType: 'application/json',
      })
      console.log(`Saved flags for ${email}`)
    } catch (err) {
      console.error(`Failed to save flags for ${email}:`, err)
    }
  }

  /**
   * Load UID mapping from S3 (maps S3 keys to persistent UIDs)
   */
  private async loadUidMapping(email: string): Promise<{ mapping: Record<string, number>, nextUid: number }> {
    const cached = this.uidMappingCache.get(email)
    const nextUid = this.nextUidCache.get(email)
    if (cached && nextUid !== undefined) {
      return { mapping: cached, nextUid }
    }

    try {
      const uidKey = `uids/${email.replace('@', '_at_')}.json`
      const content = await this.s3.getObject(this.config.bucket, uidKey)
      const data = JSON.parse(content)
      const mapping = data.mapping || {}
      const loadedNextUid = data.nextUid || 1
      this.setBoundedUserCache(this.uidMappingCache, email, mapping)
      this.setBoundedUserCache(this.nextUidCache, email, loadedNextUid)
      return { mapping, nextUid: loadedNextUid }
    } catch {
      // No UID mapping file yet
      const empty: Record<string, number> = {}
      this.setBoundedUserCache(this.uidMappingCache, email, empty)
      this.setBoundedUserCache(this.nextUidCache, email, 1)
      return { mapping: empty, nextUid: 1 }
    }
  }

  /**
   * Save UID mapping to S3 (serialized via per-user metadata lock)
   */
  private async saveUidMapping(email: string): Promise<void> {
    await this.withUserMetadataLock(email, () => this.saveUidMappingLocked(email))
  }

  private async saveUidMappingLocked(email: string): Promise<void> {
    const mapping = this.uidMappingCache.get(email)
    const nextUid = this.nextUidCache.get(email)
    if (!mapping) return

    try {
      const uidKey = `uids/${email.replace('@', '_at_')}.json`
      await this.s3.putObject({
        bucket: this.config.bucket,
        key: uidKey,
        body: JSON.stringify({ mapping, nextUid }),
        contentType: 'application/json',
      })
    } catch (err) {
      console.error(`Failed to save UID mapping for ${email}:`, err)
    }
  }

  /**
   * Get or assign a UID for a message (S3 key)
   * Returns existing UID if message was seen before, assigns new UID otherwise
   */
  private getOrAssignUid(email: string, s3Key: string): number {
    let mapping = this.uidMappingCache.get(email)

    if (!mapping) {
      mapping = {}
      this.setBoundedUserCache(this.uidMappingCache, email, mapping)
    }

    // Return existing UID if message was seen before
    if (mapping[s3Key]) {
      return mapping[s3Key]
    }

    // Assign new UID
    let nextUid = this.nextUidCache.get(email) || 1
    mapping[s3Key] = nextUid
    nextUid++
    this.setBoundedUserCache(this.nextUidCache, email, nextUid)

    return mapping[s3Key]
  }

  /**
   * Return an O(1) UID -> { msg, seqIdx } index for a folder, rebuilding on miss.
   */
  private getUidIndexForFolder(email: string, folder: string, messages: EmailMessage[]): Map<number, { msg: EmailMessage, seqIdx: number }> {
    const key = this.folderCacheKey(email, folder)
    const cached = this.uidIndexCache.get(key)
    if (cached && cached.size === messages.length) {
      return cached
    }
    const index = new Map<number, { msg: EmailMessage, seqIdx: number }>()
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!
      index.set(msg.uid, { msg, seqIdx: i })
    }
    this.uidIndexCache.set(key, index)
    return index
  }

  /**
   * Get messages for a specific folder
   */
  private getMessagesForFolder(email: string, folder: string): EmailMessage[] {
    const userCache = this.messageCache.get(email)
    if (!userCache) return []

    return userCache.get(folder.toUpperCase()) || []
  }

  /**
   * Set messages for a specific folder, enforcing bounded LRU folder & raw-body memory caps.
   */
  private setMessagesForFolder(email: string, folder: string, messages: EmailMessage[]): void {
    const normalizedFolder = folder.toUpperCase()
    const key = this.folderCacheKey(email, normalizedFolder)
    let userCache = this.messageCache.get(email)

    if (!userCache) {
      userCache = new Map()
      this.messageCache.set(email, userCache)
    }

    userCache.set(normalizedFolder, messages)

    // Maintain O(1) UID index alongside folder message cache
    const uidIndex = new Map<number, { msg: EmailMessage, seqIdx: number }>()

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!
      uidIndex.set(msg.uid, { msg, seqIdx: i })
    }

    this.uidIndexCache.set(key, uidIndex)

    // Refresh LRU order
    this.cacheOrder.delete(key)
    this.cacheOrder.set(key, { email, folder: normalizedFolder })

    // Evict oldest cached folders beyond MAX_CACHED_FOLDERS
    while (this.cacheOrder.size > this.MAX_CACHED_FOLDERS) {
      const oldest = this.cacheOrder.entries().next().value
      if (!oldest) break

      const [oldestKey, oldestEntry] = oldest
      this.cacheOrder.delete(oldestKey)
      this.cacheTimestamp.delete(oldestKey)
      this.uidIndexCache.delete(oldestKey)
      const targetUserCache = this.messageCache.get(oldestEntry.email)

      if (targetUserCache) {
        targetUserCache.delete(oldestEntry.folder)
        if (targetUserCache.size === 0)
          this.messageCache.delete(oldestEntry.email)
      }
    }

    // Enforce total raw message body memory budget by shedding cached `raw` from oldest folders first
    let totalRawBytes = 0

    for (const entry of this.cacheOrder.values()) {
      const folderMsgs = this.messageCache.get(entry.email)?.get(entry.folder)
      if (!folderMsgs) continue

      for (const m of folderMsgs) {
        if (m.raw !== undefined)
          totalRawBytes += Buffer.byteLength(m.raw, 'utf8')
      }
    }

    if (totalRawBytes > this.MAX_TOTAL_CACHED_RAW_BYTES) {
      for (const entry of this.cacheOrder.values()) {
        if (totalRawBytes <= this.MAX_TOTAL_CACHED_RAW_BYTES) break

        const folderMsgs = this.messageCache.get(entry.email)?.get(entry.folder)
        if (!folderMsgs) continue

        for (const m of folderMsgs) {
          if (m.raw !== undefined) {
            totalRawBytes -= Buffer.byteLength(m.raw, 'utf8')
            m.raw = undefined
            if (totalRawBytes <= this.MAX_TOTAL_CACHED_RAW_BYTES) break
          }
        }
      }
    }
  }

  /**
   * Get UID counter for a folder
   */
  private getUidCounterForFolder(email: string, folder: string): number {
    const userCounters = this.uidCounter.get(email)
    if (!userCounters) return 0

    return userCounters.get(folder.toUpperCase()) || 0
  }

  /**
   * Set UID counter for a folder (monotonically non-decreasing per RFC 3501 §2.3.1.1)
   */
  private setUidCounterForFolder(email: string, folder: string, value: number): void {
    let userCounters = this.uidCounter.get(email)

    if (!userCounters) {
      userCounters = new Map()
      this.setBoundedUserCache(this.uidCounter, email, userCounters)
    }

    const normalized = folder.toUpperCase()
    const current = userCounters.get(normalized) ?? 0
    userCounters.set(normalized, Math.max(current, value))
  }

  /**
   * Handle XLIST command (deprecated Gmail extension, but some clients use it)
   */
  private async handleXlist(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    // Parse reference and pattern
    const match = args.match(/^"?([^"]*)"?\s+"?([^"]*)"?$/)

    if (!match) {
      this.send(session, `${tag} BAD Invalid XLIST syntax`)
      return
    }

    const [, reference = '', pattern = ''] = match

    // Return folders with Gmail-style XLIST attributes
    if (pattern === '*' || pattern === '%' || pattern === '') {
      this.send(session, `* XLIST (\\HasNoChildren \\Inbox) "/" "INBOX"`)
      this.send(session, `* XLIST (\\HasNoChildren \\Sent) "/" "Sent"`)
      this.send(session, `* XLIST (\\HasNoChildren \\Drafts) "/" "Drafts"`)
      this.send(session, `* XLIST (\\HasNoChildren \\Trash) "/" "Trash"`)
      this.send(session, `* XLIST (\\HasNoChildren \\Spam) "/" "Junk"`)
      this.send(session, `* XLIST (\\HasNoChildren \\AllMail) "/" "All Mail"`)
      this.send(session, `* XLIST (\\HasNoChildren) "/" "Archive"`)
    }

    this.send(session, `${tag} OK XLIST completed`)
  }

  /**
   * Handle CREATE command
   */
  private async handleCreate(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    // For now, acknowledge but don't actually create (S3 doesn't have true folders)
    const mailbox = args.replace(/^"(.*)"$/, '$1')
    this.send(session, `${tag} OK CREATE completed`)
  }

  /**
   * Handle DELETE command
   */
  private async handleDelete(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    // Don't allow deleting system folders
    const mailbox = args.replace(/^"(.*)"$/, '$1').toUpperCase()
    const systemFolders = ['INBOX', 'SENT', 'DRAFTS', 'TRASH', 'JUNK', 'ARCHIVE', 'ALL MAIL']

    if (systemFolders.includes(mailbox)) {
      this.send(session, `${tag} NO Cannot delete system folder`)
      return
    }

    this.send(session, `${tag} OK DELETE completed`)
  }

  /**
   * Handle SUBSCRIBE command
   */
  private async handleSubscribe(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    this.send(session, `${tag} OK SUBSCRIBE completed`)
  }

  /**
   * Handle UNSUBSCRIBE command
   */
  private async handleUnsubscribe(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    this.send(session, `${tag} OK UNSUBSCRIBE completed`)
  }

  /**
   * Handle RENAME command
   */
  private async handleRename(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    // Don't allow renaming system folders
    const match = args.match(/^"?([^"\s]+)"?\s+"?([^"\s]+)"?$/)

    if (!match) {
      this.send(session, `${tag} BAD Invalid RENAME syntax`)
      return
    }

    const oldName = (match[1] || '').toUpperCase()
    const systemFolders = ['INBOX', 'SENT', 'DRAFTS', 'TRASH', 'JUNK', 'ARCHIVE', 'ALL MAIL']

    if (systemFolders.includes(oldName)) {
      this.send(session, `${tag} NO Cannot rename system folder`)
      return
    }

    this.send(session, `${tag} OK RENAME completed`)
  }

  /**
   * Handle APPEND command
   * Format: APPEND mailbox [(flags)] [date] {literal_size}
   */
  private async handleAppend(session: ImapSession, tag: string, args: string): Promise<void> {
    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    console.log(`IMAP APPEND [${session.username}]: parsing args: ${args}`)

    // Parse the APPEND command arguments
    // Format: mailbox [(flags)] [date] {literal_size}
    // Example: "Sent" (\Seen) "03-Dec-2025 17:27:15 -0800" {420}

    // Extract literal size from {N} at the end
    const literalMatch = args.match(/\{(\d+)\}$/)

    if (!literalMatch) {
      this.send(session, `${tag} BAD APPEND requires literal size`)
      return
    }

    const literalSize = Number.parseInt(literalMatch[1] || '0', 10)

    if (!Number.isSafeInteger(literalSize) || literalSize < 0 || literalSize > this.MAX_APPEND_LITERAL_BYTES) {
      this.send(session, `${tag} NO [TOOBIG] APPEND literal exceeds ${this.MAX_APPEND_LITERAL_BYTES} bytes`)
      return
    }

    const argsWithoutLiteral = args.substring(0, args.lastIndexOf('{')).trim()

    // Parse mailbox name (may be quoted)
    let mailbox: string
    let rest: string

    if (argsWithoutLiteral.startsWith('"')) {
      const endQuote = argsWithoutLiteral.indexOf('"', 1)

      if (endQuote === -1) {
        this.send(session, `${tag} BAD Invalid mailbox name`)
        return
      }

      mailbox = argsWithoutLiteral.substring(1, endQuote)
      rest = argsWithoutLiteral.substring(endQuote + 1).trim()
    }
    else {
      const spaceIdx = argsWithoutLiteral.indexOf(' ')

      if (spaceIdx === -1) {
        mailbox = argsWithoutLiteral
        rest = ''
      }
      else {
        mailbox = argsWithoutLiteral.substring(0, spaceIdx)
        rest = argsWithoutLiteral.substring(spaceIdx + 1).trim()
      }
    }

    if (!this.isValidMailboxName(mailbox)) {
      this.send(session, `${tag} BAD Invalid mailbox name`)
      return
    }

    // Reject virtual folders before reading literal data
    if (this.isVirtualFolder(mailbox)) {
      this.send(session, `${tag} NO [CANNOT] Cannot APPEND to virtual folder`)
      return
    }

    // Parse optional flags (in parentheses)
    let flags: string[] = []
    const flagsMatch = rest.match(/^\(([^)]*)\)/)

    if (flagsMatch) {
      flags = (flagsMatch[1] || '').split(/\s+/).filter(f => f.length > 0)

      if (flags.some(flag => !this.isValidImapFlag(flag))) {
        this.send(session, `${tag} BAD Invalid flag syntax`)
        return
      }

      rest = rest.substring(flagsMatch[0].length).trim()
    }

    // Parse optional date (in quotes)
    let date: string | undefined

    if (rest.startsWith('"')) {
      const endQuote = rest.indexOf('"', 1)

      if (endQuote !== -1) {
        date = rest.substring(1, endQuote)
      }
    }

    console.log(`IMAP APPEND [${session.username}]: mailbox=${mailbox}, flags=[${flags.join(', ')}], date=${date}, size=${literalSize}`)

    // Set up pending literal state (stream chunks incrementally instead of pre-allocating literalSize)
    session.pendingLiteral = {
      tag,
      command: 'APPEND',
      args,
      size: literalSize,
      chunks: [],
      collected: 0,
      mailbox,
      flags,
      date,
    }

    // Send continuation response to request literal data
    this.send(session, '+ Ready for literal data')
  }

  /**
   * Complete the APPEND command after literal data is collected
   */
  private async completeAppend(session: ImapSession, pending: PendingLiteral): Promise<void> {
    const { tag, mailbox, flags, chunks, size } = pending
    const data = Buffer.concat(chunks, size)

    if (!this.isAuthenticated(session)) {
      this.send(session, `${tag} NO Must authenticate first`)
      return
    }

    if (!mailbox) {
      this.send(session, `${tag} NO APPEND failed: no mailbox specified`)
      return
    }

    // Use tenant-isolated writable prefix (routes INBOX to users/<email>/inbox/ and rejects virtual folders)
    const prefix = this.getWritableFolderPrefix(mailbox, session.email)

    if (!prefix) {
      this.send(session, `${tag} NO [CANNOT] Cannot APPEND to virtual folder`)
      return
    }

    console.log(`IMAP APPEND [${session.username}]: Saving ${data.length} bytes to ${mailbox} (prefix: ${prefix})`)

    // Generate a unique message ID for S3 key
    const messageId = `${Date.now()}-${crypto.randomUUID().substring(0, 8)}`
    const s3Key = `${prefix}${messageId}`

    // Save the message to S3
    await this.s3.putObject({
      bucket: this.config.bucket,
      key: s3Key,
      body: data.toString('utf-8'),
      contentType: 'message/rfc822',
    })

    console.log(`IMAP APPEND [${session.username}]: Saved message to s3://${this.config.bucket}/${s3Key}`)

    // Get or assign UID and save flags atomically under the per-user metadata lock
    const email = session.email
    const uid = await this.withUserMetadataLock(email, async () => {
      const uidMapping = await this.loadUidMapping(email)
      const assignedUid = uidMapping.nextUid++
      uidMapping.mapping[s3Key] = assignedUid
      this.setBoundedUserCache(this.nextUidCache, email, uidMapping.nextUid)
      await this.saveUidMappingLocked(email)

      if (flags && flags.length > 0) {
        const allFlags = await this.loadFlags(email)
        allFlags[s3Key] = flags
        await this.saveFlagsLocked(email)
      }

      return assignedUid
    })

    const uidValidity = this.getUidValidity(email)

    console.log(`IMAP APPEND [${session.username}]: Assigned UID ${uid} to message`)

    // Return success with APPENDUID response code
    this.send(session, `${tag} OK [APPENDUID ${uidValidity} ${uid}] APPEND completed`)
  }
}

/**
 * Create and start an IMAP server
 */
export async function startImapServer(config: ImapServerConfig): Promise<ImapServer> {
  const server = new ImapServer(config)
  await server.start()
  return server
}
