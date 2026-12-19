import type { RequestInstance } from '@stacksjs/types'
import assert from 'node:assert/strict'
import { basename, dirname } from 'node:path'

// Run only in the isolated child.
if (import.meta.main) {
  const database = process.env.DB_DATABASE_PATH
  assert(database && basename(dirname(database)).startsWith('kanban-writes-'))
  assert.equal(process.env.DB_CONNECTION, 'sqlite')
  const { db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({ app: { env: 'test' }, database: {
    default: 'sqlite',
    connections: { sqlite: { database } },
    queryLogging: { enabled: false },
  } })
  const { configureOrm } = await import('@stacksjs/query-builder')
  configureOrm({ database })

  const { default: cards } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Kanban/CardsReorderAction')

  function request(body: Record<string, unknown>) {
    return { all: () => body, getParam: () => '1', user: async () => ({ id: 8 }) } as unknown as RequestInstance
  }

  for (const statement of [
    'CREATE TABLE boards (id INTEGER PRIMARY KEY, position INTEGER, archived INTEGER)',
    'CREATE TABLE board_columns (id INTEGER PRIMARY KEY, board_id INTEGER, position INTEGER)',
    'CREATE TABLE cards (id INTEGER PRIMARY KEY, board_id INTEGER, column_id INTEGER, position INTEGER, archived INTEGER)',
    'INSERT INTO boards VALUES (1,0,0), (2,1,0), (3,2,1)',
    'INSERT INTO board_columns VALUES (1,1,0), (2,1,1), (3,2,0)',
    'INSERT INTO cards VALUES (1,1,1,0,0), (2,1,1,1,0), (3,1,2,0,0), (4,1,1,2,1)',
  ]) {
    await db.unsafe(statement).execute()
  }

  const move = (columns: { columnId: number, order: number[] }[]) => cards.handle(request({ columns }))
  const stale = await move([{ columnId: 1, order: [2] }])
  assert(stale instanceof Response && stale.status === 409, 'omitted active sibling')
  for (const order of [[], [1, 2, 3], [1, 2, 4]]) {
    const result = await move([{ columnId: 1, order }])
    assert(result instanceof Response && result.status === 409, 'empty, unrelated or archived cards')
  }
  assert.deepEqual(await move([{ columnId: 1, order: [] }, { columnId: 2, order: [2, 3, 1] }]), { moved: 3, boardId: 1 })
  assert.deepEqual(await db.unsafe('SELECT id, column_id FROM cards ORDER BY position, id').execute(), [
    { id: 2, column_id: 2 }, { id: 3, column_id: 2 }, { id: 1, column_id: 2 }, { id: 4, column_id: 1 },
  ])

  const { default: destroy } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Kanban/LabelDestroyAction')
  for (const id of ['1e0', '1.7', '9007199254740993']) {
    const reply = await destroy.handle({ getParam: () => id } as unknown as RequestInstance)
    assert(reply instanceof Response && reply.status === 400, 'malformed ids must never delete labels')
  }

  const { default: columns } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Kanban/ColumnsReorderAction')
  const partial = await columns.handle(request({ boardId: 1, order: [2] }))
  assert(partial instanceof Response && partial.status === 409, 'a new column was omitted')
  assert.deepEqual(await columns.handle(request({ boardId: 1, order: [2, 1] })), { reordered: 2 })

  const { default: boards } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Kanban/BoardsReorderAction')
  for (const order of [[2, 77], [2, 3]]) {
    const invalid = await boards.handle(request({ order }))
    assert(invalid instanceof Response && invalid.status === 409, 'missing or archived board')
  }
  assert.deepEqual(await db.unsafe('SELECT position FROM boards WHERE id = 2').execute(), [{ position: 1 }])
  assert.deepEqual(await boards.handle(request({ order: [2, 1] })), { reordered: 2 })

  const { default: assignees } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Kanban/CardAssigneesSyncAction')
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)').execute()
  await db.unsafe('INSERT INTO users (id) VALUES (1), (2)').execute()
  await db.unsafe('CREATE TABLE card_assignees (card_id INTEGER, user_id INTEGER, assigned_by_user_id INTEGER)').execute()
  await db.unsafe('INSERT INTO card_assignees VALUES (1,1,7), (1,3,7)').execute()
  await assignees.handle(request({ userIds: [1, 2, 2] }))
  assert.deepEqual(await db.unsafe('SELECT * FROM card_assignees ORDER BY user_id').execute(), [
    { card_id: 1, user_id: 1, assigned_by_user_id: 7 },
    { card_id: 1, user_id: 2, assigned_by_user_id: 8 },
  ])

  const { Storage } = await import('@stacksjs/storage')
  const { configureMalware } = await import('@stacksjs/malware')
  const { storeAttachment } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Feedback/FeedbackStoreAction')
  Storage.reset().init({ default: 'local', disks: { local: { driver: 'local', root: dirname(database) } } })
  configureMalware({ driver: 'eicar' })
  let storedPath = ''
  await storeAttachment(1, { bytes: new Uint8Array([137, 80, 78, 71]), extension: 'png', mimeType: 'image/png' }, async (row) => {
    storedPath = row.path
    throw new Error('attachment record failed')
  })
  assert(storedPath)
  assert.equal(await Storage.disk('local').fileExists(storedPath), false, 'orphaned feedback screenshot')

  const badUser = await assignees.handle(request({ userIds: [true] }))
  assert(badUser instanceof Response && badUser.status === 400, 'booleans must not replace assignments')
  const fakeBoard = await boards.handle(request({ order: [[1], 2] }))
  assert(fakeBoard instanceof Response && fakeBoard.status === 400, 'nested ids must not reorder boards')

  const { default: addColumn } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Kanban/ColumnStoreAction')
  const { default: editColumn } = await import('../../../storage/framework/defaults/app/Actions/Dashboard/Kanban/ColumnUpdateAction')
  for (const cardLimit of [-1, false, 0.5, '']) {
    const create = await addColumn.handle(request({ boardId: 1, name: 'Review', cardLimit }))
    assert(create instanceof Response && create.status === 400, 'invalid limit silently discarded')
    const edit = await editColumn.handle(request({ cardLimit }))
    assert(edit instanceof Response && edit.status === 400, 'invalid limit changed a column')
  }

  console.log('Kanban writes OK')
}
