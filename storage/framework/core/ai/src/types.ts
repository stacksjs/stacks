/**
 * AI Module Types
 *
 * Shared type definitions for AI drivers and agents.
 */
import type { AIModelName } from './models'
import type { InferJsonSchema, TypedJsonSchema } from './schema'

export type AIMessageRole = 'user' | 'assistant' | 'system'

export type AIImageDetail = 'auto' | 'low' | 'high'

export type AIImageMediaType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/gif'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface AIMessage {
  role: AIMessageRole
  content: string | AIMessageContent[]
}

export type AIMessageContent =
  | { type: 'text', text: string }
  | { type: 'image_url', image_url: { url: string, detail?: AIImageDetail } }
  | { type: 'image', source: { type: 'base64', media_type: AIImageMediaType, data: string } }
  | { type: 'tool_call', toolCall: AIToolCall }
  | { type: 'tool_result', toolResult: AIToolResult }

/**
 * A tool the model asked to call. The same shape from every driver: OpenAI's
 * `tool_calls`, Anthropic's `tool_use`, Bedrock's `toolUse`, Ollama's
 * `tool_calls`.
 */
export interface AIToolCall {
  /** The provider's id for the call; a `tool_result` answers it by this id. */
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface AIToolResult {
  /** The `AIToolCall.id` this answers. */
  toolCallId: string
  /** Needed by Ollama, which matches results to calls by name. */
  name?: string
  content: string
  isError?: boolean
}

export interface AIEmbedFn {
  (input: string): Promise<number[]>
  (input: readonly string[]): Promise<number[][]>
  (input: string | readonly string[]): Promise<number[] | number[][]>
}

export interface AIDriver {
  name: string
  process: (command: string, context: string, history: AIMessage[]) => Promise<string>
  stream?: (command: string, context: string, history: AIMessage[]) => AsyncGenerator<string>
  embed?: AIEmbedFn
}

export interface AIDriverConfig {
  apiKey?: string
  baseUrl?: string
  model?: AIModelName
  maxTokens?: number
}

export interface StreamingResult {
  stream: ReadableStream<Uint8Array>
  fullResponse: Promise<string>
}

export interface EmbeddingResult {
  embedding: number[]
  index: number
  object: string
}

export interface EmbeddingsResponse {
  data: EmbeddingResult[]
  model: string
  usage: {
    prompt_tokens: number
    total_tokens: number
  }
}

/**
 * Tool / function definition that the model can call back into.
 * Cross-provider shape: OpenAI's `tools[]` and Anthropic's `tools[]`
 * map to this same structure via the JSON Schema for parameters.
 */
export interface AITool {
  name: string
  description?: string
  /** JSON Schema for the tool's input. */
  parameters?: Record<string, unknown>
  /** OpenAI-only `tool_choice` semantics: 'auto' (default), 'required', or { name }. */
}

/**
 * Structured-output / JSON-mode response format, modeled after OpenAI's
 * `response_format`. The Anthropic driver sends `json_schema` as the Messages
 * API's own JSON mode (`output_config.format`) and `json_object` as a system
 * instruction; the JSON comes back as text either way (stacksjs/stacks#3380).
 */
export type AIResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | {
      type: 'json_schema'
      json_schema: {
        name: string
        description?: string
        schema: Record<string, unknown>
        strict?: boolean
      }
    }

export type AIToolChoice = 'auto' | 'required' | 'none' | { name: string }

export type AIFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'end_turn'
  | 'max_tokens'
  | 'tool_use'
  | 'content_filter'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export interface AITokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface ChatCompletionOptions {
  model?: AIModelName
  maxTokens?: number
  /**
   * Cancels the request. The HTTP drivers (Anthropic, OpenAI, Ollama) abort
   * the fetch; Bedrock's SDK client cannot be cancelled mid-flight, so there
   * the call rejects with the abort reason and the response is discarded.
   */
  signal?: AbortSignal
  /** Tag carried on the usage record the driver reports, e.g. `{ feature: 'completion' }`. */
  usageMetadata?: Readonly<Record<string, unknown>>
  /** Retries on 429 / 5xx for the HTTP drivers. Defaults to 3; latency-bound callers pass 0. */
  maxRetries?: number
  /**
   * Milliseconds to wait: for the whole answer (default ten minutes), or, when
   * streaming, for each next part of it (default two minutes). `0` waits
   * forever. Bedrock's SDK client has its own limits and ignores this.
   */
  timeoutMs?: number
  /** Left out for models that refuse sampling settings (Claude since Opus 4.7, OpenAI's reasoning models). */
  temperature?: number
  topP?: number
  stop?: string | readonly string[]
  stream?: boolean
  /**
   * Tools / functions the model can call (stacksjs/stacks#1878 A-1).
   * OpenAI threads as `tools` directly; Anthropic threads as
   * `tools` (Claude 3.5+) — the cross-driver shape is the same.
   */
  tools?: readonly AITool[]
  /**
   * Force the model to call a specific tool, or any tool, or no
   * tool. OpenAI semantics. On Anthropic, current models (Opus 5.5,
   * Sonnet 5.5) refuse `'required'` and `{ name }` with a 400; use
   * `'auto'` and name the tool in the prompt, or `responseFormat`
   * when the call only existed to get JSON back.
   */
  toolChoice?: AIToolChoice
  /**
   * Force structured output (stacksjs/stacks#1878 A-1).
   * - `{ type: 'text' }` → freeform (the default)
   * - `{ type: 'json_object' }` → guaranteed JSON, schema not enforced
   * - `{ type: 'json_schema', json_schema: {...} }` → JSON matching schema
   */
  responseFormat?: AIResponseFormat
}

export interface AIResult {
  /** The text the model wrote; `''` when it only called tools. */
  content: string
  /**
   * The tools the model asked to call, in order. Absent when it called none.
   * Structured output from `responseFormat` is `content`, never a call here.
   */
  toolCalls?: AIToolCall[]
  model: string
  usage?: AITokenUsage
  finishReason?: AIFinishReason
}

/**
 * One event of a streamed chat completion, the same from every driver.
 *
 * `text` arrives in pieces as the model writes. A `tool_call` arrives whole,
 * once its arguments have finished streaming, so it can be run as soon as
 * it is seen. `done` comes last, exactly once, with everything the stream
 * carried in the shape `chat()` returns - text, tool calls, usage and why
 * the model stopped.
 */
export type AIStreamEvent =
  | { type: 'text', text: string }
  | { type: 'tool_call', call: AIToolCall }
  | { type: 'done', result: AIResult }

export interface ClaudeAPIResponse {
  content: Array<{ type: string, text: string }>
}

export interface OpenAIAPIResponse {
  choices: Array<{ message: { content: string } }>
}

export interface OllamaAPIResponse {
  message: { content: string }
}

export interface ClaudeStreamEvent {
  type: string
  subtype?: string
  message?: {
    content: Array<{
      type: string
      text?: string
      name?: string
      input?: Record<string, unknown>
    }>
  }
  delta?: { text?: string }
  result?: string
  // Content block events for better streaming
  index?: number
  content_block?: {
    type: string
    text?: string
  }
}

// Buddy Types
export interface RepoState {
  path: string
  name: string
  branch: string
  hasChanges: boolean
  lastCommit?: string
}

export interface GitHubCredentials {
  token: string
  username: string
  name: string
  email: string
}

export interface BuddyState {
  repo: RepoState | null
  conversationHistory: AIMessage[]
  currentDriver: string
  github: GitHubCredentials | null
}

export interface BuddyConfig {
  workDir: string
  commitMessage: string
  ollamaHost: string
  ollamaModel: string
}

export interface BuddyApiKeys {
  anthropic?: string
  openai?: string
  claudeCliHost?: string
}

// Image types
export interface ImageGenerationConfig {
  provider: 'openai'
  model?: string
  apiKey?: string
}

// Search/RAG types
export interface SearchConfig {
  embeddingProvider: 'openai' | 'ollama'
  embeddingModel?: string
  generationProvider?: 'anthropic' | 'openai' | 'ollama'
  generationModel?: string
}

// MCP types
export interface MCPConfig {
  servers: Array<{
    name: string
    command?: string
    args?: string[]
    url?: string
    env?: Record<string, string>
  }>
}

// AI module config (used by @stacksjs/config)
export interface AIConfig {
  default?: AIProvider | AIModelName
  models?: AIModelName[]
  completion?: {
    enabled?: boolean
    driver?: AIProvider
    model?: AIModelName
    maxTokens?: number
  }
  drivers?: {
    anthropic?: AIDriverConfig & { anthropicVersion?: string }
    openai?: AIDriverConfig & { embeddingModel?: string }
    ollama?: AIDriverConfig & { host?: string; embeddingModel?: string }
  }
  image?: ImageGenerationConfig
  search?: SearchConfig
  mcp?: MCPConfig
}

export type AIProvider = 'anthropic' | 'openai' | 'ollama' | 'bedrock'

/**
 * Where a provider's credentials come from. `aws-credential-chain`: Bedrock
 * resolves them per request from the environment, a shared profile, or the
 * instance role, so whether they exist is only known when one is made.
 */
export type AIConfigurationSource = 'config' | 'environment' | 'base-url' | 'local' | 'aws-credential-chain' | 'none'

export type AIConfiguredSource = Exclude<AIConfigurationSource, 'none'>

/**
 * Safe, provider-neutral configuration metadata for diagnostics and UI.
 * Never includes credentials.
 */
export type AIProviderConfiguration =
  | {
    provider: AIProvider
    model?: string
    configured: true
    source: AIConfiguredSource
  }
  | {
    provider: AIProvider
    model?: string
    configured: false
    source: 'none'
  }

export interface ConfiguredAIOptions extends AIConfig {
  drivers?: {
    anthropic?: AIDriverConfig & { anthropicVersion?: string }
    openai?: AIDriverConfig & { embeddingModel?: string }
    ollama?: AIDriverConfig & { host?: string, embeddingModel?: string }
    bedrock?: { model?: string, region?: string, maxTokens?: number }
  }
}

export interface GenerateObjectOptions extends ChatCompletionOptions {
  /** Maximum total generation attempts. Defaults to 2. */
  attempts?: number
  /** Optional system instruction kept separate for providers that require it. */
  system?: string
}

export interface ConfiguredAIClient {
  provider: AIProvider
  configuration: AIProviderConfiguration
  generate: (messages: AIMessage[], options?: ChatCompletionOptions & { system?: string }) => Promise<AIResult>
  generateObject: {
    <const TSchema extends TypedJsonSchema>(
      messages: AIMessage[],
      schema: TSchema,
      options?: GenerateObjectOptions,
    ): Promise<{ data: InferJsonSchema<TSchema>, result: AIResult }>
    <T = unknown>(
      messages: AIMessage[],
      schema: Record<string, unknown>,
      options?: GenerateObjectOptions,
    ): Promise<{ data: T, result: AIResult }>
  }
  stream: (
    promptOrMessages: string | AIMessage[],
    options?: ChatCompletionOptions & { system?: string },
  ) => AsyncGenerator<string, AIResult, undefined>
  streamEvents: (
    promptOrMessages: string | AIMessage[],
    options?: ChatCompletionOptions & { system?: string },
  ) => AsyncGenerator<AIStreamEvent, void, undefined>
  runAgent: (options: import('./agent').RunAgentOptions extends infer R ? Omit<R, 'client'> : never) => Promise<import('./agent').AgentRunResult>
}
