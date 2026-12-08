import { createHmac, timingSafeEqual } from 'node:crypto'

export interface WhatsAppCloudConfig {
  accessToken: string
  phoneNumberId: string
  apiVersion: string
}

export interface WhatsAppCloudResult {
  outcome: 'accepted' | 'rejected' | 'unknown'
  messageId?: string
  error?: string
  httpStatus?: number
}

export interface WhatsAppTemplateParameter {
  type: 'text' | 'currency' | 'date_time' | 'image' | 'document' | 'video'
  text?: string
  parameter_name?: string
  currency?: { fallback_value: string, code: string, amount_1000: number }
  date_time?: { fallback_value: string }
  image?: { link?: string, id?: string }
  document?: { link?: string, id?: string, filename?: string }
  video?: { link?: string, id?: string }
}

export interface WhatsAppTemplateComponent {
  type: 'header' | 'body' | 'button'
  sub_type?: 'quick_reply' | 'url' | 'copy_code'
  index?: string | number
  parameters: WhatsAppTemplateParameter[]
}

export interface WhatsAppTemplateMessage {
  name: string
  languageCode: string
  components?: WhatsAppTemplateComponent[]
  /** Convenience shorthand: ordered text parameters mapped to a `body` component. */
  bodyParams?: string[]
}

/**
 * Verify Meta WhatsApp Cloud webhook `X-Hub-Signature-256` header (`sha256=<hex>`)
 * using HMAC-SHA256 with the Meta App Secret and constant-time comparison.
 */
export function verifyWhatsAppWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret)
    return false
  const trimmed = signatureHeader.trim()
  if (!trimmed.toLowerCase().startsWith('sha256='))
    return false
  const receivedHex = trimmed.slice(7).toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(receivedHex))
    return false

  const expectedHex = createHmac('sha256', appSecret).update(rawBody).digest('hex')
  const expectedBuf = Buffer.from(expectedHex)
  const receivedBuf = Buffer.from(receivedHex)
  return expectedBuf.length === receivedBuf.length && timingSafeEqual(expectedBuf, receivedBuf)
}

/**
 * Verify Meta WhatsApp webhook GET subscription challenge (`hub.mode=subscribe`).
 */
export function verifyWhatsAppWebhookChallenge(
  requestOrUrl: Request | URL | string,
  verifyToken: string,
): { verified: boolean, challenge?: string } {
  if (!verifyToken)
    return { verified: false }
  const url = requestOrUrl instanceof URL
    ? requestOrUrl
    : new URL(typeof requestOrUrl === 'string' ? requestOrUrl : requestOrUrl.url, 'http://localhost')
  const mode = url.searchParams.get('hub.mode')
  const token = url.searchParams.get('hub.verify_token') ?? ''
  const challenge = url.searchParams.get('hub.challenge') ?? ''
  if (mode !== 'subscribe' || !challenge)
    return { verified: false }

  const expected = Buffer.from(verifyToken)
  const actual = Buffer.from(token)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
    return { verified: false }

  return { verified: true, challenge }
}

/**
 * Build a Graph API payload for a WhatsApp Cloud template message.
 */
export function buildWhatsAppTemplatePayload(
  to: string,
  template: WhatsAppTemplateMessage,
  options: { callbackData?: string } = {},
): Record<string, unknown> {
  const components: WhatsAppTemplateComponent[] = [...(template.components ?? [])]
  if (template.bodyParams?.length) {
    components.push({
      type: 'body',
      parameters: template.bodyParams.map(text => ({ type: 'text', text })),
    })
  }

  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: to.replace(/^\+/, ''),
    type: 'template',
    template: {
      name: template.name,
      language: { code: template.languageCode },
      ...(components.length ? { components } : {}),
    },
    ...(options.callbackData ? { biz_opaque_callback_data: options.callbackData } : {}),
  }
}

/** Per-account Cloud API client. Acceptance is not a delivery receipt. */
export class WhatsAppCloudClient {
  private readonly config: WhatsAppCloudConfig
  private readonly fetcher: typeof fetch

  constructor(config: WhatsAppCloudConfig, transport: { fetch?: typeof fetch } = {}) {
    if (!/^v\d+\.\d+$/.test(config.apiVersion) || !/^\d+$/.test(config.phoneNumberId) || !config.accessToken)
      throw new Error('WhatsApp Cloud requires a version, numeric phone number ID and access token')
    this.config = { ...config }
    this.fetcher = transport.fetch ?? ((input, init) => fetch(input, init)) as typeof fetch
  }

  private endpoint(suffix = ''): string {
    return `https://graph.facebook.com/${this.config.apiVersion}/${this.config.phoneNumberId}${suffix}`
  }

  async identity(): Promise<{ id: string, displayPhoneNumber?: string, verifiedName?: string }> {
    const response = await this.fetcher(this.endpoint('?fields=id,display_phone_number,verified_name'), {
      headers: { Authorization: `Bearer ${this.config.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`WhatsApp identity HTTP ${response.status}`)
    }
    const data = await response.json() as { id?: string, display_phone_number?: string, verified_name?: string }
    if (data.id !== this.config.phoneNumberId)
      throw new Error('WhatsApp identity did not match configured phone number ID')
    return { id: data.id, displayPhoneNumber: data.display_phone_number, verifiedName: data.verified_name }
  }

  /** Session text replies only; templates and consent/window decisions are deliberately explicit caller policy. */
  async sendText(to: string, text: string, options: { replyTo?: string, callbackData?: string } = {}): Promise<WhatsAppCloudResult> {
    if (!/^\+?[1-9]\d{6,14}$/.test(to) || !text || text.length > 4096 || (options.callbackData?.length ?? 0) > 512)
      return { outcome: 'rejected', error: 'Valid international recipient and text of 1–4096 characters required' }
    let response: Response
    try {
      response = await this.fetcher(this.endpoint('/messages'), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${this.config.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: to.replace(/^\+/, ''),
          type: 'text', text: { preview_url: false, body: text },
          ...(options.replyTo ? { context: { message_id: options.replyTo } } : {}),
          ...(options.callbackData ? { biz_opaque_callback_data: options.callbackData } : {}) }),
      })
    }
    catch {
      return { outcome: 'unknown', error: 'WhatsApp acknowledgement unavailable' }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return { outcome: response.status >= 500 || response.status === 408 ? 'unknown' : 'rejected', error: `WhatsApp HTTP ${response.status}`, httpStatus: response.status }
    }
    try {
      const data = await response.json() as { messages?: Array<{ id?: string }>, error?: { code?: number } }
      if (data.error)
        return { outcome: 'rejected', error: `WhatsApp error ${data.error.code ?? 'unknown'}`, httpStatus: response.status }
      const messageId = data.messages?.[0]?.id
      return messageId ? { outcome: 'accepted', messageId, httpStatus: response.status }
        : { outcome: 'unknown', error: 'WhatsApp acknowledgement has no message ID', httpStatus: response.status }
    }
    catch {
      return { outcome: 'unknown', error: 'WhatsApp acknowledgement is not valid JSON', httpStatus: response.status }
    }
  }

  /** Send a pre-approved Meta WhatsApp template message (e.g. OTP, utility, marketing). */
  async sendTemplate(
    to: string,
    template: WhatsAppTemplateMessage,
    options: { callbackData?: string } = {},
  ): Promise<WhatsAppCloudResult> {
    if (!/^\+?[1-9]\d{6,14}$/.test(to))
      return { outcome: 'rejected', error: 'Valid international recipient is required' }
    if (!template.name?.trim() || !template.languageCode?.trim())
      return { outcome: 'rejected', error: 'Template name and languageCode are required' }
    if ((options.callbackData?.length ?? 0) > 512)
      return { outcome: 'rejected', error: 'callbackData exceeds 512 characters' }

    let response: Response
    try {
      response = await this.fetcher(this.endpoint('/messages'), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          'Authorization': `Bearer ${this.config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildWhatsAppTemplatePayload(to, template, options)),
      })
    }
    catch {
      return { outcome: 'unknown', error: 'WhatsApp acknowledgement unavailable' }
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return { outcome: response.status >= 500 || response.status === 408 ? 'unknown' : 'rejected', error: `WhatsApp HTTP ${response.status}`, httpStatus: response.status }
    }

    try {
      const data = await response.json() as { messages?: Array<{ id?: string }>, error?: { code?: number } }
      if (data.error)
        return { outcome: 'rejected', error: `WhatsApp error ${data.error.code ?? 'unknown'}`, httpStatus: response.status }
      const messageId = data.messages?.[0]?.id
      return messageId
        ? { outcome: 'accepted', messageId, httpStatus: response.status }
        : { outcome: 'unknown', error: 'WhatsApp acknowledgement has no message ID', httpStatus: response.status }
    }
    catch {
      return { outcome: 'unknown', error: 'WhatsApp acknowledgement is not valid JSON', httpStatus: response.status }
    }
  }
}
