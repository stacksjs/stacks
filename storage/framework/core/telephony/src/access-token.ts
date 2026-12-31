import { createHmac, randomBytes } from 'node:crypto'
import { invalid } from './validation.ts'

export interface VoiceAccessTokenOptions {
  /** Twilio Account SID (`AC...`). */
  accountSid: string
  /** Twilio API Key SID (`SK...`). */
  apiKeySid: string
  /** Twilio API Key Secret. */
  apiKeySecret: string
  /** Agent/client identity (1..121 safe chars). */
  identity: string
  /** Optional TwiML Application SID (`AP...`) for outgoing browser calls. */
  outgoingApplicationSid?: string
  /** Allow incoming calls to this browser device (default: true). */
  incomingAllow?: boolean
  /** Token lifetime in seconds (60..86400, default: 3600). */
  ttlSeconds?: number
  /** Reference epoch seconds (defaults to `Math.floor(Date.now() / 1000)`). */
  nowSeconds?: number
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url')
}

/**
 * Create a signed Twilio Voice Access Token JWT (HS256) with zero external SDK
 * dependencies, eliminating the need to install the full `twilio` package solely
 * for browser Voice SDK grants.
 */
export function createVoiceAccessToken(options: VoiceAccessTokenOptions): string {
  if (!/^AC[a-f0-9]{32}$/i.test(options.accountSid))
    invalid('Twilio accountSid must be a valid AC SID.')
  if (!/^SK[a-f0-9]{32}$/i.test(options.apiKeySid))
    invalid('Twilio apiKeySid must be a valid SK SID.')
  if (!options.apiKeySecret || options.apiKeySecret.length < 16)
    invalid('Twilio apiKeySecret is required.')
  if (!options.identity || options.identity.length > 121 || !/^[\w.:@-]+$/.test(options.identity))
    invalid('Voice identity must be 1..121 safe identifier characters.')
  if (options.outgoingApplicationSid !== undefined && !/^AP[a-f0-9]{32}$/i.test(options.outgoingApplicationSid))
    invalid('Twilio outgoingApplicationSid must be a valid AP SID.')

  const ttl = options.ttlSeconds ?? 3600
  if (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > 86_400)
    invalid('Voice token ttlSeconds must be an integer between 60 and 86400.')

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000)
  const jti = `${options.apiKeySid}-${now}-${randomBytes(8).toString('hex')}`

  const voiceGrant: Record<string, unknown> = {
    incoming: { allow: options.incomingAllow !== false },
  }

  if (options.outgoingApplicationSid) {
    voiceGrant.outgoing = { application_sid: options.outgoingApplicationSid }
  }

  const header = {
    typ: 'JWT',
    alg: 'HS256',
    cty: 'twilio-fpa;v=1',
  }
  const payload = {
    jti,
    iss: options.apiKeySid,
    sub: options.accountSid,
    nbf: now,
    exp: now + ttl,
    grants: {
      identity: options.identity,
      voice: voiceGrant,
    },
  }

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`
  const signature = createHmac('sha256', options.apiKeySecret).update(signingInput).digest('base64url')
  return `${signingInput}.${signature}`
}
