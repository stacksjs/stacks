/**
 * Amazon Bedrock Driver
 *
 * Chat completions through Bedrock's Converse API, which takes one request
 * shape for every text model Bedrock serves - Nova, Claude, Llama - so the
 * model is configuration rather than code. Credentials come from the AWS
 * credential chain.
 */

import type { ConverseCommandInput, ConverseCommandOutput } from '@stacksjs/ts-cloud/aws'
import type { AIMessage, AIMessageContent, AIResult, AIStreamEvent, AIToolCall, ChatCompletionOptions } from '../../types'
import { anthropicJsonSchema } from '../anthropic'
import { converse, converseStream } from '../../utils/client-bedrock-runtime'
import { samplingFor } from '../../utils/request-shape'
import { streamText } from '../../utils/stream'
import { parseToolArguments } from '../../utils/tools'
import { raceAbort } from '../../utils/abort'
import { recordUsage } from '../../utils/usage'

type ConverseMessage = ConverseCommandInput['messages'][number]
type ConverseBlock = ConverseMessage['content'][number]

export interface BedrockDriverConfig {
  /** A model or inference profile id. See `bedrockModels` in @stacksjs/types. */
  model?: string
  /** Defaults to `AWS_REGION`, then `AWS_DEFAULT_REGION`, then us-east-1. */
  region?: string
  maxTokens?: number
}

/**
 * Invocable on demand, with no inference profile and no agreement, so it
 * answers in a fresh account. The Titan Text model this replaces as the
 * default for `ask()` and `summarize()` has been retired.
 */
export const DEFAULT_BEDROCK_MODEL = 'amazon.nova-lite-v1:0'

let globalConfig: BedrockDriverConfig = {}

export function configure(config: BedrockDriverConfig): void {
  globalConfig = { ...globalConfig, ...config }
}

function resolveConfig(): Required<Pick<BedrockDriverConfig, 'model'>> & BedrockDriverConfig {
  return {
    ...globalConfig,
    model: globalConfig.model || process.env.BEDROCK_MODEL_ID || DEFAULT_BEDROCK_MODEL,
  }
}

const IMAGE_FORMATS = new Set(['png', 'jpeg', 'gif', 'webp'])

function imageBlock(mediaType: string, data: string): ConverseBlock {
  const format = mediaType.replace(/^image\//, '').replace('jpg', 'jpeg')
  if (!IMAGE_FORMATS.has(format))
    throw new Error(`Bedrock Converse takes png, jpeg, gif or webp images, not ${mediaType}`)

  return { image: { format: format as 'png' | 'jpeg' | 'gif' | 'webp', source: { bytes: data } } }
}

function contentBlock(part: AIMessageContent): ConverseBlock {
  if (part.type === 'text')
    return { text: part.text ?? '' }
  if (part.type === 'tool_call' && part.toolCall)
    return { toolUse: { toolUseId: part.toolCall.id, name: part.toolCall.name, input: part.toolCall.arguments } }

  if (part.type === 'tool_result' && part.toolResult) {
    return {
      toolResult: {
        toolUseId: part.toolResult.toolCallId,
        content: [{ text: part.toolResult.content }],
        ...(part.toolResult.isError ? { status: 'error' as const } : {}),
      },
    }
  }

  if (part.type === 'image' && part.source)
    return imageBlock(part.source.media_type, part.source.data)

  if (part.type === 'image_url' && part.image_url) {
    const inline = /^data:([^;]+);base64,(.*)$/.exec(part.image_url.url)
    if (!inline)
      throw new Error('Bedrock Converse takes image bytes, not a URL: pass the image as a data: URL or a base64 `image` block')

    return imageBlock(inline[1]!, inline[2]!)
  }

  throw new Error(`Unsupported message content for Bedrock: ${part.type}`)
}

/**
 * Split AI messages into Converse's `system` and `messages`. System messages
 * become system blocks, which Converse keeps apart from the turns.
 */
export function toConverseMessages(messages: AIMessage[], system?: string): Pick<ConverseCommandInput, 'messages' | 'system'> {
  const systemBlocks: Array<{ text: string }> = system ? [{ text: system }] : []
  const turns: ConverseMessage[] = []

  for (const message of messages) {
    if (message.role === 'system') {
      const text = typeof message.content === 'string'
        ? message.content
        : message.content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n')
      if (text)
        systemBlocks.push({ text })
      continue
    }

    turns.push({
      role: message.role,
      content: typeof message.content === 'string' ? [{ text: message.content }] : message.content.map(contentBlock),
    })
  }

  return { messages: turns, ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}) }
}

/** What `json_object` adds to the system prompt: Converse has no schema-free JSON mode. */
const JSON_OBJECT_INSTRUCTION = 'Reply with a single JSON object and nothing else: no prose and no code fence.'

function withJsonObjectInstruction(system?: string): string {
  return system ? `${system}\n\n${JSON_OBJECT_INSTRUCTION}` : JSON_OBJECT_INSTRUCTION
}

function outputConfig(format: ChatCompletionOptions['responseFormat']): ConverseCommandInput['outputConfig'] {
  if (format?.type !== 'json_schema')
    return undefined

  return {
    textFormat: {
      type: 'json_schema',
      structure: {
        jsonSchema: {
          schema: JSON.stringify(anthropicJsonSchema(format.json_schema.schema)),
          name: format.json_schema.name,
          ...(format.json_schema.description ? { description: format.json_schema.description } : {}),
        },
      },
    },
  }
}

function toolConfig(options: ChatCompletionOptions): ConverseCommandInput['toolConfig'] {
  const { tools = [], toolChoice } = options
  const specs = toolChoice === 'none'
    ? []
    : tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { json: tool.parameters ?? { type: 'object', properties: {} } },
      }))

  let choice: NonNullable<ConverseCommandInput['toolConfig']>['toolChoice']
  if (toolChoice === 'required')
    choice = { any: {} }
  else if (toolChoice && typeof toolChoice === 'object')
    choice = { tool: { name: toolChoice.name } }
  else if (toolChoice === 'auto')
    choice = { auto: {} }

  if (specs.length === 0)
    return undefined

  return { tools: specs.map(toolSpec => ({ toolSpec })), ...(choice ? { toolChoice: choice } : {}) }
}

/**
 * The text and tool calls of a Converse answer. Structured output arrives as
 * text via `outputConfig.textFormat`, so every toolUse block is a real call.
 */
function readOutput(output: ConverseCommandOutput): Pick<AIResult, 'content' | 'toolCalls'> {
  const blocks = output.output.message?.content ?? []
  const toolCalls: AIToolCall[] = blocks
    .filter((block): block is Extract<ConverseBlock, { toolUse: unknown }> => 'toolUse' in block)
    .map(block => ({ id: block.toolUse.toolUseId, name: block.toolUse.name, arguments: block.toolUse.input ?? {} }))
  const content = blocks.filter((block): block is { text: string } => 'text' in block).map(block => block.text).join('')
  return { content, ...(toolCalls.length > 0 ? { toolCalls } : {}) }
}

/**
 * The Converse request for a chat completion, streamed or not.
 */
function converseRequest(messages: AIMessage[], options: ChatCompletionOptions & { system?: string, driverConfig?: Partial<BedrockDriverConfig> }): { input: ConverseCommandInput, region?: string } {
  const baseConfig = resolveConfig()
  const config = {
    ...baseConfig,
    ...options.driverConfig,
    model: options.driverConfig?.model || baseConfig.model,
  }
  const model = options.model || config.model

  const inferenceConfig: NonNullable<ConverseCommandInput['inferenceConfig']> = {}
  const maxTokens = options.maxTokens ?? config.maxTokens
  if (maxTokens !== undefined) inferenceConfig.maxTokens = maxTokens
  const { temperature, topP } = samplingFor(model, options)
  if (temperature !== undefined) inferenceConfig.temperature = temperature
  if (topP !== undefined) inferenceConfig.topP = topP
  if (options.stop !== undefined) inferenceConfig.stopSequences = Array.isArray(options.stop) ? options.stop : [options.stop]

  const system = options.responseFormat?.type === 'json_object'
    ? withJsonObjectInstruction(options.system)
    : options.system
  const tools = toolConfig(options)
  const output = outputConfig(options.responseFormat)

  return {
    input: {
      modelId: model,
      ...toConverseMessages(messages, system),
      ...(Object.keys(inferenceConfig).length > 0 ? { inferenceConfig } : {}),
      ...(output ? { outputConfig: output } : {}),
      ...(tools ? { toolConfig: tools } : {}),
    },
    region: config.region,
  }
}

function report(model: string, usage: NonNullable<AIResult['usage']>, startedAt: number, metadata?: Record<string, unknown>): void {
  recordUsage({
    provider: 'bedrock',
    model,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    ...(metadata ? { metadata } : {}),
  })
}

/**
 * One chat completion. `options.model` overrides the configured model.
 */
export async function chat(messages: AIMessage[], options: ChatCompletionOptions & { system?: string, driverConfig?: Partial<BedrockDriverConfig> } = {}): Promise<AIResult> {
  const startedAt = Date.now()
  const { input, region } = converseRequest(messages, options)
  const response = await raceAbort(converse(input, region), options.signal)

  const result: AIResult = {
    ...readOutput(response),
    model: input.modelId,
    usage: {
      promptTokens: response.usage?.inputTokens ?? 0,
      completionTokens: response.usage?.outputTokens ?? 0,
      totalTokens: response.usage?.totalTokens ?? 0,
    },
    finishReason: response.stopReason,
  }

  report(input.modelId, result.usage!, startedAt, options.usageMetadata)
  return result
}

/**
 * A streamed chat completion, as events: text as it is written, each tool
 * call once its arguments have streamed, then the whole result.
 *
 * Converse streams a tool call as a `contentBlockStart` carrying its id and
 * name, then `toolUse.input` fragments of one JSON string, so a call is
 * reported at its `contentBlockStop`, whole. Structured output streams as
 * text via `outputConfig.textFormat`. Usage arrives last, in `metadata`.
 */
export async function* streamChatEvents(messages: AIMessage[], options: ChatCompletionOptions & { system?: string, driverConfig?: Partial<BedrockDriverConfig> } = {}): AsyncGenerator<AIStreamEvent> {
  if (options.signal?.aborted)
    throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')

  const startedAt = Date.now()
  const { input, region } = converseRequest(messages, options)
  const { stream } = await converseStream(input, region)

  const toolBlocks = new Map<number, { id: string, name: string, json: string }>()
  const toolCalls: AIToolCall[] = []
  let content = ''
  let usage: AIResult['usage']
  let finishReason: string | undefined

  for await (const event of stream) {
    if (options.signal?.aborted)
      throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')

    if ('contentBlockStart' in event) {
      const use = event.contentBlockStart.start.toolUse
      if (use)
        toolBlocks.set(event.contentBlockStart.contentBlockIndex, { id: use.toolUseId, name: use.name, json: '' })
    }
    else if ('contentBlockDelta' in event) {
      const { contentBlockIndex, delta } = event.contentBlockDelta

      if (delta.text) {
        content += delta.text
        yield { type: 'text', text: delta.text }
      }
      else if (delta.toolUse) {
        const block = toolBlocks.get(contentBlockIndex)
        if (!block)
          continue

        block.json += delta.toolUse.input
      }
    }
    else if ('contentBlockStop' in event) {
      const block = toolBlocks.get(event.contentBlockStop.contentBlockIndex)

      if (block) {
        const call: AIToolCall = { id: block.id, name: block.name, arguments: parseToolArguments(block.json, block.name) }
        toolCalls.push(call)
        yield { type: 'tool_call', call }
      }
    }
    else if ('messageStop' in event) {
      finishReason = event.messageStop.stopReason
    }
    else if ('metadata' in event) {
      usage = {
        promptTokens: event.metadata.usage.inputTokens,
        completionTokens: event.metadata.usage.outputTokens,
        totalTokens: event.metadata.usage.totalTokens,
      }
    }
  }

  if (usage)
    report(input.modelId, usage, startedAt, options.usageMetadata)

  yield {
    type: 'done',
    result: {
      content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      model: input.modelId,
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
export function streamChat(messages: AIMessage[], options: ChatCompletionOptions & { system?: string, driverConfig?: Partial<BedrockDriverConfig> } = {}): AsyncGenerator<string, AIResult, undefined> {
  return streamText(streamChatEvents(messages, options))
}

export interface BedrockFacade {
  configure: typeof configure
  chat: typeof chat
  streamChat: typeof streamChat
  streamChatEvents: typeof streamChatEvents
}

export const bedrock: BedrockFacade = { configure, chat, streamChat, streamChatEvents }
