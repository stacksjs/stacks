import type { RequestInstance } from '@stacksjs/types'
import assert from 'node:assert/strict'
import { basename, dirname } from 'node:path'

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

const { default: cards } = await import('../CardsReorderAction')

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
const { default: destroy } = await import('../LabelDestroyAction')
for (const id of ['1e0', '1.7', '9007199254740993']) {
  const reply = await destroy.handle({ getParam: () => id } as unknown as RequestInstance)
  assert(reply instanceof Response && reply.status === 400, 'malformed ids must never delete labels')
}
console.log('Kanban writes OK')
