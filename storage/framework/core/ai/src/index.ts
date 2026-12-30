// Types
export * from './types'

// Drivers
export * from './drivers'

// Provider-neutral, config-driven client & provider fallback router
export * from './client'

// Web Standard SSE response helper for AI streams
export * from './sse'

// Multi-turn agent / tool runner
export * from './agent'

// Model pricing, cost calculation & tenant budget guard
export * from './budget'

// Semantic / prompt cache (exact hash + cosine similarity + LRU)
export * from './semantic-cache'

// Agents
export * from './agents'

// Buddy - Voice AI Code Assistant
export * from './buddy'

// Deterministic, budgeted project context for coding models and agents
export * from './context'

// Text utilities
export * from './text'

// Inline text completions: ghost text while typing
export * from './complete'

// Image generation & vision
export * from './image'

// Photo AI: uniform portrait & team avatar generation (stacksjs/stacks#847)
export * from './photo-ai'

// Text-to-speech & speech-to-text (stacksjs/stacks#306)
export * from './speech'

// Semantic search, embeddings & RAG
export * from './search'
export * from './embedding-client'
export * from './durable-retrieval'
export * from './documents'

// Personalization, sentiment & classification
export * from './personalization'

// Model Context Protocol (MCP) client & servers
export * from './mcp'
export * from './mcp-server'
export * from './mcp-server-card'
export * from './mcp-stdio'
export * from './router-mcp'
export * from './dev-mcp'

export * from './models'
export type { InferJsonSchema, JsonSchemaObject, JsonSchemaType, TypedJsonSchema } from './schema'

// AWS Bedrock utilities
export * from './utils/client-bedrock'
export * from './utils/client-bedrock-runtime'

// Cross-driver vision helpers (stacksjs/stacks#1878 A-3).
// `buildMessageWithImages(command, images)` constructs portable
// content arrays; `normalizeMessagesForProvider(messages, 'openai' | 'anthropic')`
// translates between the OpenAI image_url and Anthropic image
// source formats so apps can switch providers without rewriting.
export { buildMessageWithImages, normalizeMessagesForProvider } from './utils/vision'

// Tool round trips across drivers: `AIResult.toolCalls` in, then the
// assistant's turn and the results back out.
export { assistantTurn, toolResultsTurn } from './utils/tools'

// HTTP retry helper for 429/5xx (stacksjs/stacks#1878 A-5).
export { fetchWithRetry } from './utils/retry'
export type { RetryConfig } from './utils/retry'

// Usage tracking (stacksjs/stacks#1878 A-6). Apps install reporters
// via `onUsage(fn)`; drivers fire `recordUsage(...)` per completion.
// Default with no reporters is a no-op.
export { clearUsageReporters, listUsageReporters, onUsage, recordUsage } from './utils/usage'
export type { UsageRecord, UsageReporter } from './utils/usage'

// Token estimation + prompt-injection heuristics (stacksjs/stacks#1878 A-7).
export { estimateMessageTokens, estimateTokens, sanitizePrompt } from './utils/tokens'
export type { SanitizeResult } from './utils/tokens'

export * from './utils/model-access'

// Server-side streaming audio, isolated from browser credentials and tools.
export { connectRealtime, RealtimeError } from './realtime'
export type { RealtimeEvent, RealtimeFailure, RealtimeOptions, RealtimeSession, RealtimeSocket } from './realtime'
