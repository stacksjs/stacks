---
name: stacks-email
description: Use for email delivery, app/Mail/ Mailables, stx email templates, SES/SendGrid/Mailgun/SMTP drivers, EmailSDK, inbound MIME. Covers @stacksjs/email.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Email

Multi-driver email system with template rendering, S3-based inbox management, and 7 built-in drivers.

## Key Paths
- Core package: `storage/framework/core/email/src/`
- Configuration: `config/email.ts`
- Application mail: `app/Mail/`
- Persistence models: `storage/framework/defaults/app/Models/EmailSuppression.ts`, `EmailIdempotency.ts`, `EmailWebhookEvent.ts`
- Email layouts: `storage/framework/defaults/resources/emails/layouts/`
- Email resources: `storage/framework/defaults/resources/emails/`

## Source Files
```
email/src/
├── index.ts          # All exports
├── email.ts          # Email class + Mail singleton
├── template.ts       # Template rendering engine
├── inbound-parser.ts # Bounded RFC MIME parsing for inbound mail
├── types.ts          # Types and interfaces
├── sdk/index.ts      # EmailSDK (send + inbox and attachment management)
└── drivers/
    ├── base.ts       # BaseEmailDriver abstract class
    ├── ses.ts        # AWS SES driver
    ├── sendgrid.ts   # SendGrid driver
    ├── mailgun.ts    # Mailgun driver
    ├── mailtrap.ts   # Mailtrap driver (sandbox/production)
    └── smtp.ts       # Raw SMTP driver (TLS/STARTTLS)
```

`log` and `capture` are also registered by the Mail singleton. `log` writes
messages to `storage/logs/mail/` for local inspection. `capture` keeps messages
in memory for deterministic tests. Unsupported names fail at the first send,
so `MAIL_MAILER` must be one of `smtp`, `ses`, `sendgrid`, `mailgun`,
`mailtrap`, `log`, or `capture`.

## Mail Singleton

```typescript
import { mail } from '@stacksjs/email'

// Throws EmailDeliveryError when it was not delivered. The default choice:
// a try/catch around it means what it looks like.
await mail.sendOrFail({
  from: { name: 'App', address: 'noreply@app.com' },
  to: 'user@example.com',
  subject: 'Welcome',
  html: '<h1>Hello!</h1>',
  text: 'Hello!'
})

// send() does NOT throw on a failed delivery; it resolves with success: false.
// For callers that aggregate outcomes, and they must check it.
const result = await mail.send({ to: 'user@example.com', subject: 'Digest', text: '...' })
if (!result.success)
  failed.push(result.message)

// Switch driver
const sendgridMail = mail.use('sendgrid')
await sendgridMail.send(message)
```

`mail.send()` always returns an `EmailResult`, typed as `EmailSent | EmailFailed`,
and `sendOrFail()` resolves with `EmailSent`. Never wrap `send()` in `try`/`catch`
and count the absence of an exception as delivered: a newsletter was recorded as
sent while its SMTP host was unreachable that way (#2930). Provider rejection is represented
as `{ success: false, message, provider }`, which is useful for campaign jobs
that aggregate individual outcomes. It may still throw for invalid framework
configuration. `mail.sendOrFail()` returns the same successful result and throws
`EmailDeliveryError` for a structured provider failure. Use `sendOrFail()` when
an action reports that mail was sent, when a caller relies on `.catch()`, or when
delivery status is persisted after the call.

Keep template rendering fallback separate from provider delivery. Resolve HTML
and text first, fall back to plain text only when rendering fails, then call
`sendOrFail()` once outside the template `try` block.

## Email Class

```typescript
const email = new Email({
  name: 'WelcomeEmail',
  subject: 'Welcome!',
  to: 'user@example.com',
  from: { name: 'App', address: 'noreply@app.com' },
  template: 'welcome',     // looks for welcome.stx or welcome.html
  handle: async () => ({ message: 'sent' }),
  onError: async (err) => ({ message: err.message }),
  onSuccess: () => console.log('Sent!')
})

const html = await email.renderTemplate()
await email.send()
await email.send('override@email.com')
```

## Template Rendering

```typescript
import { template, renderHtml, templateExists, listTemplates } from '@stacksjs/email'

const { html, text } = await template('welcome', {
  variables: { name: 'John', url: 'https://app.com' },
  layout: 'base',   // HTML layout, or false; STX templates own their layout
  subject: 'Welcome'
})

// Raw HTML rendering
const { html, text } = renderHtml('<h1>Hello {{name}}</h1>', { name: 'World' })

templateExists('welcome')   // boolean
listTemplates()              // string[]
```

Variable interpolation uses `{{ variable }}` syntax. Templates can be `.stx` (processed by STX engine) or `.html`.

## EmailSDK (Inbox Management via S3)

```typescript
import { emailSDK, sendEmail, getInbox, searchEmails, deleteEmail } from '@stacksjs/email'

// Send
await sendEmail({ from: { address: 'a@b.com' }, to: 'c@d.com', subject: 'Hi', html: '<p>Hello</p>' })

// Send with template
await emailSDK.sendTemplate({ to: 'user@example.com', template: 'welcome', data: { name: 'John' } })

// Read inbox (from S3)
const emails = await getInbox('chris', { limit: 20 })
const email = await emailSDK.getEmail('chris', messageId)
const attachments = await emailSDK.getAttachments('chris', messageId)
const download = await emailSDK.getAttachment('chris', messageId, attachments?.[0]?.id || '')

// Search
const results = await searchEmails('chris', { from: 'boss', after: new Date('2024-01-01'), hasAttachments: true })

// Manage
await emailSDK.markAsRead('chris', messageId)
await emailSDK.markAsUnread('chris', messageId)
await deleteEmail('chris', messageId)
```

## Built-in Drivers

### SES Driver
- Uses the `SESClient` from `@stacksjs/ts-cloud`
- Lazy-loads client on first send
- Supports `Source` formatting: `"Name" <address>`

### SendGrid Driver
- API key from config/env
- Multipart content (HTML + text)
- Attachment support (base64 encoding)
- Retry with exponential backoff

### Mailgun Driver
- FormData construction with recipients
- CC/BCC support
- Attachment handling via FormData
- Configurable domain and endpoint

### Mailtrap Driver
- `MAILTRAP_INBOX_ID` picks the API: set, mail is captured in that sandbox
  inbox (`sandbox.api.mailtrap.io/api/send/<inbox>`); unset, it is delivered
  through the Sending API (`send.api.mailtrap.io/api/send`)
- `MAILTRAP_HOST` overrides the host for either; blank means Mailtrap's own
- A 4xx other than 429 is not retried

### SMTP Driver
- Raw TCP/TLS socket connection
- STARTTLS upgrade support
- AUTH LOGIN authentication
- MIME multipart (text + HTML)
- 30-second connection timeout
- Command queue-based protocol

## Environment-backed configuration

The source of truth for dashboard mail settings is `.env`:

- Common: `MAIL_MAILER`, `MAIL_FROM_NAME`, `MAIL_FROM_ADDRESS`
- SMTP: `MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`,
  `MAIL_ENCRYPTION`
- SES: `AWS_SES_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
- SendGrid: `SENDGRID_API_KEY`
- Mailgun: `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_ENDPOINT`
- Mailtrap: `MAILTRAP_HOST`, `MAILTRAP_TOKEN`, `MAILTRAP_INBOX_ID`

The dashboard endpoints are `GET` and `PUT` at
`/api/dashboard/mail-settings`. They are guarded outside local development,
return no stored secret values, preserve a secret when its input is blank, and
require an explicit clear flag to remove one. Reads and writes go through the
environment-layers service: each value is read from, and saved to, the env
file the app loads it from, so a key set in `.env.<env>` is edited there and
not in `.env`. A mail key a later file holds encrypted beyond the server's
reach is named on the page. Writes are atomic, keep a machine-local backup
per file under `storage/framework/runtime/dashboard/`, and reject stale
revisions instead of overwriting concurrent edits.

## Driver Interface

```typescript
abstract class BaseEmailDriver {
  abstract name: string
  abstract send(message: EmailMessage, options?: TemplateOptions): Promise<EmailResult>
  protected validateMessage(message): boolean
  protected formatAddresses(...): string[]
  protected handleError(error, message): Promise<EmailResult>
  protected handleSuccess(message, messageId?): Promise<EmailResult>
}
```

## config/email.ts

```typescript
{
  from: { name: env.MAIL_FROM_NAME, address: env.MAIL_FROM_ADDRESS },
  domain: 'stacksjs.com',
  mailboxes: ['chris', 'blake', 'glenn'],
  url: env.APP_URL,
  charset: 'UTF-8',
  default: 'ses',  // 'ses' | 'sendgrid' | 'mailgun' | 'mailtrap' | 'smtp' | 'log' | 'capture'
  server: {
    enabled: true,
    scan: { enabled: true },
    subdomain: 'mail',
    mode: 'server',  // 'server' | 'serverless'
    ports: { smtp: 25, smtps: 465, submission: 587, imap: 143, imaps: 993 },
    features: { imap: true, pop3: false, webmail: false, calDAV: false },
    categorization: {
      enabled: true,
      social: { domains: ['facebook', 'twitter', ...] },
      forums: { domains: ['reddit', ...] },
      updates: { substrings: ['noreply', 'no-reply', ...] },
      promotions: { substrings: ['unsubscribe', 'promo', ...] }
    }
  },
  notifications: { newEmail: true, bounces: true, complaints: true }
}
```

### A mailbox from config, in one deploy

Declare the address the app sends from and let the deploy make it:

```typescript
{
  from: { name: 'Votescape', address: 'hello@votescape.org' },
  domain: 'votescape.org',
  mailboxes: ['hello'],
  server: { enabled: true, generatePasswords: true },
}
```

`buddy deploy` generates `MAIL_PASSWORD_HELLO` before the environment ships (saved encrypted to the environment file, never printed in CI), creates `hello@votescape.org` on the mail server with it, and publishes the mail DNS below. The SMTP driver signs in as `from.address` with that password, and with no `MAIL_HOST` set it uses `mail.<domain>` on port 587 with STARTTLS in production and staging (`ownMailHost` in `core/email/src/drivers/smtp.ts`); elsewhere the default stays loopback. Set `MAIL_MAILER=smtp` to send through the mailbox when the app is also connected to CommsHQ, which otherwise carries its mail.

### Mail through CommsHQ, and a service that relays

An app connected with `buddy hq:connect commshq` sends all of its mail through CommsHQ in production and staging: CommsHQ's addresses are ones mailbox providers already know, it keeps one suppression list, and it limits and screens what goes out. `services.commshq.mail: false` in `config/services.ts` keeps the app's own mailer while staying connected, and `MAIL_MAILER` overrides either for one deployment (`resolveDefaultMailDriver` in `core/email/src/drivers/commshq.ts`).

`mail.send()` returns the recipients CommsHQ reports as skipped in `result.suppressed`, including on a failed send. Each entry has an `address` and the provider's `reason` when available. The legacy 422 response that says every `To` recipient was suppressed records those addresses. It gives no information about `Cc` or `Bcc`. Stacks saves the local suppression and dispatches `mail:suppressed` with the address, suppression type and provider. A missing or unrecognized reason is stored as `manual`. After the provider lifts a suppression, call `unsuppress(address, type)` to remove the corresponding local entry.

A service that sends for other domains sets `email.server.relay` (`true` for `from.address`, or a mailbox name such as `'no-reply'`). Its deploy names that mailbox in the mail server's `SMTP_RELAY_ACCOUNTS`. The mail server refuses any author but the signed-in account, except that a relay account may send a message already signed with a DKIM key the author's domain publishes. The service signs each customer's mail with that customer's key (`dkim` on the message); nothing else is trusted.

### Mail DNS a deploy publishes

With `server.enabled`, `buddy deploy` reconciles the mail domain's DNS through whichever configured provider holds the zone: MX, SPF, DKIM at the selector the server signs under, DMARC (`server.dmarc`), `mail.<domain>`, and the Gmail Postmaster Tools verification TXT when `server.postmaster.google` is set. Writes are surgical: only records the deploy owns are replaced, so other apex TXT (Search Console, other verifications) survive.

Postmaster Tools is the only view of why Gmail files mail as spam when SPF, DKIM and DMARC all pass. Its value is issued per Google account and cannot be generated: add the domain at https://postmaster.google.com, copy the TXT value, set `server.postmaster.google`, deploy, then press Verify in Postmaster Tools. Until it is set the deploy prints where to get it; `postmaster: false` silences that.

When no configured provider can write the zone (no credentials for the provider its nameservers name, e.g. a Cloudflare zone with no `CLOUDFLARE_API_TOKEN`), nothing is published, on this deploy or any later one. The deploy warns with the exact fix (`buddy env:set CLOUDFLARE_API_TOKEN <value> -f .env.production`) and the records to add by hand. `buddy doctor` reports the same without deploying: "Mail DNS provider" (which provider the nameservers name, and whether its keys are in `.env.production`, by name only), "Mail DNS records" (MX, SPF, DKIM at `mail._domainkey`, DMARC in public DNS, each exactly once, the DMARC policy against config, SPF against the MX host's address) and "Postmaster Tools". Code: `core/buddy/src/mail-dns-health.ts`, `core/buddy/src/dns-credentials.ts`.

## Notification email templates

`notify()` and `notificationEmailMessage()` accept
`emailTemplate: { name: 'workout-reminder', variables: { workouts } }`.
The named STX template receives the normal subject, paragraphs, locale, action
and unsubscribe frame alongside the supplied variables. Frame values take
precedence so template data cannot replace the recipient's opt-out links or
language. Keep the notification `body` complete, including per-item links: it
is still the plain-text part and rendering fallback. Persist template data
with queued notifications so a retry renders the same content.

## Application Mail Example

```typescript
// app/Mail/SubscriptionConfirmation.ts
export async function sendSubscriptionConfirmation({ to, subscriberUuid }: Options) {
  const { html, text } = await template('subscription-confirmation', {
    variables: {
      unsubscribeUrl: url('email.unsubscribe', { token: subscriberUuid }),
      appName: config.app.name
    }
  })

  await mail.sendOrFail({
    from: { name: config.app.name, address: config.email.from.address },
    to,
    subject: 'Confirm your subscription',
    html,
    text
  })
}
```

## Delivery persistence models

Stacks ships three internal models and their generated migrations:

- `EmailSuppression` uses `email_suppressions` and uniquely keys `email + type`.
- `EmailIdempotency` uses `email_idempotency` and uniquely keys `idempotency_key`.
- `EmailWebhookEvent` uses `email_webhook_events` and uniquely keys `provider + event_id`.

Each model declares authenticated `useApi` index, show, and destroy routes, but
sets `dashboard.enabled` to false so operational records do not clutter the
generic model catalog. Sensitive idempotency keys, recipients, subjects, and
provider event IDs are hidden from generated responses. Run `buddy migrate`
after upgrading so suppression, send deduplication, and webhook deduplication
are enforced rather than using their legacy warn-once compatibility path.

## Inbound MIME and attachment storage

`parseInboundEmail()` parses RFC messages with bounded header, nesting, total-size, and attachment-count limits. It returns normalized sender and recipient data, text and HTML bodies, and binary-safe attachments. Attachment filenames are sanitized before they become S3 keys.

`buddy email:reprocess` reads raw messages with `getObjectBytes()`, parses them through this shared helper, and writes:

- `raw.eml`
- `metadata.json`
- `body.txt` and `body.html` when present
- binary objects under `attachments/`
- the per-mailbox `inbox.json` index

Reprocessing refreshes existing messages instead of skipping them, preserves their read state, and repairs body and attachment metadata written by older versions. The dashboard receives opaque attachment IDs, resolves them against the stored message before download, and never accepts arbitrary S3 keys from a client.

## CLI Commands
- `buddy email` - email management (there is no `buddy mail` alias: `mail:*` is the separate mail-server namespace)
- `buddy email:verify` - check domain verification
- `buddy email:test [recipient]` - send test email
- `buddy email:list` - list mailboxes
- `buddy email:logs -n 50` - view logs
- `buddy email:status` - server status
- `buddy email:inbox [mailbox]` - view inbox from S3
- `buddy email:reprocess` - parse raw S3 mail into mailbox bodies and attachments
- `buddy mail:users add <email>` - add mail user
- `buddy mail:users list` - list mail users
- `buddy mail:users delete <email>` - delete mail user
- `buddy mail:storage machine-bind` - restore unattended reboot recovery with a systemd machine-bound encrypted LUKS credential

## Gotchas
- Default driver is `ses` - requires AWS credentials
- A test run (`APP_ENV=test`) captures every message in memory whatever `MAIL_MAILER` says, so a suite never sends real mail; `mailFake()` and `sentEmails()` read it. `STACKS_TEST_MAIL=configured` keeps the configured mailer for a run that deliberately sends
- Template rendering supports both `.stx` and `.html` files
- Variable interpolation uses `{{ }}` double-brace syntax
- The mail singleton registers smtp, ses, sendgrid, mailgun, mailtrap, log and capture; provider selection comes from config
- SMTP driver handles TLS handshake manually (not via node:tls)
- SendGrid/Mailgun retry with exponential backoff on failure
- `mail.send()` returns structured failures; use `mail.sendOrFail()` when success is required
- Suppression, send idempotency, and webhook dedup are backed by built-in `useApi` models
- Mailtrap requires `inboxId` for sandbox mode
- EmailSDK reads inbox from S3 (bucket configured via env)
- EmailSDK attachment downloads use binary-safe S3 reads and opaque IDs
- Externally keyed mail storage stays locked after a host reboot by design. Use `buddy mail:storage machine-bind` when unattended recovery is required; the AWS recovery secret remains escrowed.
- `buddy email:reprocess` preserves existing read state and exits nonzero on failure
- Email categorization auto-sorts incoming mail by domain/substring patterns
- The `text` fallback is auto-generated from HTML via `htmlToText()`


## Delivery controls and provider evidence

The package exports native suppression, send idempotency, unsubscribe tokens,
webhook deduplication/signature/processors, CSS inlining, typed Mailable and mail
previews. Read [DELIVERY-CONTROLS.md](DELIVERY-CONTROLS.md) when sending campaigns,
processing provider callbacks or building recipient unsubscribe flows.

Log and capture have local test contracts. SMTP/SES/SendGrid/Mailgun/Mailtrap
are partial in `core/config/src/capabilities.ts`: credentials and request
behavior are retained, live inbox delivery assertions are not. A successful
provider API result means accepted by that provider, not received by the user.
The default email webhook bundle is subject to route selection and the email
feature gate. A preview/scaffold workflow never needs a production transport;
see `stacks-mail` for make:mail and mail:preview.

## Related Skills

- [stacks-mail](../stacks-mail/SKILL.md) - `app/Mail/` Mailable classes, stx templates, and mail previews.
