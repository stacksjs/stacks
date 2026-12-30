/**
 * i18n bag passed to STX email templates at render time. Stacks emails
 * are STX templates, so keys and values are user-defined per template.
 * The shape is intentionally open: each template declares its own
 * placeholders and the renderer interpolates them as-is.
 */
export interface I18n {
  [key: string]: unknown
}

export interface AutoResponderConfig {
  enabled: boolean
  subject: string
  body: string
  schedule?: {
    start?: string
    end?: string
  }
}

export interface EmailFilterRule {
  field: 'from' | 'to' | 'subject' | 'body'
  operator: 'contains' | 'equals' | 'startsWith' | 'endsWith' | 'regex'
  value: string
  action: 'move' | 'delete' | 'forward' | 'label'
  actionValue?: string
}

export interface MailboxConfig {
  /** Email address - e.g., 'chris@stacksjs.com' */
  email?: string
  displayName?: string
  /**
   * Password for IMAP/SMTP authentication.
   * If not provided, will be looked up from MAIL_PASSWORD_<USERNAME> env var.
   * Passwords are stored in AWS Secrets Manager after first deploy.
   */
  password?: string
  /** Initial credentials preserve user password changes on redeploy. Managed
   * credentials are reconciled with the configured value on every deploy.
   * `initial-change` additionally requires first-time password setup in webmail.
   * It applies when Mail creates a new account and preserves later user changes.
   */
  passwordPolicy?: 'initial' | 'initial-change' | 'managed'
  /**
   * Recovery address: where the mail server's webmail "Forgot password?"
   * sends a single-use reset link for this mailbox. It must be outside the
   * mailbox itself, e.g. a personal address at another provider.
   *
   * Without it, a forgotten password can only be reset by an operator.
   * @example 'pawel@outlook.de'
   */
  recovery?: string
  /**
   * How deploys treat `recovery`, mirroring `passwordPolicy`.
   *
   * - `'initial'` (default): set on every deploy until the mailbox owner
   *   changes or removes it in webmail; from then on their choice stands.
   * - `'managed'`: the configured address is reapplied on every deploy,
   *   replacing whatever the owner set.
   */
  recoveryPolicy?: 'initial' | 'managed'
  forwardTo?: string[]
  autoResponder?: AutoResponderConfig
  filters?: EmailFilterRule[]
}

export interface MailServerInstanceConfig {
  /**
   * EC2 instance type for the mail server
   * @default 't4g.nano' for serverless, 't3.small' for server mode
   */
  type?: 't4g.nano' | 't4g.micro' | 't4g.small' | 't4g.medium' | 't3.nano' | 't3.micro' | 't3.small' | 't3.medium' | 't3.large' | 't3.xlarge'

  /**
   * Use spot instance for cost savings (~70% cheaper)
   * Note: Spot instances can be interrupted with 2-minute warning
   * @default false
   */
  spot?: boolean

  /**
   * Root volume size in GB
   * @default 8 for serverless, 30 for server mode
   */
  diskSize?: number

  /**
   * SSH key pair name for instance access (optional)
   */
  keyPair?: string
}

export interface MailServerPortsConfig {
  /**
   * Standard SMTP port
   * @default 25
   */
  smtp?: number

  /**
   * SMTP over TLS (implicit TLS)
   * @default 465
   */
  smtps?: number

  /**
   * SMTP submission port (STARTTLS)
   * @default 587
   */
  submission?: number

  /**
   * IMAP port (plaintext, not recommended)
   * @default 143
   */
  imap?: number

  /**
   * IMAP over TLS
   * @default 993
   */
  imaps?: number

  /**
   * POP3 port (plaintext, not recommended)
   * @default 110
   */
  pop3?: number

  /**
   * POP3 over TLS
   * @default 995
   */
  pop3s?: number
}

export interface MailServerFeaturesConfig {
  /**
   * Enable IMAP server
   * @default true
   */
  imap?: boolean

  /**
   * Enable POP3 server
   * @default true
   */
  pop3?: boolean

  /**
   * Enable webmail interface (future)
   * @default false
   */
  webmail?: boolean

  /**
   * Enable CalDAV for calendar sync
   * @default false
   */
  calDAV?: boolean

  /**
   * Enable CardDAV for contacts sync
   * @default false
   */
  cardDAV?: boolean

  /**
   * Enable Exchange ActiveSync
   * @default false
   */
  activeSync?: boolean
}

/**
 * Email category types for automatic email categorization (Gmail-style)
 */
export type EmailCategory = 'social' | 'forums' | 'updates' | 'promotions' | 'primary'

/**
 * Patterns for matching emails to categories
 */
export interface CategoryPatterns {
  /**
   * Domain names to match (e.g., 'facebookmail.com', 'twitter.com')
   * Matched against the sender's email domain
   */
  domains?: string[]

  /**
   * Substrings to match in the sender address (e.g., 'notification@', '@social.')
   */
  substrings?: string[]

  /**
   * Email headers to match (e.g., { 'list-id': [''], 'precedence': ['list', 'bulk'] })
   * Empty string array means "header exists"
   */
  headers?: Record<string, string[]>
}

/**
 * Configuration for automatic email categorization
 */
export interface EmailCategorizationConfig {
  /**
   * Enable automatic email categorization into Gmail-style folders
   * @default true
   */
  enabled?: boolean

  /**
   * Social category patterns (Facebook, Twitter, LinkedIn, etc.)
   */
  social?: CategoryPatterns

  /**
   * Forums category patterns (mailing lists, Google Groups, etc.)
   */
  forums?: CategoryPatterns

  /**
   * Updates category patterns (GitHub, Stripe, shipping notifications, etc.)
   */
  updates?: CategoryPatterns

  /**
   * Promotions category patterns (marketing emails, newsletters, etc.)
   */
  promotions?: CategoryPatterns
}

export type MailboxUserBackend = { driver: 'external' } | {
  driver: 'dynamodb'
  /** Existing table used by the mailbox verifier. Never created by the CLI. */
  table: string
  region?: string
}

export interface EmailServerConfig {
  enabled: boolean
  scan?: boolean // spam/virus scanning
  /** Require full-address mailboxes for this domain on the shared native Mail server. */
  exactMailboxes?: boolean
  /** Explicit backend for mail:user:* commands. Missing/external refuses AWS access. */
  mailboxUsers?: MailboxUserBackend

  /**
   * Generate a password for every declared mailbox that does not have one.
   *
   * A deploy will not otherwise create a mailbox whose password it had to
   * invent — an unretrievable credential is a mailbox nobody can open. With
   * this on, each generated password is written back to `.env.production` as
   * `MAIL_PASSWORD_<LOCALPART>`, encrypted, before it is used. So it IS
   * retrievable, and the next deploy reads it back as an explicit password
   * rather than rotating it out from under every configured client.
   *
   * A generated password is printed only to an interactive terminal outside
   * CI. A CI deploy logs where it was saved instead; read it back with
   * `buddy env:get MAIL_PASSWORD_<LOCALPART> --file .env.production`.
   *
   * Leave it off to declare each password yourself.
   * @default false
   */
  generatePasswords?: boolean

  /**
   * This application sends mail on behalf of other domains: a sending
   * service, such as CommsHQ, whose customers have each proved their domain
   * to it.
   *
   * With it on, the deploy names the application's sender (`from.address`,
   * which must be one of its declared mailboxes) in the mail server's
   * `SMTP_RELAY_ACCOUNTS`. The mail server then accepts a message from that
   * account for another domain's address only when the message carries a
   * DKIM signature that verifies against a key that domain publishes: the
   * application must sign each customer's mail with that customer's key.
   * Without it, the mail server refuses every author but the account itself.
   *
   * `true` relays through `from.address`; a mailbox name (`'no-reply'`) or
   * a full address names the account outright, for a service whose sender
   * is set per environment.
   * @default false
   */
  relay?: boolean | string

  /**
   * Reconcile this application's domains, mailboxes, and forwarding rules on
   * another ts-cloud project's Hetzner server instead of the application box.
   * This keeps application compute dedicated while sharing one mail daemon.
   * @example 'stacks'
   */
  attachTo?: string

  /**
   * Server mode:
   * - 'server': Full-featured Zig mail server with IMAP, POP3, CalDAV, etc. (default)
   * - 'serverless': Lightweight TypeScript/Bun server (~$3/month)
   * @default 'server'
   */
  mode?: 'serverless' | 'server'

  /**
   * The DMARC record `buddy deploy` publishes for this domain.
   *
   * `p=quarantine` is the default because it is right for a domain that already
   * sends. It is the wrong default for a domain that does not yet: the same
   * deploy that first authorizes a new domain would also start diverting its
   * mail the moment anything misaligns, which is how a launch loses its
   * confirmation emails. Declare `'none'` while a domain is young, read the
   * aggregate reports, then tighten.
   *
   * @example { policy: 'none', reportTo: 'chris@acme.com' }
   */
  dmarc?: {
    /** @default 'quarantine' */
    policy?: 'none' | 'quarantine' | 'reject'
    /** Where aggregate reports go. Defaults to the configured from-address. */
    reportTo?: string
  }

  /**
   * Gmail Postmaster Tools, which reports how Gmail receives this domain's
   * mail: spam rate, reputation, authentication. It is the only view of why
   * Gmail files mail as spam when SPF, DKIM and DMARC all pass.
   *
   * Google issues the verification value per Google account, so it cannot be
   * generated: add the domain at https://postmaster.google.com (Manage domains,
   * Add new domain), copy the TXT value it shows, and set it here. Every
   * `buddy deploy` then keeps that record published at the apex beside the
   * SPF record, without touching any other verification TXT there. Until it is
   * set, the deploy prints where to get it; `false` silences that.
   *
   * @example { google: 'google-site-verification=tEYT8VqGcB7WEF_vRq55p8HWJhmL0rD-uqIjM8fNbKg' }
   */
  postmaster?: false | {
    /** The TXT value, with or without its `google-site-verification=` prefix. */
    google?: string
  }

  storage?: {
    bucket?: string
    retentionDays?: number
    archiveAfterDays?: number
  }
  forwarding?: Record<string, string[]> // alias -> destinations
  autoResponders?: AutoResponderConfig[]

  /**
   * Mail server instance configuration
   * Controls the EC2 instance that runs IMAP/SMTP
   */
  instance?: MailServerInstanceConfig

  /**
   * Mail server ports configuration
   */
  ports?: MailServerPortsConfig

  /**
   * Mail server features (only available in 'server' mode)
   */
  features?: MailServerFeaturesConfig

  /**
   * Subdomain for the mail server
   * @default 'mail'
   * @example 'mail' -> mail.yourdomain.com
   */
  subdomain?: string

  /**
   * Automatic email categorization (Gmail-style folders)
   * Categorizes incoming emails into Social, Forums, Updates, Promotions folders
   */
  categorization?: EmailCategorizationConfig
}

export interface EmailNotificationsConfig {
  newEmail?: boolean
  bounces?: boolean
  complaints?: boolean
}

export interface EmailOptions {
  from: {
    name: string
    address: string
  }

  /**
   * Where replies go when a message names no reply-to of its own: a
   * monitored inbox behind a no-reply `from`. `mail.alwaysReplyTo()` still
   * overrides it, and a message's own `replyTo` keeps precedence over it.
   */
  replyTo?: {
    name?: string
    address: string
  }

  mailboxes: Array<string | MailboxConfig>

  /**
   * Auto-forwarding rules for received mail, provisioned to the mail server's
   * readable `forwards.json` (re-read on every message — edits take effect
   * with no restart).
   *
   * Key   = the delivered mailbox: the full address for a per-domain isolated
   *         mailbox (e.g. `'no-reply@acme.com'`), or a bare local-part for a
   *         legacy role mailbox (e.g. `'postmaster'`).
   * Value = destination addresses. Targets on a local domain are written
   *         straight to that mailbox's Maildir; external targets are relayed.
   *         A copy also stays in the source mailbox.
   *
   * @example { 'no-reply@acme.com': ['chris@acme.com'] }
   */
  forwards?: Record<string, string[]>

  domain?: string

  url: string
  charset: string

  server: EmailServerConfig
  notifications?: EmailNotificationsConfig

  /**
   * The public newsletter signup (`POST /api/email/subscribe`).
   *
   * `doubleOptIn`: the default list, when the first signup creates it, asks
   * each address to confirm by email before it joins. Off by default. A list
   * that already exists keeps its own `double_opt_in`.
   *
   * `signup: false`: the signup and its confirmation link are not mounted, for
   * a deployment that takes no signups. Unsubscribe stays mounted. On by default.
   */
  newsletter?: { doubleOptIn?: boolean, signup?: boolean }

  default: 'log' | 'capture' | 'ses' | 'sendgrid' | 'mailgun' | 'mailtrap' | 'smtp' | 'commshq' | 'postshiba' | 'stacks-mail' | 'mail' | 'failover' | 'round-robin'

  /**
   * Ordered list of mail driver names tried when `default` is `'failover'`.
   */
  failover?: string[]

  /**
   * Pool of mail driver names rotated across when `default` is `'round-robin'`.
   */
  roundRobin?: string[]

  /**
   * Suppression-list enforcement policy (stacksjs/stacks#1880).
   *
   * - `'strict'`                — block all sends to suppressed
   *   recipients (default)
   * - `'transactional-allowed'` — block broadcasts; allow messages
   *   with `tag: 'transactional'`
   * - `'off'`                   — never block; the suppression
   *   table is just a tracking record
   *
   * The check is opt-in at the table level — apps that haven't
   * created the `email_suppressions` table see "always allowed"
   * with a one-shot warn.
   */
  suppressionPolicy?: 'strict' | 'transactional-allowed' | 'off'

  /**
   * URL prefix the framework's default unsubscribe route mounts
   * under (stacksjs/stacks#1880). Defaults to
   * `/_stacks/email/unsubscribe`. The full link is built as
   * `${app.url}${unsubscribeRoute}/${signed-token}`.
   */
  unsubscribeRoute?: string

  /**
   * Credentials of the provider event webhooks (`/webhooks/email/*`), for an
   * app that keeps them in config instead of the environment.
   */
  webhooks?: {
    /** Falls back to `MAILGUN_WEBHOOK_SIGNING_KEY`. */
    mailgun?: { signingKey?: string }
    /** Falls back to `POSTMARK_WEBHOOK_USERNAME` and `POSTMARK_WEBHOOK_PASSWORD`. */
    postmark?: { username?: string, password?: string, ipAllowlist?: readonly string[] }
    ses?: {
      /** The SNS topic SES publishes to. Falls back to `SES_SNS_TOPIC_ARN`. */
      expectedTopicArn?: string
      /** Confirm the topic's subscription when SNS asks. On by default. */
      autoConfirmSubscriptions?: boolean
      /**
       * Accept SHA-1 signatures. An SNS topic uses them until its
       * `SignatureVersion` attribute is set to 2, and is refused until then.
       * Prefer changing the topic. Off by default.
       */
      allowSha1?: boolean
    }
    /** Falls back to `SENDGRID_WEBHOOK_PUBLIC_KEY`. */
    sendgrid?: { publicKeyPem?: string }
    /** Falls back to `POSTSHIBA_WEBHOOK_SECRET`. */
    postshiba?: { signingSecret?: string }
    /** Falls back to `COMMSHQ_WEBHOOK_SECRET`. */
    commshq?: { signingSecret?: string }
  }
}

export type EmailConfig = Partial<EmailOptions>

export interface MailtrapConfig extends EmailDriverConfig {
  token: string
  inboxId?: number
}

export interface EmailSuppressedRecipient {
  address: string
  reason?: string
}

interface EmailResultFields {
  message: string
  provider: string
  /** Recipients the provider reported it skipped, on either send outcome. */
  suppressed?: EmailSuppressedRecipient[]
  /** Additional metadata from the email provider */
  metadata?: Record<string, unknown>
}

/** A delivery the provider accepted. What `mail.sendOrFail()` resolves with. */
export interface EmailSent extends EmailResultFields {
  success: true
  messageId?: string
}

/** A delivery that did not happen: unreachable host, rejected, suppressed. */
export interface EmailFailed extends EmailResultFields {
  success: false
  messageId?: undefined
}

/**
 * The outcome `mail.send()` resolves with, either way.
 *
 * `send()` does not throw when delivery fails; it resolves with `success:
 * false`. A union rather than one shape with a boolean, so a caller has to
 * narrow on `success` before it can treat the result as sent, and so
 * `sendOrFail()` can say in its type that it only ever resolves with a sent one
 * (stacksjs/stacks#2930).
 */
export type EmailResult = EmailSent | EmailFailed

// Base configuration interface
export interface EmailDriverConfig {
  maxRetries?: number
  retryTimeout?: number
}

/**
 * A template variable: a scalar, or the lists and records an `.stx` template
 * iterates over (the same shape as `TemplateVariableValue` in `@stacksjs/email`).
 */
export type EmailTemplateVariableValue =
  | string
  | number
  | boolean
  | undefined
  | null
  /** Pre-rendered HTML marked with `safe()`, spliced in unescaped. */
  | { readonly __safeHtml: true, readonly value: string }
  | readonly EmailTemplateVariableValue[]
  | { readonly [key: string]: EmailTemplateVariableValue }

/** Options for email template rendering */
export interface EmailTemplateOptions {
  /** Template variables to replace */
  variables?: Record<string, EmailTemplateVariableValue>
  /** Layout to wrap the template in */
  layout?: string | false
  /** Subject line for the email */
  subject?: string
  /** Run the CSS inliner over the rendered HTML (defaults to on in production). */
  inline?: boolean
}

// Email driver interface
export interface EmailDriver {
  /** Driver name */
  name: string

  /** Send an email */
  send: (message: EmailMessage, options?: EmailTemplateOptions) => Promise<EmailResult>

  /** Configure the driver */
  configure: (config: EmailDriverConfig) => void
}

export interface EmailMessage {
  /** Sender email address (optional, will use config default if not provided) */
  from?: EmailAddress
  /** Primary recipient(s) */
  to: string | string[] | EmailAddress[]
  /** Carbon copy recipient(s) */
  cc?: string | string[] | EmailAddress[]
  /** Blind carbon copy recipient(s) */
  bcc?: string | string[] | EmailAddress[]
  /**
   * Reply-To address(es) for the outgoing message.
   *
   * Drivers must propagate this to the provider's equivalent field
   * (`ReplyToAddresses` on SES, `h:Reply-To` on Mailgun, `reply_to` on
   * SendGrid, a `Reply-To:` header for SMTP). Previously the field
   * lived as an `as any` stash on the message (stacksjs/stacks#1871 M-4)
   * — promoting it to a first-class slot means drivers can be
   * checked at compile time for coverage.
   */
  replyTo?: EmailAddress | EmailAddress[] | string | string[]
  /** Email subject line */
  subject: string
  /** Path to the STX email template */
  template?: string
  /** Direct HTML content for the email body */
  html?: string
  /** Plain text fallback (recommended for accessibility) */
  text?: string
  /** Optional attachments */
  attachments?: EmailAttachment[]
  /**
   * Extra raw headers to inject into the outgoing envelope.
   * Used by the newsletter package for `List-Unsubscribe` /
   * `List-Unsubscribe-Post` (RFC 8058). Drivers that don't yet wire
   * this through silently ignore — it never affects transactional
   * sends.
   */
  headers?: Record<string, string>
  /** Optional callback after successful delivery */
  onSuccess?: () => Promise<{ message: string }> | { message: string }
  /** Optional callback after failed delivery */
  onError?: (error: Error) => Promise<{ message: string }> | { message: string }
  /** Optional custom handler */
  handle?: () => Promise<{ message: string }> | { message: string }
  /**
   * Caller-supplied idempotency key (stacksjs/stacks#1871 M-8).
   *
   * When set, `mail.send()` consults an `email_idempotency` dedup
   * table before dispatching to the driver:
   *   - hit: returns the cached EmailResult from the first send
   *   - miss: dispatches, then records the result under the key
   *
   * Why it matters: queued send retries (the framework retries 3×
   * with backoff) and external retry loops (webhook handlers that
   * re-fire on transient failures, request POSTs that the user
   * double-clicks) can otherwise deliver the same email multiple
   * times. The key turns those retries into safe no-ops.
   *
   * Construction guidance: derive the key from the business event
   * the email represents — e.g. `welcome:${userId}`,
   * `order-confirmation:${orderId}:${attempt}`, not from message
   * content (which would collide across unrelated sends).
   *
   * The dedup table is opt-in. When the migration hasn't been run
   * yet, the framework warns once and falls back to "send every
   * time" so unrelated apps aren't broken by the new behavior.
   */
  idempotencyKey?: string
  /**
   * Classification used by the suppression-policy check
   * (stacksjs/stacks#1880). Set to `'transactional'` for messages
   * that should bypass suppression when
   * `email.suppressionPolicy: 'transactional-allowed'` is
   * configured — password resets, billing receipts, magic-link
   * sign-ins.
   *
   * Set to `'broadcast'` (or omit) for marketing / newsletter
   * sends; those get blocked when the recipient is suppressed.
   *
   * Under the default `'strict'` policy this field has no effect
   * — both transactional and broadcast sends get blocked. Apps
   * that need to send password-reset emails to bounced addresses
   * (rare, but legitimate) opt into `'transactional-allowed'` AND
   * tag the message.
   */
  tag?: 'transactional' | 'broadcast'
  /**
   * The envelope sender (`MAIL FROM`), where it is not the From address.
   *
   * Bounces go here, and SPF is checked against its domain. A service that
   * sends on behalf of other domains keeps this on a domain of its own, so
   * its mail server's SPF record covers every message, and lets the DKIM
   * signature (see {@link dkim}) carry the From domain. Only the SMTP driver
   * has an envelope to set; the others ignore it.
   */
  envelopeFrom?: string
  /**
   * Sign the message with this domain's DKIM key before it is handed to the
   * mail server, so the server only has to carry it.
   *
   * This is what lets mail go out from a domain the mail server holds no key
   * for: the signature's `d=` aligns with the From domain and DMARC passes on
   * it. Honoured by the SMTP driver, which builds the bytes that are signed.
   */
  dkim?: {
    /** The signing domain, `d=`. */
    domain: string
    /** The selector the key is published under. */
    selector: string
    /** The private key, PEM. */
    privateKey: string
  }
}

// Email interfaces
export interface EmailAddress {
  address: string
  name?: string
}

export interface EmailAttachment {
  filename: string
  content: string | Uint8Array
  contentType?: string
  encoding?: 'base64' | 'binary' | 'hex' | 'utf8'
  /** Content-ID of an image the HTML shows with `<img src="cid:...">`. */
  cid?: string
  /** Defaults to `'inline'` when `cid` is set, otherwise `'attachment'`. */
  disposition?: 'attachment' | 'inline'
}
// Helper functions for all drivers

export interface SESConfig extends EmailDriverConfig {
  region: string
  credentials?: {
    accessKeyId: string
    secretAccessKey: string
  }
}

// SendGrid implementation
export interface SendGridConfig extends EmailDriverConfig {
  apiKey: string
}

export interface RenderOptions {
  props?: Record<string, unknown>
  i18n?: I18n
}

export interface MailtrapSuccessResponse {
  success: boolean
  message_ids: string[]
  errors?: never
}

export interface MailtrapErrorResponse {
  success: false
  errors: {
    email?: string[]
    message?: string[]
    [key: string]: string[] | undefined
  }
  message_ids?: never
}

export type MailtrapResponse = MailtrapSuccessResponse | MailtrapErrorResponse
