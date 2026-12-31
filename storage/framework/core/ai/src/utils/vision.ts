/**
 * Vision message normalization (stacksjs/stacks#1878 A-3).
 *
 * Background: `AIMessage.content` already accepts a content-array
 * with `{ type: 'image_url' }` or `{ type: 'image', source: {...} }`
 * blocks. Both OpenAI and Anthropic accept image inputs but via
 * different wire shapes:
 *
 *   - **OpenAI** — content array with `{ type: 'image_url', image_url: { url, detail } }`
 *     where `url` is either an https URL or a base64 data URI.
 *   - **Anthropic** — content array with `{ type: 'image', source: { type: 'base64', media_type, data } }`
 *     for base64 OR `{ type: 'image', source: { type: 'url', url } }` for URL form (Claude 3.5+).
 *
 * Driver users shouldn't have to know which wire format each
 * provider wants. These helpers translate between the two so an
 * app that switches between OpenAI and Anthropic doesn't have to
 * rewrite its message construction.
 */

import type { AIMessage, AIMessageContent } from '../types'

const IMAGE_DATA_URI_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i

/**
 * Validate an image URL before forwarding to an AI provider.
 * Permits only `https:`, `http:`, and `data:image/*;base64,...` URIs;
 * rejects `file:`, `javascript:`, `ftp:`, and non-image `data:` URIs.
 */
function isBlockedImageHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host) return true
  if (host === 'localhost' || host === '::1' || host === '::' || host === 'metadata.google.internal' || host === 'metadata' || host.endsWith('.internal'))
    return true

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)

  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true

    return false
  }

  if (host.includes(':')) {
    if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')
      || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:') || host.startsWith('64:ff9b:'))
      return true
  }

  return false
}

export function validateImageUrl(url: string): string {
  const trimmed = url.trim()

  if (trimmed.startsWith('data:')) {
    if (!IMAGE_DATA_URI_RE.test(trimmed))
      throw new Error('Invalid image data URI: expected data:image/<type>;base64,<data>')

    return trimmed
  }

  let parsed: URL

  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new Error(`Invalid image URL: ${trimmed}`)
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported image URL protocol "${parsed.protocol}": only https:, http:, and data:image/* URIs are allowed`)
  }

  if (isBlockedImageHost(parsed.hostname)) {
    throw new Error(`Blocked image URL targeting private or metadata address: ${parsed.hostname}`)
  }

  return trimmed
}

/**
 * Normalize a message-content block for the OpenAI wire format.
 * Pass-through for `image_url` blocks; converts Anthropic-style
 * `{ type: 'image', source: {...} }` (both `base64` and `url`) to
 * OpenAI's `image_url` shape.
 */
function toOpenAIContent(block: AIMessageContent): unknown {
  if (block.type === 'text') return { type: 'text', text: block.text ?? '' }

  if (block.type === 'image_url' && block.image_url) {
    return {
      type: 'image_url',
      image_url: { ...block.image_url, url: validateImageUrl(block.image_url.url) },
    }
  }

  if (block.type === 'image' && block.source) {
    const source = block.source as { type: string, media_type?: string, data?: string, url?: string }

    if (source.type === 'base64' && source.media_type && source.data) {
      const dataUri = `data:${source.media_type};base64,${source.data}`
      return { type: 'image_url', image_url: { url: validateImageUrl(dataUri) } }
    }

    if (source.type === 'url' && typeof source.url === 'string') {
      const safeUrl = validateImageUrl(source.url)
      return { type: 'image_url', image_url: { url: safeUrl } }
    }
  }
  // Unknown block type — pass through and let the API surface the error.
  return block
}

/**
 * Normalize a message-content block for the Anthropic wire format.
 * Pass-through for `image` blocks; converts OpenAI-style `image_url`
 * (either https URL or data URI) into Anthropic's `image` source shape.
 */
function toAnthropicContent(block: AIMessageContent): unknown {
  if (block.type === 'text') return { type: 'text', text: block.text ?? '' }
  if (block.type === 'tool_call' && block.toolCall)
    return { type: 'tool_use', id: block.toolCall.id, name: block.toolCall.name, input: block.toolCall.arguments }

  if (block.type === 'tool_result' && block.toolResult) {
    return {
      type: 'tool_result',
      tool_use_id: block.toolResult.toolCallId,
      content: block.toolResult.content,
      ...(block.toolResult.isError ? { is_error: true } : {}),
    }
  }

  if (block.type === 'image' && block.source) {
    const source = block.source as { type: string, url?: string }
    if (source.type === 'url' && typeof source.url === 'string') {
      return {
        type: 'image',
        source: { ...source, url: validateImageUrl(source.url) },
      }
    }

    return { type: 'image', source: block.source }
  }

  if (block.type === 'image_url' && block.image_url) {
    const url = validateImageUrl(block.image_url.url)
    // data: URIs unwrap to Anthropic's base64 source shape.
    const dataMatch = url.match(IMAGE_DATA_URI_RE)
    if (dataMatch) {
      return {
        type: 'image',
        source: { type: 'base64', media_type: dataMatch[1]!, data: dataMatch[2]! },
      }
    }
    // Non-data URL — pass through as the url source variant (Claude 3.5+).
    return { type: 'image', source: { type: 'url', url } }
  }

  return block
}

/**
 * Normalize an entire `messages` array for the requested provider.
 * Messages whose `content` is a plain string pass through unchanged.
 * Messages with a content array get each block translated.
 */
export function normalizeMessagesForProvider(
  messages: AIMessage[],
  provider: 'openai' | 'anthropic',
): AIMessage[] {
  return messages.map((msg) => {
    if (typeof msg.content === 'string') return msg

    const mapper = provider === 'openai' ? toOpenAIContent : toAnthropicContent
    return {
      role: msg.role,
      content: msg.content.map(mapper) as AIMessageContent[],
    }
  })
}

/**
 * Convenience: convert a single command + optional image inputs into
 * an `AIMessage` content array suitable for `chat()` calls. Used by
 * the higher-level `text()` / `chat()` helpers when a user passes
 * `{ command, images }` together.
 *
 * @example
 * ```ts
 * const content = buildMessageWithImages('What is in this image?', [
 *   { url: 'https://example.com/cat.jpg' },
 * ])
 * await chat([{ role: 'user', content }])
 * ```
 */
export function buildMessageWithImages(
  command: string,
  images: Array<{ url?: string, dataBase64?: string, mediaType?: string, detail?: 'auto' | 'low' | 'high' }>,
): AIMessageContent[] {
  const blocks: AIMessageContent[] = []

  for (const img of images) {
    if (img.dataBase64 && img.mediaType) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mediaType, data: img.dataBase64 },
      })
    }
    else if (img.url) {
      blocks.push({
        type: 'image_url',
        image_url: { url: validateImageUrl(img.url), detail: img.detail },
      })
    }
  }

  blocks.push({ type: 'text', text: command })
  return blocks
}
