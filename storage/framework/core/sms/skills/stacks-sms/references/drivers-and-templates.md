# SMS Drivers, Templates, Verification, and Compliance Reference

## Contents
- [SMS facade & SmsBuilder](#sms-facade--smsbuilder)
- [Direct send, status, and OTP verification](#direct-send-status-and-otp-verification)
- [Templates and phone utilities](#templates-and-phone-utilities)
- [Twilio and Vonage drivers](#twilio-and-vonage-drivers)
- [Configuration (`config/sms.ts`) and types](#configuration-configsms-and-types)
- [Inbound compliance, STOP/START keywords, and Twilio webhooks](#inbound-compliance-stopstart-keywords-and-twilio-webhooks)

## SMS facade & SmsBuilder

`SMS` facade aggregates every function:
- Lifecycle: `SMS.init()`, `SMS.configure(config)`, `SMS.isEnabled()`, `SMS.getConfig()`, `SMS.getDriver(provider?)`, `SMS.getVerificationDriver(p?)`
- Delivery: `SMS.send(message)`, `SMS.sendSms(message)`, `SMS.sendBulk(messages)`, `SMS.sendTemplate(to, name, vars)`, `SMS.sms()`
- Inspection & OTP: `SMS.getStatus(messageId)`, `SMS.getBalance()`, `SMS.verifyNumber(phone)`, `SMS.startVerification(req)`, `SMS.checkVerification(req)`, `SMS.cancelVerification(id)`
- Phone helpers: `SMS.formatE164(phone, cc?)`, `SMS.isValidPhoneNumber(phone)`

Fluent `SmsBuilder`:
```typescript
import { sms } from '@stacksjs/sms'

await sms()
  .to(['+1111111111', '+2222222222'])
  .body('Check this out')                // .text() is an alias for .body()
  .from('+0987654321')
  .via('vonage')                         // creates a driver for that provider
  .media(['https://example.com/image.jpg'])
  .callback('https://myapp.com/sms/status')
  .send()
```
Validates that `to` and `body` are set before sending; returns a failed `SmsSendResult` without throwing when missing.

## Direct send, status, and OTP verification

```typescript
import {
  cancelVerification,
  checkVerification,
  getBalance,
  getStatus,
  send,
  sendBulk,
  startVerification,
  verifyNumber,
} from '@stacksjs/sms'

await send({
  to: '+1234567890',          // string | string[]
  body: 'Hello!',
  from: '+0987654321',        // falls back to config
  mediaUrls: ['url'],         // MMS
  statusCallback: 'url',      // status webhook
})
await sendBulk([msg1, msg2])  // SmsSendResult[]

const status = await getStatus('SM_message_id') // SmsStatusUpdate | null
const info = await verifyNumber('+1234567890')  // { valid, carrier?, type? }
const balance = await getBalance()              // { balance, currency } | null

// OTP / 2FA verification
const started = await startVerification({
  to: '+1234567890',
  channel: 'sms',             // Twilio: sms/call/email; Vonage: sms/whatsapp (maps to whatsapp_interactive)
  codeLength: 6,
  locale: 'en',
  customMessage: 'Your code: {code}', // Twilio only
})
const checked = await checkVerification({
  to: '+1234567890',                     // required by Twilio
  verificationId: started.verificationId, // required by Vonage
  code: '123456',
})
const cancelled = await cancelVerification(started.verificationId!)
```

`send()` and all sending functions run `ensureConfig()` first (lazy dynamic import of `config/sms.ts`). Runtime `configure()` overrides survive `ensureConfig()` and subsequent `init()` calls.

## Templates and phone utilities

```typescript
import { formatE164, isValidPhoneNumber, sendTemplate } from '@stacksjs/sms'

// Templates live in config/sms.ts under templates[] ({ name, body, variables? })
// Single-brace {variableName} interpolation; returns failed SmsSendResult if missing
await sendTemplate('+1234567890', 'order-confirmation', { orderNumber: '#12345', total: '$29.99' })

// E.164 normalization & validation (/^\+[1-9]\d{6,14}$/)
formatE164('+1 (234) 567-8900') // '+12345678900'
formatE164('2345678900', '1')   // '+12345678900'
formatE164('002345678900')      // '+2345678900'
isValidPhoneNumber('1234567890') // true (formats first, then validates)
```

## Twilio and Vonage drivers

### Twilio (`TwilioDriver`, `createTwilioDriver`)
```typescript
import { createTwilioDriver, TwilioDriver } from '@stacksjs/sms'

const driver = new TwilioDriver({
  accountSid: 'AC...',
  authToken: '...',
  from: '+1234567890',
  messagingServiceSid: 'MG...',    // optional, used instead of from
  statusCallback: 'https://...',
}, 'VA_verify_service_sid')        // optional verifyServiceSid for Verify v2
```
- REST API `https://api.twilio.com/2010-04-01` (HTTP Basic `accountSid:authToken`).
- Methods: `send`, `sendBulk` (`Promise.all`), `getStatus`, `verify` (Lookup API v2 `line_type_intelligence`), `getBalance`, `startVerification`, `checkVerification`, `cancelVerification` (Verify `verify.twilio.com/v2`).
- Status mapping: `queued`, `sending`, `sent`, `delivered`, `undelivered` -> `SmsStatus`; `canceled` -> `'failed'`.

### Vonage (`VonageDriver`, `createVonageDriver`)
```typescript
import { createVonageDriver, VonageDriver } from '@stacksjs/sms'

const driver = new VonageDriver({
  apiKey: '...',
  apiSecret: '...',
  from: 'MyApp',
  applicationId: '...',    // optional JWT auth
  privateKey: '...',       // optional JWT auth
}, true)                   // useMessagesApi (default: false)
```
- Two modes: legacy SMS API (`https://rest.nexmo.com/sms/json`, default) and Messages API (`https://api.nexmo.com/v1/messages`, Basic/JWT). `nexmo` is a legacy alias for `vonage`.
- Methods: `send`, `sendBulk`, `getStatus` (Messages API only), `verify` (Number Insight basic), `getBalance` (EUR), `startVerification`/`checkVerification`/`cancelVerification` (Verify V2 `api.nexmo.com/v2/verify`, DELETE to cancel).
- Commented-out placeholder files exist in `drivers/` for `gupshup`, `plivo`, `sns`, `sms77`, `telnyx`, `termii` (not functional).

## Configuration (`config/sms.ts`) and types

```typescript
{
  enabled: false,                    // Must explicitly enable
  provider: 'twilio',                // 'twilio' | 'vonage'
  from: env.SMS_FROM_NUMBER || '',
  defaultCountryCode: '1',
  messageType: 'TRANSACTIONAL',      // 'TRANSACTIONAL' | 'PROMOTIONAL'
  drivers: {
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID || '',
      authToken: env.TWILIO_AUTH_TOKEN || '',
      from: env.TWILIO_FROM_NUMBER || '',
      messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID || '',
      verifyServiceSid: env.TWILIO_VERIFY_SERVICE_SID || '',
    },
    vonage: {
      apiKey: env.VONAGE_API_KEY || '',
      apiSecret: env.VONAGE_API_SECRET || '',
      from: env.VONAGE_FROM_NUMBER || '',
    },
    pinpoint: {
      region: env.AWS_REGION || 'us-east-1',
      accessKeyId: env.AWS_ACCESS_KEY_ID || '',
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY || '',
      senderId: env.SMS_SENDER_ID || '',
      originationNumber: env.SMS_ORIGINATION_NUMBER || '',
    },
  },
  maxSpendPerMonth: 100,
  optOut: { enabled: true, keywords: ['STOP', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'] },
  templates: [],
  twoWay: { enabled: false },
} satisfies SmsConfig
```

Key `@stacksjs/types` interfaces:
- `SmsMessage`: `{ to: string | string[], body: string, from?: string, mediaUrls?: string[], statusCallback?: string }`
- `SmsSendResult`: `{ success: boolean, messageId?: string, status?: SmsStatus, to: string, provider: string, error?: string, segments?: number, price?: number, currency?: string }`
- `SmsStatus`: `'queued' | 'sending' | 'sent' | 'delivered' | 'undelivered' | 'failed' | 'unknown'`
- `SmsStatusUpdate`: `{ messageId: string, to: string, status: SmsStatus, timestamp: Date, errorCode?: string, errorMessage?: string }`
- `SmsProvider`: `'twilio' | 'vonage' | 'pinpoint'`
- `VerificationRequest`: `{ to: string, channel?: string, codeLength?: number, locale?: string, customMessage?: string }`
- `VerificationCheckRequest`: `{ to: string, code: string, verificationId?: string }`
- `VerificationResult`: `{ success: boolean, verificationId?: string, status: 'pending' | 'approved' | 'denied', error?: string }`

## Inbound compliance, STOP/START keywords, and Twilio webhooks

Sources: `storage/framework/core/sms/src/opt-out.ts`, `compliance.ts`, `keywords.ts`. Tests: `opt-out.test.ts`, `compliance.test.ts`.

- **Persistent opt-outs (`sms_opt_outs` table, apply model migration first):**
  - `optOutPhone`, `optInPhone`, `isPhoneOptedOut`, `normalizePhone`.
  - `optOutPhone` runs one insert-or-ignore on unique `phone` (`ON CONFLICT DO NOTHING` / `INSERT IGNORE` on MySQL), so concurrent STOPs preserve the first opt-out's timestamp and reason.
  - `handleInboundSms({ from, body }, { appName?, helpContact? })` classifies STOP/START/HELP, persists opt-out/opt-in, and returns the reply string.
- **Keyword recognition (`SMS_KEYWORDS`, `matchSmsKeyword`, `classifyInboundSms`, `classifySmsIntent`, `smsComplianceReply`, `inboundSmsReply`, `inboundSmsKind`):**
  - Only the first word counts (case-insensitive). English: `STOP`/`STOPALL`/`UNSUBSCRIBE`/`CANCEL`/`END`/`QUIT`, `START`/`YES`/`UNSTOP`, `HELP`/`INFO`. German: `STOPP`/`ABMELDEN`/`ABBESTELLEN`, `STARTEN`, `HILFE`.
  - `inboundSmsReply(kind, { locale })` replies in the keyword's language; add languages in `src/keywords.ts`.
  - `classifySmsIntent` and `smsComplianceReply` are pure and do **not** persist consent; use `handleInboundSms` when state must affect future sends.
- **Twilio incoming-message webhook (`handleTwilioInbound(request, options)`):**
  - Reads form body, verifies `X-Twilio-Signature` via `verifyTwilioWebhook(url, fields, signature, authToken)` with `TWILIO_AUTH_TOKEN` against `APP_URL` + request path (`publicUrl` overrides behind a proxy), parses with `parseTwilioInbound`, persists STOP/START in `sms_opt_outs`, invokes `onConsentChange({ phone, kind, locale })` and `onMessage(message)`, and returns a TwiML `Response`.
  - Missing token -> `503`; bad signature -> `403` (no state change).
  - Twilio Advanced Opt-Out's `OptOutType` wins over the keyword list (`inboundSmsKind`).
  - Default `reply` stays silent so Twilio's built-in English opt-out reply does not double-send; `reply: 'unhandled'` confirms only keywords Twilio does not handle (e.g. German `STOPP`); `reply: true` replies to all.
  - Route the webhook with `skipCsrf()` and point the Twilio number's HTTP POST incoming-message URL to it.
- **Policy helpers (not automatic send gates):**
  - `estimateSmsSegments(body)` estimates GSM-7/UCS-2 segments (provider billing is authoritative).
  - `isWithinSmsQuietHours(date, { startHour, endHour, timezone? })` checks quiet windows; trace config keys like spend caps or quiet hours to their consumers before assuming automatic enforcement.
