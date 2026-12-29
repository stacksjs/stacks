export type TelephonyErrorCode = 'configuration' | 'validation' | 'authentication' | 'not_found' | 'rate_limited' | 'rejected' | 'transport' | 'invalid_response' | 'operation_conflict' | 'operation_pending' | 'write_uncertain' | 'capacity' | 'invalid_signature' | 'invalid_media'

export type RejectedTelephonyErrorCode = 'authentication' | 'not_found' | 'rate_limited' | 'rejected' | 'validation'

export interface TelephonyErrorDetails {
  status?: number
  providerCode?: number
  retryAfter?: string
  retryAfterSeconds?: number
  operationKey?: string
}

/** Messages are fixed locally. Provider bodies, credentials and fetch errors are never exposed. */
export class TelephonyError extends Error {
  constructor(
    public readonly code: TelephonyErrorCode,
    message: string,
    public readonly details: TelephonyErrorDetails = {},
  ) {
    super(message)
    this.name = 'TelephonyError'
  }
}
