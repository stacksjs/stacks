import type { AgentRunResult, RunAgentOptions } from './agent'
import { runAgent } from './agent'
import { validateSchema } from './schema'
import type {
  AIDriverConfig,
  AIMessage,
  AIMessageContent,
  AIProvider,
  AIProviderConfiguration,
  AIResult,
  AIStreamEvent,
  ChatCompletionOptions,
  ConfiguredAIClient,
  ConfiguredAIOptions,
  GenerateObjectOptions,
} from './types'
import * as anthropic from './drivers/anthropic'
import * as bedrock from './drivers/bedrock'
import * as ollama from './drivers/ollama'
import * as openai from './drivers/openai'
import { streamText } from './utils/stream'

function textContent(content: string | AIMessageContent[]): string {
  if (typeof content === 'string')
    return content

  return content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
}

function normalizeMessagesInput(promptOrMessages: string | AIMessage[]): AIMessage[] {
  return typeof promptOrMessages === 'string'
    ? [{ role: 'user', content: promptOrMessages }]
    : promptOrMessages
}

export function resolveAIProvider(config: ConfiguredAIOptions, override?: AIProvider): AIProvider {
  if (override)
    return override

  const configured = String(config.default || '').toLowerCase()
  if (configured === 'bedrock' || isBedrockModelId(configured))
    return 'bedrock'
  if (configured === 'anthropic' || configured.startsWith('claude-'))
    return 'anthropic'
  if (configured === 'openai' || configured.startsWith('gpt-') || configured.startsWith('o1') || configured.startsWith('o3') || configured.startsWith('o4'))
    return 'openai'
  if (configured === 'ollama')
    return 'ollama'

  throw new Error(`Unsupported configured AI driver: ${config.default || '(empty)'}. Expected anthropic, openai, ollama, bedrock, or a model id.`)
}

/**
 * A Bedrock model or inference profile id: `<provider>.<model>`, optionally
 * behind a geography (`us.`, `global.`), or a Bedrock ARN.
 *
 * `anthropic.claude-...` used to select the first-party Anthropic driver,
 * which sent the Bedrock id to api.anthropic.com as a model name it does not
 * have. A first-party Claude model is `claude-...`.
 */
export function isBedrockModelId(id: string): boolean {
  return /^arn:aws[\w-]*:bedrock:/.test(id)
    || /^(?:(?:global|us|us-gov|eu|apac|jp|au|ca)\.)?(?:amazon|anthropic|meta|mistral|cohere|ai21|deepseek|openai|qwen|writer|stability)\.[a-z0-9]/.test(id)
}

function configuredModel(config: ConfiguredAIOptions, provider: AIProvider): string | undefined {
  const driverModel = config.drivers?.[provider]?.model?.trim()
  if (driverModel) return driverModel

  const configuredDefault = String(config.default || '').trim()
  if (!configuredDefault || configuredDefault.toLowerCase() === provider) return undefined

  return configuredDefault
}

/**
 * Inspect the selected provider without creating a request or exposing secrets.
 * Applications can use this for health checks, settings screens, and fallbacks.
 */
export function getAIProviderConfiguration(
  config: ConfiguredAIOptions,
  override?: AIProvider,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): AIProviderConfiguration {
  const provider = resolveAIProvider(config, override)
  const model = configuredModel(config, provider)

  if (provider === 'ollama') {
    return { provider, model, configured: true, source: 'local' }
  }

  if (provider === 'bedrock') {
    return { provider, model: model ?? (environment.BEDROCK_MODEL_ID || bedrock.DEFAULT_BEDROCK_MODEL), configured: true, source: 'aws-credential-chain' }
  }

  const driver: AIDriverConfig = config.drivers?.[provider] ?? {}
  if (driver.apiKey?.trim()) {
    return { provider, model, configured: true, source: 'config' }
  }

  const environmentKey = provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'
  if (environment[environmentKey]?.trim()) {
    return { provider, model, configured: true, source: 'environment' }
  }

  if (driver.baseUrl?.trim()) {
    return { provider, model, configured: true, source: 'base-url' }
  }

  return { provider, model, configured: false, source: 'none' }
}

function extractJsonSlice(text: string, open: '{' | '[', close: '}' | ']'): string | undefined {
  const start = text.indexOf(open)
  const end = text.lastIndexOf(close)
  if (start >= 0 && end > start)
    return text.slice(start, end + 1)

  return undefined
}

function parseObject(content: string): unknown {
  const trimmed = content.trim()
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')

  try {
    return JSON.parse(unfenced)
  }
  catch {
    const objStart = unfenced.indexOf('{')
    const arrStart = unfenced.indexOf('[')

    // Prefer whichever container appears first in prose-wrapped responses,
    // then try the other container type if the first fails to parse.
    const order: Array<['{' | '[', '}' | ']']> = (arrStart >= 0 && (objStart < 0 || arrStart < objStart))
      ? [['[', ']'], ['{', '}']]
      : [['{', '}'], ['[', ']']]

    for (const [open, close] of order) {
      const slice = extractJsonSlice(unfenced, open, close)
      if (!slice) continue

      try {
        return JSON.parse(slice)
      }
      catch {
        // Try next candidate container.
      }
    }

    throw new Error('AI response did not contain a valid JSON object or array')
  }
}

function createDriverHandlers(config: ConfiguredAIOptions, provider: AIProvider): {
  generate: (messages: AIMessage[], options?: ChatCompletionOptions & { system?: string }) => Promise<AIResult>
  streamEvents: (promptOrMessages: string | AIMessage[], options?: ChatCompletionOptions & { system?: string }) => AsyncGenerator<AIStreamEvent, void, undefined>
} {
  if (provider === 'anthropic') {
    const driver = config.drivers?.anthropic ?? {}
    const driverConfig = {
      apiKey: driver.apiKey || process.env.ANTHROPIC_API_KEY || '',
      baseUrl: driver.baseUrl,
      model: driver.model,
      maxTokens: driver.maxTokens,
      anthropicVersion: driver.anthropicVersion,
    }
    const splitSystem = (messages: AIMessage[], system?: string) => {
      const systemMessages = messages.filter(message => message.role === 'system').map(message => textContent(message.content))
      const nonSystem = messages.filter(message => message.role !== 'system')
      return {
        nonSystem,
        system: [system, ...systemMessages].filter(Boolean).join('\n\n') || undefined,
      }
    }
    return {
      generate: async (messages, options = {}) => {
        const { nonSystem, system } = splitSystem(messages, options.system)
        return anthropic.chat(nonSystem, { ...options, driverConfig, system })
      },
      streamEvents: (promptOrMessages, options = {}) => {
        const { nonSystem, system } = splitSystem(normalizeMessagesInput(promptOrMessages), options.system)
        return anthropic.streamChatEvents(nonSystem, { ...options, driverConfig, system })
      },
    }
  }

  if (provider === 'bedrock') {
    const driver = config.drivers?.bedrock ?? {}
    const driverConfig = {
      model: configuredModel(config, 'bedrock'),
      region: driver.region,
      maxTokens: driver.maxTokens,
    }
    return {
      generate: (messages, options = {}) => bedrock.chat(messages, { ...options, driverConfig }),
      streamEvents: (promptOrMessages, options = {}) =>
        bedrock.streamChatEvents(normalizeMessagesInput(promptOrMessages), { ...options, driverConfig }),
    }
  }

  if (provider === 'openai') {
    const driver = config.drivers?.openai ?? {}
    const driverConfig = {
      apiKey: driver.apiKey || process.env.OPENAI_API_KEY || '',
      model: driver.model,
      maxTokens: driver.maxTokens,
      baseUrl: driver.baseUrl,
      embeddingModel: driver.embeddingModel,
    }
    return {
      generate: (messages, options = {}) => {
        const finalMessages = options.system
          ? [{ role: 'system' as const, content: options.system }, ...messages]
          : messages
        return openai.chat(finalMessages, { ...options, driverConfig })
      },
      streamEvents: (promptOrMessages, options = {}) => {
        const messages = normalizeMessagesInput(promptOrMessages)
        const finalMessages = options.system
          ? [{ role: 'system' as const, content: options.system }, ...messages]
          : messages
        return openai.streamChatEvents(finalMessages, { ...options, driverConfig })
      },
    }
  }

  const driver = config.drivers?.ollama ?? {}
  const driverConfig = {
    ...(driver.host || driver.baseUrl ? { host: driver.host || driver.baseUrl } : {}),
    ...(driver.model ? { model: driver.model } : {}),
    ...(driver.embeddingModel ? { embeddingModel: driver.embeddingModel } : {}),
  }
  return {
    generate: (messages, options = {}) => {
      const finalMessages = options.system
        ? [{ role: 'system' as const, content: options.system }, ...messages]
        : messages
      return ollama.chat(finalMessages, { ...options, driverConfig })
    },
    streamEvents: (promptOrMessages, options = {}) => {
      const messages = normalizeMessagesInput(promptOrMessages)
      const finalMessages = options.system
        ? [{ role: 'system' as const, content: options.system }, ...messages]
        : messages
      return ollama.streamChatEvents(finalMessages, { ...options, driverConfig })
    },
  }
}

/**
 * Create a provider-neutral AI client from an application's `config/ai.ts`.
 * Secrets remain server-side and may be supplied by config or provider env vars.
 */
export function createAIClient(config: ConfiguredAIOptions, override?: AIProvider): ConfiguredAIClient {
  const provider = resolveAIProvider(config, override)
  const configuration = getAIProviderConfiguration(config, provider)
  const { generate, streamEvents } = createDriverHandlers(config, provider)

  const client: ConfiguredAIClient = {
    provider,
    configuration,
    generate,
    streamEvents,
    stream(promptOrMessages, options = {}) {
      return streamText(streamEvents(promptOrMessages, options))
    },
    generateObject: (async (messages: AIMessage[], schema: Record<string, unknown>, options: GenerateObjectOptions = {}) => {
      const { attempts = 2, system, ...completionOptions } = options
      const history = [...messages]
      let lastError: Error | undefined

      for (let attempt = 1; attempt <= Math.max(1, attempts); attempt++) {
        const result = await generate(history, {
          ...completionOptions,
          system,
          responseFormat: {
            type: 'json_schema',
            json_schema: { name: 'structured_output', schema, strict: true },
          },
        })

        try {
          const data = parseObject(result.content)
          const errors = validateSchema(data, schema)
          if (errors.length)
            throw new Error(`AI response failed schema validation: ${errors.slice(0, 8).join('; ')}`)

          return { data, result }
        }
        catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))

          if (attempt < attempts) {
            history.push({ role: 'assistant', content: result.content })
            history.push({
              role: 'user',
              content: `Return only a corrected JSON value. Validation error: ${lastError.message}`,
            })
          }
        }
      }

      throw lastError ?? new Error('AI object generation failed')
    }) as ConfiguredAIClient['generateObject'],
    runAgent(options: Omit<RunAgentOptions, 'client'>): Promise<AgentRunResult> {
      return runAgent({ ...options, client })
    },
  }

  return client
}

export interface FallbackAIClientOptions {
  /** Decide whether an error from `client` should trigger failover to the next client. */
  shouldFallback?: (error: unknown, context: { client: ConfiguredAIClient, index: number }) => boolean
  /** Notification hook invoked right before failing over to `to`. */
  onFallback?: (event: { error: unknown, from: ConfiguredAIClient, to: ConfiguredAIClient, index: number }) => void
}

/**
 * Default failover classifier: fails over on HTTP 429, 5xx, timeouts, rate
 * limits, overloads, and transient network errors; does NOT fail over on
 * caller-initiated `AbortError` or 4xx client/auth errors (400, 401, 403, 404).
 */
export function isFallbackableAIError(error: unknown): boolean {
  if (!error)
    return false

  const record = error as { name?: string, status?: number, statusCode?: number, code?: string, message?: string }
  if (record.name === 'AbortError')
    return false

  const status = typeof record.status === 'number'
    ? record.status
    : (typeof record.statusCode === 'number' ? record.statusCode : undefined)

  if (status !== undefined) {
    if (status === 429 || (status >= 500 && status <= 599) || status === 408)
      return true
    if (status >= 400 && status < 500)
      return false
  }

  const code = String(record.code ?? '').toUpperCase()
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'].includes(code))
    return true

  if (record.name === 'TimeoutError')
    return true

  const message = String(record.message ?? error)
  if (/\b(?:429|500|502|503|504|529)\b/.test(message))
    return true
  if (/(?:rate[ _-]?limit|too many requests|overloaded|service unavailable|bad gateway|gateway timeout|timed? ?out|timeout|network|fetch failed|connection (?:reset|refused|closed)|socket hang up|econnreset|econnrefused|etimedout)/i.test(message))
    return true

  return false
}

/**
 * Wrap an ordered list of AI clients with automatic failover on 429, 5xx,
 * timeout, or network errors.
 */
export function createFallbackAIClient(
  clients: ConfiguredAIClient[],
  options: FallbackAIClientOptions = {},
): ConfiguredAIClient {
  if (!clients.length)
    throw new Error('createFallbackAIClient requires at least one AI client')

  const shouldFallback = options.shouldFallback ?? (error => isFallbackableAIError(error))
  const onFallback = options.onFallback
  const primary = clients[0]!

  async function tryClients<T>(
    invoke: (client: ConfiguredAIClient) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let lastError: unknown

    for (let i = 0; i < clients.length; i++) {
      signal?.throwIfAborted()
      const current = clients[i]!

      try {
        return await invoke(current)
      }
      catch (error) {
        signal?.throwIfAborted()
        lastError = error
        const next = clients[i + 1]
        if (!next || !shouldFallback(error, { client: current, index: i }))
          throw error

        onFallback?.({ error, from: current, to: next, index: i })
      }
    }

    throw lastError
  }

  async function* streamEventsWithFallback(
    promptOrMessages: string | AIMessage[],
    callOptions: ChatCompletionOptions & { system?: string } = {},
  ): AsyncGenerator<AIStreamEvent, void, undefined> {
    let lastError: unknown

    for (let i = 0; i < clients.length; i++) {
      callOptions.signal?.throwIfAborted()
      const current = clients[i]!
      let emittedAny = false

      try {
        for await (const event of current.streamEvents(promptOrMessages, callOptions)) {
          emittedAny = true
          yield event
        }

        return
      }
      catch (error) {
        callOptions.signal?.throwIfAborted()
        lastError = error
        const next = clients[i + 1]
        // Only fail over if no stream events have been sent downstream yet.
        if (emittedAny || !next || !shouldFallback(error, { client: current, index: i }))
          throw error

        onFallback?.({ error, from: current, to: next, index: i })
      }
    }

    throw lastError
  }

  const fallbackClient: ConfiguredAIClient = {
    provider: primary.provider,
    configuration: primary.configuration,
    generate(messages, callOptions) {
      return tryClients(c => c.generate(messages, callOptions), callOptions?.signal)
    },
    generateObject: ((messages: AIMessage[], schema: Record<string, unknown>, callOptions?: GenerateObjectOptions) => {
      return tryClients(c => c.generateObject(messages, schema, callOptions), callOptions?.signal)
    }) as ConfiguredAIClient['generateObject'],
    streamEvents: streamEventsWithFallback,
    stream(promptOrMessages, callOptions = {}) {
      return streamText(streamEventsWithFallback(promptOrMessages, callOptions))
    },
    runAgent(agentOptions: Omit<RunAgentOptions, 'client'>): Promise<AgentRunResult> {
      return runAgent({ ...agentOptions, client: fallbackClient })
    },
  }

  return fallbackClient
}

export { parseObject as parseAIObject, validateSchema as validateAISchema }
