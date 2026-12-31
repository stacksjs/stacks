import type { ChatMessage, ChatResult, RenderOptions } from '@stacksjs/types'
import { log } from '@stacksjs/logging'
import { appServices, count, present } from '../app-config'
import { BaseChatDriver } from './base'

export interface TeamsConfig {
  webhookUrl?: string
  maxRetries?: number
  retryTimeout?: number
}

export type TeamsCardElementType = 'TextBlock' | 'Image' | 'Container' | 'ColumnSet' | 'Column' | 'FactSet' | 'ImageSet'
export type TeamsTextSize = 'Small' | 'Default' | 'Medium' | 'Large' | 'ExtraLarge'
export type TeamsTextWeight = 'Lighter' | 'Default' | 'Bolder'
export type TeamsTextColor = 'Default' | 'Dark' | 'Light' | 'Accent' | 'Good' | 'Warning' | 'Attention'
// eslint-disable-next-line ts/no-empty-object-type
export type TeamsImageSize = 'Auto' | 'Stretch' | 'Small' | 'Medium' | 'Large' | (string & {})
export type TeamsCardActionType = 'Action.OpenUrl' | 'Action.Submit' | 'Action.ShowCard'

export interface TeamsAdaptiveCard {
  type: 'AdaptiveCard'
  version: string
  body: TeamsCardElement[]
  actions?: TeamsCardAction[]
  $schema?: string
}

export interface TeamsCardElement {
  type: TeamsCardElementType
  text?: string
  size?: TeamsTextSize
  weight?: TeamsTextWeight
  color?: TeamsTextColor
  wrap?: boolean
  url?: string
  altText?: string
  items?: TeamsCardElement[]
  columns?: TeamsCardElement[]
  width?: string
  facts?: Array<{ title: string, value: string }>
  images?: Array<{ type: 'Image', url: string, size?: TeamsImageSize }>
}

export type TeamsCardAction =
  | {
    type: 'Action.OpenUrl'
    title: string
    url: string
    data?: undefined
    card?: undefined
  }
  | {
    type: 'Action.Submit'
    title: string
    url?: undefined
    data?: Record<string, unknown>
    card?: undefined
  }
  | {
    type: 'Action.ShowCard'
    title: string
    url?: undefined
    data?: undefined
    card: TeamsAdaptiveCard
  }

export interface TeamsMessage {
  type?: 'message'
  summary?: string
  text?: string
  attachments?: Array<{
    contentType: 'application/vnd.microsoft.card.adaptive'
    content: TeamsAdaptiveCard
  }>
}

let config: TeamsConfig = {}

/**
 * Hosts a Teams Workflows webhook is served from: Power Automate's
 * `*.environment.api.powerplatform.com` and `*.api.powerautomate.com`, and
 * the older Logic Apps `prod-NN.<region>.logic.azure.com`, in the public,
 * US Government and China clouds.
 */
const WORKFLOW_HOSTS = /(?:^|\.)(?:api\.powerplatform\.com|api\.powerautomate\.com|flow\.microsoft\.com|logic\.azure\.(?:com|us|cn))$/i

/**
 * A Teams webhook URL is a Workflows URL, on https, matched by host.
 *
 * The check was `url.includes('webhook.office.com')`, the Office 365
 * connector host - and Microsoft retired those connectors in May 2026, so the
 * one URL the driver accepted no longer delivers, and every URL that does was
 * refused as "not configured or invalid". A substring test also let through
 * any URL that merely mentioned the host, in a path or a query.
 */
export function assertWebhookUrl(webhookUrl: string): void {
  let parsed: URL

  try {
    parsed = new URL(webhookUrl)
  }
  catch {
    throw new Error(`[chat/teams] webhookUrl is not a valid URL: ${webhookUrl}`)
  }

  if (parsed.protocol !== 'https:')
    throw new Error('[chat/teams] webhookUrl must use https://')
  if (parsed.username || parsed.password)
    throw new Error('[chat/teams] webhookUrl must not include embedded credentials.')

  if (/(?:^|\.)webhook\.office\.com$/i.test(parsed.hostname)) {
    throw new Error(
      '[chat/teams] webhookUrl is an Office 365 connector webhook, which Microsoft retired in May 2026 and no longer delivers. '
      + 'Create one with the Workflows app in Teams ("Post to a channel when a webhook request is received") and use its URL.',
    )
  }

  if (!WORKFLOW_HOSTS.test(parsed.hostname))
    throw new Error(`[chat/teams] webhookUrl host "${parsed.hostname}" is not a Teams Workflows (Power Automate) host.`)
}

/**
 * Configure Teams with webhook URL
 */
export function configure(options: TeamsConfig): void {
  if (options.webhookUrl)
    assertWebhookUrl(options.webhookUrl)
  config = { ...config, ...options }
}

/**
 * The settings a send uses: what `configure()` set, then the app's
 * `config/services.ts` (`services.teams`), read per send after the app's
 * config has loaded. A URL from config passes the same checks `configure()`
 * applies.
 */
export async function resolveConfig(): Promise<TeamsConfig> {
  let fromApp: Record<string, unknown> = {}

  try {
    fromApp = ((await appServices()).teams ?? {}) as Record<string, unknown>
  }
  catch (error) {
    log.debug(`[chat/teams] could not read config/services.ts: ${error instanceof Error ? error.message : String(error)}`)
  }

  const webhookUrl = config.webhookUrl ?? present(fromApp.webhookUrl)
  if (webhookUrl && !config.webhookUrl)
    assertWebhookUrl(webhookUrl)

  return {
    webhookUrl,
    maxRetries: config.maxRetries ?? count(fromApp.maxRetries),
    retryTimeout: config.retryTimeout ?? count(fromApp.retryTimeout),
  }
}

/**
 * Escape Markdown link/image syntax (`[label](url)` / `![alt](url)`) in plain
 * text rendered inside Teams Adaptive Card `TextBlock.text` so untrusted
 * content cannot inject spoofed clickable links.
 */
export function escapeTeamsMarkdownLinks(text: string): string {
  return text.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '\\[$1\\]($2)')
}

class TeamsHttpError extends Error {
  readonly status?: number
  readonly retryable: boolean
  readonly retryAfterMs?: number

  constructor(message: string, status: number | undefined, retryable: boolean, retryAfterMs?: number) {
    super(message)
    this.name = 'TeamsHttpError'
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}

function parseTeamsRetryAfterMs(header: string | null): number | undefined {
  if (!header || !header.trim())
    return undefined

  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.min(seconds * 1000, 30_000)

  const parsedDate = Date.parse(header)
  if (Number.isFinite(parsedDate))
    return Math.min(Math.max(0, parsedDate - Date.now()), 30_000)

  return undefined
}

export class TeamsDriver extends BaseChatDriver {
  public name = 'teams'

  /** Credentials passed to this driver instance, isolated from module-global config. */
  private readonly explicitSettings?: TeamsConfig

  constructor(options?: TeamsConfig) {
    super({
      maxRetries: options?.maxRetries ?? 3,
      retryTimeout: options?.retryTimeout ?? 1000,
    })
    if (options?.webhookUrl !== undefined)
      assertWebhookUrl(options.webhookUrl)
    this.explicitSettings = options ? { ...options } : undefined
  }

  public async send(message: ChatMessage, options?: RenderOptions): Promise<ChatResult> {
    const logContext = {
      provider: this.name,
      to: message.to,
      subject: message.subject || 'No subject',
    }

    log.info('Sending message via Microsoft Teams...', logContext)

    try {
      message = this.snapshotMessage(message)
      this.validateMessage(message)
      const shared = await resolveConfig()
      const settings: TeamsConfig = {
        webhookUrl: this.explicitSettings?.webhookUrl ?? shared.webhookUrl,
        maxRetries: this.explicitSettings?.maxRetries ?? shared.maxRetries ?? this.config.maxRetries,
        retryTimeout: this.explicitSettings?.retryTimeout ?? shared.retryTimeout ?? this.config.retryTimeout,
      }
      return await this.sendWithRetry(message, settings, options)
    }
    catch (error) {
      const result = await this.handleError(error, message)
      const httpStatus = error instanceof TeamsHttpError ? error.status : undefined
      const unknown = error instanceof TeamsHttpError && (httpStatus === undefined || httpStatus === 408 || httpStatus >= 500)
      return { ...result, data: { ...result.data, outcome: unknown ? 'unknown' : 'rejected', httpStatus } }
    }
  }

  private async sendWithRetry(message: ChatMessage, settings: TeamsConfig, options?: RenderOptions, attempt = 1): Promise<ChatResult> {
    const maxRetries = settings.maxRetries ?? this.config.maxRetries
    const retryTimeout = settings.retryTimeout ?? this.config.retryTimeout

    try {
      await this.sendMessage(message, settings, options)
      return this.handleSuccess(message)
    }
    catch (error) {
      if (error instanceof TeamsHttpError && error.retryable && attempt < maxRetries) {
        log.warn(`[${this.name}] Message send failed, retrying (${attempt}/${maxRetries})`)
        const delayMs = error.retryAfterMs ?? retryTimeout
        await new Promise(resolve => setTimeout(resolve, delayMs))
        return this.sendWithRetry(message, settings, options, attempt + 1)
      }

      throw error
    }
  }

  private async sendMessage(message: ChatMessage, settings: TeamsConfig, _options?: RenderOptions): Promise<void> {
    const webhookUrl = settings.webhookUrl || this.singleRecipient(message.to)

    if (!webhookUrl)
      throw new Error('Teams webhook URL not configured')

    assertWebhookUrl(webhookUrl)

    const payload = this.buildPayload(message)

    let response: Response

    try {
      response = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
    }
    catch {
      // The workflow may have run before the connection dropped.
      throw new TeamsHttpError('Teams acknowledgement unavailable', undefined, false)
    }

    if (!response.ok) {
      const retryAfterMs = response.status === 429 ? parseTeamsRetryAfterMs(response.headers.get('retry-after')) : undefined
      await response.body?.cancel().catch(() => {})
      const retryable = response.status === 429 || response.status >= 500
      throw new TeamsHttpError(`Teams webhook failed: HTTP ${response.status}`, response.status, retryable, retryAfterMs)
    }
  }

  /**
   * Always an Adaptive Card. The Workflows webhook template reads the card
   * from `attachments`, and a bare `{ text }` body - what a plain message used
   * to send - has none, so the flow failed with nothing posted.
   */
  private buildPayload(message: ChatMessage): TeamsMessage {
    return cardMessage(this.buildAdaptiveCard(message), message.subject || summaryOf(message.content ?? '') || 'Notification')
  }

  private buildAdaptiveCard(message: ChatMessage): TeamsAdaptiveCard {
    const body: TeamsCardElement[] = []

    // Title
    if (message.subject) {
      body.push({
        type: 'TextBlock',
        text: escapeTeamsMarkdownLinks(message.subject),
        size: 'Large',
        weight: 'Bolder',
        wrap: true,
      })
    }

    // Content
    if (message.content) {
      body.push({
        type: 'TextBlock',
        text: escapeTeamsMarkdownLinks(message.content),
        wrap: true,
      })
    }

    if (!message.subject && !message.template)
      return adaptiveCard(body)

    // Timestamp
    body.push({
      type: 'TextBlock',
      text: new Date().toLocaleString(),
      size: 'Small',
      color: 'Dark',
      wrap: true,
    })

    return adaptiveCard(body)
  }
}

function adaptiveCard(body: TeamsCardElement[]): TeamsAdaptiveCard {
  return {
    type: 'AdaptiveCard',
    version: '1.4',
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    body,
  }
}

function cardMessage(card: TeamsAdaptiveCard, summary: string): TeamsMessage {
  return {
    type: 'message',
    summary,
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: card,
      },
    ],
  }
}

/**
 * Send a message to Microsoft Teams
 */
export async function send(message: ChatMessage, options?: RenderOptions): Promise<ChatResult> {
  const driver = new TeamsDriver()
  return driver.send(message, options)
}

async function readBoundedErrorText(response: Response, maxBytes = 2048): Promise<string> {
  if (!response.body) {
    try {
      return (await response.text()).slice(0, maxBytes)
    }
    catch {
      return ''
    }
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let kept = 0

  try {
    while (kept < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      const remaining = maxBytes - kept
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
      chunks.push(slice)
      kept += slice.byteLength
      if (value.byteLength >= remaining)
        break
    }
  }
  catch {
    // ignore stream read error
  }
  finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  const combined = new Uint8Array(kept)
  let offset = 0

  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  return new TextDecoder().decode(combined)
}

/**
 * The card's notification summary: the first 50 characters, counted as code
 * points so an emoji is never cut in half (`substring` left a lone surrogate,
 * which Teams shows as a replacement character).
 */
function summaryOf(text: string): string {
  return Array.from(text).slice(0, 50).join('')
}

/**
 * Send a simple text message to Teams via webhook
 */
export async function sendWebhook(
  webhookUrl: string,
  text: string,
): Promise<ChatResult> {
  try {
    assertWebhookUrl(webhookUrl)
    const safeText = escapeTeamsMarkdownLinks(text)
    // A card with the text, for the same reason the driver sends one.
    const payload = cardMessage(adaptiveCard([{ type: 'TextBlock', text: safeText, wrap: true }]), summaryOf(safeText) || 'Notification')

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    if (!response.ok) {
      const errorText = await readBoundedErrorText(response)
      return {
        success: false,
        provider: 'teams',
        message: `Webhook failed: ${response.status} - ${errorText}`,
      }
    }

    await response.body?.cancel().catch(() => {})

    return {
      success: true,
      provider: 'teams',
      message: 'Message sent successfully',
    }
  }
  catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    return {
      success: false,
      provider: 'teams',
      message: err.message.replace(/https?:\/\/\S+/gi, '[redacted-url]'),
    }
  }
}

/**
 * Send an Adaptive Card to Teams via webhook
 */
export async function sendCard(
  webhookUrl: string,
  card: TeamsAdaptiveCard,
  summary?: string,
): Promise<ChatResult> {
  try {
    assertWebhookUrl(webhookUrl)
    const payload = cardMessage(card, summary || 'Notification')

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    if (!response.ok) {
      const errorText = await readBoundedErrorText(response)
      return {
        success: false,
        provider: 'teams',
        message: `Webhook failed: ${response.status} - ${errorText}`,
      }
    }

    await response.body?.cancel().catch(() => {})

    return {
      success: true,
      provider: 'teams',
      message: 'Card sent successfully',
    }
  }
  catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    return {
      success: false,
      provider: 'teams',
      message: err.message.replace(/https?:\/\/\S+/gi, '[redacted-url]'),
    }
  }
}

export { TeamsDriver as Driver }
export const driver: TeamsDriver = new TeamsDriver()
const teamsDriver: {
  send: typeof send
  sendWebhook: typeof sendWebhook
  sendCard: typeof sendCard
  configure: typeof configure
  TeamsDriver: typeof TeamsDriver
} = { send, sendWebhook, sendCard, configure, TeamsDriver }
export default teamsDriver
