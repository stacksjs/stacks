---
name: stacks-sms
description: Use for SMS delivery, SmsBuilder, templates, OTP/2FA, E.164, Twilio/Vonage.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks SMS

Multi-driver SMS delivery, fluent `SmsBuilder`, templates, OTP/2FA verification, E.164 utilities, and persistent STOP/START inbound compliance. Active drivers: **Twilio** and **Vonage**.

## Key Paths

- Core package: `storage/framework/core/sms/src/` (`sms.ts`, `drivers/twilio.ts`, `drivers/vonage.ts`, `drivers/index.ts`, `opt-out.ts`, `compliance.ts`, `keywords.ts`)
- Config: `config/sms.ts`

## Core Exports & Quick Usage

```typescript
import {
  SMS, sms, send, sendSms, sendBulk, sendTemplate,
  getStatus, verifyNumber, getBalance,
  startVerification, checkVerification, cancelVerification,
  formatE164, isValidPhoneNumber, isEnabled, getConfig, configure, getDriver, init,
  SmsBuilder, TwilioDriver, createTwilioDriver, VonageDriver, createVonageDriver,
  handleInboundSms, handleTwilioInbound, verifyTwilioWebhook, parseTwilioInbound,
  optOutPhone, optInPhone, isPhoneOptedOut, normalizePhone,
  matchSmsKeyword, classifyInboundSms, classifySmsIntent, smsComplianceReply,
  inboundSmsReply, inboundSmsKind, estimateSmsSegments, isWithinSmsQuietHours,
} from '@stacksjs/sms'

// Fluent builder
await sms().to('+1234567890').body('Your code is 123456').from('+0987654321').send()

// Direct send & template (single-brace {var} syntax in config/sms.ts templates[])
await send({ to: '+1234567890', body: 'Hello!' })
await sendTemplate('+1234567890', 'order-confirmation', { orderNumber: '#12345' })

// Twilio inbound webhook (mount with skipCsrf())
return handleTwilioInbound(request, { reply: 'unhandled', onConsentChange, onMessage })
```

## When to Read References

- Open [references/drivers-and-templates.md](references/drivers-and-templates.md) for full `SMS` facade methods, `SmsBuilder` options (`.via()`, `.media()`, `.callback()`, `.text()`), OTP verification flows, Twilio/Vonage driver constructors and endpoints, `config/sms.ts` schema, `@stacksjs/types` interfaces, and full inbound STOP/START/HELP compliance details.

## Gotchas

- `config/sms.ts` defaults `enabled: false`, but low-level `send()` does not enforce `isEnabled()` - check it in application entrypoints.
- Only **Twilio** and **Vonage** (`nexmo` alias) are implemented; `pinpoint` is in config but `getDriver('pinpoint')` throws `'Unsupported SMS provider: pinpoint'`, and `gupshup`/`plivo`/`sns`/`sms77`/`telnyx`/`termii` are commented-out placeholders.
- Config loads lazily via dynamic import on first send (`init()` preloads it); runtime `configure()` overrides survive lazy loads and `init()`. Put provider secrets in `.env`, not config files.
- `defaultCountryCode` is a numeric dialing prefix (`'1'`, `'44'`). Template placeholders use single braces `{variableName}`, not `{{ }}`. `sendTemplate()` returns a failed `SmsSendResult` (does not throw) when a template is missing.
- Facade `sendBulk()` uses `config.bulk.concurrency` (default 10) and `delayMs` between chunks; provider driver `sendBulk()` runs each chunk concurrently via `Promise.all`.
- Twilio verification forwards `drivers.twilio.verifyServiceSid` (`TWILIO_VERIFY_SERVICE_SID`) from `getDriver()`. Vonage JWT auth is a simplified placeholder (no full RS256 signing).
- `getDriver()` creates a new instance each call unless accessed via cached `getDefaultDriver()`.
- Notification SMS fan-out checks `sms_opt_outs` automatically, whereas direct low-level provider calls may not - inspect the path before assuming enforcement. Apply the `sms_opt_outs` model migration before relying on `optOutPhone`/`handleInboundSms`.
- Behind a proxy, pass `publicUrl` to `handleTwilioInbound()` (or ensure `APP_URL` matches) because Twilio signs the public external URL. Use `reply: 'unhandled'` so Twilio does not double-reply on English STOP/START/HELP while German `STOPP`/etc. still get confirmed.
- `estimateSmsSegments()` and `isWithinSmsQuietHours()` are pure helpers, not automatic send gates; provider implementations do not imply live delivery without credentials and registration.
