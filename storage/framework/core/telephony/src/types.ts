export type PhoneCountry = 'US' | 'CA'
export type WebhookHttpMethod = 'GET' | 'POST'
export type TerminalCallStatus = 'completed' | 'canceled'
export type CallStatus = 'queued' | 'ringing' | 'in-progress' | TerminalCallStatus | 'busy' | 'failed' | 'no-answer'
export type CallDirection =
  | 'inbound'
  | 'outbound-api'
  | 'outbound-dial'
  | 'trunking-originating'
  | 'trunking-terminating'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})
// eslint-disable-next-line ts/no-empty-object-type
export type TelephonyCurrency = 'USD' | 'CAD' | 'EUR' | 'GBP' | 'AUD' | (string & {})
export interface AvailableNumber {
  phoneNumber: string
  country: PhoneCountry
  locality?: string
  region?: string
  voice: boolean
  sms: boolean
}
export interface PhoneNumber {
  sid: string
  phoneNumber: string
  voiceUrl: string | null
  smsUrl?: string | null
  voiceMethod?: WebhookHttpMethod | null
  smsMethod?: WebhookHttpMethod | null
  voiceApplicationSid?: string | null
  smsApplicationSid?: string | null
  trunkSid?: string | null
}
export interface Call {
  sid: string
  from: string
  to: string
  status: CallStatus
  direction: CallDirection
  /** Null until reported by the provider. Monetary values use one million units per currency unit. */
  parentSid?: string | null
  durationSeconds?: number | null
  priceMicros?: number | null
  priceCurrency?: TelephonyCurrency | null
  timeLimitSeconds?: number | null
}
export interface CallFilter {
  from?: string
  to?: string
  parentSid?: string
}
export interface NumberSearch {
  country: PhoneCountry
  areaCode?: string
  limit?: number
}
export interface ProvisionNumber {
  phoneNumber: string
  voiceUrl: string
  statusCallback?: string
  /** Provider-approved regulatory bundle/address, when required by the number. */
  bundleSid?: string
  addressSid?: string
}
export type CallInstructions = { twiml: string, url?: never } | { url: string, twiml?: never }
export type CreateCall = CallInstructions & { from: string, to: string, statusCallback?: string, timeLimitSeconds?: number }
export interface WriteOptions {
  /** Stable application operation ID. Never generate a fresh key when retrying a job. */
  operationKey: string
}
export interface Telephony {
  searchNumbers: (input: NumberSearch) => Promise<AvailableNumber[]>
  listNumbers: (phoneNumber?: string) => Promise<PhoneNumber[]>
  provisionNumber: (input: ProvisionNumber, options: WriteOptions) => Promise<PhoneNumber>
  releaseNumber: (sid: string, options: WriteOptions) => Promise<void>
  configureNumber: (sid: string, voiceUrl: string, options: WriteOptions) => Promise<PhoneNumber>
  configureSmsNumber: (sid: string, smsUrl: string, options: WriteOptions) => Promise<PhoneNumber>
  createCall: (input: CreateCall, options: WriteOptions) => Promise<Call>
  getCall: (sid: string) => Promise<Call>
  setCallTimeLimit: (sid: string, seconds: number, options: WriteOptions) => Promise<Call>
  listCalls: (filter?: CallFilter) => Promise<Call[]>
  redirectCall: (sid: string, instructions: CallInstructions, options: WriteOptions) => Promise<Call>
  endCall: (sid: string, status: TerminalCallStatus, options: WriteOptions) => Promise<Call>
}
