/**
 * Augmentation target: every email template this application can render.
 *
 * Declared in the package entry so `declare module '@stacksjs/email'` merges
 * directly into `EmailTemplateName` and `EmailTemplateReference`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface EmailTemplates {}

export * from './dkim'
export * from './drivers'
export * from './email'
export * from './encryption'
export * from './idempotency'
export * from './inbox-mailbox'
export * from './inbound-parser'
export * from './suppression'
export * from './unsubscribe'
export * from './webhook-dedup'
export * from './webhook-events'
export * from './webhook-handlers'
export * from './webhook-signatures'
export * from './mailable'
export * from './markdown'
export * from './mime'
export * from './mime-preview'
export { MAIL_SENT_CHANNEL, onMailSent } from './observer'
export type { MailSent } from './observer'
export * from './sdk'
export * from './template'
export * from './types'
export { inlineCss, shouldInlineByDefault } from './css-inliner'
export type { InlineCssOptions } from './css-inliner'

// Dev-only Mailable preview server (stacksjs/stacks#1900 A3).
export {
  discoverMailables,
  loadSampleProps,
  renderMailablePreview,
} from './preview'
export type { DiscoveredMailable, MailablePreview } from './preview'
export { renderIndexHtml, renderPreviewHtml } from './preview-ui'
