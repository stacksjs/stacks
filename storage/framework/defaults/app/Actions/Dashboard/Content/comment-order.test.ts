import { expect, test } from 'bun:test'
import { commentableRecord, newestFirst, parseCommentSource, parseCommentStatus } from './comment-input'

const row = (id: number, created_at = '2026-01-02 00:00:00') => commentableRecord({
  id, created_at, commentables_type: 'posts', commentables_id: 1, body: null, status: null,
})

test('the comment merge keeps numeric database order for timestamp ties across page boundaries', () => {
  expect([row(9), row(11), row(10)].sort(newestFirst).map(item => item.id)).toEqual([11, 10, 9])
})

test('the comment merge keeps fractional timestamp precision across SQL and ISO values', () => {
  const rows = [row(3), row(2, '2026-01-02T00:00:00.105Z'), row(1, '2026-01-02 00:00:00.106')]
  expect(rows.sort(newestFirst).map(item => item.id)).toEqual([1, 2, 3])
})

test('malformed moderation choices cannot select a table or approve a comment', () => {
  expect(parseCommentSource([])).toBeUndefined()
  expect(parseCommentSource(['commentables'])).toBeUndefined()
  expect(parseCommentStatus(['approved'])).toBeUndefined()
})
