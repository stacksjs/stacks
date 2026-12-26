/**
 * One soft delete, whichever way it is written.
 *
 * `Model.delete(id)` ran the class observers and the cascade but none of the
 * model's own hooks and dispatched no `<model>:deleted`; `row.delete()` and
 * `query.delete()` did the reverse and left the children live. `row.restore()`
 * restored neither the children nor told a `<model>:restored` listener.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { listen, off } from '@stacksjs/events'

const directory = mkdtempSync(join(tmpdir(), 'stacks-soft-delete-'))
const file = join(directory, 'test.sqlite')
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = file
const { acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { configureOrm, getDatabase, releaseOrm } = await import('bun-query-builder')
const { clearObservers, defineModel } = await import('../src/define-model')

const seen: string[] = []
let refuseChild = false
const hooks = (name: string) => ({
  beforeDelete: () => { seen.push(`${name}.beforeDelete`) },
  afterDelete: () => {
    if (name === 'note' && refuseChild) throw new Error('note refused')
    seen.push(`${name}.afterDelete`)
  },
})
const Note = defineModel({
  name: 'LifecycleNote',
  table: 'lifecycle_notes',
  traits: { observe: true, useSoftDeletes: true },
  attributes: { label: { type: 'string', fillable: true }, lifecycle_folder_id: { type: 'number', fillable: true } },
  hooks: hooks('note'),
} as const) as any
const Folder = defineModel({
  name: 'LifecycleFolder',
  table: 'lifecycle_folders',
  hasMany: ['LifecycleNote'],
  traits: { observe: true, useSoftDeletes: { cascade: ['lifecycle_notes'] } },
  attributes: { label: { type: 'string', fillable: true } },
  hooks: hooks('folder'),
} as any) as any
const Plain = defineModel({
  name: 'LifecyclePlain',
  table: 'lifecycle_plains',
  attributes: { label: { type: 'string', fillable: true } },
} as const) as any

const subscriptions: Array<() => void> = []
function on(event: string, handler: (payload: any) => unknown): void {
  const key = event as Parameters<typeof listen>[0]
  listen(key, handler)
  subscriptions.push(() => off(key, handler))
}
const state = (table: string, column: string, id: number) => {
  const row = getDatabase().query(`SELECT deleted_at FROM ${table} WHERE ${column} = ?`).get(id) as { deleted_at: string | null } | null
  return row ? (row.deleted_at ? 'trashed' : 'live') : 'gone'
}
const folderState = (id: number) => state('lifecycle_folders', 'id', id)
const noteState = (folderId: number) => state('lifecycle_notes', 'lifecycle_folder_id', folderId)

async function folder(): Promise<{ id: number, row: any }> {
  const row = await Folder.create({ label: 'folder' })
  await Note.create({ label: 'note', lifecycle_folder_id: row.id })
  seen.length = 0
  return { id: Number(row.id), row }
}

describe('the soft delete lifecycle', () => {
  let unlock: () => void
  beforeAll(async () => {
    unlock = await acquireDbConfigLock()
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({ database: { default: 'sqlite', connections: { sqlite: { database: file }, mysql: {}, postgres: {} } } } as never)
    configureOrm({ database: file })
    for (const [table, extra] of [['lifecycle_folders', ''], ['lifecycle_notes', 'lifecycle_folder_id INTEGER,'], ['lifecycle_plains', '']])
      getDatabase().run(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT, ${extra} deleted_at TEXT, created_at TEXT, updated_at TEXT)`)
  })
  afterEach(() => {
    refuseChild = false
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
    for (const model of [Folder, Note, Plain]) clearObservers(model)
  })
  afterAll(() => {
    releaseOrm()
    unlock()
    rmSync(directory, { recursive: true, force: true })
  })

  const deletes: Array<[string, (folder: { id: number, row: any }) => unknown]> = [
    ['Model.delete(id)', ({ id }) => Folder.delete(id)],
    ['Model.softDelete(id)', ({ id }) => Folder.softDelete(id)],
    ['row.delete()', ({ row }) => row.delete()],
    ['query.delete()', ({ id }) => Folder.where('id', id).delete()],
  ]
  for (const [name, run] of deletes) {
    it(`${name} runs hooks, observers, events and the cascade, each once`, async () => {
      const target = await folder()
      Folder.observe({ deleting: () => { seen.push('observer.deleting') }, deleted: () => { seen.push('observer.deleted') } })
      const payloads: any[] = []
      on('lifecyclefolder:deleting', () => { seen.push('event.deleting') })
      on('lifecyclefolder:deleted', (payload) => { seen.push('event.deleted'); payloads.push(payload) })

      expect(await run(target)).toBeTruthy()
      expect(seen).toEqual([
        'folder.beforeDelete', 'observer.deleting', 'event.deleting',
        'note.beforeDelete', 'note.afterDelete',
        'folder.afterDelete', 'observer.deleted', 'event.deleted',
      ])
      expect(payloads).toHaveLength(1)
      expect(payloads[0]).toMatchObject({ id: target.id, label: 'folder' })
      expect([folderState(target.id), noteState(target.id)]).toEqual(['trashed', 'trashed'])
    })

    it(`${name} is undone as a whole when a child fails`, async () => {
      const target = await folder()
      refuseChild = true
      let error: unknown
      try { await run(target) }
      catch (err) { error = err }
      expect(String(error)).toContain('note refused')
      expect([folderState(target.id), noteState(target.id)]).toEqual(['live', 'live'])
    })
  }

  it('answers false and runs nothing for a row that is missing or already trashed', async () => {
    const { id } = await folder()
    expect(await Folder.delete(987654)).toBe(false)
    expect(await Folder.restore(id)).toBe(false)
    expect(seen).toEqual([])
    expect(await Folder.delete(id)).toBe(true)
    seen.length = 0
    expect(await Folder.delete(id)).toBe(false)
    expect(seen).toEqual([])
  })

  for (const [name, run] of [
    ['Model.restore(id)', (id: number) => Folder.restore(id)],
    ['row.restore()', async (id: number) => (await Folder.withTrashed().where('id', id).first()).restore()],
  ] as const) {
    it(`${name} brings the children back and fires the restore events`, async () => {
      const { id } = await folder()
      const kept = await Note.create({ label: 'never deleted', lifecycle_folder_id: 0 })
      await Folder.delete(id)
      getDatabase().run('UPDATE lifecycle_notes SET lifecycle_folder_id = ? WHERE id = ?', [id, kept.id])
      Folder.observe({ restoring: () => { seen.push('observer.restoring') }, restored: () => { seen.push('observer.restored') } })
      on('lifecyclefolder:restoring', () => { seen.push('event.restoring') })
      on('lifecyclefolder:restored', () => { seen.push('event.restored') })
      on('lifecyclenote:restored', () => { seen.push('note.restored') })
      seen.length = 0
      expect(await run(id)).toBeTruthy()
      expect(seen).toEqual(['observer.restoring', 'event.restoring', 'note.restored', 'observer.restored', 'event.restored'])
      expect([folderState(id), noteState(id)]).toEqual(['live', 'live'])
    })
  }

  it('does not cascade when a trashed row is purged', async () => {
    const { id } = await folder()
    await Folder.delete(id)
    getDatabase().run('UPDATE lifecycle_notes SET deleted_at = NULL WHERE lifecycle_folder_id = ?', [id])
    expect(await Folder.forceDelete(id)).toBe(true)
    expect([folderState(id), noteState(id)]).toEqual(['gone', 'live'])
  })

  it('calls the observers of a hard delete once', async () => {
    const row = await Plain.create({ label: 'plain' })
    Plain.observe({ deleting: () => { seen.push('deleting') }, deleted: () => { seen.push('deleted') } })
    seen.length = 0
    expect(await Plain.delete(row.id)).toBe(true)
    expect(seen).toEqual(['deleting', 'deleted'])
  })
})
