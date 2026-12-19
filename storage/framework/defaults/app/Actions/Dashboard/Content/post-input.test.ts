import type { RequestInstance } from '@stacksjs/types'
import { expect, test } from 'bun:test'
import { postPayload } from './post-input'

function parse(fields: Record<string, unknown>) {
  const values: Record<string, unknown> = { title: 'Test post', content: 'The post body.', ...fields }
  return postPayload({ get: (key: string) => values[key] } as RequestInstance)
}

test('post edits reject broken references instead of silently dropping selections', () => {
  for (const values of [{ author_id: 'abc' }, { categoryIds: [1, 'broken'] }, { tag_ids: [true] }])
    expect(parse(values)).toHaveProperty('message')
  expect(parse({ authorId: null, tagIds: ['1', 1, 2], category_ids: [] })).toMatchObject({ authorId: null, tagIds: [1, 2], categoryIds: [] })
})

test('a post with over 50 distinct tags is rejected instead of truncated', () => {
  const tags = Array.from({ length: 50 }, (_, index) => index + 1)
  expect(parse({ tagIds: [...tags, 51] })).toHaveProperty('message')
  expect(parse({ tagIds: [...tags, 1] })).toMatchObject({ tagIds: tags })
})

test('an omitted relation set is distinct from a request to clear it', () => {
  expect(parse({ categoryIds: [] })).toMatchObject({ categoryIds: [], tagIds: undefined })
  expect(parse({ tag_ids: [] })).toMatchObject({ categoryIds: undefined, tagIds: [] })
})

test('a bad status, flag or structured body cannot replace a valid article', () => {
  for (const values of [{ status: 'publised' }, { status: ['published'] }, { featured: 'maybe' }, { featured: null }, { is_featured: null }, { content: {} }, { title: ['Title'] }])
    expect(parse(values)).toHaveProperty('message')
  expect(parse({ status: ' Published ', featured: 'on' })).toMatchObject({ status: 'published', featured: true })
})
