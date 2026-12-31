/**
 * Multi-Turn Agent / Tool Runner
 *
 * Executes iterative LLM + tool-call loops with bounded `maxSteps`, parallel
 * tool execution, schema-validated tool registries, `AbortSignal`, accumulated
 * token usage, and per-step lifecycle hooks.
 */
import type { AIModelName } from './models'
import type { InferJsonSchema, TypedJsonSchema } from './schema'
import type {
  AIFinishReason,
  AIMessage,
  AIResult,
  AITokenUsage,
  AITool,
  AIToolCall,
  AIToolResult,
  ChatCompletionOptions,
  ConfiguredAIClient,
} from './types'
import { validateSchema } from './schema'
import { assistantTurn, toolResultsTurn } from './utils/tools'

export interface AgentToolContext {
  /** 1-based step index. */
  step: number
  /** Provider tool call id. */
  toolCallId: string
  /** AbortSignal propagated from `runAgent`. */
  signal?: AbortSignal
  /** Snapshot of the conversation history before this tool call's result is appended. */
  messages: readonly AIMessage[]
}

export interface AgentToolDefinition<TArgs = Record<string, unknown>, TResult = unknown> {
  description?: string
  /** JSON Schema for the tool's input arguments. */
  schema?: Record<string, unknown>
  /** Alias for `schema` matching {@link AITool.parameters}. */
  parameters?: Record<string, unknown>
  execute(args: TArgs, ctx: AgentToolContext): Promise<TResult> | TResult
}

export type AgentToolRegistry = Record<string, AgentToolDefinition<unknown, unknown>>

/**
 * Define a typed agent tool. When a literal JSON Schema is supplied via
 * `schema` or `parameters` without explicit type arguments, `args` is inferred
 * directly from the schema via {@link InferJsonSchema}.
 */
export function defineTool<const TSchema extends TypedJsonSchema, TResult = unknown>(
  definition: {
    description?: string
    schema: TSchema
    parameters?: never
    execute: (args: InferJsonSchema<TSchema>, ctx: AgentToolContext) => Promise<TResult> | TResult
  },
): AgentToolDefinition<InferJsonSchema<TSchema>, TResult>
export function defineTool<const TSchema extends TypedJsonSchema, TResult = unknown>(
  definition: {
    description?: string
    parameters: TSchema
    schema?: never
    execute: (args: InferJsonSchema<TSchema>, ctx: AgentToolContext) => Promise<TResult> | TResult
  },
): AgentToolDefinition<InferJsonSchema<TSchema>, TResult>
export function defineTool<TArgs = Record<string, unknown>, TResult = unknown>(
  definition: AgentToolDefinition<TArgs, TResult>,
): AgentToolDefinition<TArgs, TResult>
export function defineTool(
  definition: AgentToolDefinition<unknown, unknown>,
): AgentToolDefinition<unknown, unknown> {
  return definition
}

export interface AgentToolCallRecord {
  step: number
  id: string
  name: string
  arguments: Record<string, unknown>
  result: string
  rawResult?: unknown
  isError?: boolean
  durationMs: number
}

export interface AgentStepResult {
  step: number
  text: string
  toolCalls: AgentToolCallRecord[]
  finishReason?: AIFinishReason
  usage?: AIResult['usage']
  model: string
}

export type AgentUsageSummary = AITokenUsage

export interface RunAgentOptions {
  /** Configured AI client (or any object exposing `generate`). */
  client: Pick<ConfiguredAIClient, 'generate'>
  /** Initial user prompt (shorthand for `messages: [{ role: 'user', content: prompt }]`). */
  prompt?: string
  /** Initial conversation history. Merged before `prompt` when both are provided. */
  messages?: readonly AIMessage[]
  /** Optional system prompt. */
  system?: string
  /** Registered executable tools keyed by tool name. */
  tools?: AgentToolRegistry
  /** Maximum LLM turns before stopping. Default: 10. */
  maxSteps?: number
  /** Execute multiple tool calls in a turn concurrently via `Promise.all`. Default: true. */
  parallelToolCalls?: boolean
  /** Cancel the agent loop and in-flight calls/tools. */
  signal?: AbortSignal
  /** Model override forwarded to `client.generate`. */
  model?: AIModelName
  maxTokens?: number
  temperature?: number
  topP?: number
  stop?: string | readonly string[]
  usageMetadata?: Readonly<Record<string, unknown>>
  /** Hook fired after every completed step (including the final step). */
  onStepFinish?: (step: AgentStepResult) => void | Promise<void>
}

export interface AgentRunResult {
  /** Final text produced by the model on its concluding turn. */
  text: string
  /** All executed steps in chronological order. */
  steps: AgentStepResult[]
  /** Flattened log of every tool call executed across all steps. */
  toolCalls: AgentToolCallRecord[]
  /** Accumulated token usage across all LLM calls in this run. */
  usage: AgentUsageSummary
  /**
   * Full conversation history including assistant tool turns and tool results.
   * Every tool call has a result, so it can be passed back as `messages` to go
   * on. Calls made on the last allowed step were not run, and their results say so.
   */
  messages: AIMessage[]
  finishReason?: AIFinishReason
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error)
    return signal.reason

  const error = new Error(signal?.reason ? String(signal.reason) : 'Agent run aborted')
  error.name = 'AbortError'
  return error
}

function serializeToolOutput(value: unknown): string {
  if (typeof value === 'string')
    return value
  if (value === undefined)
    return 'null'

  try {
    return JSON.stringify(value)
  }
  catch {
    return String(value)
  }
}

function buildToolSpecs(registry: AgentToolRegistry | undefined): AITool[] | undefined {
  if (!registry)
    return undefined

  const entries = Object.entries(registry)
  if (entries.length === 0)
    return undefined

  return entries.map(([name, def]) => ({
    name,
    ...(def.description ? { description: def.description } : {}),
    ...(def.schema || def.parameters ? { parameters: def.schema ?? def.parameters } : {}),
  }))
}

async function invokeToolCall(
  call: AIToolCall,
  registry: AgentToolRegistry,
  step: number,
  history: readonly AIMessage[],
  signal?: AbortSignal,
): Promise<{ record: AgentToolCallRecord, toolResult: AIToolResult }> {
  if (signal?.aborted)
    throw createAbortError(signal)

  const started = performance.now()
  const def = Object.hasOwn(registry, call.name) ? registry[call.name] : undefined
  if (!def) {
    const content = `Error: Unknown tool "${call.name}"`
    const durationMs = Math.round((performance.now() - started) * 100) / 100
    return {
      record: { step, id: call.id, name: call.name, arguments: call.arguments, result: content, isError: true, durationMs },
      toolResult: { toolCallId: call.id, name: call.name, content, isError: true },
    }
  }

  const schema = def.schema ?? def.parameters
  if (schema) {
    const errors = validateSchema(call.arguments, schema)

    if (errors.length > 0) {
      const content = `Error: Invalid arguments for tool "${call.name}": ${errors.join('; ')}`
      const durationMs = Math.round((performance.now() - started) * 100) / 100
      return {
        record: { step, id: call.id, name: call.name, arguments: call.arguments, result: content, isError: true, durationMs },
        toolResult: { toolCallId: call.id, name: call.name, content, isError: true },
      }
    }
  }

  try {
    const rawResult = await def.execute(call.arguments, {
      step,
      toolCallId: call.id,
      signal,
      messages: history,
    })
    const content = serializeToolOutput(rawResult)
    const durationMs = Math.round((performance.now() - started) * 100) / 100
    return {
      record: { step, id: call.id, name: call.name, arguments: call.arguments, result: content, rawResult, durationMs },
      toolResult: { toolCallId: call.id, name: call.name, content },
    }
  }
  catch (error) {
    if (signal?.aborted)
      throw createAbortError(signal)

    const content = `Error executing tool "${call.name}": ${error instanceof Error ? error.message : String(error)}`
    const durationMs = Math.round((performance.now() - started) * 100) / 100
    return {
      record: { step, id: call.id, name: call.name, arguments: call.arguments, result: content, isError: true, durationMs },
      toolResult: { toolCallId: call.id, name: call.name, content, isError: true },
    }
  }
}

/**
 * Execute an iterative multi-turn LLM + tool loop until the model produces a
 * final text answer (no tool calls) or `maxSteps` is reached.
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const {
    client,
    prompt,
    messages: initialMessages,
    system,
    tools: toolRegistry = {},
    maxSteps = 10,
    parallelToolCalls = true,
    signal,
    model,
    maxTokens,
    temperature,
    topP,
    stop,
    usageMetadata,
    onStepFinish,
  } = options

  const history: AIMessage[] = [...(initialMessages ?? [])]
  if (prompt !== undefined)
    history.push({ role: 'user', content: prompt })
  if (history.length === 0)
    throw new Error('runAgent requires either `prompt` or non-empty `messages`')

  const toolSpecs = buildToolSpecs(toolRegistry)
  const steps: AgentStepResult[] = []
  const allToolCalls: AgentToolCallRecord[] = []
  const usage: AgentUsageSummary = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  }

  let finalText = ''
  let finishReason: string | undefined
  if (typeof maxSteps !== 'number' || !Number.isFinite(maxSteps) || maxSteps < 1)
    throw new RangeError('runAgent `maxSteps` must be a finite number >= 1')

  const limit = Math.floor(maxSteps)

  for (let step = 1; step <= limit; step++) {
    if (signal?.aborted)
      throw createAbortError(signal)

    const completionOptions: ChatCompletionOptions & { system?: string } = {
      ...(system !== undefined ? { system } : {}),
      ...(toolSpecs ? { tools: toolSpecs } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...(stop !== undefined ? { stop } : {}),
      ...(signal ? { signal } : {}),
      ...(usageMetadata ? { usageMetadata } : {}),
    }

    const result = await client.generate(history, completionOptions)
    if (signal?.aborted)
      throw createAbortError(signal)

    if (result.usage) {
      usage.promptTokens += result.usage.promptTokens ?? 0
      usage.completionTokens += result.usage.completionTokens ?? 0
      usage.totalTokens += result.usage.totalTokens ?? ((result.usage.promptTokens ?? 0) + (result.usage.completionTokens ?? 0))
    }

    finalText = result.content
    finishReason = result.finishReason

    const requestedCalls = result.toolCalls ?? []

    if (requestedCalls.length === 0) {
      history.push(assistantTurn(result))
      const stepResult: AgentStepResult = {
        step,
        text: result.content,
        toolCalls: [],
        finishReason: result.finishReason,
        usage: result.usage,
        model: result.model,
      }
      steps.push(stepResult)
      await onStepFinish?.(stepResult)
      return {
        text: finalText,
        steps,
        toolCalls: allToolCalls,
        usage,
        messages: history,
        finishReason,
      }
    }

    history.push(assistantTurn(result))

    // On the final exhausted step, no subsequent LLM turn will consume tool results —
    // skip executing side-effecting tools whose results would be discarded.
    if (step >= limit) {
      // Answer the calls all the same: a provider refuses a conversation whose
      // tool calls have no results, so `messages` could not be continued.
      history.push(toolResultsTurn(requestedCalls.map(call => ({
        toolCallId: call.id,
        name: call.name,
        content: `Error: "${call.name}" was not run. The agent stopped at its limit of ${limit} ${limit === 1 ? 'step' : 'steps'}.`,
        isError: true,
      }))))
      const stepResult: AgentStepResult = {
        step,
        text: result.content,
        toolCalls: [],
        finishReason: 'max_steps',
        usage: result.usage,
        model: result.model,
      }
      steps.push(stepResult)
      await onStepFinish?.(stepResult)
      break
    }

    // Validate the entire turn before starting any side-effecting tools.
    const ids = new Set<string>()

    for (const call of requestedCalls) {
      if (typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id))
        throw new Error('Each tool call ID must be non-empty and unique within a turn')

      ids.add(call.id)
    }

    const historySnapshot = [...history]

    const executed = parallelToolCalls
      ? await Promise.all(requestedCalls.map(call => invokeToolCall(call, toolRegistry, step, historySnapshot, signal)))
      : await (async () => {
          const out: Array<{ record: AgentToolCallRecord, toolResult: AIToolResult }> = []
          for (const call of requestedCalls)
            out.push(await invokeToolCall(call, toolRegistry, step, historySnapshot, signal))
          return out
        })()

    if (signal?.aborted)
      throw createAbortError(signal)

    const stepToolCalls = executed.map(entry => entry.record)
    const toolResults = executed.map(entry => entry.toolResult)
    allToolCalls.push(...stepToolCalls)
    history.push(toolResultsTurn(toolResults))

    const stepResult: AgentStepResult = {
      step,
      text: result.content,
      toolCalls: stepToolCalls,
      finishReason: result.finishReason,
      usage: result.usage,
      model: result.model,
    }
    steps.push(stepResult)
    await onStepFinish?.(stepResult)
  }

  return {
    text: finalText,
    steps,
    toolCalls: allToolCalls,
    usage,
    messages: history,
    finishReason: 'max_steps',
  }
}
