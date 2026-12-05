/**
 * AI Model Pricing, Cost Calculation & Per-Tenant Budget Guard.
 */
import type { UsageRecord } from './utils/usage'
import { ANTHROPIC_MODEL_PRICING } from './models'
import { onUsage } from './utils/usage'

export interface ModelPricingRate {
  /** USD per 1,000,000 input / prompt tokens. */
  inputPerMillion: number
  /** USD per 1,000,000 output / completion tokens. */
  outputPerMillion: number
}

/**
 * Built-in USD per-million-token pricing table for major Anthropic, OpenAI, and
 * AWS Bedrock models. Call {@link registerModelPricing} to add or override rates.
 */
export const MODEL_PRICING: Record<string, ModelPricingRate> = {
  // Anthropic Claude (sourced from models.ts so every Claude id stays centralized)
  ...ANTHROPIC_MODEL_PRICING,

  // OpenAI
  'gpt-4.1': { inputPerMillion: 2, outputPerMillion: 8 },
  'gpt-4.1-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  'gpt-4.1-nano': { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gpt-4-turbo': { inputPerMillion: 10, outputPerMillion: 30 },
  'o1': { inputPerMillion: 15, outputPerMillion: 60 },
  'o3': { inputPerMillion: 2, outputPerMillion: 8 },
  'o3-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4 },
  'o4-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4 },
  'text-embedding-3-small': { inputPerMillion: 0.02, outputPerMillion: 0 },
  'text-embedding-3-large': { inputPerMillion: 0.13, outputPerMillion: 0 },

  // AWS Bedrock
  ...Object.fromEntries(
    Object.entries(ANTHROPIC_MODEL_PRICING).map(([id, rate]) => [`anthropic.${id}`, rate]),
  ),
  'amazon.nova-pro-v1:0': { inputPerMillion: 0.8, outputPerMillion: 3.2 },
  'amazon.nova-lite-v1:0': { inputPerMillion: 0.06, outputPerMillion: 0.24 },
  'amazon.nova-micro-v1:0': { inputPerMillion: 0.035, outputPerMillion: 0.14 },
  'meta.llama3-70b-instruct-v1:0': { inputPerMillion: 0.72, outputPerMillion: 0.72 },
}

const customPricing = new Map<string, ModelPricingRate>()

/**
 * Register or override pricing rates for a model identifier.
 */
export function registerModelPricing(model: string, rates: ModelPricingRate): void {
  if (!model || !model.trim())
    throw new Error('Model name is required to register pricing')
  customPricing.set(model.trim().toLowerCase(), {
    inputPerMillion: rates.inputPerMillion,
    outputPerMillion: rates.outputPerMillion,
  })
}

function normalizeModelLookup(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:global|us|us-gov|eu|apac|jp|au|ca)\./, '')
}

/**
 * Look up pricing rates for a model id. Checks custom registrations first,
 * then exact built-in entries, then Bedrock-prefix-stripped names, then
 * longest prefix matches (e.g. dated model snapshots like `gpt-4o-2024-08-06`).
 */
export function getModelPricing(model: string): ModelPricingRate | undefined {
  const normalized = normalizeModelLookup(model)
  if (!normalized)
    return undefined

  const rawLower = model.trim().toLowerCase()
  if (customPricing.has(rawLower))
    return customPricing.get(rawLower)
  if (customPricing.has(normalized))
    return customPricing.get(normalized)

  if (Object.hasOwn(MODEL_PRICING, rawLower))
    return MODEL_PRICING[rawLower]
  if (Object.hasOwn(MODEL_PRICING, normalized))
    return MODEL_PRICING[normalized]

  // Strip provider prefix (e.g. `anthropic.<model>-v1:0` -> `<model>-v1:0`)
  const withoutProvider = normalized.includes('.') ? normalized.slice(normalized.indexOf('.') + 1) : normalized

  const allEntries: Array<[string, ModelPricingRate]> = [
    ...customPricing.entries(),
    ...Object.entries(MODEL_PRICING),
  ]

  let bestMatch: { length: number, rate: ModelPricingRate } | undefined
  for (const [key, rate] of allEntries) {
    const matches = normalized === key
      || normalized.startsWith(`${key}-`)
      || normalized.startsWith(`${key}:`)
      || withoutProvider === key
      || withoutProvider.startsWith(`${key}-`)
      || withoutProvider.startsWith(`${key}:`)
    if (matches && (!bestMatch || key.length > bestMatch.length))
      bestMatch = { length: key.length, rate }
  }

  return bestMatch?.rate
}

export interface TokenUsageInput {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
}

function nonNegativeFinite(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Calculate USD cost for a model call from its token usage. Returns `0` when
 * the model has no known pricing entry (e.g. local Ollama models).
 */
export function calculateCostUsd(model: string, usage: TokenUsageInput): number {
  const rates = getModelPricing(model)
  if (!rates)
    return 0

  const promptTokens = nonNegativeFinite(usage.promptTokens)
  const completionTokens = nonNegativeFinite(usage.completionTokens)
  const effectivePrompt = promptTokens === 0 && completionTokens === 0 && usage.totalTokens
    ? nonNegativeFinite(usage.totalTokens)
    : promptTokens

  const cost = (effectivePrompt / 1_000_000) * rates.inputPerMillion
    + (completionTokens / 1_000_000) * rates.outputPerMillion
  return Math.round(cost * 1e10) / 1e10
}

export class AIBudgetExceededError extends Error {
  readonly tenantId: string
  readonly limitType: 'cost' | 'tokens'
  readonly current: number
  readonly limit: number

  constructor(params: { tenantId: string, limitType: 'cost' | 'tokens', current: number, limit: number }) {
    const formattedCurrent = params.limitType === 'cost' ? `$${params.current.toFixed(6)}` : `${params.current} tokens`
    const formattedLimit = params.limitType === 'cost' ? `$${params.limit.toFixed(6)}` : `${params.limit} tokens`
    super(`AI ${params.limitType} budget exceeded for "${params.tenantId}": ${formattedCurrent} >= ${formattedLimit}`)
    this.name = 'AIBudgetExceededError'
    this.tenantId = params.tenantId
    this.limitType = params.limitType
    this.current = params.current
    this.limit = params.limit
  }
}

export interface BudgetUsageSnapshot {
  tenantId: string
  costUsd: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requests: number
  windowStartedAt: number
}

export interface BudgetStore {
  get: (tenantId: string) => BudgetUsageSnapshot | undefined
  set: (tenantId: string, snapshot: BudgetUsageSnapshot) => void
  delete: (tenantId: string) => void
  clear: () => void
}

export interface AIBudgetGuardOptions {
  /** Maximum spend in USD per tenant per window. */
  maxCostUsd?: number
  /** Maximum total tokens per tenant per window. */
  maxTokens?: number
  /** Sliding/fixed window duration in milliseconds. Omit for lifetime accumulation. */
  windowMs?: number
  /** Optional external store (defaults to an in-memory Map). */
  store?: BudgetStore
  /** Automatically subscribe to `recordUsage()` via `onUsage()`. Default: true. */
  autoTrack?: boolean
  /** Default tenant id used when none is passed or found in `usageMetadata`. Default: `'default'`. */
  defaultTenant?: string
  /** Custom extractor for tenant id from a `UsageRecord`. */
  resolveTenant?: (record: UsageRecord) => string | undefined
  /** Clock function for deterministic testing. Default: `Date.now`. */
  now?: () => number
}

export interface BudgetRecordInput {
  tenantId?: string
  model?: string
  costUsd?: number
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
}

export interface BudgetRemaining {
  costUsd: number | null
  tokens: number | null
}

export class BudgetGuard {
  private readonly maxCostUsd?: number
  private readonly maxTokens?: number
  private readonly windowMs?: number
  private readonly store: BudgetStore
  private readonly defaultTenant: string
  private readonly resolveTenant: (record: UsageRecord) => string | undefined
  private readonly now: () => number
  private unregisterUsage?: () => void

  constructor(options: AIBudgetGuardOptions = {}) {
    this.maxCostUsd = options.maxCostUsd
    this.maxTokens = options.maxTokens
    this.windowMs = options.windowMs
    this.defaultTenant = options.defaultTenant ?? 'default'
    this.now = options.now ?? Date.now
    this.resolveTenant = options.resolveTenant ?? ((record: UsageRecord) => {
      const meta = record.metadata
      if (!meta) return undefined
      const raw = meta.tenantId ?? meta.tenant ?? meta.userId ?? meta.user
      return raw !== undefined && raw !== null ? String(raw) : undefined
    })

    if (options.store) {
      this.store = options.store
    }
    else {
      const map = new Map<string, BudgetUsageSnapshot>()
      this.store = {
        get: key => map.get(key),
        set: (key, val) => { map.set(key, val) },
        delete: key => { map.delete(key) },
        clear: () => { map.clear() },
      }
    }

    if (options.autoTrack !== false) {
      this.unregisterUsage = onUsage((record) => {
        const tenantId = this.resolveTenant(record) ?? this.defaultTenant
        const costUsd = calculateCostUsd(record.model, record)
        this.applyUsage({
          tenantId,
          costUsd,
          promptTokens: record.promptTokens,
          completionTokens: record.completionTokens,
          totalTokens: record.totalTokens,
        })
      })
    }
  }

  private freshSnapshot(tenantId: string): BudgetUsageSnapshot {
    return {
      tenantId,
      costUsd: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      requests: 0,
      windowStartedAt: this.now(),
    }
  }

  private getActiveSnapshot(tenantId: string): BudgetUsageSnapshot {
    const existing = this.store.get(tenantId)
    if (!existing)
      return this.freshSnapshot(tenantId)
    if (this.windowMs !== undefined && this.now() - existing.windowStartedAt >= this.windowMs) {
      const fresh = this.freshSnapshot(tenantId)
      this.store.set(tenantId, fresh)
      return fresh
    }
    return existing
  }

  private applyUsage(entry: {
    tenantId: string
    costUsd: number
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }): BudgetUsageSnapshot {
    const current = this.getActiveSnapshot(entry.tenantId)
    const updated: BudgetUsageSnapshot = {
      tenantId: entry.tenantId,
      costUsd: Math.round((current.costUsd + entry.costUsd) * 1e10) / 1e10,
      promptTokens: current.promptTokens + entry.promptTokens,
      completionTokens: current.completionTokens + entry.completionTokens,
      totalTokens: current.totalTokens + entry.totalTokens,
      requests: current.requests + 1,
      windowStartedAt: current.windowStartedAt,
    }
    this.store.set(entry.tenantId, updated)
    return updated
  }

  /**
   * Assert that `tenantId` is within budget (optionally accounting for an
   * upcoming estimated call). Throws {@link AIBudgetExceededError} if over limit.
   */
  check(tenantId = this.defaultTenant, estimate?: { costUsd?: number, tokens?: number }): void {
    const snap = this.getActiveSnapshot(tenantId)
    const estCost = nonNegativeFinite(estimate?.costUsd)
    const estTokens = nonNegativeFinite(estimate?.tokens)
    const projectedCost = snap.costUsd + estCost
    const projectedTokens = snap.totalTokens + estTokens

    if (this.maxCostUsd !== undefined && (snap.costUsd >= this.maxCostUsd || (estCost > 0 && projectedCost > this.maxCostUsd))) {
      throw new AIBudgetExceededError({
        tenantId,
        limitType: 'cost',
        current: projectedCost,
        limit: this.maxCostUsd,
      })
    }

    if (this.maxTokens !== undefined && (snap.totalTokens >= this.maxTokens || (estTokens > 0 && projectedTokens > this.maxTokens))) {
      throw new AIBudgetExceededError({
        tenantId,
        limitType: 'tokens',
        current: projectedTokens,
        limit: this.maxTokens,
      })
    }
  }

  /**
   * Record usage for a tenant and enforce budget limits. Throws
   * {@link AIBudgetExceededError} if the updated usage exceeds configured limits.
   */
  record(entry: BudgetRecordInput): BudgetUsageSnapshot {
    const tenantId = entry.tenantId ?? this.defaultTenant
    const promptTokens = nonNegativeFinite(entry.promptTokens)
    const completionTokens = nonNegativeFinite(entry.completionTokens)
    const totalTokens = entry.totalTokens !== undefined
      ? nonNegativeFinite(entry.totalTokens)
      : (promptTokens + completionTokens)
    const costUsd = entry.costUsd !== undefined
      ? nonNegativeFinite(entry.costUsd)
      : (entry.model ? calculateCostUsd(entry.model, { promptTokens, completionTokens, totalTokens }) : 0)

    const updated = this.applyUsage({
      tenantId,
      costUsd,
      promptTokens,
      completionTokens,
      totalTokens,
    })

    if (this.maxCostUsd !== undefined && updated.costUsd > this.maxCostUsd) {
      throw new AIBudgetExceededError({
        tenantId,
        limitType: 'cost',
        current: updated.costUsd,
        limit: this.maxCostUsd,
      })
    }
    if (this.maxTokens !== undefined && updated.totalTokens > this.maxTokens) {
      throw new AIBudgetExceededError({
        tenantId,
        limitType: 'tokens',
        current: updated.totalTokens,
        limit: this.maxTokens,
      })
    }

    return updated
  }

  /** Return current window usage snapshot for a tenant. */
  usage(tenantId = this.defaultTenant): BudgetUsageSnapshot {
    return { ...this.getActiveSnapshot(tenantId) }
  }

  /** Return remaining cost & token allowance for a tenant (`null` when unlimited). */
  remaining(tenantId = this.defaultTenant): BudgetRemaining {
    const snap = this.getActiveSnapshot(tenantId)
    return {
      costUsd: this.maxCostUsd !== undefined ? Math.max(0, Math.round((this.maxCostUsd - snap.costUsd) * 1e10) / 1e10) : null,
      tokens: this.maxTokens !== undefined ? Math.max(0, this.maxTokens - snap.totalTokens) : null,
    }
  }

  /** Reset recorded usage for one tenant or all tenants. */
  reset(tenantId?: string): void {
    if (tenantId !== undefined)
      this.store.delete(tenantId)
    else
      this.store.clear()
  }

  /** Detach automatic `onUsage()` subscription. */
  dispose(): void {
    this.unregisterUsage?.()
    this.unregisterUsage = undefined
  }
}

export function createAIBudgetGuard(options: AIBudgetGuardOptions = {}): BudgetGuard {
  return new BudgetGuard(options)
}
