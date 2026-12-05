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
 * Built-in USD per-million-token pricing entries for first-party Anthropic
 * Claude models. Kept here alongside the default ids so every Claude model id
 * in `@stacksjs/ai` lives in one place.
 */
export const ANTHROPIC_MODEL_PRICING: Record<string, { inputPerMillion: number, outputPerMillion: number }> = {
  [DEFAULT_ANTHROPIC_MODEL]: { inputPerMillion: 3, outputPerMillion: 15 },
  [DEFAULT_ANTHROPIC_FAST_MODEL]: { inputPerMillion: 0.8, outputPerMillion: 4 },
  'claude-opus-5-5': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-opus-4-6': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-opus-4-5': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-sonnet-4-5': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-opus-4': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-sonnet-4': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-7-sonnet': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-5-sonnet': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-5-haiku': { inputPerMillion: 0.8, outputPerMillion: 4 },
  'claude-3-opus': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-3-haiku': { inputPerMillion: 0.25, outputPerMillion: 1.25 },
}
