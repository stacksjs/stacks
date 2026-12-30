export * as capture from './capture'
// Also by name. The namespace form alone meant the only way to reach the class
// was `@stacksjs/email/drivers/capture`, and in a workspace checkout that
// subpath resolves to `dist` while the barrel resolves to `src` - two module
// graphs, two capture stores, so a test asserting on one saw nothing the app
// wrote to the other (stacksjs/stacks#2581).
export { CaptureEmailDriver } from './capture'
export type { CapturedMessage } from './capture'
export * as commshq from './commshq'
export { CommsHqDriver, resolveDefaultMailDriver } from './commshq'
export type { CommsHqAttachment } from './commshq'
export * as failover from './failover'
export { FailoverEmailDriver } from './failover'
export type { FailoverAttemptError, FailoverDriverOptions } from './failover'
export * as log from './log'
export * as mailgun from './mailgun'
export * as mailtrap from './mailtrap'
// `nodemailer` driver removed — it was a throwing stub that surfaced as a
// runtime crash on `mail.send()` only after a user had already wired it
// into config. Use the SMTP driver (`smtp` in MAIL_MAILER) for SMTP-based
// providers; see stacksjs/stacks#1871 M-7.
export * as postshiba from './postshiba'
export {
  PostShibaDriver,
  sendPostShibaBulk,
  listPostShibaBulkSends,
  getPostShibaBulkSend,
  verifyShieldShibaToken,
  lookupPostShibaRecipient,
  listPostShibaInboxes,
  listPostShibaInboundMessages,
} from './postshiba'
export type {
  PostShibaAttachment,
  PostShibaTemplateRef,
  PostShibaSendBody,
  PostShibaMessageExtensions,
  PostShibaEmailMessage,
  PostShibaClientOptions,
  PostShibaApiResult,
  PostShibaBulkMessageInput,
  PostShibaBulkSendInput,
  PostShibaBulkSendRecord,
  ShieldShibaVerifyInput,
  ShieldShibaVerifyResult,
} from './postshiba'
export * as roundRobin from './round-robin'
export { RoundRobinEmailDriver } from './round-robin'
export type { RoundRobinAttemptError, RoundRobinDriverOptions } from './round-robin'
export * as sendgrid from './sendgrid'
export * as ses from './ses'
export * as stacksMail from './stacks-mail'
export { StacksMailDriver } from './stacks-mail'
export type { StacksMailDriverOptions, StacksMailSendPayload } from './stacks-mail'
