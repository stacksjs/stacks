// The malware scan as a file-manager task (stacksjs/stacks#3327).
//
// Driven by the `eicar` driver, which detects only the EICAR test file, so
// these run without a scanner daemon. The dispatcher records instead of
// queueing, and the metadata store is the in-memory one.

import type { JobName } from '@stacksjs/queue'
import type { StorageTaskKind } from './file-metadata'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureMalware, EICAR, resetMalwareConfig } from '@stacksjs/malware'
import { StorageManager } from '@stacksjs/storage'
import { DashboardFileError, dispatchDashboardFileTasks, uploadDashboardFiles } from './file-manager'
import { createMemoryMetadataStore, STORAGE_TASK_KINDS } from './file-metadata'
import { scanStoredFile } from './file-scan'

let root = ''
let manager: StorageManager
let store = createMemoryMetadataStore()
let dispatched: Array<{ job: string, payload: Record<string, unknown> }> = []
const dispatch = async (job: string, payload: Record<string, unknown>): Promise<void> => {
  dispatched.push({ job, payload })
}

function quarantined(): string[] {
  const dir = join(root, 'quarantine')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.quarantined')).map(e => e.name)
}

beforeEach(async () => {
  store = createMemoryMetadataStore()
  dispatched = []
  root = await mkdtemp(join(tmpdir(), 'stacks-file-scan-'))
  await mkdir(join(root, 'public'), { recursive: true })
  manager = new StorageManager().init({
    default: 'public',
    disks: { public: { driver: 'local', root: join(root, 'public'), url: '/storage', visibility: 'public' } },
  })
  configureMalware({ driver: 'eicar', quarantine: { path: join(root, 'quarantine') } })
})

afterEach(async () => {
  resetMalwareConfig()
  manager.reset()
  await rm(root, { force: true, recursive: true })
})

describe('uploadDashboardFiles scans every file', () => {
  test('EICAR is refused with 422, recorded as a failed scan task, and quarantined', async () => {
    let error: unknown
    try {
      await uploadDashboardFiles({ files: [{ originalName: 'invoice.pdf', mimetype: 'application/pdf', buffer: new TextEncoder().encode(EICAR) }] }, manager, store, dispatch)
    }
    catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(DashboardFileError)
    expect((error as DashboardFileError).status).toBe(422)
    expect((error as DashboardFileError).message).not.toContain('Eicar')

    expect(existsSync(join(root, 'public', 'invoice.pdf'))).toBe(false)
    const scan = (await store.tasksUnder('public', '')).get('invoice.pdf')?.find(t => t.kind === 'scan')
    expect(scan?.state).toBe('failed')
    expect(scan?.error).toContain('Eicar-Test-Signature')
    expect(quarantined().length).toBe(1)
    expect(dispatched).toEqual([])
  })

  test('an EICAR file in a batch rolls back the clean files before it', async () => {
    await expect(uploadDashboardFiles({
      files: [
        { originalName: 'ok.txt', mimetype: 'text/plain', buffer: new TextEncoder().encode('fine') },
        { originalName: 'bad.pdf', mimetype: 'application/pdf', buffer: new TextEncoder().encode(EICAR) },
      ],
    }, manager, store, dispatch)).rejects.toBeInstanceOf(DashboardFileError)
    expect(existsSync(join(root, 'public', 'ok.txt'))).toBe(false)
  })

  test('a clean upload records the scan done and runs the media work straight away', async () => {
    const [file] = await uploadDashboardFiles({ files: [{ originalName: 'photo.png', mimetype: 'image/png', buffer: new Uint8Array([0x89, 0x50, 0x4E, 0x47, 1, 2, 3]) }] }, manager, store, dispatch)
    expect(file!.tasks[0]).toMatchObject({ kind: 'scan', state: 'done' })
    expect(dispatched.map(d => d.job)).not.toContain('ScanStorageFileJob')
    expect(dispatched.map(d => d.job)).toContain('OptimizeStorageImageJob')
  })
})

describe('files that arrive another way wait for the scan job', () => {
  test('only the scan is dispatched; the media work rides along in `then`', async () => {
    await Bun.write(join(root, 'public', 'photo.png'), 'png-ish')
    const tasks = await dispatchDashboardFileTasks({ path: 'photo.png', contentType: 'image/png' }, manager, store, dispatch)
    expect(dispatched.map(d => d.job)).toEqual(['ScanStorageFileJob'])
    const then = dispatched[0]!.payload.then as Array<{ kind: string, job: string }>
    expect(then.map(t => t.job)).toEqual(['OptimizeStorageImageJob', 'TagStorageMediaJob', 'GenerateStoragePreviewJob'])
    expect(tasks.map(t => `${t.kind}:${t.state}`)).toEqual(['scan:queued', 'optimize:queued', 'tag:queued', 'preview:queued'])
  })

  test('the scan job dispatches the rest on a clean verdict', async () => {
    await Bun.write(join(root, 'public', 'a.png'), 'clean bytes')
    const then = [{ kind: 'optimize' as const, job: 'OptimizeStorageImageJob' as JobName, payload: { disk: 'public', path: 'a.png' } }]
    const result = await scanStoredFile(store, manager.disk('public'), 'public', 'a.png', then, dispatch)
    expect(result.verdict).toBe('clean')
    expect(dispatched.map(d => d.job)).toEqual(['OptimizeStorageImageJob'])
    expect((await store.tasksUnder('public', '')).get('a.png')?.find(t => t.kind === 'scan')?.state).toBe('done')
  })

  test('the scan job quarantines and deletes an infected file, and skips the rest', async () => {
    await Bun.write(join(root, 'public', 'b.png'), EICAR)
    const then = [{ kind: 'optimize' as const, job: 'OptimizeStorageImageJob' as JobName, payload: {} }]
    const result = await scanStoredFile(store, manager.disk('public'), 'public', 'b.png', then, dispatch)
    expect(result.verdict).toBe('infected')
    expect(existsSync(join(root, 'public', 'b.png'))).toBe(false)
    expect(dispatched).toEqual([])
    const tasks = (await store.tasksUnder('public', '')).get('b.png') ?? []
    expect(tasks.find(t => t.kind === 'scan')).toMatchObject({ state: 'failed' })
    expect(tasks.find(t => t.kind === 'scan')?.error).toContain('Eicar-Test-Signature')
    expect(tasks.find(t => t.kind === 'optimize')).toMatchObject({ state: 'skipped' })
    const record = quarantined()
    expect(record.length).toBe(1)
    expect(readFileSync(join(root, 'quarantine', new Date().toISOString().slice(0, 10), record[0]!), 'utf8')).toBe(EICAR)
  })

  test('a scanner that cannot answer fails the task and throws for a retry', async () => {
    configureMalware({ driver: 'clamd', clamd: { socket: '/nonexistent/clamd.sock' } })
    await Bun.write(join(root, 'public', 'c.png'), 'x')
    await expect(scanStoredFile(store, manager.disk('public'), 'public', 'c.png', [], dispatch)).rejects.toThrow('could not answer')
    expect((await store.tasksUnder('public', '')).get('c.png')?.find(t => t.kind === 'scan')?.state).toBe('failed')
    expect(existsSync(join(root, 'public', 'c.png'))).toBe(true)
  })
})

describe('the task kinds stay in step', () => {
  test('scan runs first, and the model enum lists every kind', () => {
    expect(STORAGE_TASK_KINDS[0]).toBe('scan')
    const model = readFileSync(join(import.meta.dir, '../../../Models/StorageItemTask.ts'), 'utf8')
    const enumLine = /kind: \{[\s\S]*?schema\.enum\(\[([^\]]+)\]\)/.exec(model)?.[1] ?? ''
    expect(enumLine.split(',').map(s => s.trim().replace(/'/g, ''))).toEqual([...STORAGE_TASK_KINDS])
  })

  test('a job map without `scan` does not compile', () => {
    // @ts-expect-error - every StorageTaskKind needs a job, `scan` included
    const incomplete = { optimize: 'a', transcode: 'b', tag: 'c', preview: 'd' } satisfies Record<StorageTaskKind, string>
    expect(Object.keys(incomplete)).not.toContain('scan')
  })
})
