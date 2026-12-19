import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DebugbarRecord } from '../src/types'
import { createRecordId, isRecordId } from '../src/context'
import { createStore } from '../src/storage'
import { teardown, temporaryDirectory } from './helpers'

afterEach(teardown)

function record(id: string, path: string = '/'): DebugbarRecord {
  return {
    id,
    version: 1,
    startedAt: new Date().toISOString(),
    summary: { method: 'GET', url: path, path, status: 200, kind: 'api', process: 'api', duration: 1, memory: 1, queries: 0, queryDuration: 0, logs: 0, exceptions: 0 },
    collectors: {},
  }
}

describe('record ids', () => {
  it('sort by the time they were made', () => {
    const ids = [createRecordId(1_000_000), createRecordId(2_000_000), createRecordId(3_000_000_000_000)]
    expect([...ids].sort()).toEqual(ids)
    expect(ids.every(isRecordId)).toBe(true)
  })

  it('are unique within a millisecond', () => {
    const now = Date.now()
    expect(new Set(Array.from({ length: 500 }, () => createRecordId(now))).size).toBe(500)
  })

  it('reject anything that could leave the directory', () => {
    for (const value of ['../../etc/passwd', '..', 'a/b', 'abc', '', 'A'.repeat(24), `${'a'.repeat(24)}.json`, 42, null])
      expect(isRecordId(value)).toBe(false)
  })
})

describe('the record store', () => {
  it('writes a record and reads it back', async () => {
    const store = createStore({ directory: temporaryDirectory(), maxRequests: 10 })
    const id = createRecordId()
    await store.write(record(id, '/cars'))
    expect((await store.read(id))?.summary.path).toBe('/cars')
    expect(await store.read(createRecordId())).toBeNull()
  })

  it('makes its directory ignore itself', async () => {
    const directory = join(temporaryDirectory(), 'nested', 'debugbar')
    const store = createStore({ directory, maxRequests: 10 })
    await store.write(record(createRecordId()))
    expect(readFileSync(join(directory, '.gitignore'), 'utf8')).toBe('*\n!.gitignore\n')
  })

  it('lists newest first, with summaries', async () => {
    const store = createStore({ directory: temporaryDirectory(), maxRequests: 10 })
    const ids = [createRecordId(1000), createRecordId(2000), createRecordId(3000)]
    for (const [index, id] of ids.entries())
      await store.write(record(id, `/page-${index}`))
    const listed = await store.list()
    expect(listed.map(row => row.id)).toEqual([...ids].reverse())
    expect(listed[0]!.summary.path).toBe('/page-2')
    expect(await store.list(2)).toHaveLength(2)
  })

  it('prunes the oldest records beyond the cap', async () => {
    const directory = temporaryDirectory()
    const store = createStore({ directory, maxRequests: 5 })
    const ids = Array.from({ length: 12 }, (_, index) => createRecordId(1000 + index))
    for (const id of ids)
      await store.write(record(id))
    await store.prune()
    const files = readdirSync(directory).filter(name => name.endsWith('.json'))
    expect(files.sort()).toEqual(ids.slice(-5).map(id => `${id}.json`))
    expect(await store.read(ids[0]!)).toBeNull()
    expect(await store.read(ids.at(-1)!)).not.toBeNull()
  })

  it('prunes on its own as records accumulate', async () => {
    const directory = temporaryDirectory()
    const store = createStore({ directory, maxRequests: 3 })
    for (let index = 0; index < 30; index++)
      await store.write(record(createRecordId(1000 + index)))
    expect(readdirSync(directory).filter(name => name.endsWith('.json')).length).toBeLessThanOrEqual(3)
  })

  it('reads records another process wrote, and ignores foreign files', async () => {
    const directory = temporaryDirectory()
    const writer = createStore({ directory, maxRequests: 10 })
    const reader = createStore({ directory, maxRequests: 10 })
    const id = createRecordId()
    await writer.write(record(id, '/from-api'))
    writeFileSync(join(directory, 'notes.json'), '{}')
    writeFileSync(join(directory, '.token'), 'secret')
    expect((await reader.read(id))?.summary.path).toBe('/from-api')
    expect((await reader.list()).map(row => row.id)).toEqual([id])
  })

  it('never reads outside its directory', async () => {
    const directory = join(temporaryDirectory(), 'records')
    mkdirSync(directory)
    writeFileSync(join(directory, '..', 'outside.json'), JSON.stringify(record('outside')))
    const store = createStore({ directory, maxRequests: 10 })
    expect(await store.read('../outside')).toBeNull()
    expect(await store.read('..%2Foutside')).toBeNull()
  })

  it('treats a corrupt file as missing', async () => {
    const directory = temporaryDirectory()
    const store = createStore({ directory, maxRequests: 10 })
    const id = createRecordId()
    await store.write(record(id))
    writeFileSync(join(directory, `${id}.json`), '{not json')
    expect(await store.read(id)).toBeNull()
  })

  it('never rejects a write, even where it cannot write', async () => {
    const blocked = join(temporaryDirectory(), 'file')
    writeFileSync(blocked, 'not a directory')
    const store = createStore({ directory: join(blocked, 'under-a-file'), maxRequests: 10 })
    await expect(store.write(record(createRecordId()))).resolves.toBeUndefined()
    expect(await store.list()).toEqual([])
  })

  it('clears every record and keeps the directory', async () => {
    const directory = temporaryDirectory()
    const store = createStore({ directory, maxRequests: 10 })
    await store.write(record(createRecordId()))
    await store.clear()
    expect(await store.list()).toEqual([])
    expect(existsSync(join(directory, '.gitignore'))).toBe(true)
  })
})

it('preserves unrelated temporary files when clearing debugbar history', async () => {
  const directory = temporaryDirectory()
  const store = createStore({ directory, maxRequests: 10 })
  const scratch = join(directory, 'worker.json.9999.tmp')
  writeFileSync(scratch, 'in progress')
  await store.clear()
  expect(existsSync(scratch)).toBe(true)
})

it('applies the retention cap across restarts and separate writers', async () => {
  const directory = temporaryDirectory()
  const oldest = createRecordId(100)
  const latest = createRecordId(200)
  await createStore({ directory, maxRequests: 1 }).write(record(oldest))
  const writer = createStore({ directory, maxRequests: 1 })
  await writer.write(record(latest))
  expect(await writer.read(oldest)).toBeNull()
  expect((await writer.read(latest))?.id).toBe(latest)
})

it('waits for pending writes before clearing history', async () => {
  const store = createStore({ directory: temporaryDirectory(), maxRequests: 10 })
  const writing = store.write(record(createRecordId()))
  await store.clear()
  await writing
  expect(await store.list()).toEqual([])
})
