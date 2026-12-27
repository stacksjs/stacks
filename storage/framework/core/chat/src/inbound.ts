import { createHmac, timingSafeEqual } from 'node:crypto'

export type ChatPlatform = 'slack' | 'discord'
export type ChatInteractionKind = 'command' | 'action'

export interface ChatCommandContext {
  platform: ChatPlatform
  kind: 'command'
  /** Normalized command name without leading slash (e.g. `'deploy'`). */
  command: string
  /** Raw argument text (Slack `text` or serialized Discord options). */
  text: string
  /** Parsed command arguments / options map. */
  args: Record<string, unknown>
  userId?: string
  userName?: string
  channelId?: string
  guildOrTeamId?: string
  responseUrl?: string
  triggerId?: string
  raw: Record<string, unknown>
}

export interface ChatActionContext {
  platform: ChatPlatform
  kind: 'action'
  /** Slack `action_id` / `callback_id` or Discord `custom_id`. */
  actionId: string
  /** Selected value(s) from button/menu/modal input, if present. */
  value?: string
  values?: string[]
  /** Regex capture groups when matched via a RegExp pattern. */
  match?: RegExpMatchArray
  userId?: string
  userName?: string
  channelId?: string
  guildOrTeamId?: string
  responseUrl?: string
  triggerId?: string
  raw: Record<string, unknown>
}

export type ChatInteractionContext = ChatCommandContext | ChatActionContext

export interface ChatInteractionReply {
  text?: string
  ephemeral?: boolean
  blocks?: unknown[]
  embeds?: unknown[]
  /** Pass a custom platform-native JSON payload directly. */
  raw?: Record<string, unknown>
  status?: number
}

export type ChatCommandHandler = (ctx: ChatCommandContext) => Promise<string | ChatInteractionReply | Response | void> | string | ChatInteractionReply | Response | void
export type ChatActionHandler = (ctx: ChatActionContext) => Promise<string | ChatInteractionReply | Response | void> | string | ChatInteractionReply | Response | void
export type ChatFallbackHandler = (ctx: ChatInteractionContext) => Promise<string | ChatInteractionReply | Response | void> | string | ChatInteractionReply | Response | void

export interface SlackRequestHandlerOptions {
  signingSecret: string
  toleranceSeconds?: number
  now?: number
  /** Maximum request body size in bytes read before signature verification. Default 256 KiB. */
  maxBodyBytes?: number
}

export interface DiscordRequestHandlerOptions {
  publicKey: string
  /** Replay tolerance window in seconds (default 300). Pass negative to disable. */
  toleranceSeconds?: number
  /** Clock override in milliseconds for deterministic testing. */
  now?: number
  /** Maximum request body size in bytes read before signature verification. Default 256 KiB. */
  maxBodyBytes?: number
}

const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 256 * 1024

async function readBoundedRequestBody(
  request: Request,
  maxBytes: number = DEFAULT_MAX_WEBHOOK_BODY_BYTES,
): Promise<{ ok: true, text: string } | { ok: false, status: 413 }> {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 1 ? Math.floor(maxBytes) : DEFAULT_MAX_WEBHOOK_BODY_BYTES
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limit) {
    await request.body?.cancel().catch(() => {})
    return { ok: false, status: 413 }
  }

  if (!request.body)
    return { ok: true, text: '' }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return { ok: false, status: 413 }
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(combined) }
}

/**
 * Verify a Slack inbound request (slash command, interactive component, or Events API)
 * using Slack's `v0` HMAC-SHA256 signing scheme and a timestamp replay window.
 */
export function verifySlackInteraction(
  rawBody: string | Uint8Array,
  signature: string | null | undefined,
  timestamp: string | number | null | undefined,
  signingSecret: string,
  toleranceSeconds = 300,
  now: number = Date.now(),
): boolean {
  if (!signature || timestamp === null || timestamp === undefined || !signingSecret)
    return false

  const tsStr = String(timestamp).trim()
  if (!/^\d+$/.test(tsStr))
    return false
  const tsSeconds = Number.parseInt(tsStr, 10)
  if (!Number.isSafeInteger(tsSeconds))
    return false

  if (typeof toleranceSeconds !== 'number' || !Number.isFinite(toleranceSeconds))
    return false
  const nowSeconds = Math.floor(now / 1000)
  if (toleranceSeconds >= 0 && Math.abs(nowSeconds - tsSeconds) > toleranceSeconds)
    return false

  const bodyText = typeof rawBody === 'string'
    ? rawBody
    : Buffer.from(rawBody).toString('utf8')

  const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${tsStr}:${bodyText}`).digest('hex')}`
  const expectedBuf = Buffer.from(expected)
  const actualBuf = Buffer.from(signature.trim())
  if (expectedBuf.length !== actualBuf.length) {
    timingSafeEqual(expectedBuf, expectedBuf)
    return false
  }
  return timingSafeEqual(expectedBuf, actualBuf)
}

function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim()
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean))
    return null
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++)
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

/**
 * Verify a Discord Interactions webhook using WebCrypto Ed25519 signature verification
 * over `timestamp + rawBody`, enforcing a numeric replay timestamp window.
 */
export async function verifyDiscordInteraction(
  rawBody: string | Uint8Array,
  signatureHex: string | null | undefined,
  timestamp: string | null | undefined,
  publicKeyHex: string,
  toleranceSeconds = 300,
  now: number = Date.now(),
): Promise<boolean> {
  if (!signatureHex || !timestamp || !publicKeyHex)
    return false

  const tsStr = String(timestamp).trim()
  if (!/^\d+$/.test(tsStr))
    return false
  const tsSeconds = Number.parseInt(tsStr, 10)
  if (!Number.isSafeInteger(tsSeconds))
    return false

  if (typeof toleranceSeconds !== 'number' || !Number.isFinite(toleranceSeconds))
    return false
  const nowSeconds = Math.floor(now / 1000)
  if (toleranceSeconds >= 0 && Math.abs(nowSeconds - tsSeconds) > toleranceSeconds)
    return false

  const sigBytes = hexToBytes(signatureHex)
  const pubBytes = hexToBytes(publicKeyHex)
  if (!sigBytes || sigBytes.byteLength !== 64 || !pubBytes || pubBytes.byteLength !== 32)
    return false

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      pubBytes.buffer as ArrayBuffer,
      { name: 'Ed25519' },
      false,
      ['verify'],
    )
    const tsBytes = new TextEncoder().encode(timestamp)
    const bodyBytes = typeof rawBody === 'string'
      ? new TextEncoder().encode(rawBody)
      : rawBody
    const message = new Uint8Array(tsBytes.byteLength + bodyBytes.byteLength)
    message.set(tsBytes, 0)
    message.set(bodyBytes, tsBytes.byteLength)

    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      sigBytes.buffer as ArrayBuffer,
      message.buffer as ArrayBuffer,
    )
  }
  catch {
    return false
  }
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, '').toLowerCase()
}

function formatSlackResponse(result: string | ChatInteractionReply | Response | void): Response {
  if (result instanceof Response)
    return result
  if (result === undefined)
    return new Response(null, { status: 200 })
  if (typeof result === 'string')
    return Response.json({ response_type: 'ephemeral', text: result })
  if (result.raw)
    return Response.json(result.raw, { status: result.status ?? 200 })
  return Response.json({
    response_type: result.ephemeral === false ? 'in_channel' : 'ephemeral',
    ...(result.text !== undefined ? { text: result.text } : {}),
    ...(result.blocks !== undefined ? { blocks: result.blocks } : {}),
  }, { status: result.status ?? 200 })
}

function formatDiscordResponse(result: string | ChatInteractionReply | Response | void): Response {
  if (result instanceof Response)
    return result
  if (result === undefined)
    return Response.json({ type: 6 }) // DEFERRED_UPDATE_MESSAGE
  if (typeof result === 'string')
    return Response.json({ type: 4, data: { content: result } })
  if (result.raw)
    return Response.json(result.raw, { status: result.status ?? 200 })
  return Response.json({
    type: 4,
    data: {
      ...(result.text !== undefined ? { content: result.text } : {}),
      ...(result.embeds !== undefined ? { embeds: result.embeds } : {}),
      ...(result.ephemeral ? { flags: 64 } : {}),
    },
  }, { status: result.status ?? 200 })
}

const MAX_DISCORD_OPTION_DEPTH = 8
const DANGEROUS_OPTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function parseDiscordOptions(options: unknown, depth = 0): { args: Record<string, unknown>, text: string } {
  if (!Array.isArray(options) || depth >= MAX_DISCORD_OPTION_DEPTH)
    return { args: Object.create(null), text: '' }
  const args: Record<string, unknown> = Object.create(null)
  const parts: string[] = []
  for (const opt of options) {
    if (!opt || typeof opt !== 'object')
      continue
    const entry = opt as { name?: string, value?: unknown, options?: unknown[] }
    if (typeof entry.name === 'string' && entry.name && !DANGEROUS_OPTION_KEYS.has(entry.name)) {
      if (entry.value !== undefined) {
        args[entry.name] = entry.value
        parts.push(`${entry.name}:${String(entry.value)}`)
      }
      else if (Array.isArray(entry.options)) {
        const nested = parseDiscordOptions(entry.options, depth + 1)
        args[entry.name] = nested.args
        parts.push(entry.name)
        if (nested.text)
          parts.push(nested.text)
      }
    }
  }
  return { args, text: parts.join(' ') }
}

export interface ChatCommandRouter {
  /** Register a slash command handler (leading `/` is optional and case-insensitive). */
  command: (name: string, handler: ChatCommandHandler) => ChatCommandRouter
  /** Register an interactive component callback handler by exact ID or RegExp pattern. */
  action: (pattern: string | RegExp, handler: ChatActionHandler) => ChatCommandRouter
  /** Register a fallback handler for unmatched commands or actions. */
  fallback: (handler: ChatFallbackHandler) => ChatCommandRouter
  /** Dispatch a normalized command or action context directly. */
  dispatch: (ctx: ChatInteractionContext) => Promise<string | ChatInteractionReply | Response | void>
  /** Verify and handle an inbound Slack HTTP Request (slash commands, interactive payloads, URL verification). */
  handleSlackRequest: (request: Request, options: SlackRequestHandlerOptions) => Promise<Response>
  /** Verify and handle an inbound Discord Interactions HTTP Request (PING, slash commands, components, modals). */
  handleDiscordRequest: (request: Request, options: DiscordRequestHandlerOptions) => Promise<Response>
}

/**
 * Create a platform-agnostic chat router for Slack & Discord slash commands
 * and interactive component callbacks.
 */
export function createChatCommandRouter(): ChatCommandRouter {
  const commands = new Map<string, ChatCommandHandler>()
  const actions: Array<{ pattern: string | RegExp, handler: ChatActionHandler }> = []
  let fallbackHandler: ChatFallbackHandler | undefined

  const router: ChatCommandRouter = {
    command(name: string, handler: ChatCommandHandler) {
      const normalized = normalizeCommandName(name)
      if (!normalized)
        throw new TypeError('Command name must not be empty')
      commands.set(normalized, handler)
      return router
    },

    action(pattern: string | RegExp, handler: ChatActionHandler) {
      if (typeof pattern === 'string' && !pattern.trim())
        throw new TypeError('Action pattern must not be empty')
      actions.push({ pattern, handler })
      return router
    },

    fallback(handler: ChatFallbackHandler) {
      fallbackHandler = handler
      return router
    },

    async dispatch(ctx: ChatInteractionContext) {
      if (ctx.kind === 'command') {
        const handler = commands.get(normalizeCommandName(ctx.command))
        if (handler)
          return handler(ctx)
        return fallbackHandler?.(ctx)
      }

      for (const entry of actions) {
        if (typeof entry.pattern === 'string') {
          if (entry.pattern === ctx.actionId)
            return entry.handler(ctx)
        }
        else {
          entry.pattern.lastIndex = 0
          const match = entry.pattern.exec(ctx.actionId)
          entry.pattern.lastIndex = 0
          if (match)
            return entry.handler({ ...ctx, match })
        }
      }
      return fallbackHandler?.(ctx)
    },

    async handleSlackRequest(request: Request, options: SlackRequestHandlerOptions): Promise<Response> {
      const read = await readBoundedRequestBody(request, options.maxBodyBytes)
      if (!read.ok)
        return new Response('Payload too large', { status: 413 })
      const rawBody = read.text
      const signature = request.headers.get('x-slack-signature')
      const timestamp = request.headers.get('x-slack-request-timestamp')

      if (!verifySlackInteraction(rawBody, signature, timestamp, options.signingSecret, options.toleranceSeconds ?? 300, options.now))
        return new Response('Invalid Slack signature', { status: 401 })

      const contentType = (request.headers.get('content-type') || '').toLowerCase()

      if (contentType.includes('application/json')) {
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(rawBody)
        }
        catch {
          return new Response('Invalid JSON body', { status: 400 })
        }
        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson))
          return new Response('Invalid JSON body', { status: 400 })
        const json = parsedJson as Record<string, unknown>
        if (json.type === 'url_verification' && typeof json.challenge === 'string')
          return Response.json({ challenge: json.challenge })
        return Response.json({ ok: true })
      }

      const form = new URLSearchParams(rawBody)

      // Slack interactive payload (buttons, select menus, modals, shortcuts)
      const payloadRaw = form.get('payload')
      if (payloadRaw) {
        let parsedPayload: unknown
        try {
          parsedPayload = JSON.parse(payloadRaw)
        }
        catch {
          return new Response('Invalid Slack interactive payload', { status: 400 })
        }
        if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload))
          return new Response('Invalid Slack interactive payload', { status: 400 })
        const payload = parsedPayload as {
          actions?: Array<{
            action_id?: string
            value?: unknown
            selected_option?: { value?: unknown }
            selected_options?: Array<{ value?: unknown }>
          }>
          view?: { callback_id?: string }
          callback_id?: string
          user?: { id?: string, username?: string, name?: string }
          channel?: { id?: string }
          team?: { id?: string }
          response_url?: string
          trigger_id?: string
          [key: string]: unknown
        }

        const firstAction = Array.isArray(payload.actions) ? payload.actions[0] : undefined
        const actionId = String(
          firstAction?.action_id
          ?? payload.view?.callback_id
          ?? payload.callback_id
          ?? '',
        )
        const value = firstAction?.value ?? firstAction?.selected_option?.value
        const values = Array.isArray(firstAction?.selected_options)
          ? firstAction.selected_options.map(opt => String(opt.value))
          : undefined

        const ctx: ChatActionContext = {
          platform: 'slack',
          kind: 'action',
          actionId,
          ...(value !== undefined ? { value: String(value) } : {}),
          ...(values ? { values } : {}),
          userId: payload.user?.id,
          userName: payload.user?.username ?? payload.user?.name,
          channelId: payload.channel?.id,
          guildOrTeamId: payload.team?.id,
          responseUrl: payload.response_url,
          triggerId: payload.trigger_id,
          raw: payload,
        }
        const result = await router.dispatch(ctx)
        return formatSlackResponse(result)
      }

      // Slack slash command
      const command = form.get('command')
      if (command) {
        const text = form.get('text') ?? ''
        const raw: Record<string, string> = {}
        for (const [k, v] of form)
          raw[k] = v

        const ctx: ChatCommandContext = {
          platform: 'slack',
          kind: 'command',
          command: normalizeCommandName(command),
          text,
          args: text.trim() ? { _: text.trim().split(/\s+/) } : {},
          userId: form.get('user_id') ?? undefined,
          userName: form.get('user_name') ?? undefined,
          channelId: form.get('channel_id') ?? undefined,
          guildOrTeamId: form.get('team_id') ?? undefined,
          responseUrl: form.get('response_url') ?? undefined,
          triggerId: form.get('trigger_id') ?? undefined,
          raw,
        }
        const result = await router.dispatch(ctx)
        return formatSlackResponse(result)
      }

      return new Response('Unsupported Slack interaction payload', { status: 400 })
    },

    async handleDiscordRequest(request: Request, options: DiscordRequestHandlerOptions): Promise<Response> {
      const read = await readBoundedRequestBody(request, options.maxBodyBytes)
      if (!read.ok)
        return new Response('Payload too large', { status: 413 })
      const rawBody = read.text
      const signature = request.headers.get('x-signature-ed25519')
      const timestamp = request.headers.get('x-signature-timestamp')

      if (!await verifyDiscordInteraction(rawBody, signature, timestamp, options.publicKey, options.toleranceSeconds ?? 300, options.now))
        return new Response('Invalid Discord signature', { status: 401 })

      let parsedInteraction: unknown
      try {
        parsedInteraction = JSON.parse(rawBody)
      }
      catch {
        return new Response('Invalid JSON body', { status: 400 })
      }
      if (!parsedInteraction || typeof parsedInteraction !== 'object' || Array.isArray(parsedInteraction))
        return new Response('Invalid JSON body', { status: 400 })
      const interaction = parsedInteraction as {
        type?: number
        member?: { user?: { id?: string, username?: string } }
        user?: { id?: string, username?: string }
        channel_id?: string
        guild_id?: string
        data?: {
          name?: unknown
          options?: unknown
          custom_id?: unknown
          values?: unknown[]
        }
        [key: string]: unknown
      }

      // PING (type 1) -> PONG ({ type: 1 })
      if (interaction.type === 1)
        return Response.json({ type: 1 })

      const user = interaction.member?.user ?? interaction.user

      // APPLICATION_COMMAND (type 2)
      if (interaction.type === 2 && interaction.data?.name) {
        const parsed = parseDiscordOptions(interaction.data.options)
        const ctx: ChatCommandContext = {
          platform: 'discord',
          kind: 'command',
          command: normalizeCommandName(String(interaction.data.name)),
          text: parsed.text,
          args: parsed.args,
          userId: user?.id,
          userName: user?.username,
          channelId: interaction.channel_id,
          guildOrTeamId: interaction.guild_id,
          raw: interaction,
        }
        const result = await router.dispatch(ctx)
        return formatDiscordResponse(result)
      }

      // MESSAGE_COMPONENT (type 3) or MODAL_SUBMIT (type 5)
      if ((interaction.type === 3 || interaction.type === 5) && interaction.data?.custom_id) {
        const values = Array.isArray(interaction.data.values)
          ? interaction.data.values.map(String)
          : undefined
        const ctx: ChatActionContext = {
          platform: 'discord',
          kind: 'action',
          actionId: String(interaction.data.custom_id),
          ...(values?.length === 1 ? { value: values[0] } : {}),
          ...(values ? { values } : {}),
          userId: user?.id,
          userName: user?.username,
          channelId: interaction.channel_id,
          guildOrTeamId: interaction.guild_id,
          raw: interaction,
        }
        const result = await router.dispatch(ctx)
        return formatDiscordResponse(result)
      }

      return new Response('Unsupported Discord interaction type', { status: 400 })
    },
  }

  return router
}
