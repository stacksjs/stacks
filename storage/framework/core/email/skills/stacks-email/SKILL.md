---
name: stacks-email
description: Use for email delivery, app/Mail/ Mailables, stx templates, SES/SendGrid/Mailgun/SMTP, inbound MIME.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Email

Multi-driver email system with template rendering, S3-based inbox management, and 7 registered drivers (`smtp`, `ses`, `sendgrid`, `mailgun`, `mailtrap`, `log`, `capture`).

## Key Paths

- Core package: `storage/framework/core/email/src/` (`index.ts`, `email.ts`, `template.ts`, `inbound-parser.ts`, `types.ts`, `sdk/index.ts`, `drivers/{base,ses,sendgrid,mailgun,mailtrap,smtp,commshq}.ts`)
- Config & app mail: `config/email.ts`, `app/Mail/`
- Persistence models: `storage/framework/defaults/app/Models/EmailSuppression.ts`, `EmailIdempotency.ts`, `EmailWebhookEvent.ts`
- Email layouts/resources: `storage/framework/defaults/resources/emails/`

## Mail Singleton & Fail-Fast Delivery

```typescript
import { mail } from '@stacksjs/email'

// Default choice: throws EmailDeliveryError on failed delivery
await mail.sendOrFail({
  from: { name: 'App', address: 'noreply@app.com' },
  to: 'user@example.com',
  subject: 'Welcome',
  template: 'welcome',     // resolves welcome.stx or welcome.html
  html: '<h1>Hello!</h1>',
  text: 'Hello!',
})

// Aggregating outcomes: never throws on provider rejection; check result.success
const result = await mail.send({ to: 'user@example.com', subject: 'Digest', text: '...' })
if (!result.success)
  failed.push(result.message)

await mail.use('sendgrid').sendOrFail(message)
```

- `mail.send()` always returns an `EmailResult` (`EmailSent | EmailFailed`), and `mail.sendOrFail()` resolves with `EmailSent` or throws `EmailDeliveryError` on provider failure.
- Never wrap `mail.send()` in `try`/`catch` and treat no exception as delivered (#2930). Use `mail.sendOrFail()` whenever an action reports success, persists sent status, or relies on `.catch()`.
- Keep template rendering fallback separate from delivery: render HTML/text first, fall back to plain text only on template failure, then call `mail.sendOrFail()` once outside the template `try` block.

## Delivery persistence models

Stacks ships three internal models and generated migrations:
- `EmailSuppression` (`email_suppressions`, unique `email + type`)
- `EmailIdempotency` (`email_idempotency`, unique `idempotency_key`)
- `EmailWebhookEvent` (`email_webhook_events`, unique `provider + event_id`)

Each declares authenticated `useApi` index, show, and destroy routes with `dashboard.enabled: false` and sensitive fields (idempotency keys, recipients, subjects, provider event IDs) hidden. Run `buddy migrate` after upgrading so suppression, send deduplication, and webhook deduplication are enforced instead of the legacy warn-once fallback.

## Inbound MIME and attachment storage

`parseInboundEmail()` parses RFC messages with bounded header, nesting, total-size, and attachment-count limits, sanitizing attachment filenames before they become S3 keys. `buddy email:reprocess` reads raw messages via `getObjectBytes()`, writes `raw.eml`, `metadata.json`, `body.txt`/`body.html`, binary `attachments/`, and per-mailbox `inbox.json`, preserving read state and exiting nonzero on failure. Dashboard downloads use binary-safe S3 reads and opaque IDs resolved against the stored message (never arbitrary client S3 keys).

## When to Read References

- [references/drivers-and-deliverability.md](references/drivers-and-deliverability.md) - `Email` class, `template()`/`renderHtml()`, `EmailSDK` S3 inbox methods, driver specifics (SES/SendGrid/Mailgun/Mailtrap/SMTP), `.env` keys, dashboard `/api/dashboard/mail-settings`, one-deploy mailboxes, CommsHQ relay, Mail DNS reconciliation, notification templates, and `buddy email:*`/`mail:*` CLI commands.
- [DELIVERY-CONTROLS.md](DELIVERY-CONTROLS.md) - suppression, send idempotency, unsubscribe tokens, webhook deduplication/signatures/processors, CSS inlining, typed Mailable, and mail previews.
- Related skill: `stacks-mail` (`make:mail`, `mail:preview`, `app/Mail/` Mailables).

## Gotchas

- Default driver is `ses` (requires AWS credentials). Under `APP_ENV=test`, every send is captured in memory regardless of `MAIL_MAILER` (`mailFake()` / `sentEmails()` read it); set `STACKS_TEST_MAIL=configured` to actually send.
- Templates accept `.stx` or `.html` with `{{ variable }}` interpolation; `text` fallback is auto-generated via `htmlToText()`.
- `MAIL_MAILER` must be one of `smtp`, `ses`, `sendgrid`, `mailgun`, `mailtrap`, `log`, or `capture` (unknown drivers fail on first send).
- Mailtrap needs `MAILTRAP_INBOX_ID` for sandbox capture; without it, Mailtrap uses the live Sending API.
- Externally keyed mail storage stays locked across host reboots by design; run `buddy mail:storage machine-bind` for unattended recovery.
- Log and capture have local test contracts; SMTP/SES/SendGrid/Mailgun/Mailtrap are partial in `core/config/src/capabilities.ts` (provider API acceptance != inbox receipt). Default email webhooks respect route selection and the email feature gate.
