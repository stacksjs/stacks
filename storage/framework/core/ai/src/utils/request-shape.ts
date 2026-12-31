/**
 * What a model accepts in a request, and where its answer is, for the cases
 * where models of one provider differ.
 */

/** From this API version on, the Messages API refuses sampling settings for every model. */
const NO_SAMPLING_API_VERSION = '2026-10-21'

/**
 * Whether a Claude model takes `temperature` and `top_p`. Opus 4.7 and every
 * model since answer a value other than the default with a 400. Works on
 * Bedrock ids (`global.anthropic.claude-...`) too, and on other vendors'
 * models, which all take them.
 */
export function acceptsSampling(model: string, apiVersion?: string): boolean {
  if (apiVersion && apiVersion >= NO_SAMPLING_API_VERSION)
    return false

  const match = /claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/i.exec(model)
  if (!match)
    return true

  const [, family, major, minor] = match
  if (/fable|mythos/i.test(family!))
    return false

  return Number(major) * 100 + Number(minor ?? 0) < 407
}

/** The sampling settings to send, leaving out those the model would refuse. */
export function samplingFor(model: string, options: { temperature?: number, topP?: number }, apiVersion?: string): { temperature?: number, topP?: number } {
  return acceptsSampling(model, apiVersion) ? { temperature: options.temperature, topP: options.topP } : {}
}

/** OpenAI's reasoning models (o1, o3, GPT-5 and later). */
function isOpenAIReasoningModel(model: string): boolean {
  return /^(?:o\d|gpt-(?:[5-9]|\d{2}))/i.test(model) && !/^gpt-5-chat/i.test(model)
}

/**
 * The output limit and sampling settings of a Chat Completions request.
 * Reasoning models refuse `max_tokens`, and any temperature but the default.
 */
export function openaiLimits(model: string, options: { maxTokens?: number, temperature?: number, topP?: number }): Record<string, number | undefined> {
  return isOpenAIReasoningModel(model)
    ? { max_completion_tokens: options.maxTokens }
    : { max_tokens: options.maxTokens, temperature: options.temperature, top_p: options.topP }
}

/**
 * The text of a Messages API answer. Current models think first, so the first
 * block is often a `thinking` block, which has no text of its own.
 */
export function anthropicText(content: unknown): string {
  if (!Array.isArray(content))
    return ''

  return content
    .filter((block): block is { type?: string, text: string } => typeof block?.text === 'string' && (block.type === undefined || block.type === 'text'))
    .map(block => block.text)
    .join('')
}
