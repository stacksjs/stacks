/**
 * AI Search Module
 *
 * Embedding-based semantic search, vector similarity, and RAG (Retrieval-Augmented Generation).
 * Supports OpenAI and Ollama embedding models.
 */

import type { AIResult, ConfiguredAIOptions } from './types'
import { anthropicApiVersion } from './drivers/anthropic'
import { orderedEmbeddings } from './drivers/openai'
import { DEFAULT_ANTHROPIC_MODEL } from './models'
import { anthropicText, openaiLimits, samplingFor } from './utils/request-shape'
import { fetchWithRetry } from './utils/retry'
import { recordUsage } from './utils/usage'

// ============================================================================
// Types
// ============================================================================

export interface EmbeddingOptions {
  provider?: 'openai' | 'ollama'
  model?: string
  apiKey?: string
  baseUrl?: string
  host?: string
  config?: ConfiguredAIOptions
  maxRetries?: number
  signal?: AbortSignal
  usageMetadata?: Record<string, unknown>
}

export interface SearchDocument {
  id: string
  content: string
  metadata?: Record<string, unknown>
}

export interface IndexedDocument extends SearchDocument {
  embedding: number[]
}

export interface SearchResult {
  document: SearchDocument
  score: number
  rank: number
}

export interface RAGOptions {
  provider?: 'anthropic' | 'openai' | 'ollama'
  embeddingProvider?: 'openai' | 'ollama'
  embeddingModel?: string
  model?: string
  maxTokens?: number
  temperature?: number
  topK?: number
  systemPrompt?: string
  apiKey?: string
  baseUrl?: string
  host?: string
  anthropicVersion?: string
  config?: ConfiguredAIOptions
  maxRetries?: number
  signal?: AbortSignal
  usageMetadata?: Record<string, unknown>
}

export interface RAGResult extends AIResult {
  sources: SearchResult[]
}

async function resolveAIConfig(override?: ConfiguredAIOptions): Promise<ConfiguredAIOptions> {
  if (override)
    return override

  try {
    const mod = await import('@stacksjs/config')
    return (mod.ai ?? {}) as ConfiguredAIOptions
  }
  catch {
    return {}
  }
}

// ============================================================================
// Embeddings
// ============================================================================

/**
 * Generate embeddings for text input.
 */
// eslint-disable-next-line pickier/no-unused-vars
export function createEmbedding(input: string, options?: EmbeddingOptions): Promise<number[]>
// eslint-disable-next-line pickier/no-unused-vars
export function createEmbedding(input: string[], options?: EmbeddingOptions): Promise<number[][]>
export async function createEmbedding(
  input: string | string[],
  options: EmbeddingOptions = {},
): Promise<number[] | number[][]> {
  const aiConfig = await resolveAIConfig(options.config)
  const provider = options.provider ?? aiConfig.search?.embeddingProvider ?? 'openai'

  if (provider === 'openai') {
    const model = options.model || aiConfig.drivers?.openai?.embeddingModel || aiConfig.search?.embeddingModel || 'text-embedding-3-small'
    return createEmbeddingOpenAI(input, model, options, aiConfig)
  }

  if (provider === 'ollama') {
    const model = options.model || aiConfig.drivers?.ollama?.embeddingModel || aiConfig.search?.embeddingModel || 'nomic-embed-text'
    return createEmbeddingOllama(input, model, options, aiConfig)
  }

  throw new Error(`Embedding provider not supported: ${provider}`)
}

async function createEmbeddingOpenAI(
  input: string | string[],
  model: string,
  options: EmbeddingOptions,
  aiConfig: ConfiguredAIOptions,
): Promise<number[] | number[][]> {
  const driver = aiConfig.drivers?.openai
  const apiKey = options.apiKey || driver?.apiKey || process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error('OPENAI_API_KEY environment variable or config.ai.drivers.openai.apiKey is required for embeddings.')

  const baseUrl = (options.baseUrl || driver?.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')
  const startedAt = Date.now()
  const response = await fetchWithRetry(`${baseUrl}/embeddings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, input }),
    ...(options.signal ? { signal: options.signal } : {}),
  }, options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`OpenAI Embeddings API error: ${error}`)
  }

  const data = (await response.json()) as {
    data: Array<{ index?: number, embedding: number[] }>
    model?: string
    usage?: { prompt_tokens?: number, total_tokens?: number }
  }

  const promptTokens = data.usage?.prompt_tokens ?? 0
  const totalTokens = data.usage?.total_tokens ?? promptTokens
  recordUsage({
    provider: 'openai',
    model: data.model || model,
    promptTokens,
    completionTokens: 0,
    totalTokens,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    metadata: { feature: 'embedding', ...options.usageMetadata },
  })

  if (Array.isArray(input)) {
    return orderedEmbeddings(data.data, input.length)
  }

  const first = data.data[0]
  if (!first) throw new Error('OpenAI Embeddings API returned no embedding')

  return first.embedding
}

async function createEmbeddingOllama(
  input: string | string[],
  model: string,
  options: EmbeddingOptions,
  aiConfig: ConfiguredAIOptions,
): Promise<number[] | number[][]> {
  const driver = aiConfig.drivers?.ollama
  const host = (options.host || options.baseUrl || driver?.host || driver?.baseUrl || process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/$/, '')
  const inputs = Array.isArray(input) ? input : [input]
  const retryConfig = options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }
  const startedAt = Date.now()

  // Prefer Ollama's modern batched `/api/embed` endpoint.
  const batchResponse = await fetchWithRetry(`${host}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: inputs }),
    ...(options.signal ? { signal: options.signal } : {}),
  }, retryConfig)

  if (batchResponse.ok) {
    const data = (await batchResponse.json()) as {
      embeddings?: number[][]
      embedding?: number[]
      model?: string
      prompt_eval_count?: number
    }
    const vectors = Array.isArray(data.embeddings)
      ? data.embeddings
      : (Array.isArray(data.embedding) ? [data.embedding] : [])

    const promptTokens = data.prompt_eval_count ?? 0
    recordUsage({
      provider: 'ollama',
      model: data.model || model,
      promptTokens,
      completionTokens: 0,
      totalTokens: promptTokens,
      durationMs: Date.now() - startedAt,
      timestamp: Date.now(),
      metadata: { feature: 'embedding', ...options.usageMetadata },
    })

    if (Array.isArray(input)) return vectors

    const first = vectors[0]
    if (!first) throw new Error('Ollama Embeddings API returned no embedding')

    return first
  }

  // Fall back to legacy `/api/embeddings` only when `/api/embed` is unsupported (404/405).
  if (batchResponse.status !== 404 && batchResponse.status !== 405) {
    const error = await batchResponse.text()
    throw new Error(`Ollama Embeddings API error: ${error}`)
  }

  const embeddings: number[][] = []

  for (const text of inputs) {
    const response = await fetchWithRetry(`${host}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: text }),
      ...(options.signal ? { signal: options.signal } : {}),
    }, retryConfig)

    if (!response.ok) {
      const error = await response.text()
      throw new Error(`Ollama Embeddings API error: ${error}`)
    }

    const data = (await response.json()) as { embedding: number[] }
    embeddings.push(data.embedding)
  }

  recordUsage({
    provider: 'ollama',
    model,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    metadata: { feature: 'embedding', ...options.usageMetadata },
  })

  if (Array.isArray(input)) return embeddings

  const first = embeddings[0]
  if (!first) throw new Error('Ollama Embeddings API returned no embedding')

  return first
}

// ============================================================================
// Vector Similarity
// ============================================================================

/**
 * Calculate cosine similarity between two vectors.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimensions must match: ${a.length} vs ${b.length}`)
  }

  let dotProduct = 0
  let normA = 0
  let normB = 0

  for (let i = 0; i < a.length; i++) {
    const av = a[i]!
    const bv = b[i]!
    dotProduct += av * bv
    normA += av * av
    normB += bv * bv
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB)
  if (denominator === 0) return 0

  return dotProduct / denominator
}

/**
 * Calculate dot product similarity between two vectors.
 */
export function dotProduct(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimensions must match: ${a.length} vs ${b.length}`)
  }

  let result = 0

  for (let i = 0; i < a.length; i++) {
    result += a[i]! * b[i]!
  }

  return result
}

/**
 * Calculate Euclidean distance between two vectors.
 */
export function euclideanDistance(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimensions must match: ${a.length} vs ${b.length}`)
  }

  let sum = 0

  for (let i = 0; i < a.length; i++) {
    const diff = a[i]! - b[i]!
    sum += diff * diff
  }

  return Math.sqrt(sum)
}

// ============================================================================
// In-Memory Vector Index
// ============================================================================

/**
 * Simple in-memory vector search index.
 * For production, use a dedicated vector database.
 */
export class VectorIndex {
  private documents: IndexedDocument[] = []
  private embeddingOptions: EmbeddingOptions

  constructor(options: EmbeddingOptions = {}) {
    this.embeddingOptions = options
  }

  /**
   * Add documents to the index, computing embeddings automatically.
   */
  async add(documents: SearchDocument[]): Promise<void> {
    if (documents.length === 0) return

    const BATCH_SIZE = 64

    for (let start = 0; start < documents.length; start += BATCH_SIZE) {
      const batch = documents.slice(start, start + BATCH_SIZE)
      const contents = batch.map(d => d.content)
      const embeddings = await createEmbedding(contents, this.embeddingOptions)

      for (let i = 0; i < batch.length; i++) {
        const document = batch[i]
        const embedding = embeddings[i]
        if (!document || !embedding) continue

        this.addWithEmbedding(document, embedding)
      }
    }
  }

  /**
   * Add or replace a pre-embedded document in the index with dimension validation.
   */
  addWithEmbedding(document: SearchDocument, embedding: number[]): void {
    if (!Array.isArray(embedding) || embedding.length === 0)
      throw new RangeError('Embedding vector must be a non-empty numeric array')
    if (this.documents.length > 0 && this.documents[0]!.embedding.length !== embedding.length)
      throw new RangeError(`Embedding dimension mismatch: expected ${this.documents[0]!.embedding.length}, received ${embedding.length}`)

    const existingIdx = this.documents.findIndex(d => d.id === document.id)
    if (existingIdx !== -1)
      this.documents[existingIdx] = { ...document, embedding }
    else
      this.documents.push({ ...document, embedding })
  }

  /**
   * Search for documents similar to a query.
   */
  async search(query: string, topK = 5): Promise<SearchResult[]> {
    if (this.documents.length === 0) return []

    const queryEmbedding = await createEmbedding(query, this.embeddingOptions)
    return this.searchByVector(queryEmbedding as number[], topK)
  }

  /**
   * Search using a pre-computed embedding vector.
   */
  searchByVector(queryEmbedding: number[], topK = 5): SearchResult[] {
    if (this.documents.length === 0) return []
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length !== this.documents[0]!.embedding.length)
      throw new RangeError(`Query embedding dimension mismatch: expected ${this.documents[0]!.embedding.length}, received ${Array.isArray(queryEmbedding) ? queryEmbedding.length : 0}`)

    const limit = topK === Number.POSITIVE_INFINITY
      ? this.documents.length
      : (Number.isFinite(topK) ? Math.max(0, Math.floor(topK)) : 0)
    if (limit === 0) return []

    const scored = this.documents.map(doc => ({
      document: { id: doc.id, content: doc.content, metadata: doc.metadata },
      score: cosineSimilarity(queryEmbedding, doc.embedding),
    }))

    scored.sort((a, b) => b.score - a.score)

    return scored.slice(0, limit).map((result, index) => ({
      ...result,
      rank: index + 1,
    }))
  }

  /**
   * Remove a document by ID.
   */
  remove(id: string): boolean {
    const initialLength = this.documents.length
    this.documents = this.documents.filter(d => d.id !== id)
    return this.documents.length < initialLength
  }

  /**
   * Clear all documents from the index.
   */
  clear(): void {
    this.documents = []
  }

  /**
   * Get the number of indexed documents.
   */
  get size(): number {
    return this.documents.length
  }

  /**
   * Get all document IDs.
   */
  get ids(): string[] {
    return this.documents.map(d => d.id)
  }
}

// ============================================================================
// RAG (Retrieval-Augmented Generation)
// ============================================================================

/**
 * Perform RAG: search for relevant documents and use them as context for generation.
 */
export async function rag(
  query: string,
  index: VectorIndex,
  options: RAGOptions = {},
): Promise<RAGResult> {
  const aiConfig = await resolveAIConfig(options.config)
  const provider = options.provider ?? aiConfig.search?.generationProvider ?? 'anthropic'
  const {
    topK = 5,
    maxTokens = 4096,
    temperature,
    systemPrompt,
  } = options

  const searchResults = await index.search(query, topK)

  const contextText = searchResults
    .map((r, i) => `[Source ${i + 1}] (score: ${r.score.toFixed(3)})\n${r.document.content}`)
    .join('\n\n---\n\n')

  const ragSystemPrompt = systemPrompt || `You are a helpful assistant. Answer the user's question based on the provided context. If the context doesn't contain relevant information, say so. Always cite your sources by referencing [Source N].`

  const fullPrompt = `Context:\n${contextText}\n\nQuestion: ${query}`

  if (provider === 'anthropic') {
    return ragWithAnthropic(fullPrompt, ragSystemPrompt, searchResults, { ...options, maxTokens, temperature }, aiConfig)
  }

  if (provider === 'openai') {
    return ragWithOpenAI(fullPrompt, ragSystemPrompt, searchResults, { ...options, maxTokens, temperature }, aiConfig)
  }

  if (provider === 'ollama') {
    return ragWithOllama(fullPrompt, ragSystemPrompt, searchResults, { ...options, maxTokens, temperature }, aiConfig)
  }

  throw new Error(`RAG provider not supported: ${provider}`)
}

async function ragWithAnthropic(
  prompt: string,
  systemPrompt: string,
  sources: SearchResult[],
  options: RAGOptions,
  aiConfig: ConfiguredAIOptions,
): Promise<RAGResult> {
  const driver = aiConfig.drivers?.anthropic
  const apiKey = options.apiKey || driver?.apiKey || process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY or config.ai.drivers.anthropic.apiKey required for RAG with Anthropic.')

  const model = options.model || driver?.model || DEFAULT_ANTHROPIC_MODEL
  const baseUrl = (options.baseUrl || driver?.baseUrl || 'https://api.anthropic.com/v1').replace(/\/$/, '')
  const startedAt = Date.now()

  const response = await fetchWithRetry(`${baseUrl}/messages`, {
    method: 'POST',
    signal: options.signal,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': anthropicApiVersion(options.anthropicVersion || driver?.anthropicVersion),
    },
    body: JSON.stringify({
      model,
      max_tokens: options.maxTokens || driver?.maxTokens || 4096,
      ...samplingFor(model, { temperature: options.temperature }, anthropicApiVersion(options.anthropicVersion || driver?.anthropicVersion)),
      system: systemPrompt,
      messages: [{ role: 'user', content: prompt }],
    }),
  }, options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Claude API error: ${error}`)
  }

  const data = (await response.json()) as {
    content?: Array<{ type?: string, text?: string }>
    model?: string
    usage?: { input_tokens?: number, output_tokens?: number }
    stop_reason?: string
  }

  const promptTokens = data.usage?.input_tokens || 0
  const completionTokens = data.usage?.output_tokens || 0
  const totalTokens = promptTokens + completionTokens
  const resolvedModel = data.model || model

  recordUsage({
    provider: 'anthropic',
    model: resolvedModel,
    promptTokens,
    completionTokens,
    totalTokens,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    metadata: { feature: 'rag', ...options.usageMetadata },
  })

  return {
    content: anthropicText(data.content),
    model: resolvedModel,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
    },
    finishReason: data.stop_reason,
    sources,
  }
}

async function ragWithOpenAI(
  prompt: string,
  systemPrompt: string,
  sources: SearchResult[],
  options: RAGOptions,
  aiConfig: ConfiguredAIOptions,
): Promise<RAGResult> {
  const driver = aiConfig.drivers?.openai
  const apiKey = options.apiKey || driver?.apiKey || process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error('OPENAI_API_KEY or config.ai.drivers.openai.apiKey required for RAG with OpenAI.')

  const model = options.model || driver?.model || 'gpt-4o'
  const baseUrl = (options.baseUrl || driver?.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')
  const startedAt = Date.now()

  const response = await fetchWithRetry(`${baseUrl}/chat/completions`, {
    method: 'POST',
    signal: options.signal,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      ...openaiLimits(model, { maxTokens: options.maxTokens || driver?.maxTokens || 4096, temperature: options.temperature }),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt },
      ],
    }),
  }, options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`OpenAI API error: ${error}`)
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string }, finish_reason?: string }>
    model?: string
    usage?: { prompt_tokens?: number, completion_tokens?: number, total_tokens?: number }
  }

  const promptTokens = data.usage?.prompt_tokens || 0
  const completionTokens = data.usage?.completion_tokens || 0
  const totalTokens = data.usage?.total_tokens || (promptTokens + completionTokens)
  const resolvedModel = data.model || model

  recordUsage({
    provider: 'openai',
    model: resolvedModel,
    promptTokens,
    completionTokens,
    totalTokens,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    metadata: { feature: 'rag', ...options.usageMetadata },
  })

  return {
    content: data.choices?.[0]?.message?.content ?? '',
    model: resolvedModel,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
    },
    finishReason: data.choices?.[0]?.finish_reason,
    sources,
  }
}

async function ragWithOllama(
  prompt: string,
  systemPrompt: string,
  sources: SearchResult[],
  options: RAGOptions,
  aiConfig: ConfiguredAIOptions,
): Promise<RAGResult> {
  const driver = aiConfig.drivers?.ollama
  const host = (options.host || options.baseUrl || driver?.host || driver?.baseUrl || process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/$/, '')
  const model = options.model || driver?.model || 'llama3.2'
  const startedAt = Date.now()

  const response = await fetchWithRetry(`${host}/api/chat`, {
    method: 'POST',
    signal: options.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt },
      ],
      stream: false,
      options: {
        temperature: options.temperature,
      },
    }),
  }, options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Ollama API error: ${error}`)
  }

  const data = (await response.json()) as {
    message: { content: string }
    model?: string
    prompt_eval_count?: number
    eval_count?: number
    done_reason?: string
  }

  const promptTokens = data.prompt_eval_count || 0
  const completionTokens = data.eval_count || 0
  const totalTokens = promptTokens + completionTokens
  const resolvedModel = data.model || model

  recordUsage({
    provider: 'ollama',
    model: resolvedModel,
    promptTokens,
    completionTokens,
    totalTokens,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    metadata: { feature: 'rag', ...options.usageMetadata },
  })

  return {
    content: data.message.content,
    model: resolvedModel,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
    },
    finishReason: data.done_reason || 'stop',
    sources,
  }
}

// ============================================================================
// Text Chunking Utilities
// ============================================================================

export interface ChunkOptions {
  chunkSize?: number
  chunkOverlap?: number
  separator?: string
}

/**
 * Split text into overlapping chunks for embedding.
 */
export function chunkText(text: string, options: ChunkOptions = {}): string[] {
  const {
    chunkSize = 1000,
    chunkOverlap = 200,
    separator = '\n',
  } = options
  const safeChunkSize = Math.max(1, Math.floor(chunkSize))
  const safeOverlap = Math.max(0, Math.min(Math.floor(chunkOverlap), safeChunkSize - 1))

  const segments = text.split(separator)
  const chunks: string[] = []
  let currentChunk = ''

  for (const segment of segments) {
    if (currentChunk.length + segment.length + 1 > safeChunkSize && currentChunk.length > 0) {
      chunks.push(currentChunk.trim())
      // Keep overlap from end of current chunk, clamped to < chunkSize
      if (safeOverlap > 0) {
        const overlapStart = Math.max(0, currentChunk.length - safeOverlap)
        currentChunk = currentChunk.slice(overlapStart) + separator + segment
      }
      else {
        currentChunk = segment
      }
    }
    else {
      currentChunk += (currentChunk ? separator : '') + segment
    }
  }

  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim())
  }

  return chunks
}

/**
 * Create a searchable index from a long text by chunking and embedding.
 */
export async function indexText(
  text: string,
  options: ChunkOptions & EmbeddingOptions & { idPrefix?: string } = {},
): Promise<VectorIndex> {
  const chunks = chunkText(text, options)
  const index = new VectorIndex(options)

  const documents: SearchDocument[] = chunks.map((chunk, i) => ({
    id: `${options.idPrefix || 'chunk'}-${i}`,
    content: chunk,
    metadata: { chunkIndex: i, totalChunks: chunks.length },
  }))

  await index.add(documents)
  return index
}

// ============================================================================
// Exports
// ============================================================================

export interface AISearchFacade {
  createEmbedding: typeof createEmbedding
  cosineSimilarity: typeof cosineSimilarity
  dotProduct: typeof dotProduct
  euclideanDistance: typeof euclideanDistance
  VectorIndex: typeof VectorIndex
  rag: typeof rag
  chunkText: typeof chunkText
  indexText: typeof indexText
}

export const search: AISearchFacade = {
  createEmbedding,
  cosineSimilarity,
  dotProduct,
  euclideanDistance,
  VectorIndex,
  rag,
  chunkText,
  indexText,
}
