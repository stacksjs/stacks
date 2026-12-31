import type { ChatMessage, ChatResult, RenderOptions } from '@stacksjs/types'
import { log } from '@stacksjs/logging'
import { appServices, count, present } from '../app-config'
import type { ChatTransportOptions } from '../transport'
import { chatJson, chatRequest, ChatTransportError } from '../transport'
import { BaseChatDriver } from './base'

export interface DiscordConfig {
  webhookUrl?: string
  botToken?: string
  maxRetries?: number
  retryTimeout?: number
}

export type DiscordAllowedMentionType = 'roles' | 'users' | 'everyone'

export interface DiscordAllowedMentions {
  parse?: DiscordAllowedMentionType[]
  roles?: string[]
  users?: string[]
}

export interface DiscordEmbedFooter {
  text: string
  icon_url?: string
}

export interface DiscordEmbedAuthor {
  name: string
  url?: string
  icon_url?: string
}

export interface DiscordEmbedField {
  name: string
  value: string
  inline?: boolean
}

export interface DiscordEmbed {
  title?: string
  description?: string
  url?: string
  color?: number
  timestamp?: string
  footer?: DiscordEmbedFooter
  image?: {
    url: string
  }
  thumbnail?: {
    url: string
  }
  author?: DiscordEmbedAuthor
  fields?: DiscordEmbedField[]
}

export interface DiscordMessage {
  content?: string
  username?: string
  avatarUrl?: string
  tts?: boolean
  embeds?: DiscordEmbed[]
  allowedMentions?: DiscordAllowedMentions
}

let config: DiscordConfig = {}

/**
 * Mentions a message may ping unless it says otherwise: people and roles named
 * by ID, never `@everyone` or `@here`. Without `allowed_mentions` Discord
 * parses every mention in the content, so a notification carrying a comment
 * that said `@everyone` pinged the whole server.
 */
export const DEFAULT_ALLOWED_MENTIONS: NonNullable<DiscordMessage['allowedMentions']> = { parse: ['users', 'roles'] }

/**
 * A message in Discord's own field names. `avatarUrl` and `allowedMentions`
 * used to be sent as they are spelled here, which Discord ignores, so an
 * explicit `allowedMentions: { parse: [] }` protected nothing and the avatar
 * never showed.
 */
export function discordPayload(message: DiscordMessage): Record<string, unknown> {
  return {
    ...(message.content !== undefined ? { content: message.content } : {}),
    ...(message.username ? { username: message.username } : {}),
    ...(message.avatarUrl ? { avatar_url: message.avatarUrl } : {}),
    ...(message.tts !== undefined ? { tts: message.tts } : {}),
    ...(message.embeds?.length ? { embeds: message.embeds } : {}),
    allowed_mentions: message.allowedMentions ?? DEFAULT_ALLOWED_MENTIONS,
  }
}

function discordRequest(message: DiscordMessage, attachments: ChatMessage['attachments']): { body: BodyInit, headers?: Record<string, string> } {
  const payload = discordPayload(message)
  if (!attachments?.length)
    return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }

  const form = new FormData()
  payload.attachments = attachments.map((attachment, id) => {
    if (!attachment.filename.trim())
      throw new Error('Discord attachments require a filename')

    const content = typeof attachment.content === 'string' ? attachment.content : new Uint8Array(attachment.content)
    const file = new Blob([content], { type: attachment.contentType })
    form.append(`files[${id}]`, file, attachment.filename)
    return { id, filename: attachment.filename }
  })
  form.set('payload_json', JSON.stringify(payload))
  return { body: form }
}

/**
 * Configure Discord with webhook URL or bot token.
 *
 * Validates that the webhook URL (when provided) is HTTPS pointing at
 * Discord's host. Same reasoning as the Slack driver — `http://` URLs
 * leak the webhook token; off-domain URLs are typo'd configuration.
 */
const DISCORD_WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'])

/** Refuse a webhook URL that would leak its token or send somewhere that is not a Discord webhook endpoint. */
function assertWebhookUrl(webhookUrl: string): void {
  let parsed: URL

  try {
    parsed = new URL(webhookUrl)
  }
  catch {
    throw new Error(`[chat/discord] webhookUrl is not a valid URL: ${webhookUrl}`)
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('[chat/discord] webhookUrl must use https://')
  }

  if (parsed.username || parsed.password) {
    throw new Error('[chat/discord] webhookUrl must not include embedded credentials.')
  }

  if (!DISCORD_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`[chat/discord] webhookUrl host "${parsed.hostname}" is not a Discord-owned webhook domain.`)
  }

  if (!/^\/api(?:\/v\d+)?\/webhooks\/[^/]+\/[^/]+/.test(parsed.pathname)) {
    throw new Error('[chat/discord] webhookUrl must be an https://discord.com/api/webhooks/... URL')
  }
}

export function configure(options: DiscordConfig): void {
  if (options.webhookUrl)
    assertWebhookUrl(options.webhookUrl)
  config = { ...config, ...options }
}

/**
 * The settings a send uses: what `configure()` set, then the app's
 * `config/services.ts` (`services.discord`), read per send after the app's
 * config has loaded. A URL from config passes the same checks `configure()`
 * applies.
 */
export async function resolveConfig(): Promise<DiscordConfig> {
  let fromApp: Record<string, unknown> = {}

  try {
    fromApp = ((await appServices()).discord ?? {}) as Record<string, unknown>
  }
  catch (error) {
    log.debug(`[chat/discord] could not read config/services.ts: ${error instanceof Error ? error.message : String(error)}`)
  }

  const webhookUrl = config.webhookUrl ?? present(fromApp.webhookUrl)
  if (webhookUrl && !config.webhookUrl)
    assertWebhookUrl(webhookUrl)

  return {
    webhookUrl,
    botToken: config.botToken ?? present(fromApp.botToken),
    maxRetries: config.maxRetries ?? count(fromApp.maxRetries),
    retryTimeout: config.retryTimeout ?? count(fromApp.retryTimeout),
  }
}

export class DiscordDriver extends BaseChatDriver {
  public name = 'discord'

  /** What this send uses; see {@link resolveConfig}. */
  private readonly explicitSettings?: DiscordConfig
  private readonly fetcher: typeof fetch

  /** Retry settings passed to the constructor win over config/services.ts. */
  private readonly explicitRetries: { maxRetries?: number, retryTimeout?: number }

  constructor(options?: DiscordConfig, transport: ChatTransportOptions = {}) {
    super({
      maxRetries: options?.maxRetries ?? 3,
      retryTimeout: options?.retryTimeout ?? 1000,
    })
    this.explicitRetries = { maxRetries: options?.maxRetries, retryTimeout: options?.retryTimeout }
    this.fetcher = transport.fetch ?? ((input, init) => fetch(input, init)) as typeof fetch
    if (options?.webhookUrl)
      assertWebhookUrl(options.webhookUrl)
    // Explicit credentials belong to THIS instance. They must never mutate or
    // inherit the app-wide credentials used by another tenant's driver.
    if (options?.webhookUrl || options?.botToken)
      this.explicitSettings = { ...options }
  }

  public async send(message: ChatMessage, options?: RenderOptions): Promise<ChatResult> {
    const logContext = {
      provider: this.name,
      to: message.to,
      subject: message.subject || 'No subject',
    }

    log.info('Sending message via Discord...', logContext)

    try {
      message = this.snapshotMessage(message)
      if (!message.attachments?.length)
        this.validateMessage(message)
      const settings = this.explicitSettings ?? await resolveConfig()
      const retryPolicy = {
        maxRetries: this.explicitRetries.maxRetries ?? settings.maxRetries ?? this.config.maxRetries,
        retryTimeout: this.explicitRetries.retryTimeout ?? settings.retryTimeout ?? this.config.retryTimeout,
      }
      return await this.sendWithRetry(message, settings, retryPolicy, options)
    }
    catch (error) {
      const result = await this.handleError(error, message)
      return { ...result, data: { ...result.data, outcome: error instanceof ChatTransportError ? error.outcome : 'rejected', httpStatus: error instanceof ChatTransportError ? error.httpStatus : undefined } }
    }
  }

  private async sendWithRetry(
    message: ChatMessage,
    settings: DiscordConfig,
    retryPolicy: { maxRetries: number, retryTimeout: number },
    options?: RenderOptions,
    attempt = 1,
  ): Promise<ChatResult> {
    try {
      const response = await this.sendMessage(message, settings, options)
      let result: ChatResult

      try {
        result = await this.handleSuccess(message, response.id)
      }
      catch {
        result = { success: false, provider: this.name, message: 'Message accepted; completion callback failed' }
      }

      return { ...result, messageId: response.id, data: { ...result.data, outcome: 'accepted' } }
    }
    catch (error) {
      if (error instanceof ChatTransportError && error.httpStatus === 429 && attempt < retryPolicy.maxRetries) {
        log.warn(`[${this.name}] Message send failed, retrying (${attempt}/${retryPolicy.maxRetries})`)
        await new Promise(resolve => setTimeout(resolve, error.retryAfterMs ?? retryPolicy.retryTimeout))
        return this.sendWithRetry(message, settings, retryPolicy, options, attempt + 1)
      }

      throw error
    }
  }

  private async sendMessage(message: ChatMessage, settings: DiscordConfig, _options?: RenderOptions): Promise<{ id?: string }> {
    if (settings.webhookUrl) {
      return this.sendViaWebhook(message, settings)
    }

    if (settings.botToken) {
      return this.sendViaBotToken(message, settings)
    }

    throw new Error('Discord not configured: provide webhookUrl or botToken')
  }

  /**
   * The body goes once: in the embed when there is one (a subject or
   * template), else as the content. It used to be both, so it showed twice.
   */
  private messageFor(message: ChatMessage): DiscordMessage {
    const embedded = Boolean(message.subject || message.template)
    if ((message.content?.length ?? 0) > (embedded ? 4096 : 2000) || (message.subject?.length ?? 0) > 256)
      throw new Error('Discord message exceeds provider text limits')

    return {
      ...(embedded ? { embeds: [this.buildEmbed(message)] } : { content: message.content }),
      // `from` is an object - `{ id?, name?, avatar? }` - and `username` is a
      // string, so the whole object was being handed over and arrived as
      // "[object Object]". The sender's name is what this field is for.
      username: message.from?.name,
      ...(message.data?.allowedMentions ? { allowedMentions: message.data.allowedMentions } : {}),
    }
  }

  private async sendViaWebhook(message: ChatMessage, settings: DiscordConfig): Promise<{ id?: string }> {
    const webhookUrl = new URL(settings.webhookUrl!)
    webhookUrl.searchParams.set('wait', 'true')
    const response = await chatRequest(this.fetcher, webhookUrl.href, {
      method: 'POST',
      ...discordRequest(this.messageFor(message), message.attachments),
    })


    // Webhooks can return empty response on success
    if (response.status === 204) {
      return {}
    }

    const result = await chatJson<{ id?: string }>(response)
    if (typeof result?.id !== 'string' || !result.id.trim())
      throw new ChatTransportError('Discord acknowledgement has no message ID', 'unknown')
    return { id: result.id }
  }

  private async sendViaBotToken(message: ChatMessage, settings: DiscordConfig): Promise<{ id?: string }> {
    const channelId = this.singleRecipient(message.to)
    if (!channelId)
      throw new Error('Discord bot-token sends need message.to: the channel ID to post in')
    if (!/^\d+$/.test(channelId))
      throw new Error('Discord bot-token sends require a numeric channel ID')

    // A bot posts as itself, so no username.
    const { username: _username, ...payload } = this.messageFor(message)

    const request = discordRequest(payload, message.attachments)
    const response = await chatRequest(this.fetcher, `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`, {
      ...request,
      method: 'POST',
      headers: { ...request.headers, Authorization: `Bot ${settings.botToken}` },
    })


    const result = await chatJson<{ id: string }>(response)
    if (typeof result?.id !== 'string' || !result.id.trim())
      throw new ChatTransportError('Discord acknowledgement has no message ID', 'unknown')
    return { id: result.id }
  }

  private buildEmbed(message: ChatMessage): DiscordEmbed {
    const embed: DiscordEmbed = {}

    if (message.subject) {
      embed.title = message.subject
    }

    if (message.content) {
      embed.description = message.content
    }

    // Default color (blue)
    embed.color = 0x5865F2

    embed.timestamp = new Date().toISOString()

    return embed
  }
}

/**
 * Send a message to Discord
 */
export async function send(message: ChatMessage, options?: RenderOptions): Promise<ChatResult> {
  const driver = new DiscordDriver()
  return driver.send(message, options)
}

function assertDiscordWebhookUrl(webhookUrl: string): void {
  assertWebhookUrl(webhookUrl)
}

/**
 * Send a simple message via Discord webhook
 */
export async function sendWebhook(
  webhookUrl: string,
  content: string,
  options?: Partial<DiscordMessage>,
): Promise<ChatResult> {
  try {
    assertDiscordWebhookUrl(webhookUrl)
    await chatRequest(fetch, webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(discordPayload({ content, ...options })),
    })

    return {
      success: true,
      provider: 'discord',
      message: 'Message sent successfully',
    }
  }
  catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    return {
      success: false,
      provider: 'discord',
      message: err.message.replace(/https?:\/\/[^\s)\]"']+/g, '[REDACTED-URL]'),
    }
  }
}

/**
 * Send an embed message via Discord webhook
 */
export async function sendEmbed(
  webhookUrl: string,
  embed: DiscordEmbed,
  options?: Partial<DiscordMessage>,
): Promise<ChatResult> {
  return sendWebhook(webhookUrl, '', {
    ...options,
    embeds: [embed],
  })
}

export { DiscordDriver as Driver }
export const driver: DiscordDriver = new DiscordDriver()
const discordDriver: {
  send: typeof send
  sendWebhook: typeof sendWebhook
  sendEmbed: typeof sendEmbed
  configure: typeof configure
  DiscordDriver: typeof DiscordDriver
} = { send, sendWebhook, sendEmbed, configure, DiscordDriver }
export default discordDriver
