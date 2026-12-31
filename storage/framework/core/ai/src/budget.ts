/**
 * AI Model Pricing, Cost Calculation & Per-Tenant Budget Guard.
 */
import type { AIModelName, ModelPricingRate } from './models'
import type { AIProvider } from './types'
import type { UsageRecord } from './utils/usage'
import process from 'node:process'
import { ANTHROPIC_MODEL_PRICING } from './models'
import { onUsage } from './utils/usage'

export type { ModelPricingRate } from './models'

/**
 * Built-in USD per-million-token pricing table for major Anthropic, OpenAI, and
 * AWS Bedrock models. Call {@link registerModelPricing} to add or override rates.
 */
export const MODEL_PRICING: Record<string, ModelPricingRate> = {
  // Anthropic Claude (sourced from models.ts so every Claude id stays centralized)
  ...ANTHROPIC_MODEL_PRICING,

  // OpenAI
  'gpt-5': { inputPerMillion: 1.25, outputPerMillion: 10 },
  'gpt-5-mini': { inputPerMillion: 0.25, outputPerMillion: 2 },
  'gpt-5-nano': { inputPerMillion: 0.05, outputPerMillion: 0.4 },
  'gpt-5.4-mini': { inputPerMillion: 0.75, outputPerMillion: 4.5 },
  'gpt-5.4-nano': { inputPerMillion: 0.2, outputPerMillion: 1.25 },
  'gpt-4.1': { inputPerMillion: 2, outputPerMillion: 8 },
  'gpt-4.1-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  'gpt-4.1-nano': { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gpt-4-turbo': { inputPerMillion: 10, outputPerMillion: 30 },
  'o1': { inputPerMillion: 15, outputPerMillion: 60 },
  // Named, because the prefix match priced them as `o1` / `o3`: o3-pro ten
  // times too cheap and o1-pro ten times, so a budget let that spend through.
  'o1-pro': { inputPerMillion: 150, outputPerMillion: 600 },
  'o1-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4 },
  'o3': { inputPerMillion: 2, outputPerMillion: 8 },
  'o3-pro': { inputPerMillion: 20, outputPerMillion: 80 },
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
export function registerModelPricing(model: AIModelName, rates: ModelPricingRate): void {
  if (!model || !model.trim())
    throw new Error('Model name is required to register pricing')

  if (
    !rates
    || typeof rates.inputPerMillion !== 'number'
    || !Number.isFinite(rates.inputPerMillion)
    || rates.inputPerMillion < 0
    || typeof rates.outputPerMillion !== 'number'
    || !Number.isFinite(rates.outputPerMillion)
    || rates.outputPerMillion < 0
  ) {
    throw new RangeError('Model pricing rates must be finite non-negative numbers')
  }

  const long = rates.longPrompt
  if (long && ![long.overTokens, long.inputPerMillion, long.outputPerMillion].every(value => Number.isFinite(value) && value >= 0))
    throw new RangeError('Long-prompt pricing must be finite non-negative numbers')

  customPricing.set(model.trim().toLowerCase(), {
    inputPerMillion: rates.inputPerMillion,
    outputPerMillion: rates.outputPerMillion,
    ...(long ? { longPrompt: { ...long } } : {}),
  })
}

function normalizeModelLookup(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:global|us|us-gov|eu|apac|jp|au|ca)\./, '')
}

/**
 * What may follow a built-in name and still be the same model: a snapshot
 * date, a Bedrock version, or an alias. Anything else names another model,
 * and pricing `gpt-5-pro` as `gpt-5` would be a guess.
 */
const SAME_MODEL_SUFFIX = /^(?:[-@]\d{4,}.*|-v\d.*|:.*|-latest|-preview)$/

/**
 * Look up pricing rates for a model id. Checks custom registrations first,
 * then exact built-in entries, then Bedrock-prefix-stripped names, then
 * longest prefix matches (e.g. dated model snapshots like `gpt-4o-2024-08-06`).
 */
export function getModelPricing(model: AIModelName): ModelPricingRate | undefined {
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

  let bestMatch: { length: number, rate: ModelPricingRate } | undefined
  const consider = (key: string, rate: ModelPricingRate, accepts: (suffix: string) => boolean): void => {
    const matches = [normalized, withoutProvider].some(name => name.startsWith(key) && accepts(name.slice(key.length)))
    if (matches && (!bestMatch || key.length > bestMatch.length))
      bestMatch = { length: key.length, rate }
  }
  // A name the application registered covers everything under it.
  for (const [key, rate] of customPricing)
    consider(key, rate, suffix => suffix === '' || suffix.startsWith('-') || suffix.startsWith(':'))
  for (const [key, rate] of Object.entries(MODEL_PRICING))
    consider(key, rate, suffix => suffix === '' || SAME_MODEL_SUFFIX.test(suffix))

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
 * the model has no known pricing entry (e.g. local Ollama models), so check
 * {@link getModelPricing} first where an unknown price must not pass as free.
 */
export function calculateCostUsd(model: AIModelName, usage: TokenUsageInput): number {
  const rates = getModelPricing(model)
  if (!rates)
    return 0

  const promptTokens = nonNegativeFinite(usage.promptTokens)
  const completionTokens = nonNegativeFinite(usage.completionTokens)
  const total = nonNegativeFinite(usage.totalTokens)
  // If both sides are missing, preserve the total-only input rate.
  const effectivePrompt = promptTokens || Math.max(0, total - completionTokens)
  const effectiveCompletion = completionTokens || Math.max(0, total - effectivePrompt)

  const { inputPerMillion, outputPerMillion } = rates.longPrompt && effectivePrompt > rates.longPrompt.overTokens
    ? rates.longPrompt
    : rates
  const cost = (effectivePrompt / 1_000_000) * inputPerMillion
    + (effectiveCompletion / 1_000_000) * outputPerMillion
  return Math.round(cost * 1e10) / 1e10
}

export type AIBudgetLimitType = 'cost' | 'tokens'

export type UnpricedModelPolicy = 'error' | 'warn' | 'allow'

export interface BudgetEstimate {
  costUsd?: number
  tokens?: number
}

export class AIBudgetExceededError extends Error {
  readonly tenantId: string
  readonly limitType: AIBudgetLimitType
  readonly current: number
  readonly limit: number

  constructor(params: { tenantId: string, limitType: AIBudgetLimitType, current: number, limit: number }) {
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

/** A cost limit cannot be kept, because a model that was used has no known price. */
export class AIUnpricedModelError extends Error {
  readonly tenantId: string
  readonly models: string[]

  constructor(params: { tenantId: string, models: string[] }) {
    const names = params.models.map(model => `"${model}"`).join(', ')
    super(
      `The AI cost budget for "${params.tenantId}" cannot be enforced: ${names} has no known price. `
      + `Call registerModelPricing('${params.models[0]}', { inputPerMillion, outputPerMillion }), `
      + `or pass unpricedModels: 'allow' to leave such models out of the budget.`,
    )
    this.name = 'AIUnpricedModelError'
    this.tenantId = params.tenantId
    this.models = params.models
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
  /** Tokens used on models without a known price, which `costUsd` leaves out until one is registered. */
  unpriced?: Record<string, { promptTokens: number, completionTokens: number }>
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
  /**
   * What a model without a known price does to a `maxCostUsd` budget. Its cost
   * is unknown, not zero, so by default (`'error'`) the budget stops the tenant
   * until `registerModelPricing()` names the price. `'warn'` logs it once and
   * `'allow'` ignores it. Models run by Ollama are free and never count.
   */
  unpricedModels?: UnpricedModelPolicy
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
  /** Maximum number of tenant entries retained by the default in-memory store. Default: 10,000. */
  maxTenants?: number
  /** Clock function for deterministic testing. Default: `Date.now`. */
  now?: () => number
}

export interface BudgetReservation {
  readonly id: string
  readonly tenantId: string
  readonly costUsd: number
  readonly tokens: number
  /** Release this in-flight reservation (idempotent). */
  release: () => void
}

export interface BudgetRecordInput {
  tenantId?: string
  /** Set to `'ollama'` for a model that runs locally and costs nothing. */
  // eslint-disable-next-line ts/no-empty-object-type
  provider?: AIProvider | (string & {})
  model?: AIModelName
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
  private readonly unpricedModels: 'error' | 'warn' | 'allow'
  private readonly warnedModels = new Set<string>()
  private readonly windowMs?: number
  private readonly maxTenants: number
  private readonly store: BudgetStore
  private readonly defaultTenant: string
  private readonly resolveTenant: (record: UsageRecord) => string | undefined
  private readonly now: () => number
  private readonly reservations = new Map<string, { tenantId: string, costUsd: number, tokens: number, createdAt?: number }>()
  private readonly reservedByTenant = new Map<string, { costUsd: number, tokens: number }>()
  private nextReservationSeq = 0
  private unregisterUsage?: () => void

  constructor(options: AIBudgetGuardOptions = {}) {
    if (options.maxCostUsd !== undefined && (typeof options.maxCostUsd !== 'number' || !Number.isFinite(options.maxCostUsd) || options.maxCostUsd < 0))
      throw new RangeError('maxCostUsd must be a finite non-negative number')
    if (options.maxTokens !== undefined && (typeof options.maxTokens !== 'number' || !Number.isFinite(options.maxTokens) || options.maxTokens < 0))
      throw new RangeError('maxTokens must be a finite non-negative number')
    if (options.windowMs !== undefined && (typeof options.windowMs !== 'number' || !Number.isFinite(options.windowMs) || options.windowMs <= 0))
      throw new RangeError('windowMs must be a finite positive number')
    if (options.maxTenants !== undefined && (typeof options.maxTenants !== 'number' || !Number.isFinite(options.maxTenants) || options.maxTenants < 1))
      throw new RangeError('maxTenants must be a finite number >= 1')

    this.maxCostUsd = options.maxCostUsd
    this.maxTokens = options.maxTokens
    this.unpricedModels = options.unpricedModels ?? 'error'
    this.windowMs = options.windowMs
    this.maxTenants = options.maxTenants !== undefined ? Math.floor(options.maxTenants) : 10_000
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
      const maxTenants = this.maxTenants
      const evictOverflow = (): void => {
        if (map.size <= maxTenants)
          return

        if (this.windowMs !== undefined) {
          const ts = this.now()

          for (const [key, snap] of map.entries()) {
            if (ts - snap.windowStartedAt >= this.windowMs)
              map.delete(key)
          }
        }

        while (map.size > maxTenants) {
          // Prefer evicting zero-spend / idle tenants first so active tenants cannot
          // have their accumulated spend reset by a flood of distinct tenant IDs.
          let victim: string | undefined

          for (const [k, snap] of map.entries()) {
            if (snap.costUsd === 0 && snap.totalTokens === 0) {
              victim = k
              break
            }
          }

          if (victim === undefined)
            victim = map.keys().next().value
          if (victim === undefined)
            break

          map.delete(victim)
        }
      }
      this.store = {
        get: (key) => {
          const val = map.get(key)

          if (val !== undefined) {
            // Refresh LRU recency
            map.delete(key)
            map.set(key, val)
          }

          return val
        },
        set: (key, val) => {
          map.delete(key)
          map.set(key, val)
          evictOverflow()
        },
        delete: (key) => { map.delete(key) },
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
          unpricedModel: this.unpricedModel(record.model, record.provider),
        })
      })
    }
  }

  /** The model's name when a cost budget cannot price it. */
  private unpricedModel(model: string | undefined, provider: string | undefined): string | undefined {
    if (this.maxCostUsd === undefined || this.unpricedModels === 'allow' || !model || provider === 'ollama' || getModelPricing(model))
      return undefined
    if (this.unpricedModels === 'error')
      return model

    if (!this.warnedModels.has(model)) {
      this.warnedModels.add(model)
      process.emitWarning(`"${model}" has no known price, so the AI cost budget does not count it. Call registerModelPricing() to include it.`)
    }

    return undefined
  }

  private assertPriced(tenantId: string, snapshot: BudgetUsageSnapshot): void {
    const models = Object.keys(snapshot.unpriced ?? {})
    if (this.maxCostUsd !== undefined && this.unpricedModels === 'error' && models.length > 0)
      throw new AIUnpricedModelError({ tenantId, models })
  }

  /** Add what was used before its price was registered. */
  private settleUnpriced(snapshot: BudgetUsageSnapshot): BudgetUsageSnapshot {
    const entries = Object.entries(snapshot.unpriced ?? {})
    const priced = entries.filter(([model]) => getModelPricing(model))
    if (priced.length === 0)
      return snapshot

    const { unpriced: _settled, ...rest } = snapshot
    const waiting = entries.filter(([model]) => !getModelPricing(model))
    const settled: BudgetUsageSnapshot = {
      ...rest,
      costUsd: Math.round((nonNegativeFinite(snapshot.costUsd) + priced.reduce((sum, [model, tokens]) => sum + calculateCostUsd(model, tokens), 0)) * 1e10) / 1e10,
      ...(waiting.length > 0 ? { unpriced: Object.fromEntries(waiting) } : {}),
    }
    this.store.set(snapshot.tenantId, settled)
    return settled
  }

  private getReservedTotals(tenantId: string): { costUsd: number, tokens: number } {
    this.pruneExpiredReservations()
    return this.reservedByTenant.get(tenantId) ?? { costUsd: 0, tokens: 0 }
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

    return this.settleUnpriced(existing)
  }

  private applyUsage(entry: {
    tenantId: string
    costUsd: number
    promptTokens: number
    completionTokens: number
    totalTokens: number
    unpricedModel?: string
  }): BudgetUsageSnapshot {
    const current = this.getActiveSnapshot(entry.tenantId)
    const safeCost = nonNegativeFinite(entry.costUsd)
    const safePrompt = nonNegativeFinite(entry.promptTokens)
    const safeCompletion = nonNegativeFinite(entry.completionTokens)
    const safeTotal = Math.max(nonNegativeFinite(entry.totalTokens), safePrompt + safeCompletion)

    const baseCost = nonNegativeFinite(current.costUsd)
    const basePrompt = nonNegativeFinite(current.promptTokens)
    const baseCompletion = nonNegativeFinite(current.completionTokens)
    const baseTotal = nonNegativeFinite(current.totalTokens)
    const baseRequests = nonNegativeFinite(current.requests)

    const unpriced = { ...current.unpriced }

    if (entry.unpricedModel) {
      const before = unpriced[entry.unpricedModel]
      unpriced[entry.unpricedModel] = {
        // A total with no split counts as input, as calculateCostUsd() does.
        promptTokens: (before?.promptTokens ?? 0) + safeTotal - safeCompletion,
        completionTokens: (before?.completionTokens ?? 0) + safeCompletion,
      }
    }

    const updated: BudgetUsageSnapshot = {
      tenantId: entry.tenantId,
      costUsd: Math.round((baseCost + safeCost) * 1e10) / 1e10,
      promptTokens: basePrompt + safePrompt,
      completionTokens: baseCompletion + safeCompletion,
      totalTokens: baseTotal + safeTotal,
      requests: baseRequests + 1,
      windowStartedAt: current.windowStartedAt,
      ...(Object.keys(unpriced).length > 0 ? { unpriced } : {}),
    }
    this.store.set(entry.tenantId, updated)
    return updated
  }

  private pruneExpiredReservations(): void {
    const cutoff = this.now() - 5 * 60_000

    for (const [id, res] of this.reservations.entries()) {
      if (res.createdAt !== undefined && res.createdAt < cutoff) {
        this.release(id)
      }
    }
  }

  /**
   * Assert that `tenantId` is within budget (accounting for active in-flight
   * reservations and an optional upcoming estimate). Throws
   * {@link AIBudgetExceededError} if over limit, and
   * {@link AIUnpricedModelError} if a cost limit cannot be worked out.
   */
  check(tenantId: string = this.defaultTenant, estimate?: BudgetEstimate): void {
    const snap = this.getActiveSnapshot(tenantId)
    this.assertPriced(tenantId, snap)
    const reserved = this.getReservedTotals(tenantId)
    const estCost = nonNegativeFinite(estimate?.costUsd)
    const estTokens = nonNegativeFinite(estimate?.tokens)
    const committedCost = Math.round((snap.costUsd + reserved.costUsd) * 1e10) / 1e10
    const committedTokens = snap.totalTokens + reserved.tokens
    const projectedCost = Math.round((committedCost + estCost) * 1e10) / 1e10
    const projectedTokens = committedTokens + estTokens

    if (this.maxCostUsd !== undefined && (committedCost >= this.maxCostUsd || (estCost > 0 && projectedCost > this.maxCostUsd))) {
      throw new AIBudgetExceededError({
        tenantId,
        limitType: 'cost',
        current: projectedCost,
        limit: this.maxCostUsd,
      })
    }

    if (this.maxTokens !== undefined && (committedTokens >= this.maxTokens || (estTokens > 0 && projectedTokens > this.maxTokens))) {
      throw new AIBudgetExceededError({
        tenantId,
        limitType: 'tokens',
        current: projectedTokens,
        limit: this.maxTokens,
      })
    }
  }

  /**
   * Atomically check and reserve budget for an in-flight request so concurrent
   * callers cannot bypass limits before actual usage is recorded. Always call
   * `reservation.release()` (or `guard.release(reservation)`) in a `finally` block.
   */
  reserve(tenantId: string = this.defaultTenant, estimate: BudgetEstimate = {}): BudgetReservation {
    this.check(tenantId, estimate)
    const costUsd = nonNegativeFinite(estimate.costUsd)
    const tokens = nonNegativeFinite(estimate.tokens)
    const id = `res_${++this.nextReservationSeq}`

    this.reservations.set(id, { tenantId, costUsd, tokens, createdAt: this.now() })
    const prev = this.reservedByTenant.get(tenantId) ?? { costUsd: 0, tokens: 0 }
    this.reservedByTenant.set(tenantId, {
      costUsd: Math.round((prev.costUsd + costUsd) * 1e10) / 1e10,
      tokens: prev.tokens + tokens,
    })

    return {
      id,
      tenantId,
      costUsd,
      tokens,
      release: () => {
        this.release(id)
      },
    }
  }

  /** Release an active in-flight reservation by id or handle (idempotent). */
  release(reservationOrId: string | BudgetReservation): boolean {
    const id = typeof reservationOrId === 'string' ? reservationOrId : reservationOrId.id
    const existing = this.reservations.get(id)
    if (!existing)
      return false

    this.reservations.delete(id)

    const prev = this.reservedByTenant.get(existing.tenantId)

    if (prev) {
      const nextCost = Math.max(0, Math.round((prev.costUsd - existing.costUsd) * 1e10) / 1e10)
      const nextTokens = Math.max(0, prev.tokens - existing.tokens)
      if (nextCost === 0 && nextTokens === 0)
        this.reservedByTenant.delete(existing.tenantId)
      else
        this.reservedByTenant.set(existing.tenantId, { costUsd: nextCost, tokens: nextTokens })
    }

    return true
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
      unpricedModel: entry.costUsd === undefined ? this.unpricedModel(entry.model, entry.provider) : undefined,
    })
    this.assertPriced(tenantId, updated)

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

    return { ...updated }
  }

  /** Return current window usage snapshot for a tenant. */
  usage(tenantId: string = this.defaultTenant): BudgetUsageSnapshot {
    return { ...this.getActiveSnapshot(tenantId) }
  }

  /** Return remaining cost & token allowance for a tenant (`null` when unlimited). */
  remaining(tenantId: string = this.defaultTenant): BudgetRemaining {
    const snap = this.getActiveSnapshot(tenantId)
    const reserved = this.getReservedTotals(tenantId)
    return {
      costUsd: this.maxCostUsd !== undefined ? Math.max(0, Math.round((this.maxCostUsd - snap.costUsd - reserved.costUsd) * 1e10) / 1e10) : null,
      tokens: this.maxTokens !== undefined ? Math.max(0, this.maxTokens - snap.totalTokens - reserved.tokens) : null,
    }
  }

  /** Reset recorded usage and active reservations for one tenant or all tenants. */
  reset(tenantId?: string): void {
    if (tenantId !== undefined) {
      this.store.delete(tenantId)
      this.reservedByTenant.delete(tenantId)

      for (const [id, res] of this.reservations.entries()) {
        if (res.tenantId === tenantId)
          this.reservations.delete(id)
      }
    }
    else {
      this.store.clear()
      this.reservations.clear()
      this.reservedByTenant.clear()
    }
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
