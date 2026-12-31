import type { ChatDriver, ChatDriverConfig, ChatMessage, ChatResult, RenderOptions } from '@stacksjs/types'
import { log } from '@stacksjs/logging'

export abstract class BaseChatDriver implements ChatDriver {
  public abstract name: string
  protected config: Required<ChatDriverConfig>

  constructor(config?: ChatDriverConfig) {
    // `??`, not `||`: zero retries and a zero delay are settings, not gaps.
    this.config = {
      ...config,
      maxRetries: config?.maxRetries ?? 3,
      retryTimeout: config?.retryTimeout ?? 1000,
    }
  }

  public configure(config: ChatDriverConfig): void {
    this.config = { ...this.config, ...config }
  }

  public abstract send(message: ChatMessage, options?: RenderOptions): Promise<ChatResult>

  protected singleRecipient(to: ChatMessage['to']): string | undefined {
    if (!Array.isArray(to))
      return to?.trim()
    if (to.length !== 1)
      throw new Error('Send each chat recipient separately to track its delivery')

    return to[0]?.trim()
  }

  /** Capture the delivery fields before awaiting config or retrying a post. */
  protected snapshotMessage(message: ChatMessage): ChatMessage {
    return {
      ...message,
      handle: message.handle?.bind(message),
      onSuccess: message.onSuccess?.bind(message),
      onError: message.onError?.bind(message),
      to: Array.isArray(message.to) ? [...message.to] : message.to,
      from: message.from && { ...message.from },
      data: message.data && { ...message.data, allowedMentions: structuredClone(message.data.allowedMentions) },
      attachments: message.attachments?.map(file => ({
        ...file,
        content: typeof file.content === 'string' ? file.content : new Uint8Array(file.content),
      })),
    }
  }

  /**
   * A recipient is not required here: a webhook's URL already names where the
   * message goes, and requiring one anyway meant `notify({}, ..., ['chat'])`
   * could never send through one. A bot-token send, which posts to a channel,
   * checks for its own.
   */
  protected validateMessage(message: ChatMessage): boolean {
    if (!message.content && !message.template) {
      throw new Error('Either message content or template is required')
    }

    return true
  }

  /**
   * Error handler with standard formatting.
   *
   * Sanitizes URLs out of the captured `err.stack` before logging — Slack
   * / Discord / Teams webhook URLs *are* secrets, and stack traces from a
   * `fetch(webhookUrl)` failure embed the URL verbatim, making the secret
   * grep-able in plaintext logs and any log aggregator pipe.
   */
  protected async handleError(error: unknown, message: ChatMessage): Promise<ChatResult> {
    const err = error instanceof Error ? error : new Error(String(error))
    const redactUrls = (value: string) => value.replace(/https?:\/\/[^\s)\]"']+/g, '[REDACTED-URL]')
    const safeMessage = redactUrls(err.message)

    log.error(`[${this.name}] Message sending failed`, {
      error: safeMessage,
      stack: err.stack ? redactUrls(err.stack) : undefined,
      to: message.to,
      subject: message.subject,
    })

    let result: ChatResult = {
      message: `Message sending failed: ${safeMessage}`,
      success: false,
      provider: this.name,
    }

    if (message.onError) {
      try {
        const handlerResult = await message.onError(err)
        result = {
          ...result,
          ...handlerResult,
          success: false,
          provider: this.name,
        }
      }
      catch {
        log.warn(`[${this.name}] Message error callback failed`)
      }
    }

    return result
  }

  /**
   * Success handler with standard formatting
   */
  protected async handleSuccess(message: ChatMessage, messageId?: string): Promise<ChatResult> {
    let result: ChatResult = {
      message: 'Message sent successfully',
      success: true,
      provider: this.name,
      messageId,
    }

    try {
      if (message.handle) {
        const customResult = message.handle()
        const handlerResult = customResult instanceof Promise
          ? await customResult
          : customResult

        result = {
          ...result,
          ...handlerResult,
          success: true,
          provider: this.name,
          messageId,
        }
      }

      if (message.onSuccess) {
        const successResult = message.onSuccess()
        const handlerResult = successResult instanceof Promise
          ? await successResult
          : successResult

        result = {
          ...result,
          ...handlerResult,
          success: true,
          provider: this.name,
          messageId,
        }
      }
    }
    catch (error) {
      return this.handleError(error, message)
    }

    return result
  }
}
