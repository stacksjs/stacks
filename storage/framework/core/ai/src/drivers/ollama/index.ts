/**
 * Ollama API Driver
 *
 * Local LLM integration via Ollama.
 * Supports chat completions, streaming, and embeddings.
 */

import type { AIDriver, AIDriverConfig, AIEmbedFn, AIMessage, AIResult, AIStreamEvent, AIToolCall, ChatCompletionOptions, OllamaAPIResponse } from '../../types'
import { fetchWithDeadline } from '../../utils/deadline'
import { ndjson, streamText } from '../../utils/stream'
import { parseToolArguments, toOllamaMessages } from '../../utils/tools'
import { recordUsage } from '../../utils/usage'

export interface OllamaDriverConfig extends AIDriverConfig {
  host?: string
  model?: string
  embeddingModel?: string
}

const DEFAULT_HOST = 'http://localhost:11434'
const DEFAULT_MODEL = 'llama3.2'
const DEFAULT_EMBEDDING_MODEL = 'nomic-embed-text'

let globalConfig: OllamaDriverConfig = {}

/**
 * Configure Ollama globally
 */
export function configure(config: OllamaDriverConfig): void {
  globalConfig = { ...globalConfig, ...config }
}

function getConfig(config?: Partial<OllamaDriverConfig>): OllamaDriverConfig {
  return {
    host: config?.host || globalConfig.host || process.env.OLLAMA_HOST || DEFAULT_HOST,
    model: config?.model || globalConfig.model || process.env.OLLAMA_MODEL || DEFAULT_MODEL,
    embeddingModel: config?.embeddingModel || globalConfig.embeddingModel || DEFAULT_EMBEDDING_MODEL,
  }
}

export function createOllamaDriver(config: OllamaDriverConfig = {}): AIDriver {
  const {
    host = process.env.OLLAMA_HOST || DEFAULT_HOST,
    model = process.env.OLLAMA_MODEL || DEFAULT_MODEL,
    embeddingModel = DEFAULT_EMBEDDING_MODEL,
  } = config

  return {
    name: 'Ollama',

    async process(command: string, systemPrompt: string, history: AIMessage[]): Promise<string> {
      const response = await fetchWithDeadline(`${host}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            ...history,
            { role: 'user', content: command },
          ],
          stream: false,
        }),
      })

      if (!response.ok) {
        const error = await response.text()
        throw new Error(`Ollama API error: ${error}`)
      }

      const data = (await response.json()) as OllamaAPIResponse
      return data.message.content
    },

    async *stream(command: string, systemPrompt: string, history: AIMessage[]): AsyncGenerator<string> {
      const response = await fetchWithDeadline(`${host}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            ...history,
            { role: 'user', content: command },
          ],
          stream: true,
        }),
      }, { stream: true })

      if (!response.ok) {
        const error = await response.text()
        throw new Error(`Ollama API error: ${error}`)
      }

      if (!response.body) throw new Error('No response body')

      // An `error` line ends the stream as a failure, not as a truncated
      // success, and a line that is not JSON throws in `ndjson` rather than
      // dropping what it carried.
      for await (const data of ndjson<OllamaChatChunk>(response.body, 'Ollama API')) {
        if (data.error)
          throw new Error(`Ollama API error: ${data.error}`)

        if (data.message?.content)
          yield data.message.content
      }
    },

    embed: (async (input: string | readonly string[]): Promise<number[] | number[][]> => {
      const inputs = Array.isArray(input) ? input : [input]
      const response = await fetchWithDeadline(`${host}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: embeddingModel,
          input: inputs,
        }),
      })

      if (!response.ok) {
        const error = await response.text()
        throw new Error(`Ollama Embeddings API error: ${error}`)
      }

      const data = (await response.json()) as { embeddings?: number[][], embedding?: number[] }
      const embeddings = data.embeddings ?? (data.embedding ? [data.embedding] : [])
      return Array.isArray(input) ? embeddings : (embeddings[0] ?? [])
    }) as AIEmbedFn,
  }
}

/**
 * The `/api/chat` request for a chat completion, streamed or not. Shared so a
 * stream offers the model exactly what `chat()` would: the stream used to
 * send no tools and no format, so it could never see a tool call.
 */
function chatRequest(messages: AIMessage[], options: ChatCompletionOptions & { driverConfig?: Partial<OllamaDriverConfig> }, stream: boolean): Record<string, unknown> {
  const config = { ...getConfig(), ...options.driverConfig }
  const {
    model = config.model,
    temperature,
    topP,
    stop,
    maxTokens,
    responseFormat,
    tools,
    toolChoice,
  } = options

  // Ollama has no tool_choice: it can be offered tools, never made to call one.
  if (toolChoice === 'required' || (toolChoice && typeof toolChoice === 'object'))
    throw new Error('Ollama cannot be made to call a tool: offer the tools with toolChoice \'auto\', or use another driver')

  const offered = toolChoice === 'none' ? [] : (tools ?? [])

  const format = responseFormat?.type === 'json_schema'
    ? responseFormat.json_schema.schema
    : responseFormat?.type === 'json_object'
      ? 'json'
      : undefined

  return {
    model,
    messages: toOllamaMessages(messages),
    stream,
    format,
    ...(offered.length > 0
      ? {
          tools: offered.map(tool => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.parameters ?? { type: 'object', properties: {} } },
          })),
        }
      : {}),
    options: {
      temperature,
      top_p: topP,
      stop,
      ...(maxTokens !== undefined ? { num_predict: maxTokens } : {}),
    },
  }
}

type OllamaToolCalls = Array<{ id?: string, function: { name: string, arguments: unknown } }>

/** One line of a streamed `/api/chat` response. */
interface OllamaChatChunk {
  model?: string
  message?: { content?: string, tool_calls?: OllamaToolCalls }
  done?: boolean
  done_reason?: string
  prompt_eval_count?: number
  eval_count?: number
  error?: string
}

/**
 * Ollama's calls in the cross-driver shape. Ollama matches a result to its
 * call by tool name, and older servers send no id; one is made up from the
 * call's position so the shape always has one.
 */
function toToolCalls(calls: OllamaToolCalls, offset = 0): AIToolCall[] {
  return calls.map((call, index) => ({
    id: call.id ?? `call_${offset + index}`,
    name: call.function.name,
    arguments: parseToolArguments(call.function.arguments, call.function.name),
  }))
}

/**
 * Chat completion with full options
 */
export async function chat(
  messages: AIMessage[],
  options: ChatCompletionOptions & { driverConfig?: Partial<OllamaDriverConfig> } = {},
): Promise<AIResult> {
  const config = { ...getConfig(), ...options.driverConfig }
  const startedAt = Date.now()
  const response = await fetchWithDeadline(`${config.host}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(chatRequest(messages, options, false)),
    signal: options.signal,
  }, { timeoutMs: options.timeoutMs })

  if (!response.ok) {
    const error = await response.text()
    throw Object.assign(new Error(`Ollama API error: ${error}`), { status: response.status })
  }

  const data = (await response.json())
  const toolCalls = toToolCalls((data.message?.tool_calls ?? []) as OllamaToolCalls)

  const usage = {
    promptTokens: data.prompt_eval_count || 0,
    completionTokens: data.eval_count || 0,
    totalTokens: (data.prompt_eval_count || 0) + (data.eval_count || 0),
  }
  // Ollama was the one driver that never reported to onUsage().
  recordUsage({
    provider: 'ollama',
    model: data.model,
    ...usage,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    ...(options.usageMetadata ? { metadata: options.usageMetadata } : {}),
  })

  return {
    content: data.message?.content ?? '',
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    model: data.model,
    usage,
    finishReason: data.done_reason || 'stop',
  }
}

/**
 * A streamed chat completion, as events: text as it is written, each tool
 * call as it arrives, then the whole result.
 *
 * Ollama streams newline-delimited JSON. A tool call arrives whole, on the
 * message of whichever chunk carries it, and the counts and stop reason on
 * the last (`done: true`) one. An `error` line throws.
 */
export async function* streamChatEvents(
  messages: AIMessage[],
  options: ChatCompletionOptions & { driverConfig?: Partial<OllamaDriverConfig> } = {},
): AsyncGenerator<AIStreamEvent> {
  const config = { ...getConfig(), ...options.driverConfig }
  const startedAt = Date.now()
  const body = chatRequest(messages, options, true)
  const response = await fetchWithDeadline(`${config.host}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: options.signal,
  }, { timeoutMs: options.timeoutMs, stream: true })

  if (!response.ok) {
    const error = await response.text()
    throw Object.assign(new Error(`Ollama API error: ${error}`), { status: response.status })
  }

  if (!response.body) throw new Error('No response body')

  const toolCalls: AIToolCall[] = []
  let content = ''
  let model = String(body.model)
  let usage: AIResult['usage']
  let finishReason: string | undefined
  let sawDone = false

  for await (const chunk of ndjson<OllamaChatChunk>(response.body, 'Ollama API')) {
    if (chunk.error)
      throw new Error(`Ollama API error: ${chunk.error}`)

    if (chunk.model)
      model = chunk.model

    if (chunk.message?.content) {
      content += chunk.message.content
      yield { type: 'text', text: chunk.message.content }
    }

    for (const call of toToolCalls(chunk.message?.tool_calls ?? [], toolCalls.length)) {
      toolCalls.push(call)
      yield { type: 'tool_call', call }
    }

    if (chunk.done) {
      sawDone = true
      finishReason = chunk.done_reason || 'stop'
      usage = {
        promptTokens: chunk.prompt_eval_count || 0,
        completionTokens: chunk.eval_count || 0,
        totalTokens: (chunk.prompt_eval_count || 0) + (chunk.eval_count || 0),
      }
    }
  }

  if (!sawDone)
    throw new Error('Ollama API stream ended prematurely before done.')

  recordUsage({
    provider: 'ollama',
    model,
    promptTokens: usage?.promptTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    totalTokens: usage?.totalTokens ?? 0,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    ...(options.usageMetadata ? { metadata: options.usageMetadata } : {}),
  })

  yield {
    type: 'done',
    result: {
      content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      model,
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    },
  }
}

/**
 * Stream chat completion: the text as it is written. Tool calls, usage and
 * the stop reason are in the result the generator returns; iterate
 * {@link streamChatEvents} to act on a tool call as soon as it arrives.
 */
export function streamChat(
  messages: AIMessage[],
  options: ChatCompletionOptions & { driverConfig?: Partial<OllamaDriverConfig> } = {},
): AsyncGenerator<string, AIResult, undefined> {
  return streamText(streamChatEvents(messages, options))
}

/**
 * Generate text completion (non-chat)
 */
export async function generate(
  prompt: string,
  options: {
    model?: string
    system?: string
    template?: string
    context?: number[]
    raw?: boolean
    format?: 'json'
    images?: string[]
    signal?: AbortSignal
  } = {},
): Promise<AIResult> {
  const config = getConfig()

  const response = await fetchWithDeadline(`${config.host}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: options.signal,
    body: JSON.stringify({
      model: options.model || config.model,
      prompt,
      system: options.system,
      template: options.template,
      context: options.context,
      raw: options.raw,
      format: options.format,
      images: options.images,
      stream: false,
    }),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Ollama API error: ${error}`)
  }

  const data = (await response.json())

  return {
    content: data.response,
    model: data.model,
    usage: {
      promptTokens: data.prompt_eval_count || 0,
      completionTokens: data.eval_count || 0,
      totalTokens: (data.prompt_eval_count || 0) + (data.eval_count || 0),
    },
  }
}

/**
 * Create embeddings
 */
export async function embed(
  input: string | string[],
  model?: string,
): Promise<number[] | number[][]> {
  const config = getConfig()
  const embeddingModel = model || config.embeddingModel

  const inputs = Array.isArray(input) ? input : [input]
  const response = await fetchWithDeadline(`${config.host}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: embeddingModel,
      input: inputs,
    }),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Ollama Embeddings API error: ${error}`)
  }

  const data = (await response.json()) as { embeddings?: number[][], embedding?: number[] }
  const embeddings = data.embeddings ?? (data.embedding ? [data.embedding] : [])
  return Array.isArray(input) ? embeddings : (embeddings[0] ?? [])
}

/**
 * List available models
 */
export async function listModels(): Promise<Array<{
  name: string
  modified_at: string
  size: number
  digest: string
  details: {
    format: string
    family: string
    families: string[]
    parameter_size: string
    quantization_level: string
  }
}>> {
  const config = getConfig()

  const response = await fetch(`${config.host}/api/tags`, {
    method: 'GET',
    signal: AbortSignal.timeout(15_000),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Ollama API error: ${error}`)
  }

  const data = (await response.json()) as {
    models: Array<{
      name: string
      modified_at: string
      size: number
      digest: string
      details: {
        format: string
        family: string
        families: string[]
        parameter_size: string
        quantization_level: string
      }
    }>
  }
  return data.models
}

const MAX_PULL_LINE_BYTES = 1024 * 1024

/**
 * Pull a model from the library
 */
export async function pullModel(
  name: string,
  onProgress?: (status: string, completed?: number, total?: number) => void,
  options: { signal?: AbortSignal, timeoutMs?: number } = {},
): Promise<void> {
  const config = getConfig()
  const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 300_000

  const response = await fetch(`${config.host}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ name, stream: true }),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Ollama API error: ${error}`)
  }

  const reader = response.body?.getReader()
  if (!reader) return

  const decoder = new TextDecoder()
  let buffer = ''

  const processLine = (line: string): void => {
    if (!line.trim())
      return

    try {
      const data = JSON.parse(line) as { status?: string, completed?: number, total?: number, error?: string }
      if (data.error)
        throw new Error(`Ollama pull error: ${data.error}`)

      if (onProgress)
        onProgress(data.status ?? '', data.completed, data.total)
    }
    catch (err) {
      if (err instanceof Error && err.message.startsWith('Ollama pull error:'))
        throw err
      // Skip invalid JSON
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      if (buffer.length > MAX_PULL_LINE_BYTES)
        throw new Error('Ollama pull error: response line exceeded maximum buffer size')

      for (const line of lines)
        processLine(line)
    }

    buffer += decoder.decode()
    if (buffer.length > MAX_PULL_LINE_BYTES)
      throw new Error('Ollama pull error: response line exceeded maximum buffer size')

    if (buffer.trim())
      processLine(buffer)
  }
  finally {
    try {
      await reader.cancel()
    }
    catch {
      // Ignore cancel errors on already-closed streams.
    }

    reader.releaseLock()
  }
}

/**
 * Delete a model
 */
export async function deleteModel(name: string): Promise<void> {
  const config = getConfig()

  const response = await fetch(`${config.host}/api/delete`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ name }),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Ollama API error: ${error}`)
  }
}

/**
 * Show model information
 */
export async function showModel(name: string): Promise<{
  modelfile: string
  parameters: string
  template: string
  details: {
    format: string
    family: string
    families: string[]
    parameter_size: string
    quantization_level: string
  }
}> {
  const config = getConfig()

  const response = await fetch(`${config.host}/api/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ name }),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Ollama API error: ${error}`)
  }

  return response.json()
}

/**
 * Check if Ollama is running
 */
export async function isRunning(): Promise<boolean> {
  const config = getConfig()

  try {
    const response = await fetch(`${config.host}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(5_000),
    })
    return response.ok
  }
  catch {
    return false
  }
}

export const ollamaDriver: { create: typeof createOllamaDriver } = {
  create: createOllamaDriver,
}

export interface OllamaFacade {
  configure: typeof configure
  chat: typeof chat
  streamChat: typeof streamChat
  streamChatEvents: typeof streamChatEvents
  generate: typeof generate
  embed: typeof embed
  listModels: typeof listModels
  pullModel: typeof pullModel
  deleteModel: typeof deleteModel
  showModel: typeof showModel
  isRunning: typeof isRunning
  createDriver: typeof createOllamaDriver
}

export const ollama: OllamaFacade = {
  configure,
  chat,
  streamChat,
  streamChatEvents,
  generate,
  embed,
  listModels,
  pullModel,
  deleteModel,
  showModel,
  isRunning,
  createDriver: createOllamaDriver,
}

export default ollama
