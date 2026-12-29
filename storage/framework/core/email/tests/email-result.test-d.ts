import type { EmailFailed, EmailResult, EmailSent } from '@stacksjs/types'
import type { Email, EmailDeliveryError, Mail } from '../src/email'
import type { EmailDriverName, Mailable, MailableAddressInput } from '../src/mailable'
import type { MailSent } from '../src/observer'
import type { WebhookResult } from '../src/webhook-handlers'
import { suppressionTypeFor } from '../src/webhook-events'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

/**
 * `send()` and `sendOrFail()` are told apart by their types (stacksjs/stacks#2930).
 *
 * Both used to resolve with one `EmailResult` whose `success` was a bare
 * boolean, so nothing at a call site said that `send()` resolves with a failure
 * instead of throwing. A caller counting "no exception" as delivered recorded a
 * newsletter as sent while the SMTP host was unreachable.
 */
declare const mail: Mail
declare const message: Parameters<Mail['send']>[0]
declare const mailable: Mailable
declare const emailNotification: Email
declare const deliveryErr: EmailDeliveryError
declare const webhook: WebhookResult

// The union `send()` resolves with is exactly these two.
const union: EmailResult extends EmailSent | EmailFailed ? true : false = true

// sendOrFail only ever resolves with a delivery the provider accepted.
const delivered = await mail.sendOrFail(message)
const accepted: true = delivered.success
const sent: EmailSent = delivered

// EmailDeliveryError always carries an EmailFailed result.
type _ErrResult = Expect<Equal<typeof deliveryErr.result, EmailFailed>>

// Mail fake/restore preserve EmailDriverName and MailSent exposes it.
const prevDriver = mail.fake()
type _PrevDriver = Expect<Equal<typeof prevDriver, EmailDriverName>>
mail.restoreDriver(prevDriver)
type _MailSentDriver = Expect<Equal<MailSent['driver'], EmailDriverName>>

// Mailable queue/later resolve to EmailSent and embed returns `cid:${string}`.
const queued = await mailable.queue()
const delayed = await mailable.later(60)
const cid = mailable.embed('/tmp/logo.png')
const cidData = mailable.embedData('bytes', 'logo.png', 'image/png')
type _Queued = Expect<Equal<typeof queued, EmailSent>>
type _Delayed = Expect<Equal<typeof delayed, EmailSent>>
type _Cid = Expect<Equal<typeof cid, `cid:${string}`>>
type _CidData = Expect<Equal<typeof cidData, `cid:${string}`>>

// Readonly recipient tuples are accepted by Mailable and Email.
const roRecipients = ['a@example.com', 'b@example.com'] as const
const addrInput: MailableAddressInput = roRecipients
mailable.to(addrInput)
void emailNotification.send(roRecipients)

// suppressionTypeFor narrows literal classifications.
const supHard = suppressionTypeFor('bounce-hard')
const supSoft = suppressionTypeFor('bounce-soft')
type _SupHard = Expect<Equal<typeof supHard, 'bounce'>>
type _SupSoft = Expect<Equal<typeof supSoft, null>>

// WebhookResult discriminates on body.ok.
if (webhook.body.ok) {
  // A check on `body` narrows `body`, not the status beside it.
  type _OkStatus = Expect<Equal<Extract<WebhookResult, { body: { ok: true } }>['status'], 200>>
  type _OkProcessed = Expect<Equal<typeof webhook.body.processed, boolean>>
  const _okCheck: [_OkStatus, _OkProcessed] = [true, true]
  void _okCheck
}
else {
  type _ErrReason = Expect<Equal<typeof webhook.body.reason, string>>
  const _errCheck: _ErrReason = true
  void _errCheck
}

// send() may have failed, so its result cannot be treated as sent without
// narrowing on `success`.
const outcome = await mail.send(message)
// @ts-expect-error send() resolves with a failure as well as a success
const assumed: true = outcome.success
// @ts-expect-error a result is not known to be sent until `success` is checked
const unchecked: EmailSent = outcome

if (outcome.success) {
  const ok: EmailSent = outcome
  void ok
}
else {
  const failed: EmailFailed = outcome
  // A failure carries no message id to record as delivered.
  const id: undefined = failed.messageId
  void id
}

const _typeChecks: [
  _ErrResult,
  _PrevDriver,
  _MailSentDriver,
  _Queued,
  _Delayed,
  _Cid,
  _CidData,
  _SupHard,
  _SupSoft,
] = [true, true, true, true, true, true, true, true, true]

void _typeChecks
void accepted
void sent
void assumed
void unchecked
void union
