import { describe, expect, test } from 'bun:test'
import { AIBudgetExceededError, AIUnpricedModelError, calculateCostUsd, createAIBudgetGuard, getModelPricing, registerModelPricing } from '../src/budget'
import { DEFAULT_ANTHROPIC_FAST_MODEL, DEFAULT_ANTHROPIC_MODEL } from '../src/models'
import { recordUsage } from '../src/utils/usage'

function use(model: string, provider = 'openai'): void {
  recordUsage({ provider, model, promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000, durationMs: 1, timestamp: 1 })
}

describe('a cost budget and a model without a known price', () => {
  test('stops until the price is registered, then counts what was used', () => {
    const guard = createAIBudgetGuard({ maxCostUsd: 5 })
    try {
      guard.check()
      use('mystery-1')
      expect(() => guard.check()).toThrow(AIUnpricedModelError)
      expect(() => guard.reserve()).toThrow('registerModelPricing(\'mystery-1\'')

      registerModelPricing('mystery-1', { inputPerMillion: 4, outputPerMillion: 8 })
      guard.check()
      expect(guard.usage().costUsd).toBe(4)
      use('mystery-1')
      expect(() => guard.check()).toThrow(AIBudgetExceededError)
      expect(guard.usage().costUsd).toBe(8)
    }
    finally {
      guard.dispose()
    }
  })

  test('record() keeps the usage and throws', () => {
    const guard = createAIBudgetGuard({ maxCostUsd: 5, autoTrack: false })
    expect(() => guard.record({ model: 'mystery-2', promptTokens: 10 })).toThrow(AIUnpricedModelError)
    expect(guard.usage().totalTokens).toBe(10)
    guard.reset()
    expect(guard.record({ model: 'mystery-2', promptTokens: 10, costUsd: 1 }).costUsd).toBe(1)
  })

  test('is not stopped by local models, by choice, or without a cost limit', () => {
    const local = createAIBudgetGuard({ maxCostUsd: 5 })
    const allowed = createAIBudgetGuard({ maxCostUsd: 5, unpricedModels: 'allow' })
    const tokens = createAIBudgetGuard({ maxTokens: 5_000_000 })
    try {
      use('llama3.2', 'ollama')
      local.check()
      use('mystery-3')
      allowed.check()
      tokens.check()
    }
    finally {
      for (const guard of [local, allowed, tokens]) guard.dispose()
    }
  })

  test('forgets it when the window ends', () => {
    let now = 0
    const guard = createAIBudgetGuard({ maxCostUsd: 5, windowMs: 100, now: () => now, autoTrack: false })
    expect(() => guard.record({ model: 'mystery-4', promptTokens: 1 })).toThrow()
    now = 100
    guard.check()
  })
})

describe('model prices', () => {
  test('cover the default models at their current rates', () => {
    expect(getModelPricing(DEFAULT_ANTHROPIC_MODEL)).toEqual({ inputPerMillion: 2, outputPerMillion: 10 })
    expect(getModelPricing(DEFAULT_ANTHROPIC_FAST_MODEL)).toEqual({ inputPerMillion: 1, outputPerMillion: 5 })
    expect(getModelPricing('claude-opus-5-6')).toEqual({ inputPerMillion: 4, outputPerMillion: 20 })
  })

  test('are not borrowed from a different model with a similar name', () => {
    expect(getModelPricing('claude-opus-4-9')).toBeUndefined()
    expect(getModelPricing('gpt-5-pro')).toBeUndefined()
    expect(getModelPricing('gpt-4o-2024-08-06')).toBeDefined()
    expect(getModelPricing('claude-sonnet-4-20250514')?.inputPerMillion).toBe(3)
  })

  test('follow the length of the prompt where the model is priced by it', () => {
    expect(calculateCostUsd('claude-haiku-5-5', { promptTokens: 100_000, completionTokens: 0 })).toBe(0.01)
    expect(calculateCostUsd('claude-haiku-5-5', { promptTokens: 200_000, completionTokens: 100_000 })).toBe(0.35)
  })
})
