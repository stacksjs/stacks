/**
 * AI Personalization Module
 *
 * Provides AI-powered personalization features including content recommendations,
 * user profiling, sentiment analysis, content classification, and summarization.
 */

import type { AIProvider, AIResult, ConfiguredAIOptions } from './types'
import { ai } from '@stacksjs/config'
import { createAIClient } from './client'

// ============================================================================
// Types
// ============================================================================

export interface UserProfile {
  id: string
  preferences: Record<string, number>
  interactions: Interaction[]
  segments: string[]
  metadata?: Record<string, unknown>
}

export interface Interaction {
  type: 'view' | 'click' | 'purchase' | 'like' | 'dislike' | 'share' | 'bookmark' | 'custom'
  itemId: string
  timestamp: number
  weight?: number
  metadata?: Record<string, unknown>
}

export interface ContentItem {
  id: string
  content: string
  category?: string
  tags?: string[]
  metadata?: Record<string, unknown>
}

export interface RecommendationOptions {
  provider?: 'anthropic' | 'openai' | 'ollama'
  model?: string
  maxTokens?: number
  temperature?: number
  limit?: number
}

export interface RecommendationResult {
  recommendations: Array<{
    itemId: string
    score: number
    reason: string
  }>
  model: string
  provider: string
}

export interface SentimentResult {
  sentiment: 'positive' | 'negative' | 'neutral' | 'mixed'
  score: number
  confidence: number
  aspects?: Array<{
    aspect: string
    sentiment: 'positive' | 'negative' | 'neutral'
    score: number
  }>
}

export interface ClassificationResult {
  label: string
  confidence: number
  allLabels: Array<{
    label: string
    confidence: number
  }>
}

export interface SummaryOptions {
  provider?: 'anthropic' | 'openai' | 'ollama'
  model?: string
  maxLength?: number
  style?: 'concise' | 'detailed' | 'bullet-points'
  language?: string
}

// ============================================================================
// Sentiment Analysis
// ============================================================================

/**
 * Analyze the sentiment of text using AI. Throws when the model gives no
 * usable answer, rather than reporting a sentiment it did not find.
 */
export async function analyzeSentiment(
  text: string,
  options: {
    provider?: 'anthropic' | 'openai' | 'ollama'
    model?: string
    aspects?: string[]
  } = {},
): Promise<SentimentResult> {
  const { provider = 'anthropic', aspects } = options

  const aspectInstruction = aspects
    ? `\nAlso analyze sentiment for these specific aspects: ${aspects.join(', ')}`
    : ''

  const systemPrompt = `You are a sentiment analysis expert. Analyze the sentiment of the given text: the overall sentiment, a score from -1.0 (negative) to 1.0 (positive), and your confidence from 0.0 to 1.0.${aspectInstruction}`

  const { data } = await askForObject<SentimentResult>(provider, systemPrompt, text, objectSchema({
    sentiment: { type: 'string', enum: ['positive', 'negative', 'neutral', 'mixed'] },
    score: { type: 'number', minimum: -1, maximum: 1 },
    confidence: CONFIDENCE,
    ...(aspects
      ? {
          aspects: {
            type: 'array',
            items: objectSchema({
              aspect: { type: 'string' },
              sentiment: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
              score: { type: 'number', minimum: -1, maximum: 1 },
            }),
          },
        }
      : {}),
  }), options.model)
  return data
}

// ============================================================================
// Text Classification
// ============================================================================

/**
 * Classify text into one of the provided labels. Throws when the model gives
 * no usable answer, rather than picking a label for it.
 */
export async function classifyText(
  text: string,
  labels: string[],
  options: {
    provider?: 'anthropic' | 'openai' | 'ollama'
    model?: string
    multiLabel?: boolean
  } = {},
): Promise<ClassificationResult> {
  const { provider = 'anthropic', multiLabel = false } = options
  if (labels.length === 0)
    throw new Error('classifyText() needs at least one label.')

  const systemPrompt = `You are a text classification expert. Classify the given text into ${multiLabel ? 'one or more of' : 'exactly one of'} these categories: ${labels.join(', ')}.

Give the primary label and your confidence in it. Include ALL provided labels in allLabels with their confidence scores from 0.0 to 1.0, sorted by confidence descending.`

  const label = { type: 'string', enum: [...new Set(labels)] }
  const { data } = await askForObject<ClassificationResult>(provider, systemPrompt, text, objectSchema({
    label,
    confidence: CONFIDENCE,
    allLabels: { type: 'array', items: objectSchema({ label, confidence: CONFIDENCE }) },
  }), options.model)
  return data
}

// ============================================================================
// Smart Summarization
// ============================================================================

/**
 * Generate an intelligent summary of text.
 *
 * Not exported as a bare top-level identifier because `text.ts` already
 * exposes `summarize`, and `index.ts` re-exports both via `export *`.
 * Reach this multi-provider variant through the `personalization`
 * namespace export below: `personalization.summarize(...)`.
 */
async function summarize(
  text: string,
  options: SummaryOptions = {},
): Promise<AIResult> {
  const {
    provider = 'anthropic',
    style = 'concise',
    maxLength,
    language,
  } = options

  let styleInstruction: string

  switch (style) {
    case 'bullet-points':
      styleInstruction = 'Use bullet points to organize the key points.'
      break
    case 'detailed':
      styleInstruction = 'Provide a detailed summary covering all major points.'
      break
    default:
      styleInstruction = 'Be concise and focus on the most important points.'
  }

  const lengthInstruction = maxLength ? ` Keep the summary under ${maxLength} words.` : ''
  const languageInstruction = language ? ` Write the summary in ${language}.` : ''

  const systemPrompt = `You are an expert summarizer. ${styleInstruction}${lengthInstruction}${languageInstruction}`

  return callProvider(provider, systemPrompt, `Summarize the following text:\n\n${text}`, options.model)
}

// ============================================================================
// Content Recommendations
// ============================================================================

/**
 * Generate personalized content recommendations based on user profile and
 * available items. Only items that were offered are returned. Throws when the
 * model gives no usable answer; an empty list means it recommended nothing.
 */
export async function recommend(
  profile: UserProfile,
  items: ContentItem[],
  options: RecommendationOptions = {},
): Promise<RecommendationResult> {
  const { provider = 'anthropic', limit = 5 } = options

  const profileSummary = buildProfileSummary(profile)
  const itemsList = items.map(item =>
    `ID: ${item.id} | Category: ${item.category || 'none'} | Tags: ${item.tags?.join(', ') || 'none'} | Content: ${item.content.slice(0, 200)}`,
  ).join('\n')

  const systemPrompt = `You are a recommendation engine. Based on the user profile, recommend the most relevant items, each with its ID, a relevance score from 0.0 to 1.0 and a brief reason. Return at most ${limit} recommendations, sorted by relevance score descending.`

  const prompt = `User Profile:\n${profileSummary}\n\nAvailable Items:\n${itemsList}`
  const { data, result } = await askForObject<Pick<RecommendationResult, 'recommendations'>>(provider, systemPrompt, prompt, objectSchema({
    recommendations: {
      type: 'array',
      items: objectSchema({ itemId: { type: 'string' }, score: CONFIDENCE, reason: { type: 'string' } }),
    },
  }), options.model)

  const offered = new Set(items.map(item => item.id))
  return {
    recommendations: data.recommendations.filter(item => offered.has(item.itemId)).slice(0, limit),
    model: result.model,
    provider,
  }
}

function buildProfileSummary(profile: UserProfile): string {
  const topPreferences = Object.entries(profile.preferences)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 10)
    .map(([key, value]) => `${key}: ${value.toFixed(2)}`)
    .join(', ')

  const recentInteractions = [...profile.interactions]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 10)
    .map(i => `${i.type} on ${i.itemId}`)
    .join(', ')

  return `Segments: ${profile.segments.join(', ')}
Top Preferences: ${topPreferences || 'none'}
Recent Interactions: ${recentInteractions || 'none'}`
}

// ============================================================================
// User Profile Building
// ============================================================================

const FORBIDDEN_PREF_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Create a new empty user profile.
 */
export function createProfile(id: string, segments: string[] = []): UserProfile {
  return {
    id,
    preferences: Object.create(null) as Record<string, number>,
    interactions: [],
    segments,
  }
}

/**
 * Record a user interaction and update preferences.
 */
export function recordInteraction(profile: UserProfile, interaction: Interaction): UserProfile {
  profile.interactions.push(interaction)

  // Update preference weights based on interaction type
  const weights: Record<string, number> = {
    view: 0.1,
    click: 0.3,
    like: 0.5,
    share: 0.6,
    bookmark: 0.7,
    purchase: 1.0,
    dislike: -0.5,
    custom: interaction.weight || 0.3,
  }

  const weight = Object.hasOwn(weights, interaction.type) ? weights[interaction.type]! : 0.1
  const key = interaction.itemId

  if (!FORBIDDEN_PREF_KEYS.has(key)) {
    const current = Object.hasOwn(profile.preferences, key) ? profile.preferences[key]! : 0
    profile.preferences[key] = current + weight
  }

  return profile
}

/**
 * Extract keywords/topics from user interactions using AI. A profile with no
 * known interactions answers with its segments; a model that gives no usable
 * answer throws.
 */
export async function extractUserInterests(
  profile: UserProfile,
  items: ContentItem[],
  options: { provider?: 'anthropic' | 'openai' | 'ollama'; model?: string } = {},
): Promise<string[]> {
  const { provider = 'anthropic' } = options

  const interactedItemIds = new Set(profile.interactions.map(i => i.itemId))
  const interactedItems = items.filter(item => interactedItemIds.has(item.id))

  if (interactedItems.length === 0) return profile.segments

  const contentSample = interactedItems
    .slice(0, 20)
    .map(item => item.content.slice(0, 200))
    .join('\n---\n')

  const systemPrompt = `Extract the main interests/topics from the user's interaction history, e.g. "technology", "cooking", "travel". Maximum 10 interests.`

  const { data } = await askForObject<{ interests: string[] }>(provider, systemPrompt, contentSample, objectSchema({
    interests: { type: 'array', items: { type: 'string' } },
  }), options.model)
  return data.interests.slice(0, 10)
}

// ============================================================================
// Provider Helper
// ============================================================================

const CONFIDENCE = { type: 'number', minimum: 0, maximum: 1 }

/** An object whose every property has to be there and no other may. */
function objectSchema(properties: Record<string, unknown>): Record<string, unknown> {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

/** The application's configured driver, so keys, usage reports and retries work as everywhere else. */
function clientFor(provider: AIProvider): ReturnType<typeof createAIClient> {
  return createAIClient((ai ?? {}) as ConfiguredAIOptions, provider)
}

function askForObject<T>(provider: AIProvider, system: string, content: string, schema: Record<string, unknown>, model?: string): Promise<{ data: T, result: AIResult }> {
  return clientFor(provider).generateObject<T>([{ role: 'user', content }], schema, { system, maxTokens: 4096, ...(model ? { model } : {}) })
}

function callProvider(provider: AIProvider, system: string, content: string, model?: string): Promise<AIResult> {
  return clientFor(provider).generate([{ role: 'user', content }], { system, maxTokens: 4096, ...(model ? { model } : {}) })
}

// ============================================================================
// Exports
// ============================================================================

export interface AIPersonalizationFacade {
  analyzeSentiment: typeof analyzeSentiment
  classifyText: typeof classifyText
  summarize: typeof summarize
  recommend: typeof recommend
  createProfile: typeof createProfile
  recordInteraction: typeof recordInteraction
  extractUserInterests: typeof extractUserInterests
}

export const personalization: AIPersonalizationFacade = {
  analyzeSentiment,
  classifyText,
  summarize,
  recommend,
  createProfile,
  recordInteraction,
  extractUserInterests,
}
