import type { RecordedRequest } from './fixtures/fetch-stub'
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { searchEngine } from '@stacksjs/config'
import meilisearch from '../src/drivers/meilisearch'
import typesense, { TypesenseImportError } from '../src/drivers/typesense'
import { SearchFeatureUnsupportedError } from '../src/errors'
import { importJsonlFile, jsonlFileStream } from '../src/import-file'
import { stubFetch } from './fixtures/fetch-stub'

/** A streamed bulk import: bounded memory, exact failure accounting, concurrency. */

const original = searchEngine.typesense
const dir = mkdtempSync(join(tmpdir(), 'stacks-search-import-'))
let restoreFetch: (() => void) | undefined

beforeEach(() => {
  searchEngine.typesense = { host: 'ts.example.test', port: 8108, protocol: 'http', apiKey: 'key' }
  typesense.resetClient?.()
})

afterEach(() => {
  restoreFetch?.()
  restoreFetch = undefined
  searchEngine.typesense = original
  typesense.resetClient?.()
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

/**
 * A Typesense whose collection exists and whose import refuses any document
 * with `bad: true`, answering one JSON line per document.
 */
function typesenseServer(options: { delayMs?: number, onImport?: (lines: number) => void, busyFirst?: number } = {}) {
  const requests: RecordedRequest[] = []
  let inFlight = 0
  let peak = 0
  let busy = options.busyFirst ?? 0
  const stub = stubFetch(async (request) => {
    requests.push(request)
    const path = new URL(request.url).pathname
    if (request.method === 'GET' && path.startsWith('/collections/'))
      return Response.json({ name: 'streets', fields: [{ name: 'name', type: 'string' }] })
    if (path.endsWith('/documents/import')) {
      if (busy > 0) {
        busy--
        return new Response('{"message":"Not Ready or Lagging"}', { status: 503 })
      }
      inFlight++
      peak = Math.max(peak, inFlight)
      const docs = request.body!.split('\n').map(line => JSON.parse(line))
      options.onImport?.(docs.length)
      if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs))
      inFlight--
      return new Response(docs.map(doc => doc.bad ? '{"success":false,"error":"Field `name` must be a string."}' : '{"success":true}').join('\n'))
    }
    return Response.json({})
  })
  restoreFetch = stub.restore
  return { requests, peak: () => peak, imports: () => requests.filter(r => new URL(r.url).pathname.endsWith('/documents/import')) }
}

function ndjson(text: string): ReadableStream<Uint8Array> {
  // Deliberately split mid-line, as a file or socket would deliver it.
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
      controller.close()
    },
  })
}

describe('Typesense importDocuments', () => {
  test('invalid lines and refused documents are counted exactly, sampled, and logged in full', async () => {
    const server = typesenseServer()
    const logPath = join(dir, 'failures.ndjson')
    const lines = [
      '{"id":1,"name":"Main St"}',
      'not json',
      '{"id":3,"name":"High St","bad":true}',
      '',
      '[1,2]',
      '{"id":6,"name":"Low St"}',
      '{"id":7,"name":"Mid St","bad":true}',
    ]

    const result = await typesense.importDocuments('streets', ndjson(`${lines.join('\n')}\n`), { batchSize: 2, failureSampleSize: 2, failureLogPath: logPath })

    expect(result.imported).toBe(2)
    expect(result.failed).toBe(4)
    expect(result.failureSample).toHaveLength(2)
    expect(result.failureSample[0]).toMatchObject({ line: 2 })
    expect(result.failureSample[0]!.error).toMatch(/invalid JSON/)
    const logged = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(logged.map(f => f.line).sort()).toEqual([2, 3, 5, 7])
    expect(logged.find(f => f.line === 3)).toEqual({ line: 3, id: '3', error: 'Field `name` must be a string.' })
    expect(server.imports().every(r => new URL(r.url).searchParams.get('action') === 'upsert')).toBe(true)
  })

  test('the collection is checked once per import, not once per batch', async () => {
    const server = typesenseServer()
    const docs = Array.from({ length: 50 }, (_, i) => ({ id: i, name: `Street ${i}` }))

    const result = await typesense.importDocuments('streets', docs, { batchSize: 10, concurrency: 3 })

    expect(result).toEqual({ imported: 50, failed: 0, failureSample: [] })
    expect(server.requests.filter(r => r.method === 'GET')).toHaveLength(1)
    expect(server.imports()).toHaveLength(5)
  })

  test('at most `concurrency` requests are in flight, and throughput scales with it', async () => {
    const docs = () => Array.from({ length: 80 }, (_, i) => ({ id: i, name: `S${i}` }))

    const serial = typesenseServer({ delayMs: 25 })
    let started = performance.now()
    await typesense.importDocuments('streets', docs(), { batchSize: 10, concurrency: 1 })
    const serialMs = performance.now() - started
    expect(serial.peak()).toBe(1)
    restoreFetch?.()

    const parallel = typesenseServer({ delayMs: 25 })
    started = performance.now()
    await typesense.importDocuments('streets', docs(), { batchSize: 10, concurrency: 4 })
    const parallelMs = performance.now() - started
    expect(parallel.peak()).toBe(4)
    expect(parallelMs).toBeLessThan(serialMs / 2)
  })

  test('back-pressure: the source is not read ahead of the batches in flight', async () => {
    let pulled = 0
    let acknowledged = 0
    let worstLead = 0
    typesenseServer({ delayMs: 2, onImport: (n) => { acknowledged += n } })
    async function* source() {
      for (let i = 0; i < 5000; i++) {
        pulled++
        worstLead = Math.max(worstLead, pulled - acknowledged)
        yield { id: i, name: `S${i}` }
      }
    }

    const result = await typesense.importDocuments('streets', source(), { batchSize: 100, concurrency: 3 })

    expect(result.imported).toBe(5000)
    // In flight (3 batches) plus the one being filled.
    expect(worstLead).toBeLessThanOrEqual(4 * 100)
  })

  test('a busy node (503) is retried rather than failing the import', async () => {
    const server = typesenseServer({ busyFirst: 1 })

    const result = await typesense.importDocuments('streets', [{ id: 1, name: 'A' }], {})

    expect(result.imported).toBe(1)
    expect(server.imports()).toHaveLength(2)
  })

  test('progress is reported after each batch', async () => {
    typesenseServer()
    const progress: Array<{ imported: number, failed: number }> = []

    await typesense.importDocuments('streets', [{ id: 1, name: 'A' }, { id: 2, name: 'B', bad: true }, { id: 3, name: 'C' }], { batchSize: 2, onProgress: p => progress.push(p) })

    expect(progress).toEqual([{ imported: 1, failed: 1 }, { imported: 2, failed: 1 }])
  })
})

describe('addDocuments, on top of the streamed import', () => {
  test('still throws on refused documents, with the exact count', async () => {
    typesenseServer()
    const docs = Array.from({ length: 30 }, (_, i) => ({ id: i, name: `S${i}`, ...(i % 3 === 0 ? { bad: true } : {}) }))

    const error = await typesense.addDocuments('streets', docs).catch(e => e)

    expect(error).toBeInstanceOf(TypesenseImportError)
    expect(error.failed).toBe(10)
    expect(error.message).toMatch(/rejected 10 of 30 document\(s\)/)
  })
})

describe('JSONL files', () => {
  test('a .jsonl.zst file is decompressed as it is read', async () => {
    const server = typesenseServer()
    const path = join(dir, 'streets.jsonl.zst')
    writeFileSync(path, zstdCompressSync(Buffer.from(Array.from({ length: 1000 }, (_, i) => JSON.stringify({ id: i, name: `S${i}` })).join('\n'))))

    const result = await importJsonlFile(typesense, 'streets', path, { batchSize: 250 })

    expect(result).toEqual({ imported: 1000, failed: 0, failureSample: [] })
    expect(server.imports()).toHaveLength(4)
  })

  test('refuses a file that is not JSONL', () => {
    expect(() => jsonlFileStream(join(dir, 'streets.csv'))).toThrow(/\.jsonl/)
  })

  test('a large file is imported with flat memory', async () => {
    // A server that keeps nothing: the recording stub would hold every body.
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'POST') return Response.json({ name: 'streets', fields: [{ name: 'name', type: 'string' }] })
      const count = String(init.body).split('\n').length
      return new Response(Array.from({ length: count }, () => '{"success":true}').join('\n'))
    }) as typeof fetch
    restoreFetch = () => { globalThis.fetch = originalFetch }
    const path = join(dir, 'large.jsonl')
    const lines = 400_000
    const padding = 'x'.repeat(200)
    const writer = Bun.file(path).writer()
    for (let i = 0; i < lines; i++) writer.write(`{"id":${i},"name":"Street ${i}","note":"${padding}"}\n`)
    await writer.end()

    Bun.gc(true)
    const before = process.memoryUsage().heapUsed
    let peak = before
    const result = await importJsonlFile(typesense, 'streets', path, {
      batchSize: 1000,
      concurrency: 4,
      // Collected every 50 batches, so what is measured is what the import
      // keeps alive, not garbage the collector has not reached yet.
      onProgress: ({ imported }) => {
        if (imported % 50_000 === 0) {
          Bun.gc(true)
          peak = Math.max(peak, process.memoryUsage().heapUsed)
        }
      },
    })

    expect(result.imported).toBe(lines)
    // The file is ~95 MB, and holding its documents would take several times
    // that; the import holds a few batches at a time.
    expect(peak - before).toBeLessThan(64 * 1024 * 1024)
    rmSync(path)
  }, 60_000)
})

test('engines without a streamed import say so', async () => {
  expect(meilisearch.capabilities.streamingImport).toBe(false)
  await expect(meilisearch.importDocuments('x', [])).rejects.toBeInstanceOf(SearchFeatureUnsupportedError)
})
