import type {
  AIBudgetLimitType,
  AIConfiguredSource,
  AIDriver,
  AIFinishReason,
  AIMessageRole,
  AIModelName,
  AIProviderConfiguration,
  AIToolChoice,
  ConfiguredAIClient,
  InferJsonSchema,
  SemanticCacheHit,
  UnpricedModelPolicy,
} from '../src'
import { calculateCostUsd, defineTool, getModelPricing } from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const claude: AIModelName = 'claude-sonnet-5-5'
const openai: AIModelName = 'gpt-5-mini'
const bedrock: AIModelName = 'anthropic.claude-haiku-4-5'
const local: AIModelName = 'llama3.2:latest'
const _cost: number = calculateCostUsd('claude-sonnet-5-5', { promptTokens: 100, completionTokens: 50 })
const _role: AIMessageRole = 'assistant'
const _choice: AIToolChoice = 'auto'
const _finish: AIFinishReason = 'tool_calls'
const _limitType: AIBudgetLimitType = 'cost'
const _unpricedPolicy: UnpricedModelPolicy = 'error'
void [claude, openai, bedrock, local, _cost, _role, _choice, _finish, _limitType, _unpricedPolicy, getModelPricing('claude-opus-5-5')]

// Discriminated AIProviderConfiguration
declare const providerCfg: AIProviderConfiguration

if (providerCfg.configured) {
  type _ConfiguredSource = Expect<Equal<typeof providerCfg.source, AIConfiguredSource>>
  const _src: AIConfiguredSource = providerCfg.source
  void _src
}
else {
  type _UnconfiguredSource = Expect<Equal<typeof providerCfg.source, 'none'>>
  const _none: 'none' = providerCfg.source
  void _none
}

// Discriminated SemanticCacheHit
declare const cacheHit: SemanticCacheHit<string>

if (cacheHit.hitType === 'exact') {
  type _ExactSim = Expect<Equal<typeof cacheHit.similarity, 1>>
  const _one: 1 = cacheHit.similarity
  void _one
}

// ── AIDriver.embed narrows single vs batch return types ───────────────────

export async function checkEmbed(driver: AIDriver): Promise<void> {
  if (!driver.embed) return

  const single: number[] = await driver.embed('hello')
  const batch: number[][] = await driver.embed(['hello', 'world'] as const)
  void [single, batch]
}

// ── defineTool infers args from literal JSON Schema without codegen ───────

const weatherTool = defineTool({
  description: 'Fetch weather forecast',
  schema: {
    type: 'object',
    properties: {
      city: { type: 'string' },
      units: { enum: ['celsius', 'fahrenheit'] },
      days: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } },
    },
    required: ['city'],
  },
  execute(args) {
    const city: string = args.city
    const units: 'celsius' | 'fahrenheit' | undefined = args.units
    const days: number | undefined = args.days
    const tags: string[] | undefined = args.tags
    // @ts-expect-error misspelled property rejected on inferred schema args
    void args.ctiy
    return { city, units, days, tags }
  },
})

const paramTool = defineTool({
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'number' },
    },
    required: ['id'],
  },
  execute(args) {
    const id: number = args.id
    return id
  },
})

const explicitTool = defineTool<{ query: string }, number>({
  schema: { type: 'object' },
  execute(args) {
    const q: string = args.query
    return q.length
  },
})

void [weatherTool, paramTool, explicitTool]

// ── generateObject infers data from literal schema or explicit generic ────

export async function checkGenerateObject(client: ConfiguredAIClient, runtimeSchema: Record<string, unknown>): Promise<void> {
  const inferred = await client.generateObject(
    [{ role: 'user', content: 'Rate this item' }],
    {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        score: { type: 'number' },
        verdict: { enum: ['pass', 'fail'] },
      },
      required: ['summary', 'verdict'],
    },
  )

  const summary: string = inferred.data.summary
  const score: number | undefined = inferred.data.score
  const verdict: 'pass' | 'fail' = inferred.data.verdict
  // @ts-expect-error verdict cannot be an arbitrary string
  const badVerdict: 'maybe' = inferred.data.verdict
  void [summary, score, verdict, badVerdict]

  const explicit = await client.generateObject<{ ok: boolean }>(
    [{ role: 'user', content: 'Check' }],
    runtimeSchema,
  )
  const ok: boolean = explicit.data.ok
  void ok
}

type SampleInferred = InferJsonSchema<{
  readonly type: 'object'
  readonly properties: {
    readonly kind: { readonly const: 'invoice' }
    readonly total: { readonly type: 'number' }
  }
  readonly required: readonly ['kind', 'total']
}>

const sample: SampleInferred = { kind: 'invoice', total: 42 }
void sample
