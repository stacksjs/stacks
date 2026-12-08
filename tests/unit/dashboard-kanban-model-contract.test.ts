import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const actions = resolve('storage/framework/defaults/app/Actions/Dashboard/Kanban')

const storeModels: Record<string, string[]> = {
  'BoardStoreAction.ts': ['Board'],
  'ColumnStoreAction.ts': ['Board', 'BoardColumn'],
  'CardStoreAction.ts': ['BoardColumn', 'Card'],
  'LabelStoreAction.ts': ['Board', 'Label'],
  'CardCommentStoreAction.ts': ['Card', 'CardComment'],
}

const updateModels: Record<string, string> = {
  'BoardUpdateAction.ts': 'Board',
  'ColumnUpdateAction.ts': 'BoardColumn',
  'CardUpdateAction.ts': 'Card',
  'LabelUpdateAction.ts': 'Label',
  'CardCommentUpdateAction.ts': 'CardComment',
}

const destroyModels: Record<string, string> = {
  'CardCommentDestroyAction.ts': 'CardComment',
}

describe('dashboard kanban model contract', () => {
  test('creates Kanban records through exported useApi models', () => {
    for (const [file, models] of Object.entries(storeModels)) {
      const source = readFileSync(resolve(actions, file), 'utf8')

      expect(source).toContain("from '@stacksjs/orm'")
      expect(source).not.toContain('.insertInto(')
      expect(source).not.toContain('follow-up read')
      expect(source).not.toContain('best-effort')

      // `forceCreate` is the model's own create for a column it guards.
      for (const model of models)
        expect(source).toMatch(new RegExp(`\\b${model}\\.(?:create|forceCreate|find|where)\\(`))
    }
  })

  test('a card is created with the column the model guards', () => {
    // `createdByUserId` is not fillable: it is the signed-in user, read on
    // the server, and never a field of the request. `Card.create` refuses it.
    const source = readFileSync(resolve(actions, 'CardStoreAction.ts'), 'utf8')
    expect(source).toContain('await Card.forceCreate({')
    expect(source).toContain('const user = await request.user()')
    expect(source).not.toMatch(/body\.createdByUserId|body\.created_by_user_id/)
  })

  test('updates Kanban records through model instances', () => {
    for (const [file, model] of Object.entries(updateModels)) {
      const source = readFileSync(resolve(actions, file), 'utf8')

      expect(source).toMatch(new RegExp(`import \\{[^}]*\\b${model}\\b[^}]*\\} from '@stacksjs/orm'`))
      expect(source).toContain(`await ${model}.find(id)`)
      expect(source).toContain('.update(')
      expect(source).toContain('refreshModel(')
      expect(source).not.toContain("from '@stacksjs/database'")
      expect(source).not.toContain('.updateTable(')
      expect(source).not.toContain('.unsafe(')
    }
  })

  test('deletes single Kanban records through model instances', () => {
    for (const [file, model] of Object.entries(destroyModels)) {
      const source = readFileSync(resolve(actions, file), 'utf8')

      expect(source).toContain(`import { ${model} } from '@stacksjs/orm'`)
      expect(source).toContain(`await ${model}.find(id)`)
      expect(source).toContain('await comment.delete()')
      expect(source).not.toContain("from '@stacksjs/database'")
      expect(source).not.toContain('.deleteFrom(')
    }
  })
})
