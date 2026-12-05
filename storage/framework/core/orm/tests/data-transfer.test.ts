import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database/runtime'
import { defineModel } from '../src/define-model'
import {
  exportModelStream,
  exportRecordsStream,
  formatImportErrorsCsv,
  importRecordsStream,
  type ImportProgress,
} from '../src/data-transfer'

const dir = mkdtempSync(join(tmpdir(), 'stacks-data-transfer-'))
const file = join(dir, 'dt_test.sqlite')

let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

const DtItem: any = defineModel({
  name: 'DtItem',
  table: 'dt_items',
  primaryKey: 'id',
  autoIncrement: true,
  attributes: {
    sku: { fillable: true },
    name: { fillable: true },
    price: { fillable: true },
    notes: { fillable: true, nullable: true },
  },
} as const)

async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function streamToText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new TextDecoder().decode(await streamToBytes(stream))
}

function chunkedStream(text: string, chunkBytes: number): ReadableStream<Uint8Array> {
  const encoded = new TextEncoder().encode(text)
  let pos = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pos >= encoded.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(encoded.slice(pos, pos + chunkBytes))
      pos += chunkBytes
    },
  })
}

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()
  initializeDbConfig({
    database: {
      default: 'sqlite',
      connections: { ...previous.connections, sqlite: { database: file } },
      queryLogging: { enabled: false },
    },
  })
  configureOrm({ database: file })

  await db.unsafe(`
    CREATE TABLE dt_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      price INTEGER NOT NULL,
      notes TEXT
    )
  `).execute()
})

afterAll(() => {
  releaseOrm()
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

describe('streaming exporters', () => {
  test('exports RFC 4180 CSV with formula-injection neutralization, UTF-8 BOM, custom headers, and transform', async () => {
    const records = [
      { sku: 'A-1', name: 'Widget, "Deluxe"', formula: '=SUM(A1:A5)', plus: '+cmd|x', minus: '-1+1', at: '@SUM(1)', amount: -42 },
      { sku: 'SKIP', name: 'Ignored', formula: 'ok', plus: 'ok', minus: 'ok', at: 'ok', amount: 0 },
      { sku: 'A-2', name: 'Line1\nLine2', formula: 'safe', plus: 'ok', minus: 'ok', at: 'ok', amount: 99 },
    ]

    const stream = exportRecordsStream(records, {
      format: 'csv',
      bom: true,
      columns: [
        { key: 'sku', header: 'SKU' },
        { key: 'name', header: 'Product Name' },
        'formula',
        'plus',
        'minus',
        'at',
        'amount',
      ],
      transform: row => (row.sku === 'SKIP' ? null : row),
    })

    const bytes = await streamToBytes(stream)
    // Verify UTF-8 BOM
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xEF, 0xBB, 0xBF])

    const text = new TextDecoder().decode(bytes.slice(3))
    expect(text).toBe(
      'SKU,Product Name,formula,plus,minus,at,amount\r\n'
      + 'A-1,"Widget, ""Deluxe""",\'=SUM(A1:A5),\'+cmd|x,\'-1+1,\'@SUM(1),-42\r\n'
      + 'A-2,"Line1\nLine2",safe,ok,ok,ok,99\r\n',
    )
  })

  test('exports TSV and NDJSON over async iterables', async () => {
    async function* gen() {
      yield { id: 1, title: 'Hello\tWorld' }
      yield { id: 2, title: 'Plain' }
    }

    const tsv = await streamToText(exportRecordsStream(gen(), { format: 'tsv' }))
    expect(tsv).toBe('id\ttitle\r\n1\t"Hello\tWorld"\r\n2\tPlain\r\n')

    const ndjson = await streamToText(exportRecordsStream(gen(), { format: 'ndjson' }))
    expect(ndjson).toBe('{"id":1,"title":"Hello\\tWorld"}\n{"id":2,"title":"Plain"}\n')
  })

  test('exportModelStream streams directly from Model.lazyById() into a Response', async () => {
    await DtItem.create({ sku: 'EXP-1', name: 'Alpha', price: 100, notes: 'first' })
    await DtItem.create({ sku: 'EXP-2', name: 'Beta', price: 200, notes: '=1+1' })
    await DtItem.create({ sku: 'EXP-3', name: 'Gamma', price: 300, notes: 'third' })

    const stream = exportModelStream(DtItem, {
      format: 'csv',
      chunkSize: 2,
      columns: ['sku', 'name', 'price', 'notes'],
    })

    const res = new Response(stream, { headers: { 'Content-Type': 'text/csv' } })
    const body = await res.text()
    const lines = body.trim().split('\r\n')
    expect(lines[0]).toBe('sku,name,price,notes')
    expect(lines).toHaveLength(4)
    expect(lines[2]).toBe("EXP-2,Beta,200,'=1+1")
  })
})

describe('streaming bulk importers', () => {
  test('parses CSV across 1-byte chunk boundaries including BOM, escaped quotes, and multiline fields', async () => {
    const csv = '\uFEFFsku,name,price,notes\r\n'
      + 'IMP-1,"Widget, ""Pro""",150,"Line 1\nLine 2"\r\n'
      + 'IMP-2,"Cafe \u00E9clair",250,"Second item"\r\n'
      + 'IMP-BAD,"Bad Price",-5,"Invalid"\r\n'
      + 'IMP-SKIP,"Skipped",10,"skip"\r\n'

    const batches: Record<string, unknown>[][] = []
    const progressEvents: ImportProgress[] = []

    const result = await importRecordsStream(chunkedStream(csv, 1), {
      format: 'csv',
      batchSize: 1,
      totalRowsEstimate: 4,
      transform(row) {
        if (row.sku === 'IMP-SKIP') return null
        return {
          sku: String(row.sku),
          name: String(row.name),
          price: Number(row.price),
          notes: String(row.notes),
        }
      },
      validate(row) {
        if (Number(row.price) <= 0) return 'price must be positive'
        return true
      },
      async insertBatch(rows) {
        batches.push(rows)
      },
      onProgress(p) {
        progressEvents.push({ ...p })
      },
    })

    expect(result.totalRows).toBe(4)
    expect(result.imported).toBe(2)
    expect(result.skipped).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatchObject({
      row: 3,
      errors: ['price must be positive'],
    })
    expect(batches).toEqual([
      [{ sku: 'IMP-1', name: 'Widget, "Pro"', price: 150, notes: 'Line 1\nLine 2' }],
      [{ sku: 'IMP-2', name: 'Cafe \u00E9clair', price: 250, notes: 'Second item' }],
    ])
    expect(progressEvents.length).toBeGreaterThanOrEqual(2)
    expect(progressEvents[progressEvents.length - 1]!.imported).toBe(2)

    const errorCsv = formatImportErrorsCsv(result.errors)
    expect(errorCsv).toContain('row,errors,raw\r\n')
    expect(errorCsv).toContain('3,price must be positive,')
  })

  test('imports NDJSON and TSV directly into a Stacks Model with chunked batching and row-level error isolation', async () => {
    const ndjson = [
      JSON.stringify({ sku: 'ND-1', name: 'One', price: 10, notes: 'ok' }),
      'not valid json',
      JSON.stringify({ sku: 'ND-2', name: 'Two', price: 20, notes: 'ok' }),
      // Duplicate SKU triggers unique constraint when flushed; row-by-row fallback isolates it
      JSON.stringify({ sku: 'ND-1', name: 'Dup', price: 30, notes: 'dup' }),
    ].join('\n')

    const result = await importRecordsStream(chunkedStream(ndjson, 7), {
      format: 'ndjson',
      model: DtItem,
      batchSize: 2,
    })

    expect(result.totalRows).toBe(4)
    expect(result.imported).toBe(2)
    expect(result.failed).toBe(2)
    expect(result.errors.map(e => e.row)).toEqual([2, 4])

    const saved = await DtItem.where('sku', 'ND-2').first()
    expect(saved).not.toBeNull()
    expect(saved.name).toBe('Two')

    // TSV upsert updates existing ND-2 row and inserts ND-3
    const tsv = 'sku\tname\tprice\tnotes\nND-2\tTwo Updated\t25\tupdated\nND-3\tThree\t35\tnew\n'
    const upsertRes = await importRecordsStream(tsv, {
      format: 'tsv',
      model: DtItem,
      upsertBy: 'sku',
      updateColumns: ['name', 'price', 'notes'],
      transform: r => ({ sku: r.sku, name: r.name, price: Number(r.price), notes: r.notes }),
    })

    expect(upsertRes.imported).toBe(2)
    expect(upsertRes.failed).toBe(0)
    expect((await DtItem.where('sku', 'ND-2').first()).name).toBe('Two Updated')
    expect((await DtItem.where('sku', 'ND-3').first()).price).toBe(35)
  })
})
