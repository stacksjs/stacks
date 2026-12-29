/**
 * SMS Package
 *
 * Provides SMS messaging capabilities with support for multiple providers.
 */

// Main SMS facade
export * from './inbound'
export * from './keywords'
export * from './opt-out'
export * from './sms'
export { default as SMS } from './sms'

// Drivers
export * from './drivers'
export { TwilioDriver, createTwilioDriver, twilioPriceMicros } from './drivers/twilio'
export { VonageDriver, createVonageDriver } from './drivers/vonage'
export * from './compliance'

export type { TwilioReceipt, TwilioSendResult, TwilioTransportOptions } from './drivers/twilio'
export {
  buildWhatsAppTemplatePayload,
  verifyWhatsAppWebhookChallenge,
  verifyWhatsAppWebhookSignature,
  WhatsAppCloudClient,
} from './whatsapp-cloud'
export type {
  WhatsAppCloudConfig,
  WhatsAppCloudIdentity,
  WhatsAppCloudResult,
  WhatsAppSendTemplateOptions,
  WhatsAppSendTextOptions,
  WhatsAppTemplateButtonSubType,
  WhatsAppTemplateComponent,
  WhatsAppTemplateComponentType,
  WhatsAppTemplateMessage,
  WhatsAppTemplateParameter,
  WhatsAppWebhookChallengeResult,
} from './whatsapp-cloud'
