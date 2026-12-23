# Email Drivers, Templates, EmailSDK, and Deliverability Reference

## Contents
- [Email class and template rendering](#email-class-and-template-rendering)
- [EmailSDK (S3 inbox and attachments)](#emailsdk-s3-inbox-and-attachments)
- [Built-in drivers and `BaseEmailDriver`](#built-in-drivers-and-baseemaildriver)
- [Environment variables and dashboard mail settings](#environment-variables-and-dashboard-mail-settings)
- [Configuration (`config/email.ts`), mailboxes, CommsHQ, and DNS](#configuration-configemailts-mailboxes-commshq-and-dns)
- [Notification email templates and Mailable example](#notification-email-templates-and-mailable-example)
- [CLI commands](#cli-commands)

## Email class and template rendering

```typescript
import { Email, listTemplates, renderHtml, template, templateExists } from '@stacksjs/email'

const email = new Email({
  name: 'WelcomeEmail',
  subject: 'Welcome!',
  to: 'user@example.com',
  from: { name: 'App', address: 'noreply@app.com' },
  template: 'welcome',     // resolves welcome.stx or welcome.html
  handle: async () => ({ message: 'sent' }),
  onError: async err => ({ message: err.message }),
  onSuccess: () => console.log('Sent!'),
})
const html = await email.renderTemplate()
await email.send()
await email.send('override@email.com')

// Template engine ({{ variable }} interpolation; .stx or .html)
const rendered = await template('welcome', {
  variables: { name: 'John', url: 'https://app.com' },
  layout: 'base',   // HTML layout or false; STX templates own their layout
  subject: 'Welcome',
})
const raw = renderHtml('<h1>Hello {{name}}</h1>', { name: 'World' })
templateExists('welcome') // boolean
listTemplates()           // string[]
```

## EmailSDK (S3 inbox and attachments)

```typescript
import { deleteEmail, emailSDK, getInbox, searchEmails, sendEmail } from '@stacksjs/email'

await sendEmail({ from: { address: 'a@b.com' }, to: 'c@d.com', subject: 'Hi', html: '<p>Hello</p>' })
await emailSDK.sendTemplate({ to: 'user@example.com', template: 'welcome', data: { name: 'John' } })

const emails = await getInbox('chris', { limit: 20 })
const message = await emailSDK.getEmail('chris', messageId)
const attachments = await emailSDK.getAttachments('chris', messageId)
const download = await emailSDK.getAttachment('chris', messageId, attachments?.[0]?.id || '')
const results = await searchEmails('chris', { from: 'boss', after: new Date('2024-01-01'), hasAttachments: true })

await emailSDK.markAsRead('chris', messageId)
await emailSDK.markAsUnread('chris', messageId)
await deleteEmail('chris', messageId)
```

## Built-in drivers and `BaseEmailDriver`

All registered drivers: `smtp`, `ses`, `sendgrid`, `mailgun`, `mailtrap`, `log` (writes to `storage/logs/mail/`), `capture` (in-memory for tests). Unsupported `MAIL_MAILER` names fail on first send.

- **SES (`drivers/ses.ts`):** lazy-loads `SESClient` from `@stacksjs/ts-cloud`, formats `Source` as `"Name" <address>`.
- **SendGrid (`drivers/sendgrid.ts`):** multipart HTML/text, base64 attachments, exponential backoff retries.
- **Mailgun (`drivers/mailgun.ts`):** `FormData` recipients, CC/BCC, attachments, configurable domain/endpoint.
- **Mailtrap (`drivers/mailtrap.ts`):** `MAILTRAP_INBOX_ID` selects sandbox (`sandbox.api.mailtrap.io/api/send/<inbox>`) vs Sending API (`send.api.mailtrap.io/api/send`). `MAILTRAP_HOST` overrides host. Non-429 4xx responses are not retried.
- **SMTP (`drivers/smtp.ts`):** raw TCP/TLS socket (manual TLS handshake, not `node:tls`), STARTTLS upgrade, AUTH LOGIN, MIME multipart, 30s timeout, command queue.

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

## Environment variables and dashboard mail settings

`.env` is the source of truth:
- Common: `MAIL_MAILER`, `MAIL_FROM_NAME`, `MAIL_FROM_ADDRESS`
- SMTP: `MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_ENCRYPTION`
- SES: `AWS_SES_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
- SendGrid: `SENDGRID_API_KEY`
- Mailgun: `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_ENDPOINT`
- Mailtrap: `MAILTRAP_HOST`, `MAILTRAP_TOKEN`, `MAILTRAP_INBOX_ID`

Dashboard endpoints `GET`/`PUT /api/dashboard/mail-settings` are guarded outside local dev, never return stored secrets, keep secrets when input is blank, require an explicit clear flag to delete, read/write through the environment-layers service (editing `.env.<env>` where a key actually comes from), name keys held encrypted beyond the server's reach, write atomically with backups under `storage/framework/runtime/dashboard/`, and reject stale revisions.

## Configuration (`config/email.ts`), mailboxes, CommsHQ, and DNS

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
    mode: 'server', // 'server' | 'serverless'
    ports: { smtp: 25, smtps: 465, submission: 587, imap: 143, imaps: 993 },
    features: { imap: true, pop3: false, webmail: false, calDAV: false },
    categorization: {
      enabled: true,
      social: { domains: ['facebook', 'twitter'] },
      forums: { domains: ['reddit'] },
      updates: { substrings: ['noreply', 'no-reply'] },
      promotions: { substrings: ['unsubscribe', 'promo'] },
    },
  },
  notifications: { newEmail: true, bounces: true, complaints: true },
}
```

### One-deploy mailbox
Set `from`, `domain`, `mailboxes: ['hello']`, and `server: { enabled: true, generatePasswords: true }`. `buddy deploy` generates `MAIL_PASSWORD_HELLO` (saved encrypted to the env file, never printed in CI), creates the mailbox on the mail server, and publishes DNS. SMTP signs in as `from.address` using `mail.<domain>` port 587 STARTTLS in production/staging (`ownMailHost` in `drivers/smtp.ts`) and loopback elsewhere. Set `MAIL_MAILER=smtp` to use the mailbox when also connected to CommsHQ.

### CommsHQ and relay accounts
Apps connected via `buddy hq:connect commshq` route production/staging mail through CommsHQ (`resolveDefaultMailDriver` in `drivers/commshq.ts`). Set `services.commshq.mail: false` in `config/services.ts` to keep the app's own mailer while connected, or override via `MAIL_MAILER`.
- `mail.send()` returns skipped recipients in `result.suppressed` (even on failed sends) with `address` and `reason` (legacy 422 records `To` only, not `Cc`/`Bcc`). Stacks saves local suppressions (defaulting unknown reasons to `manual`) and dispatches `mail:suppressed`. Call `unsuppress(address, type)` once lifted upstream.
- Multi-domain relay services set `email.server.relay` (`true` for `from.address` or a mailbox name like `'no-reply'`), writing `SMTP_RELAY_ACCOUNTS` on deploy; relayed mail must carry customer-key `dkim` signatures.

### Mail DNS published on deploy
With `server.enabled`, `buddy deploy` surgically reconciles MX, SPF, DKIM (`mail._domainkey`), DMARC (`server.dmarc`), `mail.<domain>`, and Gmail Postmaster Tools TXT (`server.postmaster.google`, or `postmaster: false` to silence reminders) without clobbering unrelated apex TXT records. Missing DNS provider credentials skip publishing and print the exact fix (`buddy env:set CLOUDFLARE_API_TOKEN <value> -f .env.production`). `buddy doctor` inspects Mail DNS provider, records, and Postmaster Tools (`core/buddy/src/mail-dns-health.ts`, `core/buddy/src/dns-credentials.ts`).

## Notification email templates and Mailable example

`notify()` and `notificationEmailMessage()` accept `emailTemplate: { name: 'workout-reminder', variables: { workouts } }`. The STX template receives subject, paragraphs, locale, action, and unsubscribe frame (frame values win so user data cannot clobber opt-out links/language). Keep `body` complete as the plain-text part and fallback, and persist template data for queued retries.

```typescript
// app/Mail/SubscriptionConfirmation.ts
export async function sendSubscriptionConfirmation({ to, subscriberUuid }: Options) {
  const { html, text } = await template('subscription-confirmation', {
    variables: {
      unsubscribeUrl: url('email.unsubscribe', { token: subscriberUuid }),
      appName: config.app.name,
    },
  })
  await mail.sendOrFail({
    from: { name: config.app.name, address: config.email.from.address },
    to,
    subject: 'Confirm your subscription',
    html,
    text,
  })
}
```

## CLI commands

- `buddy email` (no `buddy mail` alias; `mail:*` is the mail-server namespace)
- `buddy email:verify` - domain verification
- `buddy email:test [recipient]` - send test email
- `buddy email:list` - list mailboxes
- `buddy email:logs -n 50` - view logs
- `buddy email:status` - server status
- `buddy email:inbox [mailbox]` - view S3 inbox
- `buddy email:reprocess` - parse raw S3 mail into mailbox bodies and attachments
- `buddy mail:users add|list|delete <email>` - manage mail server users
- `buddy mail:storage machine-bind` - bind encrypted LUKS mail storage for unattended reboot recovery (AWS recovery secret remains escrowed)
