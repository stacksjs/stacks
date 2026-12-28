/**
 * Default model ids for the first-party provider APIs.
 *
 * These were spelled inline at seven call sites, all of them
 * `claude-sonnet-4-20250514`: two generations behind, and carrying a date
 * suffix that current Anthropic model ids do not use. Nothing coordinated
 * them, so a bump meant finding all seven.
 *
 * Why the Sonnet tier rather than the most capable model: the framework had
 * already chosen Sonnet, and tier is a cost decision that belongs to the
 * application, not to a dependency's default. This moves the generation
 * forward and leaves the tier alone.
 *
 * Override per application with the `model` option on any call, which every
 * one of these sites already honours.
 */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5'

/**
 * The fast, small model class for latency-bound features such as inline
 * completions, where a suggestion is worth nothing if it lands after the next
 * keystroke. Haiku on Anthropic, and on Bedrock the Haiku inference profile
 * from `bedrockModels`. An app overrides either with `ai.completion.model` in
 * config/ai.ts, or by listing a Haiku in `ai.models`, which wins over these.
 */
export const DEFAULT_ANTHROPIC_FAST_MODEL = 'claude-haiku-4-5'
export const DEFAULT_BEDROCK_FAST_MODEL = 'global.anthropic.claude-haiku-4-5-20251001-v1:0'

/**
 * The image model `generateImage`, `editImage` and `createImageVariation` use.
 * OpenAI retired DALL-E 2 and 3 on 2026-05-12; of the two GPT Image 2.6 models
 * this is the one for quick iterations, and `gpt-image-2.6-sunburst` the one
 * for fine detail, at the same price per token.
 *
 * From https://developers.openai.com/api/docs/guides/image-generation, 2026-12-26.
 */
export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-2.6-flare'

export interface ModelPricingRate {
  /** USD per 1,000,000 input / prompt tokens. */
  inputPerMillion: number
  /** USD per 1,000,000 output / completion tokens. */
  outputPerMillion: number
  /** Rates for a whole request whose prompt is longer than `overTokens`, on models priced by length. */
  longPrompt?: { overTokens: number, inputPerMillion: number, outputPerMillion: number }
}

/**
 * Built-in USD per-million-token pricing entries for first-party Anthropic
 * Claude models. Kept here alongside the default ids so every Claude model id
 * in `@stacksjs/ai` lives in one place.
 *
 * From https://platform.claude.com/docs/en/about-claude/pricing, 2026-12-22.
 */
export type KnownAnthropicModel =
  | 'claude-fable-5-2'
  | 'claude-mythos-5-2'
  | 'claude-fable-5-1'
  | 'claude-mythos-5-1'
  | 'claude-fable-5'
  | 'claude-mythos-5'
  | 'claude-opus-5-6'
  | 'claude-opus-5-5'
  | 'claude-opus-5'
  | 'claude-opus-4-8'
  | 'claude-opus-4-7'
  | 'claude-opus-4-6'
  | 'claude-opus-4-5'
  | 'claude-opus-4-1'
  | 'claude-opus-4'
  | 'claude-sonnet-5-6'
  | 'claude-sonnet-5-5'
  | 'claude-sonnet-5'
  | 'claude-sonnet-4-6'
  | 'claude-sonnet-4-5'
  | 'claude-sonnet-4'
  | 'claude-haiku-5-5'
  | 'claude-haiku-4-5'
  | 'claude-3-7-sonnet'
  | 'claude-3-5-sonnet'
  | 'claude-3-5-haiku'
  | 'claude-3-opus'
  | 'claude-3-haiku'

export const ANTHROPIC_MODEL_PRICING: Readonly<Record<KnownAnthropicModel, ModelPricingRate>> = {
  'claude-fable-5-2': { inputPerMillion: 8, outputPerMillion: 40 },
  'claude-mythos-5-2': { inputPerMillion: 8, outputPerMillion: 40 },
  'claude-fable-5-1': { inputPerMillion: 10, outputPerMillion: 50 },
  'claude-mythos-5-1': { inputPerMillion: 10, outputPerMillion: 50 },
  'claude-fable-5': { inputPerMillion: 10, outputPerMillion: 50 },
  'claude-mythos-5': { inputPerMillion: 10, outputPerMillion: 50 },
  'claude-opus-5-6': { inputPerMillion: 4, outputPerMillion: 20 },
  'claude-opus-5-5': { inputPerMillion: 4, outputPerMillion: 20 },
  'claude-opus-5': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-8': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-7': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-6': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-5': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-1': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-opus-4': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-sonnet-5-6': { inputPerMillion: 2, outputPerMillion: 10 },
  'claude-sonnet-5-5': { inputPerMillion: 2, outputPerMillion: 10 },
  'claude-sonnet-5': { inputPerMillion: 2, outputPerMillion: 10 },
  'claude-sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-sonnet-4-5': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-sonnet-4': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-haiku-5-5': {
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    longPrompt: { overTokens: 100_000, inputPerMillion: 0.5, outputPerMillion: 2.5 },
  },
  'claude-haiku-4-5': { inputPerMillion: 1, outputPerMillion: 5 },
  'claude-3-7-sonnet': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-5-sonnet': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-5-haiku': { inputPerMillion: 0.8, outputPerMillion: 4 },
  'claude-3-opus': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-3-haiku': { inputPerMillion: 0.25, outputPerMillion: 1.25 },
}

export type KnownOpenAIModel =
  | 'gpt-5'
  | 'gpt-5-mini'
  | 'gpt-5-nano'
  | 'gpt-5.4-mini'
  | 'gpt-5.4-nano'
  | 'gpt-4.1'
  | 'gpt-4.1-mini'
  | 'gpt-4.1-nano'
  | 'gpt-4o'
  | 'gpt-4o-mini'
  | 'gpt-4-turbo'
  | 'o1'
  | 'o1-pro'
  | 'o1-mini'
  | 'o3'
  | 'o3-pro'
  | 'o3-mini'
  | 'o4-mini'
  | 'text-embedding-3-small'
  | 'text-embedding-3-large'
  | typeof DEFAULT_OPENAI_IMAGE_MODEL
  | 'gpt-image-2.6-sunburst'

export type KnownBedrockModel =
  | typeof DEFAULT_BEDROCK_FAST_MODEL
  | `anthropic.${KnownAnthropicModel}`
  | 'amazon.nova-pro-v1:0'
  | 'amazon.nova-lite-v1:0'
  | 'amazon.nova-micro-v1:0'
  | 'meta.llama3-70b-instruct-v1:0'

/**
 * Known AI model identifiers across Anthropic, OpenAI, and Bedrock, with an
 * open string branch so custom, dated, or local Ollama model ids continue to
 * type-check while built-in ids autocomplete.
 */
// eslint-disable-next-line ts/no-empty-object-type
export type AIModelName = KnownAnthropicModel | KnownOpenAIModel | KnownBedrockModel | (string & {})
