/**
 * In-Memory Collection Search Driver
 *
 * Zero-dependency in-memory searchable store for local development and unit
 * testing (Scout's `collection` driver equivalent). Stores documents per index
 * in memory and supports token search, object/string filters, sorting,
 * pagination, aliases, settings, and streaming imports.
 */

import type {
  CreateIndexOptions,
  SearchAlias,
  SearchCuration,
  SearchEngineDriver,
  SearchEngineHealth,
  SearchEngineMetrics,
  SearchEngineMultiSearchOptions,
  SearchEngineMultiSearchQuery,
  SearchEngineMultiSearchResponse,
  SearchEngineSearchParams,
  SearchEngineSearchResponse,
  SearchFilter,
  SearchHit,
  SearchImportFailure,
  SearchImportOptions,
  SearchImportResult,
  SearchImportSource,
  SearchKey,
  SearchKeyInfo,
  SearchKeyOptions,
  SearchPreset,
} from '@stacksjs/types'
import type {
  Dictionary,
  EnqueuedTask,
  Faceting,
  Index,
  IndexesResults,
  IndexOptions,
  PaginationSettings,
  Settings,
  Synonyms,
  TypoTolerance,
} from 'meilisearch'
import { isObjectFilter, resolveSearchParams, sortToList } from '../params'
import { unsupportedFeature } from '../errors'

interface CollectionIndexState {
  uid: string
  primaryKey: string
  createdAt: string
  updatedAt: string
  documents: Map<string, Record<string, unknown>>
  settings: Settings
  curations: Map<string, SearchCuration>
}

const indexes = new Map<string, CollectionIndexState>()
const aliases = new Map<string, string>()
const presets = new Map<string, SearchPreset>()
let taskCounter = 0

function nextTask(indexUid: string, type = 'documentAdditionOrUpdate'): EnqueuedTask {
  return {
    taskUid: ++taskCounter,
    indexUid,
    status: 'succeeded',
    type: type as EnqueuedTask['type'],
    enqueuedAt: new Date().toISOString(),
  }
}

function resolveIndexName(name: string): string {
  return aliases.get(name) ?? name
}

function ensureIndexState(name: string, primaryKey = 'id'): CollectionIndexState {
  const resolved = resolveIndexName(name)
  let state = indexes.get(resolved)

  if (!state) {
    const now = new Date().toISOString()
    state = {
      uid: resolved,
      primaryKey,
      createdAt: now,
      updatedAt: now,
      documents: new Map(),
      settings: {},
      curations: new Map(),
    }
    indexes.set(resolved, state)
  }

  return state
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function documentKey(doc: Record<string, unknown>, primaryKey: string): string | undefined {
  if (!doc || !hasOwn(doc, primaryKey)) return undefined

  const key = doc[primaryKey]
  if (typeof key === 'number' && Number.isFinite(key)) return String(key)
  if (typeof key === 'string' && key.trim()) return key

  return undefined
}

function writeDocuments(state: CollectionIndexState, docs: Record<string, unknown>[], merge: boolean): EnqueuedTask {
  // Validate the full batch before changing any records.
  const keys = docs.map((doc) => {
    const key = documentKey(doc, state.primaryKey)
    if (key === undefined)
      throw new TypeError(`[search/collection] Missing or invalid primary key "${state.primaryKey}"`)

    return key
  })
  docs.forEach((doc, i) => {
    const key = keys[i]!
    state.documents.set(key, merge ? { ...state.documents.get(key), ...doc } : { ...doc })
  })
  state.updatedAt = new Date().toISOString()
  return nextTask(state.uid)
}

function getNestedValue(doc: Record<string, unknown>, path: string): unknown {
  if (hasOwn(doc, path)) return doc[path]
  if (!path.includes('.')) return undefined

  let cur: unknown = doc

  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object' || !hasOwn(cur, part)) return undefined

    cur = (cur as Record<string, unknown>)[part]
  }

  return cur
}

function parseScalarLiteral(raw: string): unknown {
  const trimmed = raw.trim()

  if ((trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith('\'') && trimmed.endsWith('\'') && trimmed.length >= 2)) {
    const quote = trimmed[0]!
    return trimmed.slice(1, -1).replace(new RegExp(`\\\\${quote}`, 'g'), quote).replace(/\\\\/g, '\\')
  }

  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null

  const num = Number(trimmed)
  if (trimmed !== '' && Number.isFinite(num)) return num

  return trimmed
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : null

  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value)
    return Number.isFinite(num) ? num : null
  }

  return null
}

function matchesSimpleClause(doc: Record<string, unknown>, clause: string): boolean {
  const trimmed = clause.trim()
  if (!trimmed) return true

  // Support IS NULL / IS NOT NULL
  const nullMatch = trimmed.match(/^([a-z_][\w.]*)\s+IS\s+(NOT\s+)?NULL$/i)

  if (nullMatch) {
    const val = getNestedValue(doc, nullMatch[1]!)
    return nullMatch[2] ? val != null : val == null
  }

  // Support `field = val`, `field != val`, `field >= val`, `field <= val`, `field > val`, `field < val`, `field:=val`, `field:val`
  const opMatch = trimmed.match(/^([a-z_][\w.]*)\s*(:=|!=|<>|>=|<=|=|>|<|:)\s*(.+)$/)
  if (!opMatch) return false

  const field = opMatch[1]!
  const op = opMatch[2]!
  const rhs = parseScalarLiteral(opMatch[3]!)
  const lhs = getNestedValue(doc, field)

  if (op === '=' || op === ':=' || op === ':') {
    if (Array.isArray(lhs)) return lhs.some(item => item === rhs || (item != null && rhs != null && String(item) === String(rhs)))

    return lhs === rhs || (lhs != null && rhs != null && String(lhs) === String(rhs))
  }

  if (op === '!=' || op === '<>') {
    if (Array.isArray(lhs)) return !lhs.some(item => item === rhs || (item != null && rhs != null && String(item) === String(rhs)))

    return !(lhs === rhs || (lhs != null && rhs != null && String(lhs) === String(rhs)))
  }

  if (lhs == null || rhs == null)
    return false

  const lNum = toFiniteNumber(lhs)
  const rNum = toFiniteNumber(rhs)

  if (lNum !== null && rNum !== null) {
    if (op === '>') return lNum > rNum
    if (op === '>=') return lNum >= rNum
    if (op === '<') return lNum < rNum
    if (op === '<=') return lNum <= rNum
  }

  const lStr = String(lhs)
  const rStr = String(rhs)
  if (op === '>') return lStr > rStr
  if (op === '>=') return lStr >= rStr
  if (op === '<') return lStr < rStr
  if (op === '<=') return lStr <= rStr

  return false
}

type FilterToken =
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'and' }
  | { type: 'or' }
  | { type: 'clause', text: string }

function tokenizeStringFilter(expr: string): FilterToken[] {
  const tokens: FilterToken[] = []
  let i = 0
  const len = expr.length
  let buf = ''

  const flushClause = () => {
    const trimmed = buf.trim()
    if (trimmed) tokens.push({ type: 'clause', text: trimmed })
    buf = ''
  }

  while (i < len) {
    const ch = expr[i]!
    // Quoted string literal: keep intact so embedded AND/OR/parens never split a clause
    if (ch === '"' || ch === '\'') {
      const quote = ch
      buf += ch
      i++

      while (i < len) {
        const cur = expr[i]!
        buf += cur
        i++

        if (cur === '\\' && i < len) {
          buf += expr[i]!
          i++
          continue
        }

        if (cur === quote) break
      }
      continue
    }

    if (ch === '(') {
      flushClause()
      tokens.push({ type: 'lparen' })
      i++
      continue
    }

    if (ch === ')') {
      flushClause()
      tokens.push({ type: 'rparen' })
      i++
      continue
    }

    if (ch === '&' && expr[i + 1] === '&') {
      flushClause()
      tokens.push({ type: 'and' })
      i += 2
      continue
    }

    if (ch === '|' && expr[i + 1] === '|') {
      flushClause()
      tokens.push({ type: 'or' })
      i += 2
      continue
    }

    // Word-bounded AND / OR operators outside quotes
    if (/\s/.test(ch)) {
      const rest = expr.slice(i)
      const opWord = rest.match(/^\s+(AND|OR)(?=\s|\(|$)/i)
      const prevType = tokens[tokens.length - 1]?.type

      if (opWord && (buf.trim().length > 0 || prevType === 'rparen')) {
        flushClause()
        tokens.push({ type: opWord[1]!.toUpperCase() === 'AND' ? 'and' : 'or' })
        i += opWord[0].length
        continue
      }
    }

    buf += ch
    i++
  }

  flushClause()
  return tokens
}

function matchesStringFilter(doc: Record<string, unknown>, expr: string): boolean {
  const trimmed = expr.trim()
  if (!trimmed) return true

  const tokens = tokenizeStringFilter(trimmed)
  if (tokens.length === 0) return true

  let pos = 0

  const parseOr = (): boolean => {
    let left = parseAnd()

    while (pos < tokens.length && tokens[pos]!.type === 'or') {
      pos++
      const right = parseAnd()
      left = left || right
    }

    return left
  }

  const parseAnd = (): boolean => {
    let left = parsePrimary()

    while (pos < tokens.length && tokens[pos]!.type === 'and') {
      pos++
      const right = parsePrimary()
      left = left && right
    }

    return left
  }

  const parsePrimary = (): boolean => {
    const tok = tokens[pos]
    if (!tok) return false

    if (tok.type === 'lparen') {
      pos++
      const val = parseOr()
      if (pos >= tokens.length || tokens[pos]!.type !== 'rparen')
        return false

      pos++
      return val
    }

    if (tok.type === 'clause') {
      pos++
      return matchesSimpleClause(doc, tok.text)
    }

    return false
  }

  const result = parseOr()
  return pos === tokens.length ? result : false
}

function matchesFilter(doc: Record<string, unknown>, filter: SearchFilter | undefined): boolean {
  if (filter == null) return true

  if (typeof filter === 'string')
    return matchesStringFilter(doc, filter)

  if (Array.isArray(filter)) {
    return filter.every((entry) => {
      if (Array.isArray(entry))
        return entry.some(sub => matchesStringFilter(doc, sub))

      return matchesStringFilter(doc, entry)
    })
  }

  if (isObjectFilter(filter)) {
    for (const [field, expected] of Object.entries(filter)) {
      const actual = getNestedValue(doc, field)

      if (Array.isArray(expected)) {
        const hit = expected.some(v =>
          Array.isArray(actual)
            ? actual.some(item => item === v || String(item) === String(v))
            : actual === v || (actual != null && v != null && String(actual) === String(v)),
        )
        if (!hit) return false
      }
      else if (expected === null) {
        if (actual !== null && actual !== undefined) return false
      }
      else if (typeof expected === 'boolean') {
        const actualBool = actual === true || actual === 1 || actual === 'true' || actual === '1'
        if (actualBool !== expected) return false
      }
      else if (Array.isArray(actual)) {
        if (!actual.some(item => item === expected || String(item) === String(expected)))
          return false
      }
      else if (actual !== expected && String(actual ?? '') !== String(expected)) {
        return false
      }
    }

    return true
  }

  return true
}

function searchableFieldsFor(state: CollectionIndexState, params?: SearchEngineSearchParams): string[] | null {
  const rawQueryBy = params?.query_by ?? params?.queryBy
  if (typeof rawQueryBy === 'string' && rawQueryBy.trim())
    return rawQueryBy.split(',').map(s => s.trim()).filter(Boolean)
  if (Array.isArray(rawQueryBy) && rawQueryBy.length > 0)
    return rawQueryBy.map(String).filter(Boolean)

  const configured = state.settings.searchableAttributes
  if (Array.isArray(configured) && configured.length > 0 && !configured.includes('*'))
    return configured

  return null
}

function scoreDocument(doc: Record<string, unknown>, tokens: string[], fields: string[] | null): number {
  if (tokens.length === 0) return 1

  const values: string[] = []

  if (fields) {
    for (const field of fields) {
      const v = getNestedValue(doc, field)
      if (v != null)
        values.push(Array.isArray(v) ? v.map(String).join(' ').toLowerCase() : String(v).toLowerCase())
    }
  }
  else {
    for (const [key, v] of Object.entries(doc)) {
      if (key.startsWith('__') || v == null) continue

      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
        values.push(String(v).toLowerCase())
      else if (Array.isArray(v))
        values.push(v.map(String).join(' ').toLowerCase())
    }
  }

  let totalScore = 0

  for (const token of tokens) {
    let bestForToken = 0

    for (const val of values) {
      if (val === token) {
        bestForToken = Math.max(bestForToken, 3)
      }
      else if (val.startsWith(token)) {
        bestForToken = Math.max(bestForToken, 2)
      }
      else if (val.includes(token)) {
        bestForToken = Math.max(bestForToken, 1)
      }
    }

    if (bestForToken === 0) return 0

    totalScore += bestForToken
  }

  return totalScore
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a == null) return 1
  if (b == null) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b

  const aNum = Number(a)
  const bNum = Number(b)
  if (typeof a !== 'boolean' && typeof b !== 'boolean' && Number.isFinite(aNum) && Number.isFinite(bNum) && String(a).trim() !== '' && String(b).trim() !== '')
    return aNum - bNum

  return String(a).localeCompare(String(b))
}

function projectDisplayed(doc: Record<string, unknown>, displayed?: string[] | null): Record<string, unknown> {
  if (!displayed || displayed.length === 0 || displayed.includes('*'))
    return { ...doc }

  const out: Record<string, unknown> = {}

  for (const key of displayed) {
    if (hasOwn(doc, key)) out[key] = doc[key]
  }

  if (hasOwn(doc, 'id') && !hasOwn(out, 'id')) out.id = doc.id
  return out
}

const MAX_COLLECTION_IMPORT_LINE_BYTES = 16 * 1024 * 1024

async function* streamImportDocs(
  source: SearchImportSource,
): AsyncGenerator<{ doc?: Record<string, unknown>, line: number, error?: string }> {
  let line = 0
  if (source instanceof ReadableStream) {
    const decoder = new TextDecoder()
    let buffered = ''
    const parseLine = (raw: string): { doc?: Record<string, unknown>, line: number, error?: string } | undefined => {
      line++
      const trimmed = raw.trim()
      if (!trimmed) return undefined

      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          return { line, error: 'Not a JSON object' }

        return { doc: parsed as Record<string, unknown>, line }
      }
      catch (err) {
        return { line, error: `Invalid JSON: ${(err as Error).message}` }
      }
    }

    for await (const chunk of source as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true })
      if (buffered.length > MAX_COLLECTION_IMPORT_LINE_BYTES)
        throw new Error(`[search/collection] NDJSON import line exceeds maximum length of ${MAX_COLLECTION_IMPORT_LINE_BYTES} bytes`)

      let nl = buffered.indexOf('\n')

      while (nl !== -1) {
        const entry = parseLine(buffered.slice(0, nl).replace(/\r$/, ''))
        buffered = buffered.slice(nl + 1)
        if (entry) yield entry
        nl = buffered.indexOf('\n')
      }

      if (buffered.length > MAX_COLLECTION_IMPORT_LINE_BYTES)
        throw new Error(`[search/collection] NDJSON import line exceeds maximum length of ${MAX_COLLECTION_IMPORT_LINE_BYTES} bytes`)
    }

    buffered += decoder.decode()

    if (buffered.length > 0) {
      const entry = parseLine(buffered)
      if (entry) yield entry
    }

    return
  }

  if (Symbol.asyncIterator in source) {
    for await (const doc of source as AsyncIterable<Record<string, unknown>>) {
      line++
      if (!doc || typeof doc !== 'object' || Array.isArray(doc))
        yield { line, error: 'Not a document object' }
      else
        yield { doc, line }
    }
  }
  else {
    for (const doc of source as Iterable<Record<string, unknown>>) {
      line++
      if (!doc || typeof doc !== 'object' || Array.isArray(doc))
        yield { line, error: 'Not a document object' }
      else
        yield { doc, line }
    }
  }
}

/** Clear all in-memory indexes, aliases, and presets (primarily for tests). */
export function clearCollectionStore(): void {
  indexes.clear()
  aliases.clear()
  presets.clear()
  taskCounter = 0
}

async function searchCollection<T extends object = Record<string, unknown>>(index: string, rawParams?: SearchEngineSearchParams, unionWindow?: number): Promise<SearchEngineSearchResponse<T>> {
  const started = performance.now()
  const presetName = typeof rawParams?.preset === 'string' ? rawParams.preset : undefined
  const presetParams = presetName ? presets.get(presetName)?.params : undefined
  const params: SearchEngineSearchParams = { ...(presetParams ?? {}), ...(rawParams ?? {}) }
  // Union ranking precedes pagination. Each index need only contribute the
  // best offset + limit hits, even for windows beyond the single-page cap.
  const resolved = resolveSearchParams(unionWindow === undefined ? params : { ...params, offset: 0, limit: 0 })
  if (unionWindow !== undefined)
    resolved.limit = unionWindow
  if (resolved.geo)
    unsupportedFeature('collection', 'Geo search')

  const state = indexes.get(resolveIndexName(index))

  if (!state) {
    return {
      hits: [],
      query: resolved.query,
      processingTimeMs: Math.round(performance.now() - started),
      limit: resolved.limit,
      offset: resolved.offset,
      estimatedTotalHits: 0,
    }
  }

  const tokens = resolved.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const fields = searchableFieldsFor(state, params)
  const sortRules = sortToList('collection', resolved.sort)
    .flatMap(rule => rule.split(',').map(s => s.trim()).filter(Boolean))
    .map((rule) => {
      const [field, dir] = rule.split(':').map(s => s.trim())
      return { field: field!, dir: dir?.toLowerCase() === 'desc' ? 'desc' : 'asc' }
    })

  const scored: Array<{ doc: Record<string, unknown>, score: number }> = []

  for (const doc of state.documents.values()) {
    if (!matchesFilter(doc, resolved.filter)) continue

    const score = scoreDocument(doc, tokens, fields)
    if (score <= 0) continue

    scored.push({ doc, score })
  }

  scored.sort((a, b) => {
    if (unionWindow !== undefined && a.score !== b.score)
      return b.score - a.score

    for (const rule of sortRules) {
      const cmp = compareValues(getNestedValue(a.doc, rule.field), getNestedValue(b.doc, rule.field))
      if (cmp !== 0) return rule.dir === 'desc' ? -cmp : cmp
    }

    return b.score - a.score
  })

  const total = scored.length
  const pageSlice = scored.slice(resolved.offset, resolved.offset + resolved.limit)
  const hits: SearchHit[] = pageSlice.map(({ doc, score }) => ({
    ...projectDisplayed(doc, state.settings.displayedAttributes),
    _meta: { textMatch: score },
  }))

  return {
    hits: hits as Array<SearchHit<T>>,
    query: resolved.query,
    processingTimeMs: Math.round(performance.now() - started),
    limit: resolved.limit,
    offset: resolved.offset,
    estimatedTotalHits: total,
  }
}

const collectionDriver: SearchEngineDriver = {
  capabilities: {
    aliases: true,
    curation: true,
    presets: true,
    streamingImport: true,
    keys: { manage: false, scoped: false },
    multiSearch: { union: true, isolatedErrors: true },
    geo: { radius: false, box: false, sort: false, precision: false },
  },

  client: () => ({ indexes, aliases, presets, clear: clearCollectionStore }) as unknown as ReturnType<SearchEngineDriver['client']>,
  resetClient: () => { clearCollectionStore() },

  search: searchCollection,

  async multiSearch(
    searches: SearchEngineMultiSearchQuery[],
    common?: SearchEngineSearchParams,
    options?: SearchEngineMultiSearchOptions,
  ): Promise<SearchEngineMultiSearchResponse> {
    const resolved = options?.union ? resolveSearchParams(common) : undefined
    const windowSize = resolved ? resolved.offset + resolved.limit : undefined
    const results = await Promise.all(
      searches.map(async (entry) => {
        const { index, ...own } = entry

        try {
          const res = await searchCollection(index, { ...(common ?? {}), ...own }, windowSize)
          return { ...res, index }
        }
        catch (err) {
          return { index, error: { message: err instanceof Error ? err.message : String(err) } }
        }
      }),
    )

    if (resolved) {
      const merged: SearchHit[] = []
      let total = 0

      for (const r of results) {
        if ('hits' in r && Array.isArray(r.hits)) {
          merged.push(...r.hits)
          total += r.estimatedTotalHits ?? r.hits.length
        }
      }

      merged.sort((a, b) => (b._meta?.textMatch ?? 0) - (a._meta?.textMatch ?? 0))
      return {
        results: [],
        union: {
          hits: merged.slice(resolved.offset, resolved.offset + resolved.limit),
          query: resolved.query,
          processingTimeMs: 0,
          limit: resolved.limit,
          offset: resolved.offset,
          estimatedTotalHits: total,
        },
      }
    }

    return { results }
  },

  async health(): Promise<SearchEngineHealth> {
    return { ok: true, detail: 'collection (in-memory)' }
  },

  async metrics(): Promise<SearchEngineMetrics> {
    let documents = 0
    const list: Array<{ name: string, documents: number }> = []

    for (const [name, state] of indexes) {
      documents += state.documents.size
      list.push({ name, documents: state.documents.size })
    }

    return { documents, indexes: list, raw: { driver: 'collection' } }
  },

  async upsertAlias(alias: string, index: string): Promise<SearchAlias> {
    aliases.set(alias, index)
    return { alias, index }
  },
  async getAlias(alias: string): Promise<SearchAlias | null> {
    const target = aliases.get(alias)
    return target ? { alias, index: target } : null
  },
  async listAliases(): Promise<SearchAlias[]> {
    return [...aliases.entries()].map(([alias, index]) => ({ alias, index }))
  },
  async deleteAlias(alias: string): Promise<void> {
    aliases.delete(alias)
  },

  createSearchKey: async (_options: SearchKeyOptions): Promise<SearchKey> => unsupportedFeature('collection', 'Search keys'),
  createScopedSearchKey: async () => unsupportedFeature('collection', 'Scoped search keys'),
  listSearchKeys: async (): Promise<SearchKeyInfo[]> => unsupportedFeature('collection', 'Search keys'),
  revokeSearchKey: async () => unsupportedFeature('collection', 'Search keys'),

  createIndex(name: string, options?: CreateIndexOptions): EnqueuedTask {
    const state = ensureIndexState(name, options?.primaryKey ?? 'id')
    if (options?.settings) state.settings = { ...state.settings, ...options.settings }
    return nextTask(state.uid, 'indexCreation')
  },

  async getIndex(name: string): Promise<Index<Record<string, unknown>>> {
    const state = ensureIndexState(name)
    return {
      uid: state.uid,
      primaryKey: state.primaryKey,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    } as unknown as Index<Record<string, unknown>>
  },

  updateIndex(name: string, options: IndexOptions): EnqueuedTask {
    const state = ensureIndexState(name)
    if (options.primaryKey) state.primaryKey = options.primaryKey
    state.updatedAt = new Date().toISOString()
    return nextTask(state.uid, 'indexUpdate')
  },

  deleteIndex(name: string): EnqueuedTask {
    const resolved = resolveIndexName(name)
    indexes.delete(resolved)
    return nextTask(resolved, 'indexDeletion')
  },

  listAllIndexes(): IndexesResults<Index[]> {
    const results = [...indexes.values()].map(s => ({
      uid: s.uid,
      primaryKey: s.primaryKey,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    })) as unknown as Index[]
    return { results, offset: 0, limit: results.length || 20, total: results.length } as IndexesResults<Index[]>
  },

  listAllIndices(): IndexesResults<Index[]> {
    return collectionDriver.listAllIndexes() as IndexesResults<Index[]>
  },

  async addDocument(indexName: string, doc: Record<string, unknown>): Promise<EnqueuedTask> {
    return collectionDriver.addDocuments(indexName, [doc])
  },

  async addDocuments(indexName: string, docs: Record<string, unknown>[]): Promise<EnqueuedTask> {
    return writeDocuments(ensureIndexState(indexName), docs, false)
  },

  async updateDocument(indexName: string, doc: Record<string, unknown>): Promise<EnqueuedTask> {
    return collectionDriver.updateDocuments(indexName, [doc])
  },

  async updateDocuments(indexName: string, docs: Record<string, unknown>[]): Promise<EnqueuedTask> {
    return writeDocuments(ensureIndexState(indexName), docs, true)
  },

  async importDocuments(indexName: string, source: SearchImportSource, options?: SearchImportOptions): Promise<SearchImportResult> {
    const state = ensureIndexState(indexName)
    const sampleSize = options?.failureSampleSize ?? 20
    const failureSample: SearchImportFailure[] = []
    let imported = 0
    let failed = 0
    const batchSize = Math.max(1, options?.batchSize ?? 1000)

    function refuse(failure: SearchImportFailure): void {
      failed++
      if (failureSample.length < sampleSize)
        failureSample.push(failure)
    }

    function writeEntry(entry: { doc?: Record<string, unknown>, line: number, error?: string }): void {
      const { doc, line, error } = entry
      if (error || !doc)
        return refuse({ line, error: error ?? 'Invalid document' })

      const key = documentKey(doc, state.primaryKey)
      if (key === undefined)
        return refuse({ line, error: `Missing or invalid primary key "${state.primaryKey}"` })

      const previous = state.documents.get(key)
      if ((options?.action === 'create' && previous) || (options?.action === 'update' && !previous))
        return refuse({ line, id: doc[state.primaryKey], error: previous ? 'Document already exists' : 'Document not found' })

      const merge = options?.action === 'update' || options?.action === 'emplace'
      state.documents.set(key, merge ? { ...previous, ...doc } : { ...doc })
      imported++
    }

    for await (const entry of streamImportDocs(source)) {
      writeEntry(entry)
      if ((imported + failed) % batchSize === 0)
        options?.onProgress?.({ imported, failed })
    }

    state.updatedAt = new Date().toISOString()
    if ((imported + failed) % batchSize !== 0)
      options?.onProgress?.({ imported, failed })
    return { imported, failed, failureSample }
  },

  async getDocument<T extends object = Record<string, unknown>>(indexName: string, id: number | string): Promise<T> {
    const state = indexes.get(resolveIndexName(indexName))
    const doc = state?.documents.get(String(id))
    if (!doc)
      throw new Error(`[search/collection] Document "${String(id)}" not found in index "${indexName}"`)
    return { ...doc } as T
  },

  async deleteDocument(indexName: string, id: number | string): Promise<EnqueuedTask> {
    const state = indexes.get(resolveIndexName(indexName))
    state?.documents.delete(String(id))
    return nextTask(resolveIndexName(indexName), 'documentDeletion')
  },

  async deleteDocuments(indexName: string, filters: string | string[]): Promise<EnqueuedTask> {
    const clauses = Array.isArray(filters) ? filters : [filters]
    if (!clauses.length || clauses.some(clause => !clause.trim()))
      throw new TypeError('[search/collection] A deletion filter is required. Use deleteAllDocuments to clear the index.')

    const state = indexes.get(resolveIndexName(indexName))

    if (state) {
      for (const [key, doc] of state.documents.entries()) {
        if (matchesFilter(doc, filters))
          state.documents.delete(key)
      }
    }

    return nextTask(resolveIndexName(indexName), 'documentDeletion')
  },

  async deleteAllDocuments(indexName: string): Promise<EnqueuedTask> {
    const state = indexes.get(resolveIndexName(indexName))
    state?.documents.clear()
    return nextTask(resolveIndexName(indexName), 'documentDeletion')
  },

  async getFilterableAttributes(index: string): Promise<string[]> {
    const list = ensureIndexState(index).settings.filterableAttributes ?? []
    return list.filter((x): x is string => typeof x === 'string')
  },
  async updateFilterableAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.filterableAttributes = attrs ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetFilterableAttributes(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.filterableAttributes = []
    return nextTask(index, 'settingsUpdate')
  },

  async getSearchableAttributes(index: string): Promise<string[]> {
    return ensureIndexState(index).settings.searchableAttributes ?? ['*']
  },
  async updateSearchableAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.searchableAttributes = attrs ?? ['*']
    return nextTask(index, 'settingsUpdate')
  },
  async resetSearchableAttributes(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.searchableAttributes = ['*']
    return nextTask(index, 'settingsUpdate')
  },

  async getSortableAttributes(index: string): Promise<string[]> {
    return ensureIndexState(index).settings.sortableAttributes ?? []
  },
  async updateSortableAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.sortableAttributes = attrs ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetSortableAttributes(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.sortableAttributes = []
    return nextTask(index, 'settingsUpdate')
  },

  async getDisplayedAttributes(index: string): Promise<string[]> {
    return ensureIndexState(index).settings.displayedAttributes ?? ['*']
  },
  async updateDisplayedAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.displayedAttributes = attrs ?? ['*']
    return nextTask(index, 'settingsUpdate')
  },
  async resetDisplayedAttributes(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.displayedAttributes = ['*']
    return nextTask(index, 'settingsUpdate')
  },

  async getSettings(index: string): Promise<Settings> {
    return { ...ensureIndexState(index).settings }
  },
  async updateSettings(index: string, settings: Settings): Promise<EnqueuedTask> {
    const state = ensureIndexState(index)
    state.settings = { ...state.settings, ...settings }
    return nextTask(index, 'settingsUpdate')
  },
  async resetSettings(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings = {}
    return nextTask(index, 'settingsUpdate')
  },

  async getPagination(index: string): Promise<PaginationSettings> {
    return ensureIndexState(index).settings.pagination ?? { maxTotalHits: 1000 }
  },
  async updatePagination(index: string, pagination: PaginationSettings): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.pagination = pagination
    return nextTask(index, 'settingsUpdate')
  },
  async resetPagination(index: string): Promise<EnqueuedTask> {
    delete ensureIndexState(index).settings.pagination
    return nextTask(index, 'settingsUpdate')
  },

  async getSynonyms(index: string): Promise<Synonyms> {
    return ensureIndexState(index).settings.synonyms ?? {}
  },
  async updateSynonyms(index: string, synonyms: Synonyms): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.synonyms = synonyms
    return nextTask(index, 'settingsUpdate')
  },
  async resetSynonyms(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.synonyms = {}
    return nextTask(index, 'settingsUpdate')
  },

  async listCurations(index: string): Promise<SearchCuration[]> {
    return [...ensureIndexState(index).curations.values()]
  },
  async upsertCuration(index: string, curation: SearchCuration): Promise<SearchCuration> {
    ensureIndexState(index).curations.set(curation.id, curation)
    return curation
  },
  async deleteCuration(index: string, id: string): Promise<void> {
    ensureIndexState(index).curations.delete(id)
  },

  async upsertPreset(name: string, params: SearchEngineSearchParams): Promise<SearchPreset> {
    const preset: SearchPreset = { name, params }
    presets.set(name, preset)
    return preset
  },
  async getPreset(name: string): Promise<SearchPreset | null> {
    return presets.get(name) ?? null
  },
  async listPresets(): Promise<SearchPreset[]> {
    return [...presets.values()]
  },
  async deletePreset(name: string): Promise<void> {
    presets.delete(name)
  },

  async getRankingRules(index: string): Promise<string[]> {
    return ensureIndexState(index).settings.rankingRules ?? []
  },
  async updateRankingRules(index: string, rules: string[] | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.rankingRules = rules ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetRankingRules(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.rankingRules = []
    return nextTask(index, 'settingsUpdate')
  },

  async getDistinctAttribute(index: string): Promise<string | null> {
    return ensureIndexState(index).settings.distinctAttribute ?? null
  },
  async updateDistinctAttribute(index: string, attr: string | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.distinctAttribute = attr
    return nextTask(index, 'settingsUpdate')
  },
  async resetDistinctAttribute(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.distinctAttribute = null
    return nextTask(index, 'settingsUpdate')
  },

  async getFaceting(index: string): Promise<Faceting> {
    return ensureIndexState(index).settings.faceting ?? { maxValuesPerFacet: 100 }
  },
  async updateFaceting(index: string, faceting: Faceting): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.faceting = faceting
    return nextTask(index, 'settingsUpdate')
  },
  async resetFaceting(index: string): Promise<EnqueuedTask> {
    delete ensureIndexState(index).settings.faceting
    return nextTask(index, 'settingsUpdate')
  },

  async getTypoTolerance(index: string): Promise<TypoTolerance> {
    return ensureIndexState(index).settings.typoTolerance ?? { enabled: false }
  },
  async updateTypoTolerance(index: string, typoTolerance: TypoTolerance | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.typoTolerance = typoTolerance ?? { enabled: false }
    return nextTask(index, 'settingsUpdate')
  },
  async resetTypoTolerance(index: string): Promise<EnqueuedTask> {
    delete ensureIndexState(index).settings.typoTolerance
    return nextTask(index, 'settingsUpdate')
  },

  async getDictionary(index: string): Promise<Dictionary> {
    return ensureIndexState(index).settings.dictionary ?? []
  },
  async updateDictionary(index: string, dictionary: Dictionary | null): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.dictionary = dictionary ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetDictionary(index: string): Promise<EnqueuedTask> {
    ensureIndexState(index).settings.dictionary = []
    return nextTask(index, 'settingsUpdate')
  },
}

export default collectionDriver
