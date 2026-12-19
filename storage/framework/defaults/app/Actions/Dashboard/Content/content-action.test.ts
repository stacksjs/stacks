import { expect, test } from 'bun:test'
import CategoryUpdateAction from './CategoryUpdateAction'
import PostDestroyAction from './PostDestroyAction'
import PostShowAction from './PostShowAction'
import PostUpdateAction from './PostUpdateAction'
import TagUpdateAction from './TagUpdateAction'

test('post and taxonomy routes refuse ambiguous or rounded record IDs before a lookup', async () => {
  for (const id of ['0x10', '1e3', '9007199254740993', ['1']]) {
    const request = { getParam: () => id, get: () => undefined } as never
    for (const action of [PostDestroyAction, PostShowAction, PostUpdateAction])
      expect((await action.handle(request) as Response).status).toBe(422)
    for (const action of [CategoryUpdateAction, TagUpdateAction])
      expect((await action.handle(request) as Response).status).toBe(400)
  }
})

test('invalid post edits return a validation response before replacing any links', async () => {
  const fields: Record<string, unknown> = { title: 'New title', content: 'Changed article body', tagIds: [2, 'broken'] }
  const request = { getParam: () => '1', get: (key: string) => fields[key] } as never
  const result = await PostUpdateAction.handle(request) as Response
  expect(result.status).toBe(422)
  expect(await result.json()).toEqual({ message: 'Invalid tag id.' })
})
