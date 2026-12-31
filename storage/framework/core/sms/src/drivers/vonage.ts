/**
 * Vonage SMS Driver
 *
 * Full-featured SMS driver using Vonage's REST API (formerly Nexmo).
 */

import type { KeyObject } from 'node:crypto'
import { createPrivateKey, createSign } from 'node:crypto'
import type {
  SmsDriver,
  SmsMessage,
  SmsSendResult,
  SmsStatus,
  SmsStatusUpdate,
  SmsVerificationDriver,
  VerificationCheckRequest,
  VerificationRequest,
  VerificationResult,
  VonageConfig,
} from '@stacksjs/types'

const API_BASE = 'https://rest.nexmo.com'
const MESSAGES_API_BASE = 'https://api.nexmo.com/v1/messages'
const VERIFY_V2_API_BASE = 'https://api.nexmo.com/v2/verify'
const DEFAULT_VONAGE_BULK_CONCURRENCY = 20
const VONAGE_FETCH_TIMEOUT_MS = 15_000

export class VonageDriver implements SmsDriver, SmsVerificationDriver {
  private config: VonageConfig
  private useMessagesApi: boolean
  private cachedPrivateKey?: { raw: string, key: KeyObject }
  private cachedJwt?: { token: string, expiresAtSec: number, appId: string, keyRaw: string }

  constructor(config: VonageConfig, useMessagesApi = false) {
    this.config = config
    this.useMessagesApi = useMessagesApi
  }

  /**
   * Send an SMS message
   */
  async send(message: SmsMessage): Promise<SmsSendResult> {
    const recipients = Array.isArray(message.to) ? message.to : [message.to]

    if (recipients.length > 1) {
      const results = await this.sendBulk(
        recipients.map(to => ({ ...message, to })),
      )
      const failures = results.filter(r => !r.success)
      if (failures.length > 0) {
        return {
          ...failures[0]!,
          success: false,
          error: failures.length === 1
            ? failures[0]!.error
            : `${failures.length} of ${results.length} recipients failed (first: ${failures[0]!.error ?? 'unknown error'})`,
        }
      }

      return results[0] ?? {
        success: false,
        to: recipients[0] ?? '',
        error: 'No recipients supplied',
        provider: 'vonage',
      }
    }

    const to = recipients[0]
    if (!to) {
      return {
        success: false,
        to: '',
        error: 'No recipient supplied',
        provider: 'vonage',
      }
    }

    const from = message.from || this.config.from

    if (!from) {
      return {
        success: false,
        to,
        error: 'No "from" number configured',
        provider: 'vonage',
      }
    }

    // E.164 validation. Vonage's REST API silently accepts garbage formats
    // and reports success at submit time, then refuses delivery later — so
    // bad numbers used to look fine in app logs for hours before turning
    // up as undelivered in the Vonage dashboard. Reject early instead.
    if (!/^\+?[1-9]\d{6,14}$/.test(to)) {
      return {
        success: false,
        to,
        error: `Invalid E.164 phone number: ${to}. Expected +<country><number> with 7-15 digits.`,
        provider: 'vonage',
      }
    }

    try {
      if (this.useMessagesApi) {
        return await this.sendWithMessagesApi(to, from, message)
      }

      return await this.sendWithSmsApi(to, from, message)
    }
    catch (error) {
      return {
        success: false,
        to,
        error: error instanceof Error ? error.message : 'Unknown error',
        provider: 'vonage',
      }
    }
  }

  /**
   * Send using legacy SMS API
   */
  private async sendWithSmsApi(to: string, from: string, message: SmsMessage): Promise<SmsSendResult> {
    const body = new URLSearchParams()
    body.append('api_key', this.config.apiKey)
    body.append('api_secret', this.config.apiSecret)
    body.append('to', to)
    body.append('from', from)
    body.append('text', message.body)

    if (message.statusCallback) {
      body.append('callback', message.statusCallback)
    }

    const response = await fetch(`${API_BASE}/sms/json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Vonage SMS API error: ${response.status}`)
    }

    const data = await response.json() as VonageSmsResponse

    // A multipart SMS can have one response per segment.
    const msg = data.messages?.find(segment => segment.status !== '0') ?? data.messages?.[0]

    if (msg) {

      if (msg.status !== '0') {
        return {
          success: false,
          to,
          error: msg['error-text'] || `Status: ${msg.status}`,
          provider: 'vonage',
        }
      }

      if (data.messages.some(segment => typeof segment['message-id'] !== 'string' || !segment['message-id'].trim()))
        return { success: false, to, provider: 'vonage', error: 'Vonage acknowledgement has no message ID' }

      return {
        success: true,
        messageId: msg['message-id'],
        status: 'sent',
        to,
        provider: 'vonage',
        price: msg['message-price'] ? Number.parseFloat(msg['message-price']) : undefined,
        currency: 'EUR',
      }
    }

    return {
      success: false,
      to,
      error: 'No response from Vonage',
      provider: 'vonage',
    }
  }

  /**
   * Send using Messages API (newer, more features)
   */
  private async sendWithMessagesApi(to: string, from: string, message: SmsMessage): Promise<SmsSendResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }

    let authHeader: string

    if (this.config.applicationId && this.config.privateKey) {
      const jwt = await this.generateJwt()
      authHeader = `Bearer ${jwt}`
    }
    else {
      authHeader = `Basic ${btoa(`${this.config.apiKey}:${this.config.apiSecret}`)}`
    }

    headers.Authorization = authHeader

    const body: VonageMessagesRequest = {
      message_type: 'text',
      channel: 'sms',
      to,
      from,
      text: message.body,
    }

    if (message.statusCallback) {
      body.webhook_url = message.statusCallback
    }

    const response = await fetch(MESSAGES_API_BASE, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    const text = await response.text()
    let data: VonageMessagesResponse = {} as VonageMessagesResponse

    if (text) {
      try {
        data = JSON.parse(text) as VonageMessagesResponse
      }
      catch {
        if (!response.ok) {
          return {
            success: false,
            to,
            error: response.statusText || `HTTP ${response.status}`,
            provider: 'vonage',
          }
        }

        return {
          success: false,
          to,
          error: 'Vonage returned invalid JSON',
          provider: 'vonage',
        }
      }
    }

    if (!response.ok) {
      return {
        success: false,
        to,
        error: data.title || data.detail || `HTTP ${response.status}`,
        provider: 'vonage',
      }
    }

    if (typeof data.message_uuid !== 'string' || !data.message_uuid.trim())
      return { success: false, to, provider: 'vonage', error: 'Vonage acknowledgement has no message UUID' }

    return {
      success: true,
      messageId: data.message_uuid,
      status: 'sent',
      to,
      provider: 'vonage',
    }
  }

  /**
   * Send multiple SMS messages with bounded concurrency (default 20)
   */
  async sendBulk(messages: SmsMessage[], options?: { concurrency?: number }): Promise<SmsSendResult[]> {
    const rawLimit = options?.concurrency ?? DEFAULT_VONAGE_BULK_CONCURRENCY
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.floor(rawLimit)
      : DEFAULT_VONAGE_BULK_CONCURRENCY
    const results: SmsSendResult[] = Array.from({ length: messages.length })
    let cursor = 0
    const workers = Array.from({ length: Math.min(limit, messages.length) }, async () => {
      while (true) {
        const index = cursor++
        if (index >= messages.length)
          break

        results[index] = await this.send(messages[index]!)
      }
    })
    await Promise.all(workers)
    return results
  }

  /**
   * Get message status (Messages API only)
   */
  async getStatus(messageId: string): Promise<SmsStatusUpdate> {
    const headers: Record<string, string> = {}

    if (this.config.applicationId && this.config.privateKey) {
      const jwt = await this.generateJwt()
      headers.Authorization = `Bearer ${jwt}`
    }
    else {
      headers.Authorization = `Basic ${btoa(`${this.config.apiKey}:${this.config.apiSecret}`)}`
    }

    const response = await fetch(`${MESSAGES_API_BASE}/${encodeURIComponent(messageId)}`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Vonage message status API error: ${response.status}`)
    }

    const data = await response.json() as VonageMessageStatusResponse

    return {
      messageId: data.message_uuid,
      to: data.to,
      status: mapVonageStatus(data.status),
      timestamp: new Date(data.timestamp),
      errorCode: data.error?.code?.toString(),
      errorMessage: data.error?.reason,
    }
  }

  /**
   * Verify a phone number using Number Insight API
   */
  async verify(phoneNumber: string): Promise<{ valid: boolean, carrier?: string, type?: string }> {
    try {
      const body = new URLSearchParams()
      body.append('api_key', this.config.apiKey)
      body.append('api_secret', this.config.apiSecret)
      body.append('number', phoneNumber)

      const response = await fetch(`${API_BASE}/ni/basic/json`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(VONAGE_FETCH_TIMEOUT_MS),
      })

      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Vonage number insight API error: ${response.status}`)
      }

      const data = await response.json() as VonageNumberInsightResponse

      if (data.status !== 0) {
        return { valid: false }
      }

      return {
        valid: true,
        carrier: data.current_carrier?.name,
        type: data.current_carrier?.network_type,
      }
    }
    catch {
      return { valid: false }
    }
  }

  /**
   * Get account balance.
   *
   * Sends credentials via the Authorization header (Basic auth) instead
   * of as URL query params. The previous form put apiSecret in the URL,
   * which proxies, access logs, request-tracing tools, and browser
   * history all happily preserve in plaintext. Header-based auth keeps
   * the secret out of those well-known leakage paths.
   */
  async getBalance(): Promise<{ balance: number, currency: string }> {
    const auth = (typeof Buffer !== 'undefined'
      ? Buffer.from(`${this.config.apiKey}:${this.config.apiSecret}`).toString('base64')
      : btoa(`${this.config.apiKey}:${this.config.apiSecret}`))

    const response = await fetch(`${API_BASE}/account/get-balance`, {
      headers: { Authorization: `Basic ${auth}` },
      redirect: 'error',
      signal: AbortSignal.timeout(VONAGE_FETCH_TIMEOUT_MS),
    })

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Vonage balance API error: ${response.status}`)
    }

    const data = await response.json() as VonageBalanceResponse

    return {
      balance: data.value,
      currency: 'EUR',
    }
  }

  // =============================================================================
  // Verification (2FA/OTP) - Using Verify V2 API
  // =============================================================================

  /**
   * Start a verification (send OTP)
   */
  async startVerification(request: VerificationRequest): Promise<VerificationResult> {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      }

      if (this.config.applicationId && this.config.privateKey) {
        const jwt = await this.generateJwt()
        headers.Authorization = `Bearer ${jwt}`
      }
      else {
        headers.Authorization = `Basic ${btoa(`${this.config.apiKey}:${this.config.apiSecret}`)}`
      }

      const body: VonageVerifyRequest = {
        brand: this.config.from || 'Verification',
        workflow: [
          {
            channel: request.channel === 'whatsapp' ? 'whatsapp_interactive' : 'sms',
            to: request.to,
          },
        ],
      }

      if (request.codeLength) {
        body.code_length = request.codeLength
      }

      if (request.locale) {
        body.locale = request.locale
      }

      const response = await fetch(VERIFY_V2_API_BASE, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(VONAGE_FETCH_TIMEOUT_MS),
      })

      const data = await response.json().catch(() => null) as VonageVerifyResponse | null

      if (!response.ok || !data) {
        return {
          success: false,
          status: 'denied',
          error: data?.title || data?.detail || `HTTP ${response.status}`,
        }
      }

      return {
        success: true,
        verificationId: data.request_id,
        status: 'pending',
      }
    }
    catch (error) {
      return {
        success: false,
        status: 'denied',
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  /**
   * Check a verification code
   */
  async checkVerification(request: VerificationCheckRequest): Promise<VerificationResult> {
    if (!request.verificationId) {
      return {
        success: false,
        status: 'denied',
        error: 'Verification ID is required',
      }
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      }

      if (this.config.applicationId && this.config.privateKey) {
        const jwt = await this.generateJwt()
        headers.Authorization = `Bearer ${jwt}`
      }
      else {
        headers.Authorization = `Basic ${btoa(`${this.config.apiKey}:${this.config.apiSecret}`)}`
      }

      const response = await fetch(
        `${VERIFY_V2_API_BASE}/${encodeURIComponent(request.verificationId)}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ code: request.code }),
          redirect: 'error',
          signal: AbortSignal.timeout(VONAGE_FETCH_TIMEOUT_MS),
        },
      )

      const data = await response.json().catch(() => null) as VonageVerifyCheckResponse | null

      if (!response.ok || !data) {
        return {
          success: false,
          status: 'denied',
          error: data?.title || data?.detail || `HTTP ${response.status}`,
        }
      }

      return {
        success: data.status === 'completed',
        verificationId: request.verificationId,
        status: data.status === 'completed' ? 'approved' : 'denied',
      }
    }
    catch (error) {
      return {
        success: false,
        status: 'denied',
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  /**
   * Cancel a pending verification
   */
  async cancelVerification(verificationId: string): Promise<boolean> {
    try {
      const headers: Record<string, string> = {}

      if (this.config.applicationId && this.config.privateKey) {
        const jwt = await this.generateJwt()
        headers.Authorization = `Bearer ${jwt}`
      }
      else {
        headers.Authorization = `Basic ${btoa(`${this.config.apiKey}:${this.config.apiSecret}`)}`
      }

      const response = await fetch(`${VERIFY_V2_API_BASE}/${encodeURIComponent(verificationId)}`, {
        method: 'DELETE',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(VONAGE_FETCH_TIMEOUT_MS),
      })
      await response.body?.cancel().catch(() => {})

      return response.ok
    }
    catch {
      return false
    }
  }

  // =============================================================================
  // JWT Generation (for Application auth)
  // =============================================================================

  private async generateJwt(): Promise<string> {
    if (!this.config.applicationId || !this.config.privateKey) {
      throw new Error('Application ID and private key required for JWT auth')
    }

    const now = Math.floor(Date.now() / 1000)
    // Reuse cached JWT until 60s before expiry (avoids per-request RSA-2048 signing)
    if (
      this.cachedJwt
      && this.cachedJwt.appId === this.config.applicationId
      && this.cachedJwt.keyRaw === this.config.privateKey
      && this.cachedJwt.expiresAtSec - now > 60
    ) {
      return this.cachedJwt.token
    }

    const header = {
      typ: 'JWT',
      alg: 'RS256',
    }

    const exp = now + 900 // 15 minutes
    const payload = {
      application_id: this.config.applicationId,
      iat: now,
      exp,
      jti: crypto.randomUUID(),
    }

    const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url')
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const signingInput = `${encodedHeader}.${encodedPayload}`

    if (!this.cachedPrivateKey || this.cachedPrivateKey.raw !== this.config.privateKey) {
      this.cachedPrivateKey = {
        raw: this.config.privateKey,
        key: createPrivateKey(this.config.privateKey.replace(/\\n/g, '\n')),
      }
    }

    const signature = createSign('RSA-SHA256').update(signingInput).end().sign(this.cachedPrivateKey.key).toString('base64url')
    const token = `${signingInput}.${signature}`
    this.cachedJwt = {
      token,
      expiresAtSec: exp,
      appId: this.config.applicationId,
      keyRaw: this.config.privateKey,
    }
    return token
  }
}

// =============================================================================
// Helper Functions
// =============================================================================

function mapVonageStatus(status: string): SmsStatus {
  const statusMap: Record<string, SmsStatus> = {
    submitted: 'queued',
    delivered: 'delivered',
    expired: 'undelivered',
    failed: 'failed',
    rejected: 'failed',
    accepted: 'sent',
  }

  return statusMap[status] || 'unknown'
}

// =============================================================================
// Vonage API Response Types
// =============================================================================

interface VonageSmsResponse {
  'message-count': string
  messages: Array<{
    'to': string
    'message-id': string
    'status': string
    'remaining-balance'?: string
    'message-price'?: string
    'network'?: string
    'error-text'?: string
  }>
}

interface VonageMessagesRequest {
  message_type: 'text'
  channel: 'sms'
  to: string
  from: string
  text: string
  webhook_url?: string
}

interface VonageMessagesResponse {
  message_uuid: string
  title?: string
  detail?: string
}

interface VonageMessageStatusResponse {
  message_uuid: string
  to: string
  from: string
  status: string
  timestamp: string
  error?: {
    code: number
    reason: string
  }
}

interface VonageNumberInsightResponse {
  status: number
  status_message: string
  national_format_number: string
  international_format_number: string
  country_code: string
  country_name: string
  current_carrier?: {
    network_code: string
    name: string
    country: string
    network_type: string
  }
}

interface VonageBalanceResponse {
  value: number
  autoReload: boolean
}

interface VonageVerifyRequest {
  brand: string
  workflow: Array<{
    channel: 'sms' | 'voice' | 'whatsapp_interactive'
    to: string
  }>
  code_length?: number
  locale?: string
}

interface VonageVerifyResponse {
  request_id: string
  title?: string
  detail?: string
}

interface VonageVerifyCheckResponse {
  request_id: string
  status: 'completed' | 'failed' | 'expired'
  title?: string
  detail?: string
}

// =============================================================================
// Factory Function
// =============================================================================

export function createVonageDriver(config: VonageConfig, useMessagesApi = false): VonageDriver {
  return new VonageDriver(config, useMessagesApi)
}

export { VonageDriver as default }
